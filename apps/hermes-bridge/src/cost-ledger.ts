import { createHash } from "node:crypto";
import { chmodSync, mkdirSync } from "node:fs";
import { open, readdir } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { tokensOf, type ModelUsage, type Usage } from "./cost-prices.js";
import type { UsageCounter } from "./cost-sessions.js";

export type CostSource = "hermes" | "pi";
/** `day` is empty for usage whose day is not known. */
export type DayUsage = ModelUsage & { day: string; source: CostSource };

/** Shorter gaps between two readings may cross midnight. */
const GAP_MS = 10 * 60_000;
const READ_BYTES = 1024 * 1024;

/** The local calendar day, YYYY-MM-DD. */
export function dayOf(ms: number): string {
  const date = new Date(ms);
  return [
    String(date.getFullYear()).padStart(4, "0"),
    String(date.getMonth() + 1).padStart(2, "0"),
    String(date.getDate()).padStart(2, "0"),
  ].join("-");
}

/**
 * The bridge's own daily record. Hermes only keeps running totals, so what they
 * grew by between two readings belongs to that day. Growth over a period that
 * cannot be narrowed down to one day is kept without a day, not guessed.
 */
export class CostLedger {
  private readonly db: DatabaseSync;
  private scan?: Promise<void>;
  private closed = false;

  constructor(
    dataRoot: string,
    /** Directory with Pi's session files. */
    private readonly piSessions?: string,
  ) {
    mkdirSync(dataRoot, { recursive: true, mode: 0o700 });
    const path = join(dataRoot, "costs.db");
    this.db = new DatabaseSync(path);
    chmodSync(path, 0o600);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      CREATE TABLE IF NOT EXISTS usage (
        day TEXT NOT NULL, source TEXT NOT NULL, model TEXT NOT NULL,
        input INTEGER NOT NULL, output INTEGER NOT NULL,
        cache_read INTEGER NOT NULL, cache_write INTEGER NOT NULL,
        PRIMARY KEY (day, source, model)
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS counter (
        key TEXT PRIMARY KEY, at INTEGER NOT NULL,
        input INTEGER NOT NULL, output INTEGER NOT NULL,
        cache_read INTEGER NOT NULL, cache_write INTEGER NOT NULL
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS pi_file (
        path TEXT PRIMARY KEY, inode INTEGER NOT NULL, offset INTEGER NOT NULL
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS pi_seen (id BLOB PRIMARY KEY) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY, value TEXT NOT NULL
      ) WITHOUT ROWID;
    `);
  }

  close(): void {
    this.closed = true;
    this.db.close();
  }

  private transaction(run: () => void): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      run();
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private add(source: CostSource, day: string, usage: ModelUsage): void {
    this.db
      .prepare(
        `INSERT INTO usage VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT DO UPDATE SET input = input + excluded.input,
           output = output + excluded.output,
           cache_read = cache_read + excluded.cache_read,
           cache_write = cache_write + excluded.cache_write`,
      )
      .run(
        day,
        source,
        usage.model,
        usage.input,
        usage.output,
        usage.cacheRead,
        usage.cacheWrite,
      );
  }

  /** Records what the counters grew by since the last reading. */
  record(counters: UsageCounter[], now = Date.now()): void {
    const known = this.db.prepare(
      `SELECT at, input, output, cache_read AS cacheRead,
              cache_write AS cacheWrite FROM counter WHERE key = ?`,
    );
    const save = this.db.prepare(
      "INSERT OR REPLACE INTO counter VALUES (?, ?, ?, ?, ?, ?)",
    );
    // A session that was moved between profiles can still be in both.
    const latest = new Map<string, UsageCounter>();
    for (const counter of counters) {
      const other = latest.get(counter.key);
      if (!other || tokensOf(counter) > tokensOf(other))
        latest.set(counter.key, counter);
    }
    this.transaction(() => {
      this.db
        .prepare("INSERT OR IGNORE INTO meta VALUES ('since', ?)")
        .run(dayOf(now));
      for (const counter of latest.values()) {
        const before = known.get(counter.key) as
          (Usage & { at: number }) | undefined;
        const grown = (name: keyof Usage) =>
          Math.max(0, counter[name] - (before?.[name] ?? 0));
        const usage = {
          model: counter.model,
          input: grown("input"),
          output: grown("output"),
          cacheRead: grown("cacheRead"),
          cacheWrite: grown("cacheWrite"),
        };
        if (tokensOf(usage)) {
          const from = Math.max(before?.at ?? 0, counter.firstSeen);
          const to = Math.max(from, counter.lastSeen);
          const day =
            to && (dayOf(from) === dayOf(to) || to - from <= GAP_MS)
              ? dayOf(to)
              : "";
          this.add("hermes", day, usage);
        }
        // Never lowered: after a restored backup, growth counts only once.
        const top = (name: keyof Usage) =>
          Math.max(counter[name], before?.[name] ?? 0);
        save.run(
          counter.key,
          now,
          top("input"),
          top("output"),
          top("cacheRead"),
          top("cacheWrite"),
        );
      }
    });
  }

  get since(): string {
    const row = this.db
      .prepare("SELECT value FROM meta WHERE key = 'since'")
      .get();
    return row ? String(row.value) : dayOf(Date.now());
  }

  read(): DayUsage[] {
    return this.db
      .prepare(
        `SELECT day, source, model, input, output, cache_read AS cacheRead,
                cache_write AS cacheWrite FROM usage`,
      )
      .all() as DayUsage[];
  }

  get readsPi(): boolean {
    return this.piSessions !== undefined;
  }

  /** True once every session file has been read. */
  get piComplete(): boolean {
    return Boolean(
      this.db.prepare("SELECT 1 FROM meta WHERE key = 'pi-complete'").get(),
    );
  }

  /** Reads what was added to Pi's session files; one run at a time. */
  scanPi(): Promise<void> {
    if (!this.piSessions) return Promise.resolve();
    this.scan ??= this.scanFiles(this.piSessions).finally(() => {
      this.scan = undefined;
    });
    return this.scan;
  }

  private async scanFiles(root: string): Promise<void> {
    const entries = await readdir(root, {
      recursive: true,
      withFileTypes: true,
    }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    let failed = 0;
    for (const entry of entries) {
      if (this.closed) return;
      if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
      try {
        await this.scanFile(join(entry.parentPath, entry.name));
      } catch (error) {
        // Deleted meanwhile, or unreadable; the others still count.
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") failed++;
      }
    }
    if (this.closed) return;
    if (failed) console.warn(`[bridge] ${failed} Pi session files unreadable`);
    this.db
      .prepare("INSERT OR IGNORE INTO meta VALUES ('pi-complete', '1')")
      .run();
  }

  private async scanFile(path: string): Promise<void> {
    const file = await open(path, "r");
    try {
      const { ino, size } = await file.stat();
      if (this.closed) return;
      const known = this.db
        .prepare("SELECT inode, offset FROM pi_file WHERE path = ?")
        .get(path);
      // A replaced file is read again; entries that were counted are skipped.
      let offset =
        known?.inode === ino && Number(known.offset) <= size
          ? Number(known.offset)
          : 0;
      let position = offset;
      let rest: Buffer[] = [];
      while (position < size) {
        const { buffer, bytesRead } = await file.read(
          Buffer.allocUnsafe(Math.min(READ_BYTES, size - position)),
          0,
          null,
          position,
        );
        if (this.closed || !bytesRead) return;
        position += bytesRead;
        const chunk = buffer.subarray(0, bytesRead);
        const end = chunk.lastIndexOf(10) + 1;
        // A line that is still being written waits for the next run.
        if (!end) {
          rest.push(chunk);
          continue;
        }
        const lines = Buffer.concat([...rest, chunk.subarray(0, end)]);
        rest = [chunk.subarray(end)];
        offset += lines.length;
        this.transaction(() => {
          this.addPiLines(lines);
          this.db
            .prepare("INSERT OR REPLACE INTO pi_file VALUES (?, ?, ?)")
            .run(path, ino, offset);
        });
      }
    } finally {
      await file.close();
    }
  }

  private addPiLines(lines: Buffer): void {
    const see = this.db.prepare("INSERT OR IGNORE INTO pi_seen VALUES (?)");
    for (let start = 0; start < lines.length;) {
      const end = lines.indexOf(10, start);
      const line = lines.subarray(start, end);
      start = end + 1;
      if (!line.includes('"usage"')) continue;
      const entry = piUsage(line.toString("utf8"));
      if (!entry) continue;
      // Forks copy entries, and a subagent's run is written to two files.
      const id = createHash("sha256")
        .update(JSON.stringify(entry))
        .digest()
        .subarray(0, 16);
      if (see.run(id).changes)
        this.add("pi", entry.at ? dayOf(entry.at) : "", entry);
    }
  }
}

/**
 * The usage of one model call in a Pi session file. Pi also writes sums of a
 * subagent's calls into its parent's session ("usage" entries and tool
 * results); those calls are in the subagent's own file and must not count here.
 */
export function piUsage(line: string): (ModelUsage & { at: number }) | null {
  let entry: Record<string, unknown>;
  try {
    entry = JSON.parse(line) as Record<string, unknown>;
  } catch {
    return null;
  }
  const message = (entry?.message ?? {}) as Record<string, unknown>;
  // Pi does not say which model wrote the summary of a compaction.
  const call =
    message.role === "assistant"
      ? message
      : entry?.type === "compaction"
        ? { usage: entry.usage }
        : null;
  if (!call?.usage) return null;
  const raw = call.usage as Record<string, unknown>;
  const count = (name: keyof Usage) => {
    const value = Number(raw[name]);
    return Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
  };
  const usage = {
    model: typeof call.model === "string" ? call.model : "",
    input: count("input"),
    output: count("output"),
    cacheRead: count("cacheRead"),
    cacheWrite: count("cacheWrite"),
  };
  if (!tokensOf(usage)) return null;
  const at = Number(call.timestamp) || Date.parse(String(entry.timestamp));
  return { at: Number.isFinite(at) ? at : 0, ...usage };
}
