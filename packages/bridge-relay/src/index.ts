import { randomUUID } from "node:crypto";
import { ApplesauceRelayPool, type PrivateKeySigner } from "@contextvm/sdk";
import type { ApplesauceRelayPoolOptions } from "@contextvm/sdk";

/**
 * The SDK pool's liveness ping only checks *connected* relays, and
 * applesauce-relay's per-relay reconnect can stall permanently (e.g. after a
 * clean server-side close or a refused dial). A bridge can therefore degrade
 * to a single connected relay and stay there forever while every liveness
 * check passes — observed in production: mylock at 1/5 and quran at 1/5
 * relays for ~36h with healthy-looking heartbeats.
 *
 * This subclass adds a watchdog that rebuilds the pool when it stays
 * partially disconnected, with hysteresis (N consecutive degraded checks)
 * and a cooldown so a permanently-dead relay causes at most one rebuild per
 * cooldown window instead of the every-2-minutes churn that broke live
 * streams before (see the nostr.chaima.info incident).
 */

const DEGRADED_CHECK_INTERVAL_MS = 60_000;
const DEGRADED_CHECKS_BEFORE_REBUILD = 3;
const REBUILD_COOLDOWN_MS = 10 * 60_000;
const DELIVERY_CHECK_INTERVAL_MS = 5 * 60_000;
const DELIVERY_TIMEOUT_MS = 10_000;
const DELIVERY_FAILURES_BEFORE_REBUILD = 3;
const DELIVERY_PROBE_KIND = 21059;

/** The private SDK internals the watchdog reads. Kept to the minimum and
 * accessed defensively so an SDK upgrade degrades to a no-op, not a crash. */
type PoolInternals = {
  relayUrls?: string[];
  relays?: Array<{ url?: string; connected?: boolean }>;
  subscriptions?: Map<unknown, unknown>;
  rebuildInFlight?: Promise<void>;
  rebuild?: (reason: string) => void;
};

export class ResilientRelayPool extends ApplesauceRelayPool {
  private watchdogTimer?: ReturnType<typeof setInterval>;
  private degradedChecks = 0;
  private lastWatchdogRebuildAt = 0;
  private deliveryTimer?: ReturnType<typeof setInterval>;
  private stopDeliverySubscription?: () => void;
  private deliveryProbe?: { id: string; finish: (delivered: boolean) => void };
  private deliveryPubkey?: string;
  /** The relay set that last echoed a probe; every (re)build replaces it. */
  private echoingRelays?: PoolInternals["relays"];
  private inboundSinceProbe = false;
  private deliveryFailures = 0;
  private deliveryDegraded = false;
  private warnedInternalsMismatch = false;

  constructor(relayUrls: string[], opts?: ApplesauceRelayPoolOptions) {
    super([...relayUrls], opts);
    this.watchdogTimer = setInterval(
      () => this.checkDegraded(),
      DEGRADED_CHECK_INTERVAL_MS,
    );
    this.watchdogTimer.unref?.();
  }

  override async disconnect(): Promise<void> {
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = undefined;
    }
    if (this.deliveryTimer) clearInterval(this.deliveryTimer);
    this.deliveryTimer = undefined;
    this.deliveryProbe?.finish(false);
    this.stopDeliverySubscription?.();
    this.stopDeliverySubscription = undefined;
    await super.disconnect();
  }

  override subscribe(
    ...[filters, onEvent, onEose]: Parameters<ApplesauceRelayPool["subscribe"]>
  ): Promise<() => void> {
    return super.subscribe(
      filters,
      (event) => {
        if (event.pubkey !== this.deliveryPubkey) this.inboundSinceProbe = true;
        onEvent(event);
      },
      onEose,
    );
  }

  /**
   * Rebuild connected but deaf pools. Relays may legitimately refuse or not
   * echo probes, so only pools that have echoed one since their last build
   * can miss, and any other inbound event proves delivery too.
   */
  async watchDelivery(
    signer: Pick<PrivateKeySigner, "signEvent">,
    pubkey: string,
  ): Promise<void> {
    this.deliveryPubkey = pubkey;
    // Keep a long-lived subscription, so a fresh REQ cannot mask old subscriptions going deaf.
    this.stopDeliverySubscription = await this.subscribe(
      [{ kinds: [DELIVERY_PROBE_KIND], authors: [pubkey], "#p": [pubkey] }],
      (event) => {
        if (event.id === this.deliveryProbe?.id)
          this.deliveryProbe.finish(true);
      },
    );
    this.deliveryTimer = setInterval(() => {
      void this.checkDelivery(signer, pubkey);
    }, DELIVERY_CHECK_INTERVAL_MS);
    this.deliveryTimer.unref?.();
  }

  private async checkDelivery(
    signer: Pick<PrivateKeySigner, "signEvent">,
    pubkey: string,
  ): Promise<void> {
    const pool = this.internals();
    const isConnected = () =>
      pool?.relays?.some((relay) => relay.connected) && !pool.rebuildInFlight;
    if (!isConnected()) {
      this.deliveryFailures = 0;
      return;
    }
    let published = false;
    let delivered = false;
    try {
      const event = await signer.signEvent({
        kind: DELIVERY_PROBE_KIND,
        pubkey,
        created_at: Math.floor(Date.now() / 1000),
        tags: [["p", pubkey]],
        content: randomUUID(),
      });
      if (!this.deliveryTimer) return;
      delivered = await new Promise<boolean>((resolve) => {
        const controller = new AbortController();
        const timeout = setTimeout(() => finish(false), DELIVERY_TIMEOUT_MS);
        const finish = (ok: boolean) => {
          clearTimeout(timeout);
          controller.abort();
          this.deliveryProbe = undefined;
          resolve(ok);
        };
        this.deliveryProbe = { id: event.id, finish };
        // An OK alone is insufficient: only our subscription can confirm delivery.
        void this.publish(event, { abortSignal: controller.signal }).then(
          () => {
            published = true;
          },
          () => {
            if (this.deliveryProbe?.id === event.id) finish(false);
          },
        );
      });
    } catch {
      // A probe that could not be signed says nothing about delivery.
    }
    const inbound = this.inboundSinceProbe;
    this.inboundSinceProbe = false;
    if (!this.deliveryTimer || !isConnected()) {
      this.deliveryFailures = 0;
      return;
    }
    if (delivered) this.echoingRelays = pool?.relays;
    if (delivered || inbound) {
      if (this.deliveryDegraded)
        console.log("[relay-watchdog] subscription delivery recovered");
      this.deliveryDegraded = false;
      this.deliveryFailures = 0;
      return;
    }
    if (!published || this.echoingRelays !== pool?.relays) return;
    this.deliveryFailures += 1;
    if (!this.deliveryDegraded) {
      this.deliveryDegraded = true;
      console.warn(
        "[relay-watchdog] connected pool missed subscription self-check",
      );
    }
    if (
      this.deliveryFailures < DELIVERY_FAILURES_BEFORE_REBUILD ||
      !this.canRebuild()
    )
      return;
    console.log(
      "[relay-watchdog] subscription self-check repeatedly failed; rebuilding pool",
    );
    this.lastWatchdogRebuildAt = Date.now();
    pool?.rebuild?.("watchdog-deaf");
  }

  private canRebuild(): boolean {
    return Date.now() - this.lastWatchdogRebuildAt >= REBUILD_COOLDOWN_MS;
  }

  /**
   * Append missing relay URLs and rebuild the live SDK pool so existing
   * subscriptions are replayed without restarting the bridge process.
   */
  async ensureRelayUrls(relayUrls: string[]): Promise<string[]> {
    const pool = this.internals();
    if (!pool?.relayUrls || typeof pool.rebuild !== "function") {
      throw new Error("Relay pool does not support hot relay updates");
    }
    const existing = new Set(pool.relayUrls);
    const added = relayUrls.filter((url) => !existing.has(url));
    if (!added.length) return [];

    pool.relayUrls.push(...added);
    pool.rebuild("relay-list-updated");
    await pool.rebuildInFlight;
    return added;
  }

  private internals(): PoolInternals | undefined {
    const pool = this as unknown as PoolInternals;
    if (!Array.isArray(pool.relays) || typeof pool.rebuild !== "function") {
      if (!this.warnedInternalsMismatch) {
        this.warnedInternalsMismatch = true;
        console.error(
          "[relay-watchdog] @contextvm/sdk internals changed shape; watchdog disabled",
        );
      }
      return undefined;
    }
    return pool;
  }

  private checkDegraded(): void {
    const pool = this.internals();
    if (!pool) return;

    const configured = this.getRelayUrls().length;
    const connected = (pool.relays ?? []).filter((r) => r.connected).length;

    // Idle pools legitimately close sockets after keepAlive; only guard pools
    // with live subscriptions, mirroring the SDK's own liveness gate.
    if (!pool.subscriptions?.size) {
      this.degradedChecks = 0;
      return;
    }
    if (connected >= configured || pool.rebuildInFlight) {
      this.degradedChecks = 0;
      return;
    }

    this.degradedChecks += 1;
    if (this.degradedChecks < DEGRADED_CHECKS_BEFORE_REBUILD) return;

    if (!this.canRebuild()) return;

    const disconnected = (pool.relays ?? [])
      .filter((r) => !r.connected)
      .map((r) => r.url)
      .join(", ");
    console.log(
      `[relay-watchdog] ${connected}/${configured} relays connected for ${this.degradedChecks} checks (down: ${disconnected}); rebuilding pool`,
    );
    this.degradedChecks = 0;
    this.lastWatchdogRebuildAt = Date.now();
    pool.rebuild?.("watchdog-degraded");
  }
}
