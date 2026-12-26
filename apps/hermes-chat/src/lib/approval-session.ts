import {
  HERMES_MAIN_CHANNEL_ID,
  type HermesChannel,
  type HermesChannelRequest,
} from "@contexcgi/protocol";
import { makeClient, type HermesChatClient, type HermesConfig } from "./api";
import {
  approvalNotice,
  sameNotice,
  type ApprovalNotice,
} from "./approval-notice";
import { channelIdentity, type ChannelIdentity } from "./channel-native";
import { displayAgentName } from "./chat";
import { isOpen } from "./channel-request";

// A lost handshake is normal: the bridge drops the second of two equal messages
// of one second, as when the app connects at the same moment.
const CONNECT_MS = 6_000;
const PAUSE_MS = 1_100;
const ATTEMPTS = 2;
const READ_MS = 8_000;
const ANSWER_MS = 20_000;
const WATCH_MS = 5_000;

/** `unsent`: certainly nothing left the phone. `unconfirmed`: nobody knows. */
export type ApprovalResult =
  "accepted" | "closed" | "changed" | "expired" | "unsent" | "unconfirmed";

/** The account the notifications belong to, read anew for every step. */
export type ApprovalAccount = ChannelIdentity & {
  config: HermesConfig;
  /** Where to go on reading requests; none before it was open. */
  cursor?: { storeId: string; seq: number };
};

export type ApprovalClient = Pick<
  HermesChatClient,
  | "connect"
  | "close"
  | "syncChannel"
  | "answerChannelRequest"
  | "approve"
  | "watchTurn"
>;

type Read = { requests: HermesChannelRequest[]; now: number };

function within<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([
    work,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("Timed out")), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * Reads and answers approvals for the notification service, over the same
 * authenticated connection as the app but without its screen.
 */
export class ApprovalSession {
  private connection: { key: string; client: Promise<ApprovalClient> } | null =
    null;
  private store: string | null = null;
  private cursor = 0;
  private channelsCursor = 0;
  private channels = new Map<string, HermesChannel>();
  private known = new Map<string, HermesChannelRequest>();
  private attempted = new Set<string>();
  private reading: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly account: () => ApprovalAccount | null,
    private readonly saveCursor: (storeId: string, seq: number) => void,
    private readonly create: (
      config: HermesConfig,
    ) => ApprovalClient = makeClient,
  ) {}

  close() {
    void this.connection?.client
      .then((client) => client.close())
      .catch(() => {});
    this.connection = null;
    this.store = null;
    this.cursor = this.channelsCursor = 0;
    this.channels.clear();
    this.known.clear();
  }

  /** The active account, if it is still the one the service was set up for. */
  private current() {
    const account = this.account();
    const identity = account && channelIdentity(account.config);
    if (
      !identity ||
      identity.bridgePubkey !== account.bridgePubkey ||
      identity.clientPubkey !== account.clientPubkey
    ) {
      this.close();
      throw new Error("The account changed");
    }
    return account;
  }

  private connect(): Promise<ApprovalClient> {
    const { config } = this.current();
    const key = JSON.stringify(config);
    if (this.connection?.key !== key) {
      this.close();
      const connection = { key, client: this.dial(config, key) };
      const { client } = connection;
      this.connection = connection;
      client.catch(() => {
        if (this.connection === connection) this.connection = null;
      });
    }
    return this.connection!.client;
  }

  private async dial(
    config: HermesConfig,
    key: string,
  ): Promise<ApprovalClient> {
    for (let attempt = 1; ; attempt++) {
      const candidate = this.create(config);
      try {
        await within(candidate.connect(), CONNECT_MS);
        return candidate;
      } catch (error) {
        void candidate.close().catch(() => {});
        if (attempt === ATTEMPTS) throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, PAUSE_MS));
      if (this.connection?.key !== key) throw new Error("No longer needed");
    }
  }

  /** What the bridge says now. One at a time, so an older page never wins. */
  private read(after: number, attempts = ATTEMPTS): Promise<Read> {
    const work = this.reading.then(async () => {
      for (let attempt = 1; ; attempt++) {
        const client = await this.connect();
        try {
          return await within(this.readPages(client, after), READ_MS);
        } catch (error) {
          this.close();
          if (attempt === attempts) throw error;
        }
      }
    });
    this.reading = work.catch(() => {});
    return work;
  }

  private async readPages(
    client: ApprovalClient,
    after: number,
  ): Promise<Read> {
    const own = this.connection;
    const { cursor } = this.current();
    if (!this.store && cursor) {
      this.store = cursor.storeId;
      this.cursor = cursor.seq;
    }
    for (;;) {
      const page = await client.syncChannel(
        after,
        this.channelsCursor,
        1,
        this.cursor,
      );
      if (this.connection !== own) throw new Error("The connection changed");
      if (page.requestsSeq === undefined || page.now === undefined)
        throw new Error("The bridge does not know requests");
      if (this.store && this.store !== page.storeId) {
        this.store = page.storeId;
        this.cursor = this.channelsCursor = 0;
        this.known.clear();
        this.channels.clear();
        continue;
      }
      this.store = page.storeId;
      for (const channel of page.channels ?? [])
        this.channels.set(channel.id, channel);
      for (const request of page.requests ?? [])
        this.known.set(request.id, request);
      const more = page.channels?.length || page.requests?.length;
      if (page.requests?.length && page.requestsSeq <= this.cursor)
        throw new Error("Channel requests did not advance");
      this.cursor = page.requestsSeq;
      this.channelsCursor = page.channelsSeq ?? 0;
      if (more) continue;
      const requests = [...this.known.values()].filter((request) =>
        isOpen(request, page.now),
      );
      if (!requests.length) this.saveCursor(page.storeId, this.cursor);
      return { requests, now: page.now };
    }
  }

  private channelName(id: string): string {
    const name = this.channels.get(id)?.name;
    if (!name) return id === HERMES_MAIN_CHANNEL_ID ? "Main" : id;
    const twins = [...this.channels.values()].filter(
      (channel) => channel.name.trim() === name.trim(),
    );
    return twins.length > 1 ? `${name} (${id})` : name;
  }

  private notice(request: HermesChannelRequest, now: number) {
    if (request.kind !== "approval") return undefined;
    const { id, channel } = request;
    return approvalNotice(
      ...([id, { channel }, this.channelName(channel), request, now] as const),
    );
  }

  /** `asking`: channels where Hermes waits for something only the app can answer. */
  async open(
    after: number,
  ): Promise<{ approvals: ApprovalNotice[]; asking: string[] }> {
    const { requests, now } = await this.read(after);
    const approvals: ApprovalNotice[] = [];
    const asking = new Set<string>();
    for (const request of requests) {
      const notice = this.notice(request, now);
      if (notice) approvals.push(notice);
      else asking.add(request.channel);
    }
    return { approvals, asking: [...asking] };
  }

  /**
   * Send one answer to exactly the request that was shown, at most once. It is
   * read again first, so nothing that changed or ended meanwhile is answered.
   */
  async answer(
    shown: ApprovalNotice,
    choice: string,
    after = 0,
  ): Promise<ApprovalResult> {
    if (choice !== "once" && choice !== "deny") return "changed";
    const { requestId, source } = shown;
    if (this.attempted.has(requestId)) return "unconfirmed";
    const deadline = Date.now() + shown.remainingMs;
    let client: ApprovalClient;
    try {
      let now: ApprovalNotice | undefined;
      if ("channel" in source) {
        const { requests, now: clock } = await this.read(after);
        const request = requests.find(({ id }) => id === requestId);
        if (!request) return this.missing(requestId);
        now = this.notice(request, clock);
      } else {
        now = await this.watched(source, requestId);
        if (!now) return "closed";
      }
      if (!now || Date.now() >= deadline) return "expired";
      if (!sameNotice(shown, now)) return "changed";
      client = await this.connect(); // Checks the account once more.
    } catch {
      return "unsent";
    }
    if (this.attempted.has(requestId)) return "unconfirmed";
    this.attempted.add(requestId);
    try {
      if ("channel" in source) {
        const { accepted } = await within(
          client.answerChannelRequest({ id: requestId, choices: [choice] }),
          ANSWER_MS,
        );
        return accepted ? "accepted" : "closed";
      }
      await within(
        client.approve(source.agentId, source.chatId, requestId, choice),
        ANSWER_MS,
      );
      return "accepted";
    } catch (error) {
      if (/no longer open/.test(String(error))) return "closed";
      if (!("channel" in source)) return "unconfirmed";
      // The bridge knows whether the answer arrived; asking repeats nothing.
      await this.read(after, 1).catch(() => {});
      const { state, answer } = this.known.get(requestId) ?? {};
      if (!state || state === "open") return "unconfirmed";
      return answer?.choices?.[0] === choice ? "accepted" : "closed";
    }
  }

  private missing(id: string): ApprovalResult {
    const state = this.known.get(id)?.state;
    return state === "open" || state === "expired" ? "expired" : "closed";
  }

  /** An agent chat has no list; a device that joins its turn gets what is open. */
  private async watched(
    source: { agentId: string; chatId: string },
    requestId: string,
  ): Promise<ApprovalNotice | undefined> {
    const client = await this.connect();
    const watch = await within(
      client.watchTurn(source.agentId, source.chatId),
      WATCH_MS,
    );
    watch.result.catch(() => {});
    let joined = false;
    const find = async () => {
      for await (const event of watch.events) {
        if (event.type === "chat.started") joined = true;
        if (event.type !== "approval.request" || event.requestId !== requestId)
          continue;
        const now = Date.now();
        return approvalNotice(
          requestId,
          source,
          displayAgentName(source.agentId),
          {
            body: event.command,
            description: event.description,
            choices: (event.choices ?? []).map((id) => ({ id, label: id })),
            openedAt: now,
            expiresAt:
              event.secondsLeft === undefined
                ? undefined
                : now + event.secondsLeft * 1_000,
          },
          now,
        );
      }
      joined = true; // The turn is over, so nothing waits.
      return undefined;
    };
    try {
      return await within(find(), WATCH_MS);
    } catch (error) {
      if (joined) return undefined;
      throw error;
    } finally {
      void watch.abort("approval read");
    }
  }
}
