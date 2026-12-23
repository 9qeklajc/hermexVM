import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ResilientRelayPool } from "./index.js";

type TestPool = {
  relayUrls: string[];
  relays: Array<{ url: string; connected: boolean }>;
  subscriptions: Map<string, unknown>;
  rebuildInFlight?: Promise<void>;
  rebuild: (reason: string) => void;
  checkDegraded: () => void;
  ensureRelayUrls: (relays: string[]) => Promise<string[]>;
};

const URLS = ["wss://a.example", "wss://b.example", "wss://c.example"];

function makePool(): { pool: TestPool; rebuild: ReturnType<typeof vi.fn> } {
  const pool = new ResilientRelayPool(URLS) as unknown as TestPool & {
    watchdogTimer?: ReturnType<typeof setInterval>;
  };
  // Drive checkDegraded() manually so the constructor's interval can't fire
  // mid-test when fake timers advance.
  clearInterval(pool.watchdogTimer);
  pool.watchdogTimer = undefined;
  const rebuild = vi.fn();
  pool.rebuild = rebuild;
  pool.relays = URLS.map((url) => ({ url, connected: true }));
  pool.subscriptions = new Map([["sub", {}]]);
  return { pool, rebuild };
}

describe("ResilientRelayPool watchdog", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("does not rebuild while all relays are connected", () => {
    const { pool, rebuild } = makePool();
    for (let i = 0; i < 10; i++) pool.checkDegraded();
    expect(rebuild).not.toHaveBeenCalled();
  });

  it("hot-adds only missing relays and rebuilds once", async () => {
    const { pool, rebuild } = makePool();

    await expect(
      pool.ensureRelayUrls([URLS[0]!, "wss://new.example"]),
    ).resolves.toEqual(["wss://new.example"]);
    expect(pool.relayUrls).toEqual([...URLS, "wss://new.example"]);
    expect(rebuild).toHaveBeenCalledOnce();
    expect(rebuild).toHaveBeenCalledWith("relay-list-updated");

    await expect(pool.ensureRelayUrls(["wss://new.example"])).resolves.toEqual(
      [],
    );
    expect(rebuild).toHaveBeenCalledOnce();
  });

  it("rebuilds after sustained partial disconnection", () => {
    const { pool, rebuild } = makePool();
    pool.relays[1]!.connected = false;
    pool.checkDegraded();
    pool.checkDegraded();
    expect(rebuild).not.toHaveBeenCalled();
    pool.checkDegraded();
    expect(rebuild).toHaveBeenCalledWith("watchdog-degraded");
  });

  it("resets the degraded count when the pool recovers", () => {
    const { pool, rebuild } = makePool();
    pool.relays[1]!.connected = false;
    pool.checkDegraded();
    pool.checkDegraded();
    pool.relays[1]!.connected = true;
    pool.checkDegraded();
    pool.relays[1]!.connected = false;
    pool.checkDegraded();
    pool.checkDegraded();
    expect(rebuild).not.toHaveBeenCalled();
  });

  it("respects the rebuild cooldown for permanently dead relays", () => {
    const { pool, rebuild } = makePool();
    pool.relays[1]!.connected = false;
    for (let i = 0; i < 12; i++) pool.checkDegraded();
    expect(rebuild).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(11 * 60_000);
    for (let i = 0; i < 3; i++) pool.checkDegraded();
    expect(rebuild).toHaveBeenCalledTimes(2);
  });

  it("ignores idle pools with no subscriptions", () => {
    const { pool, rebuild } = makePool();
    pool.subscriptions = new Map();
    pool.relays.forEach((r) => (r.connected = false));
    for (let i = 0; i < 10; i++) pool.checkDegraded();
    expect(rebuild).not.toHaveBeenCalled();
  });

  it("skips checks while a rebuild is in flight", () => {
    const { pool, rebuild } = makePool();
    pool.relays[1]!.connected = false;
    pool.rebuildInFlight = Promise.resolve();
    for (let i = 0; i < 10; i++) pool.checkDegraded();
    expect(rebuild).not.toHaveBeenCalled();
  });
});

describe("ResilientRelayPool subscription self-check", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  /** A watched pool whose relay behaviour each test drives per five-minute probe. */
  async function watchedPool() {
    const { pool, rebuild } = makePool();
    const relay = pool as unknown as ResilientRelayPool;
    type PublishEvent = Parameters<ResilientRelayPool["publish"]>[0];
    const listeners: Array<(event: PublishEvent) => void> = [];
    // Mock the SDK's subscribe, so our inbound tracking stays in the path.
    vi.spyOn(
      Object.getPrototypeOf(ResilientRelayPool.prototype) as ResilientRelayPool,
      "subscribe",
    ).mockImplementation(async (_filters, onEvent) => {
      listeners.push(onEvent);
      return vi.fn();
    });
    const publish = vi.spyOn(relay, "publish").mockResolvedValue();
    const signEvent = vi.fn(
      async (event: Omit<PublishEvent, "id" | "sig">) => ({
        ...event,
        id: event.content,
        sig: "signature",
      }),
    );
    rebuild.mockImplementation(() => {
      pool.relays = URLS.map((url) => ({ url, connected: true }));
    });
    const deliver = (event: PublishEvent) =>
      listeners.forEach((listener) => listener(event));
    await relay.subscribe([{ kinds: [1059] }], vi.fn());
    await relay.watchDelivery({ signEvent }, "b".repeat(64));
    return {
      rebuild,
      publish,
      signEvent,
      echo: async (event: PublishEvent) => deliver(event),
      receive: () =>
        deliver({ id: "real", pubkey: "c".repeat(64) } as PublishEvent),
      probes: (count: number) =>
        vi.advanceTimersByTimeAsync(count * 5 * 60_000 + 10_000),
    };
  }

  it("never rebuilds a pool whose relays accept but do not echo probes", async () => {
    const { rebuild, probes, receive } = await watchedPool();
    await probes(5);
    receive(); // Real traffic is no evidence that probes are supported.
    await probes(10);
    expect(rebuild).not.toHaveBeenCalled();
  });

  it("requires a new echo after a rebuild before counting misses again", async () => {
    const { rebuild, publish, echo, probes } = await watchedPool();
    publish.mockImplementationOnce(echo);
    await probes(1);
    await probes(3);
    expect(rebuild).toHaveBeenCalledExactlyOnceWith("watchdog-deaf");
    await probes(12);
    expect(rebuild).toHaveBeenCalledOnce();
    publish.mockImplementationOnce(echo);
    await probes(1);
    await probes(3);
    expect(rebuild).toHaveBeenCalledTimes(2);
  });

  it("never counts rejected, unacknowledged or unsigned probes", async () => {
    const { rebuild, publish, signEvent, echo, probes } = await watchedPool();
    publish.mockImplementationOnce(echo);
    await probes(1);
    publish.mockRejectedValue(new Error("kind not allowed"));
    await probes(5);
    publish.mockReturnValue(new Promise(() => {}));
    await probes(5);
    signEvent.mockRejectedValue(new Error("signer unavailable"));
    await probes(5);
    expect(rebuild).not.toHaveBeenCalled();
  });

  it("treats real inbound events between probes as successful delivery", async () => {
    const { rebuild, publish, echo, receive, probes } = await watchedPool();
    publish.mockImplementationOnce(echo);
    await probes(1);
    for (let i = 0; i < 6; i++) {
      receive();
      await probes(1);
    }
    expect(rebuild).not.toHaveBeenCalled();
    await probes(3);
    expect(rebuild).toHaveBeenCalledOnce();
  });

  it("requires delivery, resets on success, and rebuilds after three connected misses with cooldown", async () => {
    const { pool, rebuild } = makePool();
    const relay = pool as unknown as ResilientRelayPool;
    type PublishEvent = Parameters<ResilientRelayPool["publish"]>[0];
    let deliver = false;
    let onEvent: Parameters<ResilientRelayPool["subscribe"]>[1];
    const unsubscribe = vi.fn();
    const subscribe = vi
      .spyOn(relay, "subscribe")
      .mockImplementation(async (_filters, listener) => {
        onEvent = listener;
        return unsubscribe;
      });
    const pubkey = "b".repeat(64);
    const signer = {
      signEvent: vi.fn(async (event: Omit<PublishEvent, "id" | "sig">) => ({
        ...event,
        id: event.content,
        sig: "signature",
      })),
    };
    const publish = vi
      .spyOn(relay, "publish")
      .mockImplementation(async (event) => {
        if (deliver) onEvent(event);
      });
    const tick = async () => {
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      await vi.advanceTimersByTimeAsync(10_000);
    };
    // Avoid SDK teardown against fake internals, while exercising our teardown.
    const disconnect = vi
      .spyOn(
        Object.getPrototypeOf(
          ResilientRelayPool.prototype,
        ) as ResilientRelayPool,
        "disconnect",
      )
      .mockResolvedValue();
    await relay.watchDelivery(signer, pubkey);
    try {
      await tick();
      await tick();
      expect(rebuild).not.toHaveBeenCalled();
      deliver = true;
      await tick();
      expect(rebuild).not.toHaveBeenCalled();
      deliver = false;
      pool.relays.forEach((item) => {
        item.connected = false;
      });
      await tick();
      expect(publish).toHaveBeenCalledTimes(3);
      pool.relays.forEach((item) => {
        item.connected = true;
      });
      await tick();
      await tick();
      expect(rebuild).not.toHaveBeenCalled();
      await tick();
      expect(rebuild).toHaveBeenCalledExactlyOnceWith("watchdog-deaf");
      await tick();
      expect(rebuild).toHaveBeenCalledTimes(1);
      expect(subscribe).toHaveBeenCalledExactlyOnceWith(
        [{ kinds: [21059], authors: [pubkey], "#p": [pubkey] }],
        expect.any(Function),
      );
      expect(signer.signEvent.mock.calls[0]![0]).toMatchObject({
        kind: 21059,
        pubkey,
        tags: [["p", pubkey]],
      });
    } finally {
      await relay.disconnect();
    }
    expect(unsubscribe).toHaveBeenCalledOnce();
    expect(disconnect).toHaveBeenCalledOnce();
  });
});
