import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  createReadStream,
  createWriteStream,
  mkdirSync,
  openSync,
  closeSync,
  rmSync,
} from "node:fs";
import { chmod, mkdir, open, rm } from "node:fs/promises";
import { basename, join, resolve, win32 } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type {
  HermesChannelFile,
  HermesChannelFileRangeResult,
  HermesChannelMessage,
  HermesChannelSyncResult,
} from "@contexcgi/protocol";

const MAX_FILE_BYTES = 256 * 1024 * 1024;
export const CHANNEL_TEXT_BYTES = 256 * 1024;
const BUSY_TIMEOUT_MS = 5_000;
const PAGE_BYTES = 40 * 1024;
const CHANNEL_FILE_RANGE_BYTES = 36 * 1024;

type ChannelFileSource = { path: string; name?: string; mimeType?: string };
type ChannelInsert = Omit<HermesChannelMessage, "seq" | "files" | "at">;
type MessageRow = Omit<HermesChannelMessage, "files" | "sender"> & {
  sender: string | null;
  files: string;
  fileDir: string | null;
};
type ChannelClient = { pubkey: string; syncedSeq: number; rungSeq: number };

function messageFromRow(row: MessageRow): HermesChannelMessage {
  const { seq, id, from, sender, text, files, at } = row;
  return {
    seq,
    id,
    from,
    ...(sender ? { sender } : {}),
    text,
    files: JSON.parse(files) as HermesChannelFile[],
    at,
  };
}

function privateDirectory(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  chmodSync(path, 0o700);
}

function enableWal(db: DatabaseSync): void {
  db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
  const deadline = Date.now() + BUSY_TIMEOUT_MS;
  const wait = new Int32Array(new SharedArrayBuffer(4));
  for (;;) {
    try {
      if (
        db.prepare("PRAGMA journal_mode = WAL").get()?.journal_mode !== "wal"
      ) {
        throw new Error("Channel store requires SQLite WAL mode");
      }
      return;
    } catch (error) {
      // A concurrent first open can make the journal-mode change return SQLITE_BUSY
      // immediately, even with SQLite's busy handler configured.
      if (
        (error as { errcode?: number }).errcode !== 5 ||
        Date.now() >= deadline
      )
        throw error;
      Atomics.wait(wait, 0, 0, 20);
    }
  }
}

function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

async function copyAttachment(
  source: ChannelFileSource,
  target: string,
): Promise<HermesChannelFile> {
  const hash = createHash("sha256");
  let sizeBytes = 0;
  await pipeline(
    createReadStream(source.path),
    new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        sizeBytes += chunk.length;
        if (sizeBytes > MAX_FILE_BYTES)
          return callback(new Error("Channel file exceeds 256 MiB"));
        hash.update(chunk);
        callback(null, chunk);
      },
    }),
    createWriteStream(target, { flags: "wx", mode: 0o600 }),
  );
  return {
    name: win32.basename(basename(source.name ?? source.path)),
    mimeType: source.mimeType ?? "application/octet-stream",
    sizeBytes,
    sha256: hash.digest("hex"),
  };
}

export class ChannelStore {
  readonly storeId: string;
  private readonly db: DatabaseSync;
  private readonly filesRoot: string;

  constructor(dataRoot: string) {
    const root = resolve(dataRoot, "channel");
    this.filesRoot = join(root, "files");
    privateDirectory(root);
    privateDirectory(this.filesRoot);
    const path = join(root, "channel.db");
    closeSync(openSync(path, "a", 0o600));
    chmodSync(path, 0o600);
    this.db = new DatabaseSync(path);
    try {
      enableWal(this.db);
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS channel_meta (storeId TEXT NOT NULL, singleton INTEGER PRIMARY KEY CHECK (singleton = 1));
        CREATE TABLE IF NOT EXISTS channel_message (
          seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE,
          "from" TEXT NOT NULL, sender TEXT, text TEXT NOT NULL,
          files TEXT NOT NULL, fileDir TEXT, at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS channel_message_from_seq ON channel_message("from", seq);
        CREATE TABLE IF NOT EXISTS channel_staging (dir TEXT PRIMARY KEY, pid INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS channel_client (
          pubkey TEXT PRIMARY KEY, syncedSeq INTEGER NOT NULL,
          rungSeq INTEGER NOT NULL DEFAULT 0, lastCreatedAt INTEGER NOT NULL DEFAULT 0
        );
      `);
      // Avoid grabbing the write lock on every CLI invocation after initialization.
      const meta = this.db.prepare(
        "SELECT storeId FROM channel_meta WHERE singleton = 1",
      );
      if (!meta.get())
        this.db
          .prepare("INSERT OR IGNORE INTO channel_meta VALUES (?, 1)")
          .run(randomUUID());
      this.storeId = (meta.get() as { storeId: string }).storeId;
      this.recoverStaging();
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  close(): void {
    this.db.close();
  }

  private recoverStaging(): void {
    const abandoned = this.db
      .prepare("SELECT dir, pid FROM channel_staging")
      .all() as { dir: string; pid: number }[];
    for (const { dir, pid } of abandoned) {
      if (processExists(pid)) continue;
      // The owner could have committed and exited since the initial SELECT.
      if (
        !this.db.prepare("SELECT 1 FROM channel_staging WHERE dir = ?").get(dir)
      )
        continue;
      rmSync(join(this.filesRoot, dir), { recursive: true, force: true });
      this.db.prepare("DELETE FROM channel_staging WHERE dir = ?").run(dir);
    }
  }

  private row(id: string): MessageRow | undefined {
    return this.db
      .prepare("SELECT * FROM channel_message WHERE id = ?")
      .get(id) as MessageRow | undefined;
  }

  get(id: string): HermesChannelMessage | undefined {
    const row = this.row(id);
    return row && messageFromRow(row);
  }

  async send(
    input: ChannelInsert,
    sources: () =>
      ChannelFileSource[] | Promise<ChannelFileSource[]> = () => [],
  ): Promise<HermesChannelMessage> {
    const existing = this.get(input.id);
    if (existing) return existing;
    if (!input.id) throw new Error("Channel message id is required");
    if (Buffer.byteLength(input.text) > CHANNEL_TEXT_BYTES)
      throw new Error("Channel text exceeds 256 KiB");
    let fileDir: string | null = null;
    try {
      const attachments = await sources();
      const files: HermesChannelFile[] = [];
      if (attachments.length) {
        const dir = randomUUID();
        this.db
          .prepare("INSERT INTO channel_staging VALUES (?, ?)")
          .run(dir, process.pid);
        fileDir = dir;
        const path = join(this.filesRoot, dir);
        await mkdir(path, { mode: 0o700 });
        await chmod(path, 0o700);
        for (const [index, attachment] of attachments.entries()) {
          files.push(
            await copyAttachment(attachment, join(path, String(index))),
          );
        }
      }
      const at = Date.now();
      this.db.exec("BEGIN IMMEDIATE");
      try {
        // Recheck under the write lock: the other process may have copied the same id.
        const winner = this.get(input.id);
        if (winner) {
          this.db.exec("COMMIT");
          return winner;
        }
        const result = this.db
          .prepare(
            `
          INSERT INTO channel_message (id, "from", sender, text, files, fileDir, at)
          VALUES (?, ?, ?, ?, ?, ?, ?)
        `,
          )
          .run(
            input.id,
            input.from,
            input.sender ?? null,
            input.text,
            JSON.stringify(files),
            fileDir,
            at,
          );
        if (fileDir)
          this.db
            .prepare("DELETE FROM channel_staging WHERE dir = ?")
            .run(fileDir);
        this.db.exec("COMMIT");
        fileDir = null; // From this point on the message owns the directory.
        return { ...input, seq: Number(result.lastInsertRowid), files, at };
      } catch (error) {
        this.db.exec("ROLLBACK");
        throw error;
      }
    } catch (error) {
      // This also covers a retry whose original uploads were deleted after it started.
      const winner = this.get(input.id);
      if (winner) return winner;
      throw error;
    } finally {
      if (fileDir) {
        await rm(join(this.filesRoot, fileDir), {
          recursive: true,
          force: true,
        });
        this.db
          .prepare("DELETE FROM channel_staging WHERE dir = ?")
          .run(fileDir);
      }
    }
  }

  latestSeq(): number {
    return (
      this.db
        .prepare("SELECT coalesce(max(seq), 0) AS seq FROM channel_message")
        .get() as { seq: number }
    ).seq;
  }

  clients(): ChannelClient[] {
    return this.db
      .prepare(
        "SELECT pubkey, syncedSeq, rungSeq FROM channel_client ORDER BY pubkey",
      )
      .all() as ChannelClient[];
  }

  sync(pubkey: string, after: number, limit: number): HermesChannelSyncResult {
    this.db
      .prepare(
        `
      INSERT INTO channel_client (pubkey, syncedSeq) VALUES (?, ?)
      ON CONFLICT(pubkey) DO UPDATE SET syncedSeq = excluded.syncedSeq
      WHERE syncedSeq != excluded.syncedSeq
    `,
      )
      .run(pubkey, after);
    const result: HermesChannelSyncResult = {
      storeId: this.storeId,
      latestSeq: this.latestSeq(),
      messages: [],
    };
    let bytes = Buffer.byteLength(JSON.stringify(result));
    const rows = this.db
      .prepare(
        "SELECT * FROM channel_message WHERE seq > ? AND seq <= ? ORDER BY seq LIMIT ?",
      )
      .iterate(
        after,
        result.latestSeq,
        Math.min(50, limit),
      ) as Iterable<MessageRow>;
    for (const row of rows) {
      const message = messageFromRow(row);
      const size =
        Buffer.byteLength(JSON.stringify(message)) +
        (result.messages.length ? 1 : 0);
      if (result.messages.length && bytes + size > PAGE_BYTES) break;
      result.messages.push(message);
      bytes += size;
      if (bytes >= PAGE_BYTES) break;
    }
    return result;
  }

  replies(after: number): (Omit<HermesChannelMessage, "files" | "sender"> & {
    files: (HermesChannelFile & { path: string })[];
  })[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM channel_message WHERE "from" = 'client' AND seq > ? ORDER BY seq LIMIT 50`,
      )
      .all(after) as MessageRow[];
    return rows.map((row) => {
      const { seq, id, from, text, files, at } = messageFromRow(row);
      return {
        seq,
        id,
        from,
        text,
        files: files.map((file, index) => ({
          ...file,
          path: join(this.filesRoot, row.fileDir!, String(index)),
        })),
        at,
      };
    });
  }

  seqsAfter(after: number): number[] {
    return (
      this.db
        .prepare(
          "SELECT seq FROM channel_message WHERE seq > ? ORDER BY seq LIMIT 100",
        )
        .all(after) as { seq: number }[]
    ).map(({ seq }) => seq);
  }

  latestAgentSeq(): number {
    return (
      this.db
        .prepare(
          `SELECT coalesce(max(seq), 0) AS seq FROM channel_message WHERE "from" = 'agent'`,
        )
        .get() as { seq: number }
    ).seq;
  }

  agentMessage(seq: number): HermesChannelMessage | undefined {
    const row = this.db
      .prepare(
        `SELECT * FROM channel_message WHERE seq = ? AND "from" = 'agent'`,
      )
      .get(seq) as MessageRow | undefined;
    return row && messageFromRow(row);
  }

  reserveCreatedAt(pubkey: string, now: number): number {
    return (
      this.db
        .prepare(
          `UPDATE channel_client SET lastCreatedAt = max(lastCreatedAt + 1, ?) WHERE pubkey = ? RETURNING lastCreatedAt`,
        )
        .get(now, pubkey) as { lastCreatedAt: number }
    ).lastCreatedAt;
  }

  markRung(pubkey: string, seq: number): void {
    this.db
      .prepare(
        "UPDATE channel_client SET rungSeq = max(rungSeq, ?) WHERE pubkey = ?",
      )
      .run(seq, pubkey);
  }

  async readFile(
    messageId: string,
    index: number,
    offsetBytes: number,
    lengthBytes: number,
  ): Promise<HermesChannelFileRangeResult> {
    if (
      !Number.isSafeInteger(index) ||
      index < 0 ||
      !Number.isSafeInteger(offsetBytes) ||
      offsetBytes < 0 ||
      !Number.isSafeInteger(lengthBytes) ||
      lengthBytes < 1
    ) {
      throw new Error("Invalid channel file range");
    }
    const row = this.row(messageId);
    const file = row && messageFromRow(row).files[index];
    if (!row?.fileDir || !file) throw new Error("Channel attachment not found");
    if (offsetBytes > file.sizeBytes)
      throw new Error("Channel file offset is past the end");
    const length = Math.min(
      lengthBytes,
      CHANNEL_FILE_RANGE_BYTES,
      file.sizeBytes - offsetBytes,
    );
    const buffer = Buffer.alloc(length);
    if (!length)
      return { offsetBytes, sizeBytes: file.sizeBytes, contentBase64: "" };
    const handle = await open(
      join(this.filesRoot, row.fileDir, String(index)),
      "r",
    );
    try {
      let read = 0;
      while (read < length) {
        const { bytesRead } = await handle.read(
          buffer,
          read,
          length - read,
          offsetBytes + read,
        );
        if (!bytesRead) throw new Error("Incomplete channel attachment");
        read += bytesRead;
      }
    } finally {
      await handle.close();
    }
    return {
      offsetBytes,
      sizeBytes: file.sizeBytes,
      contentBase64: buffer.toString("base64"),
    };
  }
}
