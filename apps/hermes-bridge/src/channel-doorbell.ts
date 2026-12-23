import { finalizeEvent, nip44, type NostrEvent } from "nostr-tools";
import {
  HERMES_MAIN_CHANNEL_ID,
  type HermesChannelDoorbell,
} from "@contexcgi/protocol";
import type { ActivityTracker } from "./activity.js";
import type { ChannelStore } from "./channel-store.js";

const POLL_MS = 1_000;
const PUBLISH_TIMEOUT_MS = 15_000;
const MAX_BACKOFF_MS = 60_000;
const EXPIRATION_SECONDS = 30 * 24 * 60 * 60;
const REQUEST_NOTICE = "Hermes needs your answer. Open the app to see it.";

type Publish = (
  event: NostrEvent,
  opts: { abortSignal: AbortSignal },
) => Promise<void>;
type RingMessage = NonNullable<ReturnType<ChannelStore["nextToRing"]>>;
type ClientRetry = {
  controller?: AbortController;
  delay: number;
  retryAt: number;
};

/** Cut to whole code points, spreading only the part that can be kept. */
function truncate(text: string, max: number): string {
  return [...text.slice(0, max * 2)].slice(0, max).join("");
}

export class ChannelDoorbell {
  private readonly timer: ReturnType<typeof setInterval>;
  private readonly retry = new Map<string, ClientRetry>();
  private observedSeq: number;
  private observedChannels: number;
  private observedRequests: number;
  private stopped = false;

  constructor(
    private readonly store: ChannelStore,
    private readonly activity: ActivityTracker,
    private readonly privateKey: Uint8Array,
    private readonly allowed: ReadonlySet<string>,
    private readonly publish: Publish,
  ) {
    this.observedSeq = store.latestSeq();
    this.observedChannels = store.channelsSeq();
    this.observedRequests = store.requestsSeq();
    this.timer = setInterval(() => this.poll(), POLL_MS);
    this.timer.unref();
  }

  close(): void {
    this.stopped = true;
    clearInterval(this.timer);
    for (const { controller } of this.retry.values()) controller?.abort();
    this.retry.clear();
  }

  private poll(): void {
    try {
      for (const seq of this.store.seqsAfter(this.observedSeq)) {
        this.activity.channelUpdated(seq);
        this.observedSeq = seq;
      }
      const channels = this.store.channelsSeq();
      const requests = this.store.requestsSeq();
      if (
        channels !== this.observedChannels ||
        requests !== this.observedRequests
      ) {
        this.activity.channelUpdated(this.observedSeq);
        this.observedChannels = channels;
        this.observedRequests = requests;
      }
      for (const client of this.store.clients()) {
        if (!this.allowed.has(client.pubkey)) continue;
        let state = this.retry.get(client.pubkey);
        if (!state) {
          state = { delay: POLL_MS, retryAt: 0 };
          this.retry.set(client.pubkey, state);
        }
        if (!state.controller && state.retryAt <= Date.now()) {
          const message = this.store.nextToRing(client.rungSeq);
          if (message) void this.ring(client.pubkey, message, state);
        }
      }
    } catch (error) {
      console.warn("[channel] could not poll channel store:", error);
    }
  }

  private async ring(
    pubkey: string,
    message: RingMessage,
    state: ClientRetry,
  ): Promise<void> {
    const controller = new AbortController();
    state.controller = controller;
    try {
      // Persist the reservation before sending, including attempts accepted just before a crash.
      const created_at = await this.store.reserveCreatedAt(
        pubkey,
        Math.floor(Date.now() / 1000),
      );
      const sender = message.sender || "Hermes";
      const body: HermesChannelDoorbell = {
        type: "hermex.channel",
        storeId: this.store.storeId,
        seq: message.seq,
        channel: message.channel,
        title: truncate(
          message.channel === HERMES_MAIN_CHANNEL_ID
            ? sender
            : `${this.store.channelName(message.channel)} · ${sender}`,
          256,
        ),
        // A command or question must not show on the lock screen.
        body: this.store.isRequest(message.id)
          ? REQUEST_NOTICE
          : truncate(message.text, 200),
      };
      const content = nip44.v2.encrypt(
        JSON.stringify(body),
        nip44.v2.utils.getConversationKey(this.privateKey, pubkey),
      );
      const event = finalizeEvent(
        {
          kind: 1059,
          created_at,
          tags: [
            ["p", pubkey],
            ["expiration", String(created_at + EXPIRATION_SECONDS)],
          ],
          content,
        },
        this.privateKey,
      );
      await this.publish(event, {
        abortSignal: AbortSignal.any([
          controller.signal,
          AbortSignal.timeout(PUBLISH_TIMEOUT_MS),
        ]),
      });
      if (!this.stopped) await this.store.markRung(pubkey, message.seq);
      this.retry.delete(pubkey);
    } catch {
      state.retryAt = Date.now() + state.delay;
      state.delay = Math.min(state.delay * 2, MAX_BACKOFF_MS);
    } finally {
      delete state.controller;
    }
  }
}
