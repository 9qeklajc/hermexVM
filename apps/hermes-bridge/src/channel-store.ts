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
import {
  HERMES_CHANNEL_ID_PATTERN,
  HERMES_CHANNEL_NAME_CHARS,
  HERMES_CHANNEL_PURPOSE_CHARS,
  HERMES_MAIN_CHANNEL_ID,
  type HermesChannel,
  type HermesChannelAnswer,
  type HermesChannelAnswerInput,
  type HermesChannelAnswerResult,
  type HermesChannelFile,
  type HermesChannelFileRangeResult,
  type HermesChannelMessage,
  type HermesChannelRequest,
  type HermesChannelSaveInput,
  type HermesChannelSyncResult,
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
const CHANNEL_PAGE = 10;
const CHANNEL_FILE_RANGE_BYTES = 36 * 1024;
const REQUEST_PAGE = 10;
/** A new app gets this many of the latest requests; older ones stay text. */
const REQUEST_HISTORY = 100;
const REQUEST_BYTES = 128 * 1024;
const ANSWER_TEXT_BYTES = 16 * 1024;

type ChannelFileSource = { path: string; name?: string; mimeType?: string };
/** What an agent process sets when it asks; `owner` is that process. */
export type ChannelRequestInsert = Pick<HermesChannelRequest, "id" | "kind"> &
  Pick<HermesChannelRequest, "title" | "body" | "description" | "choices"> &
  Pick<HermesChannelRequest, "multiple" | "freeText"> & {
    owner: string;
    timeoutMs?: number;
  };
type ChannelInsert = Omit<HermesChannelMessage, "seq" | "files" | "at"> & {
  clientPubkey?: string;
  request?: ChannelRequestInsert;
};
/** `details` holds what never changes. */
type RequestRow = {
  id: string;
  messageId: string;
  channel: string;
  details: string;
  state: HermesChannelRequest["state"];
  answer: string | null;
  openedAt: number;
  expiresAt: number | null;
  rev: number;
};
type StoredMessage = HermesChannelMessage & { channel: string };
type MessageRow = Omit<StoredMessage, "files" | "sender"> & {
  sender: string | null;
  clientPubkey: string | null;
  files: string;
  fileDir: string | null;
};
type ChannelRow = Omit<HermesChannel, "archivedAt"> & {
  archivedAt: number | null;
  rev: number;
};
type ChannelClient = { pubkey: string; syncedSeq: number; rungSeq: number };

function messageFromRow(row: MessageRow): StoredMessage {
  const { seq, id, from, channel, sender, text, files, at } = row;
  return {
    seq,
    id,
    from,
    channel,
    ...(sender ? { sender } : {}),
    text,
    files: JSON.parse(files) as HermesChannelFile[],
    at,
  };
}

function requestFromRow(row: RequestRow): HermesChannelRequest {
  const { id, messageId, channel, state, answer, openedAt, expiresAt } = row;
  return {
    id,
    messageId,
    channel,
    ...(JSON.parse(row.details) as Pick<
      HermesChannelRequest,
      "kind" | "body" | "choices"
    >),
    state,
    ...(answer ? { answer: JSON.parse(answer) as HermesChannelAnswer } : {}),
    openedAt,
    ...(expiresAt === null ? {} : { expiresAt }),
  };
}

/** Throws unless the answer is one of those the request offers. */
function checkedAnswer(
  request: HermesChannelRequest,
  { choices = [], text }: HermesChannelAnswer,
): HermesChannelAnswer {
  if (text !== undefined) {
    if (!request.freeText || choices.length || !text.trim())
      throw new Error("This request does not take a written answer");
    if (Buffer.byteLength(text) > ANSWER_TEXT_BYTES)
      throw new Error("The answer exceeds 16 KiB");
    return { text };
  }
  const offered = new Set(request.choices.map(({ id }) => id));
  if (
    !choices.length ||
    new Set(choices).size !== choices.length ||
    (choices.length > 1 && !request.multiple) ||
    choices.some((id) => !offered.has(id))
  )
    throw new Error("This request does not offer that choice");
  return { choices };
}

function channelFromRow(row: ChannelRow): HermesChannel {
  const { id, name, purpose, createdAt, createdBy, archivedAt } = row;
  return {
    id,
    name,
    purpose,
    createdAt,
    createdBy,
    ...(archivedAt === null ? {} : { archivedAt }),
  };
}

function channelText(name: string, purpose: string) {
  const text = { name: name.trim(), purpose: purpose.trim() };
  if (!text.name) throw new Error("Channel name is required");
  // One line, because Hermes shows the name in prompts and lists.
  if (/\p{Cc}/u.test(text.name))
    throw new Error("Channel name must be a single line");
  if (text.name.length > HERMES_CHANNEL_NAME_CHARS)
    throw new Error(
      `Channel name exceeds ${HERMES_CHANNEL_NAME_CHARS} characters`,
    );
  if (text.purpose.length > HERMES_CHANNEL_PURPOSE_CHARS)
    throw new Error(
      `Channel purpose exceeds ${HERMES_CHANNEL_PURPOSE_CHARS} characters`,
    );
  return text;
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
        CREATE TABLE IF NOT EXISTS channel_request (
          id TEXT PRIMARY KEY, messageId TEXT NOT NULL UNIQUE, channel TEXT NOT NULL,
          owner TEXT NOT NULL, details TEXT NOT NULL, state TEXT NOT NULL,
          answer TEXT, answeredBy TEXT, openedAt INTEGER NOT NULL, expiresAt INTEGER,
          rev INTEGER NOT NULL UNIQUE
        );
        CREATE INDEX IF NOT EXISTS channel_request_state ON channel_request(state);
      `);
      this.addChannels();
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

  /**
   * Bring a store from before channels up to date. Additive only: older
   * processes may have the store open, and must still work after a rollback.
   */
  private addChannels(): void {
    const columns = this.db.prepare(
      "SELECT 1 FROM pragma_table_info('channel_message') WHERE name = 'channel'",
    );
    if (columns.get()) return;
    this.transaction(() => {
      if (columns.get()) return; // Another process was faster.
      this.db.exec(`
        ALTER TABLE channel_message ADD COLUMN channel TEXT NOT NULL DEFAULT '${HERMES_MAIN_CHANNEL_ID}';
        CREATE INDEX channel_message_channel_seq ON channel_message(channel, "from", seq);
        CREATE TABLE channel (
          id TEXT PRIMARY KEY, name TEXT NOT NULL, purpose TEXT NOT NULL,
          createdAt INTEGER NOT NULL, createdBy TEXT NOT NULL, archivedAt INTEGER,
          rev INTEGER NOT NULL UNIQUE
        );
        INSERT INTO channel VALUES ('${HERMES_MAIN_CHANNEL_ID}', 'Main', '', 0, 'user', NULL, 1);
      `);
    });
  }

  private transaction<T>(operation: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = operation();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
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

  private channel(id: string): HermesChannel | undefined {
    const row = this.db
      .prepare("SELECT * FROM channel WHERE id = ?")
      .get(id) as ChannelRow | undefined;
    return row && channelFromRow(row);
  }

  /** Every channel, archived ones included, oldest first. */
  channels(): HermesChannel[] {
    const rows = this.db
      .prepare("SELECT * FROM channel ORDER BY createdAt, rev")
      .all() as ChannelRow[];
    return rows.map(channelFromRow);
  }

  private insertChannel(
    input: { id: string; name: string; purpose: string },
    createdBy: HermesChannel["createdBy"],
  ): HermesChannel {
    const { name, purpose } = channelText(input.name, input.purpose);
    if (!HERMES_CHANNEL_ID_PATTERN.test(input.id))
      throw new Error(
        "Channel id must be lower-case letters, digits and hyphens, at most 32 characters",
      );
    this.db
      .prepare(
        `INSERT INTO channel SELECT ?, ?, ?, ?, ?, NULL, max(rev) + 1 FROM channel`,
      )
      .run(input.id, name, purpose, Date.now(), createdBy);
    return this.channel(input.id)!;
  }

  /** Create a channel for an agent; an active one with this id is returned as it is. */
  createChannel(input: {
    id: string;
    name: string;
    purpose: string;
  }): Promise<HermesChannel> {
    return this.writeTransaction(() => {
      if (input.id === HERMES_MAIN_CHANNEL_ID)
        throw new Error(`${input.id} is the built-in main channel`);
      const existing = this.channel(input.id);
      if (existing?.archivedAt !== undefined)
        throw new Error(
          `Channel ${input.id} is archived; the user can restore it in the app`,
        );
      return existing ?? this.insertChannel(input, "agent");
    });
  }

  /** Create a channel for the user if the id is new, else change the given fields. */
  saveChannel(input: HermesChannelSaveInput): Promise<HermesChannel> {
    return this.writeTransaction(() => {
      const current =
        this.channel(input.id) ??
        this.insertChannel(
          {
            id: input.id,
            name: input.name ?? "",
            purpose: input.purpose ?? "",
          },
          "user",
        );
      const text = channelText(
        input.name ?? current.name,
        input.purpose ?? current.purpose,
      );
      const archived = input.archived ?? current.archivedAt !== undefined;
      if (
        text.name === current.name &&
        text.purpose === current.purpose &&
        archived === (current.archivedAt !== undefined)
      )
        return current;
      if (input.id === HERMES_MAIN_CHANNEL_ID)
        throw new Error("The main channel cannot be changed or archived");
      this.db
        .prepare(
          `UPDATE channel SET name = ?, purpose = ?, archivedAt = ?,
           rev = (SELECT max(rev) + 1 FROM channel) WHERE id = ?`,
        )
        .run(
          text.name,
          text.purpose,
          archived ? (current.archivedAt ?? Date.now()) : null,
          input.id,
        );
      return this.channel(input.id)!;
    });
  }

  private writeTransaction<T>(operation: () => T): Promise<T> {
    return this.admit(() => this.write(() => this.transaction(operation)));
  }

  /** Agents may write to an archived channel: `commit` then restores it. */
  private requireChannel(id: string, from: "agent" | "client"): void {
    const channel = this.channel(id);
    if (!channel) throw new Error(`Unknown channel: ${id}`);
    if (from === "client" && channel.archivedAt !== undefined)
      throw new Error(`Channel is archived: ${id}`);
  }

  /** The message already stored under this id, provided the same sender stored it. */
  private existing(input: ChannelInsert): HermesChannelMessage | undefined {
    const row = this.row(input.id);
    if (!row) return undefined;
    if (
      row.from !== input.from ||
      row.clientPubkey !== (input.clientPubkey ?? null)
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
    if (input.request && input.from !== "agent")
      throw new Error("Only an agent can open a request");
    if (
      input.request &&
      Buffer.byteLength(JSON.stringify(input.request)) > REQUEST_BYTES
    )
      throw new Error("Channel request exceeds 128 KiB");
    this.requireChannel(input.channel ?? HERMES_MAIN_CHANNEL_ID, input.from);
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
    return this.transaction(() => {
      // Recheck under the write lock: the other process may have copied the same id.
      const winner = this.existing(input);
      if (winner) return { message: winner, inserted: false };
      const channel = input.channel ?? HERMES_MAIN_CHANNEL_ID;
      this.requireChannel(channel, input.from);
      // An answer can finish after the user archived the channel; it must not be lost or hidden.
      this.db
        .prepare(
          `UPDATE channel SET archivedAt = NULL,
           rev = (SELECT max(rev) + 1 FROM channel) WHERE id = ? AND archivedAt IS NOT NULL`,
        )
        .run(channel);
      this.db
        .prepare(
          `
        INSERT INTO channel_message (id, "from", sender, text, files, fileDir, at, clientPubkey, channel)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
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
          channel,
        );
      this.db.prepare("DELETE FROM channel_staging WHERE dir = ?").run(fileDir);
      // In the same transaction, so nobody sees the message without its request.
      if (input.request)
        this.insertRequest(input.id, channel, input.request, Date.now());
      return {
        message: messageFromRow(this.row(input.id)!),
        inserted: true,
      };
    });
  }

  private insertRequest(
    messageId: string,
    channel: string,
    { id, owner, timeoutMs, ...details }: ChannelRequestInsert,
    now: number,
  ): void {
    this.db
      .prepare(
        `INSERT INTO channel_request
           (id, messageId, channel, owner, details, state, openedAt, expiresAt, rev)
         SELECT ?, ?, ?, ?, ?, 'open', ?, ?, coalesce(max(rev), 0) + 1 FROM channel_request`,
      )
      .run(
        id,
        messageId,
        channel,
        owner,
        JSON.stringify(details),
        now,
        timeoutMs === undefined ? null : now + timeoutMs,
      );
  }

  request(id: string): HermesChannelRequest | undefined {
    const row = this.db
      .prepare("SELECT * FROM channel_request WHERE id = ?")
      .get(id) as RequestRow | undefined;
    return row && requestFromRow(row);
  }

  /**
   * Take the first answer to exactly this request, while it is open. The gateway
   * then confirms it with settleRequest(); only that makes it "answered".
   */
  answerRequest(
    pubkey: string,
    { id, ...input }: HermesChannelAnswerInput,
  ): Promise<HermesChannelAnswerResult> {
    return this.writeTransaction(() => {
      const request = this.request(id);
      if (!request) throw new Error("Unknown channel request");
      const answer = checkedAnswer(request, input);
      this.requireChannel(request.channel, "client");
      const { changes } = this.db
        .prepare(
          `UPDATE channel_request SET state = 'answering', answer = ?, answeredBy = ?,
           rev = (SELECT max(rev) + 1 FROM channel_request)
           WHERE id = ? AND state = 'open' AND (expiresAt IS NULL OR expiresAt > ?)`,
        )
        .run(JSON.stringify(answer), pubkey, id, Date.now());
      return { accepted: Boolean(changes), request: this.request(id)! };
    });
  }

  /** Record the outcome; a request that has one keeps it. */
  settleRequest(
    id: string,
    state: "answered" | "expired" | "closed",
    answer?: HermesChannelAnswer,
  ): Promise<boolean> {
    return this.writeTransaction(() =>
      Boolean(
        this.db
          .prepare(
            `UPDATE channel_request SET state = ?, answer = ?,
             rev = (SELECT max(rev) + 1 FROM channel_request)
             WHERE id = ? AND state IN ('open', 'answering')`,
          )
          .run(state, answer ? JSON.stringify(answer) : null, id).changes,
      ),
    );
  }

  /**
   * Close what other processes left open. Hermes keeps waiting requests in memory
   * only, so none of them outlives the process that asked.
   */
  closeForeignRequests(owner: string): Promise<number> {
    return this.writeTransaction(() => {
      const rows = this.db
        .prepare(
          `SELECT id FROM channel_request
           WHERE state IN ('open', 'answering') AND owner <> ? ORDER BY rev`,
        )
        .all(owner) as { id: string }[];
      const close = this.db.prepare(
        `UPDATE channel_request SET state = 'closed', answer = NULL,
         rev = (SELECT max(rev) + 1 FROM channel_request) WHERE id = ?`,
      );
      for (const { id } of rows) close.run(id);
      return rows.length;
    });
  }

  /** Answers the process `owner` has not confirmed yet. */
  answers(owner: string): (HermesChannelAnswer & { request: string })[] {
    const rows = this.db
      .prepare(
        `SELECT id, answer FROM channel_request
         WHERE state = 'answering' AND owner = ? ORDER BY rev`,
      )
      .all(owner) as { id: string; answer: string }[];
    return rows.map(({ id, answer }) => ({
      ...(JSON.parse(answer) as HermesChannelAnswer),
      request: id,
    }));
  }

  isRequest(messageId: string): boolean {
    return Boolean(
      this.db
        .prepare("SELECT 1 FROM channel_request WHERE messageId = ?")
        .get(messageId),
    );
  }

  /** Moves with every created or changed request. */
  requestsSeq(): number {
    return (
      this.db
        .prepare("SELECT coalesce(max(rev), 0) AS rev FROM channel_request")
        .get() as { rev: number }
    ).rev;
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
    channelsAfter = 0,
    requestsAfter?: number,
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
    const changed = this.db
      .prepare("SELECT * FROM channel WHERE rev > ? ORDER BY rev LIMIT ?")
      .all(channelsAfter, CHANNEL_PAGE) as ChannelRow[];
    const result: HermesChannelSyncResult = {
      storeId: this.storeId,
      latestSeq: this.latestSeq(),
      channelsSeq: changed.at(-1)?.rev ?? channelsAfter,
      ...(changed.length ? { channels: changed.map(channelFromRow) } : {}),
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
    // Read last: a message on this page never comes before its request.
    if (requestsAfter !== undefined)
      Object.assign(result, this.requestPage(requestsAfter, bytes));
    return result;
  }

  private requestPage(after: number, bytes: number) {
    const requests: HermesChannelRequest[] = [];
    let requestsSeq = after;
    const rows = this.db
      .prepare(
        "SELECT * FROM channel_request WHERE rev > ? ORDER BY rev LIMIT ?",
      )
      .all(
        Math.max(after, this.requestsSeq() - REQUEST_HISTORY),
        REQUEST_PAGE,
      ) as RequestRow[];
    for (const row of rows) {
      const request = requestFromRow(row);
      bytes += Buffer.byteLength(JSON.stringify(request));
      if (requests.length && bytes > PAGE_BYTES) break;
      requests.push(request);
      requestsSeq = row.rev;
    }
    return {
      ...(requests.length ? { requests } : {}),
      requestsSeq,
      now: Date.now(),
    };
  }

  replies(after: number): (Omit<StoredMessage, "files" | "sender"> & {
    channelName?: string;
    channelPurpose?: string;
    files: (HermesChannelFile & { path: string })[];
  })[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM channel_message WHERE "from" = 'client' AND seq > ? ORDER BY seq LIMIT 50`,
      )
      .all(after) as MessageRow[];
    return rows.map((row) => {
      const { seq, id, from, channel, text, files, at } = messageFromRow(row);
      const topic =
        channel === HERMES_MAIN_CHANNEL_ID ? undefined : this.channel(channel);
      return {
        seq,
        id,
        from,
        channel,
        ...(topic
          ? { channelName: topic.name, channelPurpose: topic.purpose }
          : {}),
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

  /**
   * The agent message to ring for next: of the newest one in each channel, the
   * oldest after `rungSeq`. So every channel rings once, and in seq order.
   */
  nextToRing(rungSeq: number): StoredMessage | undefined {
    const row = this.db
      .prepare(
        `SELECT * FROM channel_message WHERE seq = (
           SELECT min(latest) FROM (
             SELECT max(seq) AS latest FROM channel_message
             WHERE "from" = 'agent' AND seq > ? GROUP BY channel))`,
      )
      .get(rungSeq) as MessageRow | undefined;
    return row && messageFromRow(row);
  }

  /** Moves with every created or changed channel. */
  channelsSeq(): number {
    return (
      this.db.prepare("SELECT max(rev) AS rev FROM channel").get() as {
        rev: number;
      }
    ).rev;
  }

  channelName(id: string): string {
    return this.channel(id)?.name ?? id;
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

  /** Where one attachment is stored; the path is for this process only. */
  attachment(
    messageId: string,
    index: number,
  ): { path: string; sizeBytes: number } {
    const row = this.row(messageId);
    const file = row && messageFromRow(row).files[index];
    if (!row?.fileDir || !file) throw new Error("Channel attachment not found");
    return {
      path: join(this.filesRoot, row.fileDir, String(index)),
      sizeBytes: file.sizeBytes,
    };
  }

  async readFile(
    messageId: string,
    index: number,
    offsetBytes: number,
    lengthBytes: number,
  ): Promise<HermesChannelFileRangeResult> {
    if (
      !Number.isSafeInteger(offsetBytes) ||
      offsetBytes < 0 ||
      !Number.isSafeInteger(lengthBytes) ||
      lengthBytes < 1
    ) {
      throw new Error("Invalid channel file range");
    }
    const file = this.attachment(messageId, index);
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
    const handle = await open(file.path, "r");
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
