import type { HermesChatClient } from "@contexcgi/client";
import {
  HERMES_MAIN_CHANNEL_ID,
  hermesChannelId,
  type HermesChannel,
  type HermesChannelAgent,
  type HermesChannelAnswer,
  type HermesChannelMessage,
  type HermesChannelRequest,
  type HermesChannelSaveInput,
  type HermesChannelSendInput,
} from "@contexcgi/protocol";
import { isBareAnswer, openRequests } from "./channel-request";

export const CHANNEL_WINDOW = 100;
const CHANNEL_TEXT_BYTES = 256 * 1024; // the bridge's limit

export type ChannelClient = Pick<
  HermesChatClient,
  | "syncChannel"
  | "sendChannelMessage"
  | "readChannelFile"
  | "readFile"
  | "directRoute"
  | "saveChannel"
  | "answerChannelRequest"
>;
/** The signal aborts as soon as this client is replaced. */
export type ChannelConnection = { client: ChannelClient; signal: AbortSignal };

export type ChannelReply = HermesChannelSendInput & { at: number };
type Cursor = { storeId: string; seq: number };
/** Read up to `seq` in every channel, and further in the listed ones. */
export type ChannelSeen = Cursor & { channels?: Record<string, number> };
export type ChannelSummary = { last?: HermesChannelMessage; unread: number };
/** What the bridge reported last; `seq` is the cursor for changes. */
type KnownChannels = { seq: number; list: HermesChannel[] };

export const MAIN_CHANNEL: HermesChannel = {
  id: HERMES_MAIN_CHANNEL_ID,
  name: "Main",
  purpose: "",
  createdAt: 0,
  createdBy: "user",
};
const ONLY_MAIN = [MAIN_CHANNEL];
/** As many as a bridge sends to a new app; the messages of older ones show their text. */
const REQUEST_HISTORY = 100;
type KnownRequests = { seq: number; list: HermesChannelRequest[] };
const NO_REQUESTS: KnownRequests = { seq: 0, list: [] };
export type ChannelSnapshot = {
  availability: "checking" | "available" | "unavailable";
  connection: ChannelConnection | null;
  /** Whether the bridge has more than the main channel. */
  multiple: boolean;
  /** Archived ones included; always has the main channel. */
  channels: HermesChannel[];
  summaries: ReadonlyMap<string, ChannelSummary>;
  /** By channel, from the latest sync; an unknown state is missing. */
  agents: Readonly<Record<string, HermesChannelAgent>>;
  /** What Hermes asks and asked; `expiresAt` is by this device's clock. */
  requests: HermesChannelRequest[];
  cursor: Cursor | null;
  /** Whether this device has had all there was since the app started. */
  complete: boolean;
  seen: ChannelSeen | null;
  /** The channel `messages` and `hasOlder` belong to; see view(). */
  viewed: string;
  /** The most recent messages only; loadOlder() extends the window. */
  messages: HermesChannelMessage[];
  hasOlder: boolean;
  /** In all channels that are not archived. */
  unread: number;
  /** The outbox of every channel. */
  replies: ChannelReply[];
  sending: ReadonlySet<string>;
  /** Why the last attempt to send a reply failed, by reply id. */
  errors: ReadonlyMap<string, string>;
};

export const EMPTY_CHANNEL: ChannelSnapshot = {
  availability: "checking",
  connection: null,
  multiple: false,
  channels: ONLY_MAIN,
  summaries: new Map(),
  agents: {},
  requests: [],
  cursor: null,
  complete: false,
  seen: null,
  viewed: HERMES_MAIN_CHANNEL_ID,
  messages: [],
  hasOlder: false,
  unread: 0,
  replies: [],
  sending: new Set(),
  errors: new Map(),
};

const channelOf = ({ channel }: { channel?: string }) =>
  channel ?? HERMES_MAIN_CHANNEL_ID;

export function seenSeq(seen: ChannelSeen | null, channel: string): number {
  return Math.max(seen?.seq ?? 0, seen?.channels?.[channel] ?? 0);
}

/** The state as one channel's screen needs it. */
export function channelView(state: ChannelSnapshot, id: string) {
  const viewed = state.viewed === id;
  return {
    channel: state.channels.find((channel) => channel.id === id),
    agent: state.agents[id] ?? null,
    /** False while the window of another channel is being replaced. */
    loaded:
      viewed && (state.messages.length > 0 || !state.summaries.get(id)?.last),
    messages: viewed ? state.messages : [],
    hasOlder: viewed && state.hasOlder,
    replies: state.replies.filter((reply) => channelOf(reply) === id),
  };
}

/** Main first, then the channel with the latest activity. */
export function channelList(state: ChannelSnapshot) {
  const activity = (channel: HermesChannel) =>
    Math.max(channel.createdAt, state.summaries.get(channel.id)?.last?.at ?? 0);
  const sorted = [...state.channels].sort(
    (a, b) =>
      Number(b.id === HERMES_MAIN_CHANNEL_ID) -
        Number(a.id === HERMES_MAIN_CHANNEL_ID) || activity(b) - activity(a),
  );
  return {
    active: sorted.filter((channel) => !channel.archivedAt),
    archived: sorted.filter((channel) => channel.archivedAt),
  };
}

/** An id for a new channel that no known channel uses, archived or not. */
export function newChannelId(name: string, channels: HermesChannel[]): string {
  const taken = new Set(channels.map(({ id }) => id));
  const base = hermesChannelId(name) || "channel";
  let id = base;
  for (let count = 2; taken.has(id); count++) {
    const suffix = `-${count}`;
    id = base.slice(0, 32 - suffix.length) + suffix;
  }
  return id;
}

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
  const operation = indexedDB.open(`${DATABASE_PREFIX}${namespace}`, 2);
  operation.onupgradeneeded = ({ oldVersion }) => {
    const db = operation.result;
    let messages: IDBObjectStore;
    if (oldVersion === 0) {
      messages = db.createObjectStore("messages", { keyPath: "seq" });
      db.createObjectStore("replies", { keyPath: "id" });
      db.createObjectStore("state");
    } else {
      // Version 1 did not index messages by channel, and mostly had just one.
      messages = operation.transaction!.objectStore("messages");
      messages.deleteIndex("from");
      const cursors = messages.openCursor();
      cursors.onsuccess = () => {
        const cursor = cursors.result;
        if (!cursor) return;
        const message = cursor.value as HermesChannelMessage;
        if (!message.channel)
          cursor.update({ ...message, channel: HERMES_MAIN_CHANNEL_ID });
        cursor.continue();
      };
    }
    messages.createIndex("channel", ["channel", "seq"]);
    messages.createIndex("sender", ["channel", "from", "seq"]);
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
  channel: string,
  before?: number,
  limit = CHANNEL_WINDOW,
): Promise<{ messages: HermesChannelMessage[]; hasOlder: boolean }> {
  return new Promise((resolve, reject) => {
    const messages: HermesChannelMessage[] = [];
    const cursors = db
      .transaction("messages")
      .objectStore("messages")
      .index("channel")
      .openCursor(
        IDBKeyRange.bound(
          [channel],
          [channel, before ?? Infinity],
          false,
          true,
        ),
        "prev",
      );
    cursors.onerror = () => reject(cursors.error);
    cursors.onsuccess = () => {
      const cursor = cursors.result;
      if (!cursor || messages.length === limit) {
        resolve({ messages: messages.reverse(), hasOlder: Boolean(cursor) });
        return;
      }
      messages.push(cursor.value as HermesChannelMessage);
      cursor.continue();
    };
  });
}

/** Settle with `work`, or reject at once when its client is replaced. */
export const REPLACED = "The bridge connection was replaced";
export function untilReplaced<T>(
  work: Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(new Error(REPLACED));
    if (signal.aborted) abort();
    signal.addEventListener("abort", abort, { once: true });
    work
      .then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", abort));
  });
}

/** Changed ones move to the end, so the oldest settled ones drop out first. */
function mergeRequests(
  { list }: KnownRequests,
  changed: HermesChannelRequest[],
  { requestsSeq = 0, now }: { requestsSeq?: number; now?: number },
): KnownRequests {
  const skew = now === undefined ? 0 : Date.now() - now;
  return {
    seq: requestsSeq,
    list: [
      ...list.filter(({ id }) => !changed.some((item) => item.id === id)),
      ...changed.map((item) =>
        item.expiresAt === undefined
          ? item
          : { ...item, expiresAt: item.expiresAt + skew },
      ),
    ].slice(-REQUEST_HISTORY),
  };
}

function missingTool(error: unknown): boolean {
  return (
    error instanceof Error &&
    /unknown tool|method not found|tool (hermes\.channel\.sync )?not found/i.test(
      error.message,
    )
  );
}

/** One sync runner, cursor and durable outbox for all channels of a namespace. */
export class ChannelSync {
  private state = EMPTY_CHANNEL;
  private listeners = new Set<() => void>();
  private replaced = new AbortController();
  private unsupportedClient: ChannelClient | null = null;
  private window = CHANNEL_WINDOW;
  private pinned?: string;

  /** Do not evict the row under a reader when new pages arrive. */
  pin(channel: string) {
    this.pinned = channel;
    return () => {
      if (this.pinned !== channel) return;
      this.pinned = undefined;
      this.window = CHANNEL_WINDOW;
      if (this.state.messages.length > this.window)
        this.publish({
          messages: this.state.messages.slice(-this.window),
          hasOlder: true,
        });
    };
  }
  private known: KnownChannels = { seq: 0, list: ONLY_MAIN };
  private knownRequests = NO_REQUESTS;
  private summarizing = 0;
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
    const [cursor, seen, known, requests, replies] = await Promise.all([
      request<Cursor | undefined>(stored.objectStore("state").get("cursor")),
      request<ChannelSeen | undefined>(stored.objectStore("state").get("seen")),
      request<KnownChannels | undefined>(
        stored.objectStore("state").get("channels"),
      ),
      request<KnownRequests | undefined>(
        stored.objectStore("state").get("requests"),
      ),
      request<ChannelReply[]>(stored.objectStore("replies").getAll()),
    ]);
    if (known) this.known = known;
    if (requests) this.knownRequests = requests;
    this.publish({
      requests: this.knownRequests.list,
      cursor: cursor ?? null,
      seen: seen ?? null,
      multiple: Boolean(known),
      channels: this.known.list,
      replies: replies.sort((a, b) => a.at - b.at),
    });
    await this.readWindow(db);
    await this.summarize(db);
  }

  private async readWindow(db: IDBDatabase) {
    const { viewed } = this.state;
    const recent = await latestMessages(db, viewed);
    if (viewed !== this.state.viewed) return;
    // A sync may have added newer messages while this window was read.
    const last = recent.messages.at(-1)?.seq ?? 0;
    const newer = this.state.messages.filter(({ seq }) => seq > last);
    this.publish({
      messages: [...recent.messages, ...newer],
      hasOlder: recent.hasOlder,
    });
  }

  /** Point `messages` at this channel. */
  async view(channel: string) {
    if (channel === this.state.viewed) return;
    this.window = CHANNEL_WINDOW;
    this.publish({ viewed: channel, messages: [], hasOlder: false });
    await this.loaded;
    await this.readWindow(await this.database);
  }

  /** Call after every change of the messages, the channels or `seen`. */
  private async summarize(db: IDBDatabase) {
    const run = ++this.summarizing;
    const { channels, seen } = this.state;
    const index = db
      .transaction("messages")
      .objectStore("messages")
      .index("sender");
    const summaries = new Map(
      await Promise.all(
        channels.map(async ({ id }): Promise<[string, ChannelSummary]> => {
          const [{ messages }, unread] = await Promise.all([
            latestMessages(db, id, undefined, 1),
            request(
              index.count(
                IDBKeyRange.bound(
                  [id, "agent", seenSeq(seen, id)],
                  [id, "agent", []],
                  true,
                ),
              ),
            ),
          ]);
          return [id, { last: messages[0], unread }];
        }),
      ),
    );
    if (run !== this.summarizing) return; // A later change is being counted.
    let unread = 0;
    for (const { id, archivedAt } of channels)
      if (!archivedAt) unread += summaries.get(id)?.unread ?? 0;
    this.publish({ summaries, unread });
  }

  /** One more page, or everything back to the message `to`. */
  async loadOlder(to?: number) {
    const { viewed, hasOlder } = this.state;
    const first = this.state.messages[0];
    if (!first || !hasOlder) return;
    const db = await this.database;
    const missing =
      to === undefined
        ? 0
        : await request(
            db
              .transaction("messages")
              .objectStore("messages")
              .index("channel")
              .count(
                IDBKeyRange.bound(
                  [viewed, to],
                  [viewed, first.seq],
                  false,
                  true,
                ),
              ),
          );
    const older = await latestMessages(
      db,
      viewed,
      first.seq,
      Math.max(CHANNEL_WINDOW, missing),
    );
    // A sync or a second tap moved the window while this page was read.
    if (this.state.messages[0] !== first) return;
    this.window += older.messages.length;
    this.publish({
      messages: [...older.messages, ...this.state.messages],
      hasOlder: older.hasOlder,
    });
  }

  /** Messages with a file or a web image, of every channel and in order. */
  async messagesWithFiles(
    after: number,
    upTo: number,
  ): Promise<HermesChannelMessage[]> {
    await this.loaded;
    const db = await this.database;
    const found: HermesChannelMessage[] = [];
    for (let seq = after; seq < upTo;) {
      const page = await request<HermesChannelMessage[]>(
        db
          .transaction("messages")
          .objectStore("messages")
          .getAll(IDBKeyRange.bound(seq, upTo, true), 500),
      );
      const last = page.at(-1);
      if (!last) break;
      seq = last.seq;
      found.push(
        ...page.filter(
          ({ files, text }) => files.length || text.includes("](http"),
        ),
      );
    }
    return found;
  }

  setClient(client: ChannelClient | null) {
    if (client === (this.state.connection?.client ?? null)) return;
    this.replaced.abort();
    this.replaced = new AbortController();
    this.publish({
      connection: client && { client, signal: this.replaced.signal },
      complete: false,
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
      const channelsAfter = this.known.seq;
      const page = await untilReplaced(
        client.syncChannel(
          after,
          channelsAfter,
          undefined,
          this.knownRequests.seq,
        ),
        signal,
      );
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
          transaction.objectStore("state").delete("channels");
          transaction.objectStore("state").delete("requests");
          transaction.objectStore("state").put(cursor, "cursor");
        });
        this.window = CHANNEL_WINDOW;
        this.known = { seq: 0, list: ONLY_MAIN };
        this.knownRequests = NO_REQUESTS;
        this.publish({
          requests: [],
          cursor,
          complete: false,
          seen: null,
          channels: ONLY_MAIN,
          summaries: new Map(),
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
      const changed = page.channels ?? [];
      if (changed.length && !((page.channelsSeq ?? 0) > channelsAfter)) {
        throw new Error("Channel list did not advance");
      }
      const known: KnownChannels = changed.length
        ? {
            seq: page.channelsSeq!,
            list: [
              ...this.known.list.filter(
                ({ id }) => !changed.some((channel) => channel.id === id),
              ),
              ...changed,
            ],
          }
        : this.known;
      const asked = page.requests ?? [];
      if (asked.length && !((page.requestsSeq ?? 0) > this.knownRequests.seq)) {
        throw new Error("Channel requests did not advance");
      }
      const requests = asked.length
        ? mergeRequests(this.knownRequests, asked, page)
        : this.knownRequests;
      const cursor = { storeId: page.storeId, seq };
      // Older bridges only have the main channel and do not name it.
      const received = page.messages.map((message) => ({
        ...message,
        channel: channelOf(message),
      }));
      const delivered = new Set(
        received
          .filter((message) => message.from === "client")
          .map((message) => message.id),
      );
      if (!previous || seq > after || changed.length || asked.length) {
        // One transaction: a committed cursor can never get ahead of its messages.
        await write(db, (transaction) => {
          const messages = transaction.objectStore("messages");
          for (const message of received) messages.put(message);
          for (const id of delivered)
            transaction.objectStore("replies").delete(id);
          transaction.objectStore("state").put(cursor, "cursor");
          if (changed.length)
            transaction.objectStore("state").put(known, "channels");
          if (asked.length)
            transaction.objectStore("state").put(requests, "requests");
        });
      }
      this.known = known;
      this.knownRequests = requests;
      const multiple = page.channelsSeq !== undefined;
      const shown = received.filter(
        ({ channel }) => channel === this.state.viewed,
      );
      const messages = shown.length
        ? [...this.state.messages, ...shown]
        : this.state.messages;
      // Keep a paged-in window across reconnects too, but do not retain
      // an entire initial sync when there is no previous visit.
      if (
        this.pinned === this.state.viewed &&
        (this.state.complete || this.state.seen || this.window > CHANNEL_WINDOW)
      )
        this.window = Math.max(this.window, messages.length);
      this.publish({
        availability: "available",
        multiple,
        channels: multiple ? known.list : ONLY_MAIN,
        agents:
          page.agents ??
          (page.agent ? { [HERMES_MAIN_CHANNEL_ID]: page.agent } : {}),
        requests: requests.list,
        cursor,
        messages:
          messages.length > this.window
            ? messages.slice(-this.window)
            : messages,
        hasOlder: this.state.hasOlder || messages.length > this.window,
        replies: this.state.replies.filter((reply) => !delivered.has(reply.id)),
      });
      if (received.length || changed.length) await this.summarize(db);
      if (seq >= page.latestSeq && !changed.length && !asked.length) {
        if (!this.state.complete) this.publish({ complete: true });
        return;
      }
    }
  }

  /** A painted frame may belong to a channel/store that has since changed. */
  async markSeen(
    through?: number,
    channel = this.state.viewed,
    store = this.state.cursor?.storeId,
  ) {
    const { cursor, viewed, messages } = this.state;
    if (channel !== viewed || store !== cursor?.storeId) return;
    const latest = through ?? messages.at(-1)?.seq ?? 0;
    if (!messages.some((message) => message.seq === latest)) return;
    if (!cursor || seenSeq(this.state.seen, viewed) >= latest) return;
    const db = await this.database;
    if (cursor.storeId !== this.state.cursor?.storeId) return;
    let seen: ChannelSeen = { storeId: cursor.storeId, seq: 0 };
    // Read and written in one transaction: another channel may be marked too.
    await write(db, (transaction) => {
      const state = transaction.objectStore("state");
      const stored = state.get("seen") as IDBRequest<ChannelSeen | undefined>;
      stored.onsuccess = () => {
        if (stored.result?.storeId === cursor.storeId) seen = stored.result;
        const channels = {
          ...seen.channels,
          [viewed]: Math.max(latest, seenSeq(seen, viewed)),
        };
        seen = { ...seen, channels };
        state.put(seen, "seen");
      };
    });
    if (this.state.cursor?.storeId !== cursor.storeId) return;
    this.publish({ seen });
    await this.summarize(db);
  }

  /** Create or change a channel; settles when it shows in `channels`. */
  async saveChannel(input: HermesChannelSaveInput): Promise<void> {
    const { connection } = this.state;
    if (!connection) throw new Error("Connect to the bridge first.");
    await untilReplaced(
      connection.client.saveChannel(input),
      connection.signal,
    );
    await this.trigger();
  }

  /**
   * Answer one request by its id. It is sent now or not at all: never stored,
   * never repeated. False if the request was no longer open.
   */
  async answer(id: string, answer: HermesChannelAnswer): Promise<boolean> {
    const { connection } = this.state;
    if (!connection) throw new Error("Connect to the bridge first.");
    try {
      const { accepted } = await untilReplaced(
        connection.client.answerChannelRequest({ ...answer, id }),
        connection.signal,
      );
      return accepted;
    } finally {
      // Also after a failure: only the bridge knows whether it arrived.
      void this.trigger();
    }
  }

  /** Returns the id, which the message keeps once it is delivered. */
  async enqueue(channel: string, text: string, fileIds: string[]) {
    if (new TextEncoder().encode(text).length > CHANNEL_TEXT_BYTES) {
      throw new RangeError("This reply is over the 256 KB limit. Shorten it.");
    }
    const [id] = await this.save([{ channel, text, fileIds }]);
    return id!;
  }

  /** Save all at once; each is sent only after the previous one arrived. */
  async enqueueInOrder(channel: string, texts: string[]) {
    await this.save(texts.map((text) => ({ channel, text, fileIds: [] })));
  }

  private async save(items: Omit<ChannelReply, "id" | "at">[]) {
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
    return replies.map(({ id }) => id);
  }

  /** Whether the bridge has stored the reply. */
  async retry(id: string): Promise<boolean> {
    const connection = this.state.connection;
    const reply = this.state.replies.find((item) => item.id === id);
    if (!connection || !reply || this.state.sending.has(id)) return false;
    const { text, fileIds } = reply;
    const channel = channelOf(reply);
    this.publish({ sending: new Set([...this.state.sending, id]) });
    let error: string | null = null;
    try {
      // An older bridge would store it in the main channel.
      if (channel !== HERMES_MAIN_CHANNEL_ID && !this.state.multiple)
        throw new Error("This bridge only has the main channel");
      // The composer answers an open request directly, so this "yes" is older.
      if (isBareAnswer(text) && openRequests(this.state, channel).length)
        throw new Error("Written before the open question. Tap its card.");
      await untilReplaced(
        connection.client.sendChannelMessage({ id, channel, text, fileIds }),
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
