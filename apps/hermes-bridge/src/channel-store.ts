import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  constants,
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
import { setTimeout as sleep } from "node:timers/promises";
import { inferMimeType } from "@contexcgi/file-transfer";
import type {
  HermesChannelFile,
  HermesChannelFileRangeResult,
  HermesChannelMessage,
  HermesChannelSyncResult,
} from "@contexcgi/protocol";

const MAX_FILE_BYTES = 256 * 1024 * 1024;
export const CHANNEL_TEXT_BYTES = 256 * 1024;
const BUSY_TIMEOUT_MS = 5_000;
/** SQLite waits synchronously, so the bridge's event loop needs a short wait. */
const BRIDGE_BUSY_TIMEOUT_MS = 250;
const BUSY_RETRY_DELAY_MS = 100;
const DRAIN_TIMEOUT_MS = 10_000;
// These keep one `hermex listen` line far below its reader's 4 MiB limit.
const MAX_ID_CHARS = 128;
const MAX_SENDER_CHARS = 64;
const MAX_FILES = 20;
const MAX_FILE_NAME_BYTES = 255;
const MAX_MIME_TYPE_CHARS = 255;
const PAGE_BYTES = 40 * 1024;
const CHANNEL_FILE_RANGE_BYTES = 36 * 1024;

type ChannelFileSource = { path: string; name?: string; mimeType?: string };
type ChannelInsert = Omit<HermesChannelMessage, "seq" | "files" | "at"> & {
  clientPubkey?: string;
};
type MessageRow = Omit<HermesChannelMessage, "files" | "sender"> & {
  sender: string | null;
  clientPubkey: string | null;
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

function isBusy(error: unknown): boolean {
  // The low byte is the primary code, SQLITE_BUSY.
  return ((error as { errcode?: number }).errcode ?? 0) % 256 === 5;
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
      if (!isBusy(error) || Date.now() >= deadline) throw error;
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
  const name = win32.basename(basename(source.name ?? source.path));
  const mimeType = source.mimeType || inferMimeType(name);
  if (Buffer.byteLength(name) > MAX_FILE_NAME_BYTES)
    throw new Error(`Channel file name exceeds ${MAX_FILE_NAME_BYTES} bytes`);
  if (mimeType.length > MAX_MIME_TYPE_CHARS)
    throw new Error(
      `Channel file MIME type exceeds ${MAX_MIME_TYPE_CHARS} characters`,
    );
  // O_NONBLOCK: opening a FIFO without a writer would otherwise hang.
  const handle = await open(
    source.path,
    constants.O_RDONLY | constants.O_NONBLOCK,
  );
  if (!(await handle.stat()).isFile()) {
    await handle.close();
    throw new Error(`Not a regular file: ${source.path}`);
  }
  const hash = createHash("sha256");
  let sizeBytes = 0;
  await pipeline(
    handle.createReadStream(),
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
    name,
    mimeType,
    sizeBytes,
    sha256: hash.digest("hex"),
  };
}

export class ChannelStore {
  readonly storeId: string;
  private readonly db: DatabaseSync;
  private readonly filesRoot: string;
  private readonly activeWrites = new Set<Promise<unknown>>();
  private closed?: Promise<void>;

  constructor(dataRoot: string, owner: "cli" | "bridge" = "cli") {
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
          files TEXT NOT NULL, fileDir TEXT, at INTEGER NOT NULL,
          clientPubkey TEXT
        );
        CREATE INDEX IF NOT EXISTS channel_message_from_seq ON channel_message("from", seq);
        CREATE TABLE IF NOT EXISTS channel_staging (dir TEXT PRIMARY KEY, pid INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS channel_client (
          pubkey TEXT PRIMARY KEY, syncedSeq INTEGER NOT NULL,
          rungSeq INTEGER NOT NULL DEFAULT 0, lastCreatedAt INTEGER NOT NULL DEFAULT 0
        );
      `);
      this.addClientPubkeyColumn();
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
      if (owner === "bridge")
        this.db.exec(`PRAGMA busy_timeout = ${BRIDGE_BUSY_TIMEOUT_MS}`);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  /** Stop admitting writes, give the active ones time to finish, then close. */
  close(): Promise<void> {
    return (this.closed ??= this.drainAndClose());
  }

  private async drainAndClose(): Promise<void> {
    if (this.activeWrites.size)
      await Promise.race([
        Promise.allSettled(this.activeWrites),
        sleep(DRAIN_TIMEOUT_MS, undefined, { ref: false }),
      ]);
    this.db.close();
  }

  private async admit<T>(write: () => Promise<T>): Promise<T> {
    if (this.closed) throw new Error("Channel store is closing");
    const active = write();
    this.activeWrites.add(active);
    try {
      return await active;
    } finally {
      this.activeWrites.delete(active);
    }
  }

  /** Run one synchronous write, retrying while another process holds the lock. */
  private async write<T>(operation: () => T): Promise<T> {
    const deadline = Date.now() + BUSY_TIMEOUT_MS;
    for (;;) {
      try {
        return operation();
      } catch (error) {
        if (!isBusy(error) || Date.now() >= deadline) throw error;
      }
      await sleep(BUSY_RETRY_DELAY_MS);
    }
  }

  /** Stores created before message ownership was recorded lack this column. */
  private addClientPubkeyColumn(): void {
    const exists = () =>
      this.db
        .prepare(
          "SELECT 1 FROM pragma_table_info('channel_message') WHERE name = 'clientPubkey'",
        )
        .get();
    if (exists()) return;
    try {
      this.db.exec("ALTER TABLE channel_message ADD COLUMN clientPubkey TEXT");
    } catch (error) {
      // Another process may have added it first.
      if (!exists()) throw error;
    }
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

  /** The message already stored under this id, provided the same sender stored it. */
  private existing(input: ChannelInsert): HermesChannelMessage | undefined {
    const row = this.row(input.id);
    if (!row) return undefined;
    // Client rows stored before ownership was recorded have no pubkey to compare.
    if (
      row.from !== input.from ||
      (row.clientPubkey && row.clientPubkey !== input.clientPubkey)
    )
      throw new Error(
        "Channel message id was already used by a different sender",
      );
    return messageFromRow(row);
  }

  send(
    input: ChannelInsert,
    sources: () =>
      ChannelFileSource[] | Promise<ChannelFileSource[]> = () => [],
  ): Promise<HermesChannelMessage> {
    return this.admit(() => this.store(input, sources));
  }

  private async store(
    input: ChannelInsert,
    sources: () => ChannelFileSource[] | Promise<ChannelFileSource[]>,
  ): Promise<HermesChannelMessage> {
    const existing = this.existing(input);
    if (existing) return existing;
    if (!input.id) throw new Error("Channel message id is required");
    if (input.id.length > MAX_ID_CHARS)
      throw new Error(`Channel message id exceeds ${MAX_ID_CHARS} characters`);
    if (input.sender && input.sender.length > MAX_SENDER_CHARS)
      throw new Error(`Channel sender exceeds ${MAX_SENDER_CHARS} characters`);
    if (Buffer.byteLength(input.text) > CHANNEL_TEXT_BYTES)
      throw new Error("Channel text exceeds 256 KiB");
    let fileDir: string | null = null;
    try {
      const attachments = await sources();
      if (attachments.length > MAX_FILES)
        throw new Error(`Channel message exceeds ${MAX_FILES} files`);
      const files: HermesChannelFile[] = [];
      if (attachments.length) {
        const dir = randomUUID();
        await this.write(() =>
          this.db
            .prepare("INSERT INTO channel_staging VALUES (?, ?)")
            .run(dir, process.pid),
        );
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
      const { message, inserted } = await this.write(() =>
        this.commit(input, files, fileDir),
      );
      if (inserted) fileDir = null; // The message now owns the directory.
      return message;
    } catch (error) {
      // This also covers a retry whose original uploads were deleted after it started.
      const winner = this.existing(input);
      if (winner) return winner;
      throw error;
    } finally {
      if (fileDir) {
        const dir = fileDir;
        await rm(join(this.filesRoot, dir), { recursive: true, force: true });
        await this.write(() =>
          this.db.prepare("DELETE FROM channel_staging WHERE dir = ?").run(dir),
        );
      }
    }
  }

  private commit(
    input: ChannelInsert,
    files: HermesChannelFile[],
    fileDir: string | null,
  ): { message: HermesChannelMessage; inserted: boolean } {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      // Recheck under the write lock: the other process may have copied the same id.
      const winner = this.existing(input);
      if (!winner) {
        this.db
          .prepare(
            `
          INSERT INTO channel_message (id, "from", sender, text, files, fileDir, at, clientPubkey)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `,
          )
          .run(
            input.id,
            input.from,
            input.sender ?? null,
            input.text,
            JSON.stringify(files),
            fileDir,
            Date.now(),
            input.clientPubkey ?? null,
          );
        this.db
          .prepare("DELETE FROM channel_staging WHERE dir = ?")
          .run(fileDir);
      }
      const message = winner ?? messageFromRow(this.row(input.id)!);
      this.db.exec("COMMIT");
      return { message, inserted: !winner };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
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

  async sync(
    pubkey: string,
    after: number,
    limit: number,
  ): Promise<HermesChannelSyncResult> {
    const client = this.db
      .prepare("SELECT syncedSeq FROM channel_client WHERE pubkey = ?")
      .get(pubkey);
    if (client?.syncedSeq !== after)
      await this.admit(() =>
        this.write(() =>
          this.db
            .prepare(
              `
      INSERT INTO channel_client (pubkey, syncedSeq) VALUES (?, ?)
      ON CONFLICT(pubkey) DO UPDATE SET syncedSeq = excluded.syncedSeq
    `,
            )
            .run(pubkey, after),
        ),
      );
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

  reserveCreatedAt(pubkey: string, now: number): Promise<number> {
    return this.admit(() =>
      this.write(
        () =>
          (
            this.db
              .prepare(
                `UPDATE channel_client SET lastCreatedAt = max(lastCreatedAt + 1, ?) WHERE pubkey = ? RETURNING lastCreatedAt`,
              )
              .get(now, pubkey) as { lastCreatedAt: number }
          ).lastCreatedAt,
      ),
    );
  }

  async markRung(pubkey: string, seq: number): Promise<void> {
    await this.admit(() =>
      this.write(() =>
        this.db
          .prepare(
            "UPDATE channel_client SET rungSeq = max(rungSeq, ?) WHERE pubkey = ?",
          )
          .run(seq, pubkey),
      ),
    );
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
