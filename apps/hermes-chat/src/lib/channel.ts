import type { HermesChatClient } from "@contexcgi/client";
import type {
  HermesChannelMessage,
  HermesChannelSendInput,
} from "@contexcgi/protocol";

export type ChannelClient = Pick<
  HermesChatClient,
  "syncChannel" | "sendChannelMessage"
>;

export type ChannelReply = HermesChannelSendInput & { at: number };
type Cursor = { storeId: string; seq: number };
export type ChannelSnapshot = {
  availability: "checking" | "available" | "unavailable";
  cursor: Cursor | null;
  seen: Cursor | null;
  messages: HermesChannelMessage[];
  replies: ChannelReply[];
  sending: ReadonlySet<string>;
};

export const EMPTY_CHANNEL: ChannelSnapshot = {
  availability: "checking",
  cursor: null,
  seen: null,
  messages: [],
  replies: [],
  sending: new Set(),
};

const STORE = "channel";
const messageKeys = (bridge: string) =>
  IDBKeyRange.bound(["message", bridge], ["message", bridge, []]);
const replyKeys = (bridge: string) =>
  IDBKeyRange.bound(["reply", bridge], ["reply", bridge, []]);

function request<T>(value: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    value.onsuccess = () => resolve(value.result);
    value.onerror = () => reject(value.error);
  });
}

export function openChannelDatabase(name = "hermex-agent-channel-v1") {
  const operation = indexedDB.open(name, 1);
  operation.onupgradeneeded = () => operation.result.createObjectStore(STORE);
  return request(operation);
}

function write(
  db: IDBDatabase,
  update: (store: IDBObjectStore) => void,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(STORE, "readwrite", {
      durability: "strict",
    });
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error);
    try {
      update(transaction.objectStore(STORE));
    } catch (error) {
      transaction.abort();
      reject(error);
    }
  });
}

function missingTool(error: unknown): boolean {
  return (
    error instanceof Error &&
    /unknown tool|method not found|tool not found/i.test(error.message)
  );
}

/** A channel has one sync runner and one durable outbox per bridge. */
export class ChannelSync {
  private state = EMPTY_CHANNEL;
  private listeners = new Set<() => void>();
  private client: ChannelClient | null = null;
  private unsupportedClient: ChannelClient | null = null;
  private requested = false;
  private running: Promise<void> | null = null;
  private loaded: Promise<void>;

  constructor(
    private readonly bridge: string,
    private readonly database: Promise<IDBDatabase>,
  ) {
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
    const store = db.transaction(STORE).objectStore(STORE);
    const [cursor, messages, replies] = await Promise.all([
      request<Cursor | undefined>(store.get(["cursor", this.bridge])),
      request<HermesChannelMessage[]>(store.getAll(messageKeys(this.bridge))),
      request<ChannelReply[]>(store.getAll(replyKeys(this.bridge))),
    ]);
    const seen = cursor
      ? await request<Cursor | undefined>(
          db
            .transaction(STORE)
            .objectStore(STORE)
            .get(["seen", this.bridge, cursor.storeId]),
        )
      : null;
    this.publish({
      cursor: cursor ?? null,
      seen: seen ?? null,
      messages,
      replies: replies.sort((a, b) => a.at - b.at),
    });
  }

  setClient(client: ChannelClient | null) {
    if (client === this.client) return;
    this.client = client;
    if (
      client &&
      this.state.availability === "unavailable" &&
      client !== this.unsupportedClient
    ) {
      this.publish({ availability: "checking" });
    }
    void this.trigger();
  }

  trigger = (): Promise<void> => {
    if (!this.client || this.client === this.unsupportedClient) {
      return this.running ?? Promise.resolve();
    }
    this.requested = true;
    return (this.running ??= this.drain());
  };

  private async drain() {
    try {
      await this.loaded;
      while (this.requested && this.client) {
        this.requested = false;
        const client = this.client;
        if (client === this.unsupportedClient) break;
        try {
          await this.sync(client);
        } catch (error) {
          if (client === this.client && missingTool(error)) {
            this.unsupportedClient = client;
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

  private async sync(client: ChannelClient) {
    const db = await this.database;
    while (this.client === client) {
      const previous = this.state.cursor;
      const after = previous?.seq ?? 0;
      const page = await client.syncChannel(after);
      if (this.client !== client) return;
      if (
        !page.storeId ||
        !Number.isSafeInteger(page.latestSeq) ||
        page.latestSeq < 0
      ) {
        throw new Error("Invalid channel cursor");
      }
      const reset = previous?.storeId !== page.storeId;
      if (reset && after > 0) {
        const cursor = { storeId: page.storeId, seq: 0 };
        await write(db, (store) => {
          store.delete(messageKeys(this.bridge));
          store.put(cursor, ["cursor", this.bridge]);
        });
        this.publish({ cursor, seen: null, messages: [] });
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
      if (reset || seq > after) {
        // One transaction: a committed cursor can never get ahead of its messages.
        await write(db, (store) => {
          if (reset) store.delete(messageKeys(this.bridge));
          for (const message of page.messages) {
            store.put(message, ["message", this.bridge, message.seq]);
          }
          for (const id of delivered) store.delete(["reply", this.bridge, id]);
          store.put(cursor, ["cursor", this.bridge]);
        });
      }
      this.publish({
        availability: "available",
        cursor,
        ...(reset ? { seen: null } : {}),
        messages: reset
          ? page.messages
          : page.messages.length
            ? [...this.state.messages, ...page.messages]
            : this.state.messages,
        replies: this.state.replies.filter((reply) => !delivered.has(reply.id)),
      });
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
    if (
      cursor !== this.state.cursor &&
      cursor.storeId !== this.state.cursor?.storeId
    )
      return;
    await write(db, (store) =>
      store.put(cursor, ["seen", this.bridge, cursor.storeId]),
    );
    if (
      this.state.cursor?.storeId === cursor.storeId &&
      (this.state.seen?.seq ?? -1) < cursor.seq
    ) {
      this.publish({ seen: cursor });
    }
  }

  async enqueue(text: string, fileIds: string[]) {
    await this.loaded;
    const reply: ChannelReply = {
      id: crypto.randomUUID(),
      text,
      fileIds,
      at: Date.now(),
    };
    await write(await this.database, (store) =>
      store.put(reply, ["reply", this.bridge, reply.id]),
    );
    this.publish({ replies: [...this.state.replies, reply] });
    void this.retry(reply.id);
  }

  async retry(id: string) {
    const client = this.client;
    const reply = this.state.replies.find((item) => item.id === id);
    if (!client || !reply || this.state.sending.has(id)) return;
    const { text, fileIds } = reply;
    this.publish({ sending: new Set([...this.state.sending, id]) });
    try {
      await client.sendChannelMessage({ id, text, fileIds });
      // Keep the durable reply until sync commits the corresponding message.
      await this.trigger();
    } catch {
      // A restart or failed send leaves the same id available to retry.
    } finally {
      this.publish({
        sending: new Set([...this.state.sending].filter((item) => item !== id)),
      });
    }
  }
}

export function unreadChannelMessages(state: ChannelSnapshot) {
  const seq =
    state.seen?.storeId === state.cursor?.storeId ? (state.seen?.seq ?? 0) : 0;
  return state.messages.filter(
    (message) => message.from === "agent" && message.seq > seq,
  ).length;
}
