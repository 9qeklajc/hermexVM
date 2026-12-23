import type { HermesChatClient } from "@contexcgi/client";
import type {
  HermesChannelAgent,
  HermesChannelMessage,
  HermesChannelSendInput,
} from "@contexcgi/protocol";

export const CHANNEL_WINDOW = 100;
const CHANNEL_TEXT_BYTES = 256 * 1024; // the bridge's limit

export type ChannelClient = Pick<
  HermesChatClient,
  "syncChannel" | "sendChannelMessage" | "readChannelFile"
>;
/** The signal aborts as soon as this client is replaced. */
export type ChannelConnection = { client: ChannelClient; signal: AbortSignal };

export type ChannelReply = HermesChannelSendInput & { at: number };
type Cursor = { storeId: string; seq: number };
export type ChannelSnapshot = {
  availability: "checking" | "available" | "unavailable";
  connection: ChannelConnection | null;
  /** From the latest sync; null when the bridge does not report it. */
  agent: HermesChannelAgent | null;
  cursor: Cursor | null;
  seen: Cursor | null;
  /** The most recent messages only; loadOlder() extends the window. */
  messages: HermesChannelMessage[];
  hasOlder: boolean;
  unread: number;
  replies: ChannelReply[];
  sending: ReadonlySet<string>;
  /** Why the last attempt to send a reply failed, by reply id. */
  errors: ReadonlyMap<string, string>;
};

export const EMPTY_CHANNEL: ChannelSnapshot = {
  availability: "checking",
  connection: null,
  agent: null,
  cursor: null,
  seen: null,
  messages: [],
  hasOlder: false,
  unread: 0,
  replies: [],
  sending: new Set(),
  errors: new Map(),
};

function request<T>(value: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    value.onsuccess = () => resolve(value.result);
    value.onerror = () => reject(value.error);
  });
}

const DATABASE_PREFIX = "hermex-agent-channel-";
const STORES = ["messages", "replies", "state"];

/** One database per bridge and client identity. */
export async function openChannelDatabase(namespace: string) {
  const operation = indexedDB.open(`${DATABASE_PREFIX}${namespace}`, 1);
  operation.onupgradeneeded = () => {
    const db = operation.result;
    db.createObjectStore("messages", { keyPath: "seq" }).createIndex("from", [
      "from",
      "seq",
    ]);
    db.createObjectStore("replies", { keyPath: "id" });
    db.createObjectStore("state");
  };
  const db = await request(operation);
  // Let deleteChannelDatabase() proceed; later writes through this handle fail.
  db.onversionchange = () => db.close();
  return db;
}

/** Delete one namespace, or every channel database when none is given. */
export async function deleteChannelDatabase(namespace?: string) {
  const names = namespace
    ? [`${DATABASE_PREFIX}${namespace}`]
    : (await indexedDB.databases()).flatMap(({ name }) =>
        name?.startsWith(DATABASE_PREFIX) ? [name] : [],
      );
  await Promise.all(
    names.map((name) => request(indexedDB.deleteDatabase(name))),
  );
}

function write(
  db: IDBDatabase,
  update: (transaction: IDBTransaction) => void,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(STORES, "readwrite", {
      durability: "strict",
    });
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error);
    try {
      update(transaction);
    } catch (error) {
      transaction.abort();
      reject(error);
    }
  });
}

function latestMessages(
  db: IDBDatabase,
  before?: number,
): Promise<{ messages: HermesChannelMessage[]; hasOlder: boolean }> {
  return new Promise((resolve, reject) => {
    const messages: HermesChannelMessage[] = [];
    const cursors = db
      .transaction("messages")
      .objectStore("messages")
      .openCursor(
        before === undefined ? null : IDBKeyRange.upperBound(before, true),
        "prev",
      );
    cursors.onerror = () => reject(cursors.error);
    cursors.onsuccess = () => {
      const cursor = cursors.result;
      if (!cursor || messages.length === CHANNEL_WINDOW) {
        resolve({ messages: messages.reverse(), hasOlder: Boolean(cursor) });
        return;
      }
      messages.push(cursor.value as HermesChannelMessage);
      cursor.continue();
    };
  });
}

/** Settle with `work`, or reject at once when its client is replaced. */
export function untilReplaced<T>(
  work: Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(new Error("The bridge connection was replaced"));
    if (signal.aborted) abort();
    signal.addEventListener("abort", abort, { once: true });
    work
      .then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", abort));
  });
}

function missingTool(error: unknown): boolean {
  return (
    error instanceof Error &&
    /unknown tool|method not found|tool (hermes\.channel\.sync )?not found/i.test(
      error.message,
    )
  );
}

/** A channel has one sync runner and one durable outbox per namespace. */
export class ChannelSync {
  private state = EMPTY_CHANNEL;
  private listeners = new Set<() => void>();
  private replaced = new AbortController();
  private unsupportedClient: ChannelClient | null = null;
  private window = CHANNEL_WINDOW;
  private requested = false;
  private running: Promise<void> | null = null;
  private loaded: Promise<void>;

  constructor(private readonly database: Promise<IDBDatabase>) {
    this.loaded = this.load();
    void this.loaded.catch(() => {});
  }

  snapshot = () => this.state;

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  private publish(change: Partial<ChannelSnapshot>) {
    this.state = { ...this.state, ...change };
    for (const listener of this.listeners) listener();
  }

  private async load() {
    const db = await this.database;
    const stored = db.transaction(["state", "replies"]);
    const [cursor, seen, replies, recent] = await Promise.all([
      request<Cursor | undefined>(stored.objectStore("state").get("cursor")),
      request<Cursor | undefined>(stored.objectStore("state").get("seen")),
      request<ChannelReply[]>(stored.objectStore("replies").getAll()),
      latestMessages(db),
    ]);
    this.publish({
      cursor: cursor ?? null,
      seen: seen ?? null,
      ...recent,
      replies: replies.sort((a, b) => a.at - b.at),
    });
    await this.countUnread(db);
  }

  private async countUnread(db: IDBDatabase) {
    let seen: Cursor | null;
    let unread: number;
    do {
      seen = this.state.seen;
      unread = await request(
        db
          .transaction("messages")
          .objectStore("messages")
          .index("from")
          .count(
            IDBKeyRange.bound(["agent", seen?.seq ?? 0], ["agent", []], true),
          ),
      );
    } while (seen !== this.state.seen);
    this.publish({ unread });
  }

  async loadOlder() {
    const first = this.state.messages[0];
    if (!first || !this.state.hasOlder) return;
    const older = await latestMessages(await this.database, first.seq);
    // A sync or a second tap moved the window while this page was read.
    if (this.state.messages[0] !== first) return;
    this.window += older.messages.length;
    this.publish({
      messages: [...older.messages, ...this.state.messages],
      hasOlder: older.hasOlder,
    });
  }

  setClient(client: ChannelClient | null) {
    if (client === (this.state.connection?.client ?? null)) return;
    this.replaced.abort();
    this.replaced = new AbortController();
    this.publish({
      connection: client && { client, signal: this.replaced.signal },
      ...(client &&
      this.state.availability === "unavailable" &&
      client !== this.unsupportedClient
        ? { availability: "checking" }
        : {}),
    });
    void this.trigger();
  }

  trigger = (): Promise<void> => {
    const client = this.state.connection?.client;
    if (!client || client === this.unsupportedClient) {
      return this.running ?? Promise.resolve();
    }
    this.requested = true;
    return (this.running ??= this.drain());
  };

  private async drain() {
    try {
      await this.loaded;
      while (this.requested && this.state.connection) {
        this.requested = false;
        const connection = this.state.connection;
        if (connection.client === this.unsupportedClient) break;
        try {
          await this.sync(connection);
        } catch (error) {
          if (!connection.signal.aborted && missingTool(error)) {
            this.unsupportedClient = connection.client;
            this.publish({ availability: "unavailable" });
          }
          // Transient failures are retried by the next ordinary sync trigger.
        }
      }
    } catch {
      // A local storage failure must not advance the remote cursor.
    } finally {
      this.running = null;
    }
  }

  private async sync({ client, signal }: ChannelConnection) {
    const db = await this.database;
    while (!signal.aborted) {
      const previous = this.state.cursor;
      const after = previous?.seq ?? 0;
      const page = await untilReplaced(client.syncChannel(after), signal);
      if (
        !page.storeId ||
        !Number.isSafeInteger(page.latestSeq) ||
        page.latestSeq < 0
      ) {
        throw new Error("Invalid channel cursor");
      }
      if (previous && previous.storeId !== page.storeId) {
        const cursor = { storeId: page.storeId, seq: 0 };
        await write(db, (transaction) => {
          transaction.objectStore("messages").clear();
          transaction.objectStore("state").delete("seen");
          transaction.objectStore("state").put(cursor, "cursor");
        });
        this.window = CHANNEL_WINDOW;
        this.publish({
          cursor,
          seen: null,
          messages: [],
          hasOlder: false,
          unread: 0,
        });
        continue;
      }
      let seq = after;
      for (const message of page.messages) {
        if (
          !Number.isSafeInteger(message.seq) ||
          message.seq <= seq ||
          message.seq > page.latestSeq
        ) {
          throw new Error("Invalid channel page");
        }
        seq = message.seq;
      }
      if (seq > page.latestSeq || (seq === after && seq < page.latestSeq)) {
        throw new Error("Channel page did not advance");
      }
      const cursor = { storeId: page.storeId, seq };
      const delivered = new Set(
        page.messages
          .filter((message) => message.from === "client")
          .map((message) => message.id),
      );
      if (!previous || seq > after) {
        // One transaction: a committed cursor can never get ahead of its messages.
        await write(db, (transaction) => {
          const messages = transaction.objectStore("messages");
          for (const message of page.messages) messages.put(message);
          for (const id of delivered)
            transaction.objectStore("replies").delete(id);
          transaction.objectStore("state").put(cursor, "cursor");
        });
      }
      const messages = page.messages.length
        ? [...this.state.messages, ...page.messages]
        : this.state.messages;
      this.publish({
        availability: "available",
        agent: page.agent ?? null,
        cursor,
        messages:
          messages.length > this.window
            ? messages.slice(-this.window)
            : messages,
        hasOlder: this.state.hasOlder || messages.length > this.window,
        replies: this.state.replies.filter((reply) => !delivered.has(reply.id)),
      });
      if (page.messages.length) await this.countUnread(db);
      if (seq >= page.latestSeq) return;
    }
  }

  async markSeen() {
    const cursor = this.state.cursor;
    if (
      !cursor ||
      (this.state.seen?.storeId === cursor.storeId &&
        this.state.seen.seq >= cursor.seq)
    )
      return;
    const db = await this.database;
    if (cursor.storeId !== this.state.cursor?.storeId) return;
    await write(db, (transaction) =>
      transaction.objectStore("state").put(cursor, "seen"),
    );
    if (
      this.state.cursor?.storeId === cursor.storeId &&
      (this.state.seen?.seq ?? -1) < cursor.seq
    ) {
      this.publish({ seen: cursor });
      await this.countUnread(db);
    }
  }

  async enqueue(text: string, fileIds: string[]) {
    if (new TextEncoder().encode(text).length > CHANNEL_TEXT_BYTES) {
      throw new RangeError("This reply is over the 256 KB limit. Shorten it.");
    }
    await this.save([{ text, fileIds }]);
  }

  /** Save all at once; each is sent only after the previous one arrived. */
  async enqueueInOrder(texts: string[]) {
    await this.save(texts.map((text) => ({ text, fileIds: [] })));
  }

  private async save(items: Pick<ChannelReply, "text" | "fileIds">[]) {
    await this.loaded;
    const now = Date.now();
    const replies = items.map((item, index): ChannelReply => ({
      ...item,
      id: crypto.randomUUID(),
      at: now + index, // the outbox is ordered by time after a restart
    }));
    await write(await this.database, (transaction) => {
      for (const reply of replies)
        transaction.objectStore("replies").put(reply);
    });
    this.publish({ replies: [...this.state.replies, ...replies] });
    void (async () => {
      for (const { id } of replies) if (!(await this.retry(id))) return;
    })();
  }

  /** Whether the bridge has stored the reply. */
  async retry(id: string): Promise<boolean> {
    const connection = this.state.connection;
    const reply = this.state.replies.find((item) => item.id === id);
    if (!connection || !reply || this.state.sending.has(id)) return false;
    const { text, fileIds } = reply;
    this.publish({ sending: new Set([...this.state.sending, id]) });
    let error: string | null = null;
    try {
      await untilReplaced(
        connection.client.sendChannelMessage({ id, text, fileIds }),
        connection.signal,
      );
      // Keep the durable reply until sync commits the corresponding message.
      await this.trigger();
    } catch (cause) {
      // A restart or failed send leaves the same id available to retry.
      error = cause instanceof Error ? cause.message : String(cause);
    } finally {
      const errors = new Map(this.state.errors);
      if (error) errors.set(id, error);
      else errors.delete(id);
      this.publish({
        errors,
        sending: new Set([...this.state.sending].filter((item) => item !== id)),
      });
    }
    return error === null;
  }

  async discard(id: string) {
    if (this.state.sending.has(id)) return;
    await write(await this.database, (transaction) =>
      transaction.objectStore("replies").delete(id),
    );
    this.publish({
      replies: this.state.replies.filter((reply) => reply.id !== id),
    });
  }
}
