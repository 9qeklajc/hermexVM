import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import {
  generateSecretKey,
  getPublicKey,
  nip44,
  verifyEvent,
  type NostrEvent,
} from "nostr-tools";
import { expect, it, vi } from "vitest";
import { ActivityTracker } from "./activity.js";
import { ChannelDoorbell } from "./channel-doorbell.js";
import { ChannelStore } from "./channel-store.js";

it("emits both origins, rings only allowed clients for the newest agent message, and retries across a restart", async () => {
  const root = await mkdtemp(join(tmpdir(), "hermex-doorbell-test-"));
  const senderKey = generateSecretKey();
  const phoneKey = generateSecretKey();
  const phone = getPublicKey(phoneKey);
  const other = getPublicKey(generateSecretKey());
  const tracker = new ActivityTracker();
  const seen = vi.fn();
  tracker.subscribe(seen);
  let store = new ChannelStore(root);
  let doorbell: ChannelDoorbell | undefined;
  vi.useFakeTimers();
  try {
    const epoch = Date.now();
    const rejected = vi.fn<(event: NostrEvent) => Promise<void>>(async () => {
      throw new Error("relay rejected");
    });
    const accepted = vi.fn(async () => {});
    doorbell = new ChannelDoorbell(
      store,
      tracker,
      senderKey,
      new Set([phone]),
      rejected,
    );
    await store.sync(phone, 0, 50);
    await store.sync(other, 0, 50);
    await store.send({ id: "old", from: "agent", text: "old" });
    const preview = "🦦".repeat(200);
    const newest = await store.send({
      id: "latest",
      from: "agent",
      sender: "builder",
      text: `${preview} extra`,
    });
    const reply = await store.send({
      id: "reply",
      from: "client",
      text: "no doorbell",
    });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(seen.mock.calls).toEqual([
      [{ type: "channel.updated", seq: 1 }],
      [{ type: "channel.updated", seq: newest.seq }],
      [{ type: "channel.updated", seq: reply.seq }],
    ]);
    expect(rejected).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(rejected).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(rejected).toHaveBeenCalledTimes(2); // exponential backoff
    expect(
      store.clients().find(({ pubkey }) => pubkey === phone)?.rungSeq,
    ).toBe(0);
    const previousAttempt = rejected.mock.calls[1]![0];
    doorbell.close();
    await store.close();
    store = new ChannelStore(root);
    const publish = vi.fn(async (event: NostrEvent) => {
      await accepted();
      return event;
    });
    vi.setSystemTime(epoch - 60_000); // A bridge restart can even move the clock backwards.
    doorbell = new ChannelDoorbell(
      store,
      tracker,
      senderKey,
      new Set([phone]),
      async (event) => {
        await publish(event);
      },
    );
    await vi.advanceTimersByTimeAsync(1_000);
    expect(publish).toHaveBeenCalledOnce();
    const event = publish.mock.calls[0]![0];
    expect(event.created_at).toBeGreaterThan(previousAttempt.created_at);
    expect(verifyEvent(event)).toBe(true);
    expect(event.kind).toBe(1059);
    expect(event.pubkey).toBe(getPublicKey(senderKey));
    expect(event.tags).toEqual([
      ["p", phone],
      ["expiration", String(event.created_at + 30 * 24 * 60 * 60)],
    ]);
    const key = nip44.v2.utils.getConversationKey(phoneKey, event.pubkey);
    expect(JSON.parse(nip44.v2.decrypt(event.content, key))).toEqual({
      type: "hermex.channel",
      storeId: store.storeId,
      seq: newest.seq,
      channel: "phone",
      title: "builder",
      body: preview,
    });
    expect(
      store.clients().find(({ pubkey }) => pubkey === phone)?.rungSeq,
    ).toBe(newest.seq);
    expect(
      store.clients().find(({ pubkey }) => pubkey === other)?.rungSeq,
    ).toBe(0);
    doorbell.close();
    await store.close();
    store = new ChannelStore(root);
    doorbell = new ChannelDoorbell(
      store,
      tracker,
      senderKey,
      new Set([phone]),
      accepted,
    );
    await vi.advanceTimersByTimeAsync(5_000);
    expect(accepted).toHaveBeenCalledOnce(); // no replay on restart; neither client row rang
  } finally {
    doorbell?.close();
    await store.close();
    vi.useRealTimers();
    await rm(root, { recursive: true, force: true });
  }
});

it("caps the title of a doorbell for a legacy row with an unbounded sender", async () => {
  const root = await mkdtemp(join(tmpdir(), "hermex-doorbell-title-"));
  const senderKey = generateSecretKey();
  const phoneKey = generateSecretKey();
  const phone = getPublicKey(phoneKey);
  const store = new ChannelStore(root);
  const publish = vi.fn<(event: NostrEvent) => Promise<void>>(async () => {});
  const doorbell = new ChannelDoorbell(
    store,
    new ActivityTracker(),
    senderKey,
    new Set([phone]),
    publish,
  );
  vi.useFakeTimers();
  try {
    await store.sync(phone, 0, 50);
    await store.send({ id: "legacy", from: "agent", text: "hi" });
    const legacy = new DatabaseSync(join(root, "channel/channel.db"));
    try {
      legacy
        .prepare("UPDATE channel_message SET sender = ?")
        .run("🦦".repeat(300));
    } finally {
      legacy.close();
    }
    doorbell.close();
    const running = new ChannelDoorbell(
      store,
      new ActivityTracker(),
      senderKey,
      new Set([phone]),
      publish,
    );
    try {
      await vi.advanceTimersByTimeAsync(1_000);
      const event = publish.mock.calls[0]![0];
      const key = nip44.v2.utils.getConversationKey(phoneKey, event.pubkey);
      expect(JSON.parse(nip44.v2.decrypt(event.content, key)).title).toBe(
        "🦦".repeat(256),
      );
    } finally {
      running.close();
    }
  } finally {
    doorbell.close();
    await store.close();
    vi.useRealTimers();
    await rm(root, { recursive: true, force: true });
  }
});

it("rings once per channel, in order, and announces channel changes", async () => {
  const root = await mkdtemp(join(tmpdir(), "hermex-doorbell-test-"));
  const phoneKey = generateSecretKey();
  const phone = getPublicKey(phoneKey);
  const tracker = new ActivityTracker();
  const seen = vi.fn();
  tracker.subscribe(seen);
  const store = new ChannelStore(root);
  let doorbell: ChannelDoorbell | undefined;
  vi.useFakeTimers();
  try {
    const events: NostrEvent[] = [];
    doorbell = new ChannelDoorbell(
      store,
      tracker,
      generateSecretKey(),
      new Set([phone]),
      async (event) => void events.push(event),
    );
    await store.sync(phone, 0, 50);
    await store.createChannel({ id: "garden", name: "Garden", purpose: "" });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(seen.mock.calls).toEqual([[{ type: "channel.updated", seq: 0 }]]);
    for (const [id, channel] of [
      ["1", "phone"],
      ["2", "garden"],
      ["3", "phone"],
      ["4", "garden"],
    ] as const)
      await store.send({ id, channel, from: "agent", text: id });
    await vi.advanceTimersByTimeAsync(5_000);
    const bells = events.map(
      ({ content, pubkey }) =>
        JSON.parse(
          nip44.v2.decrypt(
            content,
            nip44.v2.utils.getConversationKey(phoneKey, pubkey),
          ),
        ) as Record<string, unknown>,
    );
    expect(
      bells.map(({ seq, channel, title }) => [seq, channel, title]),
    ).toEqual([
      [3, "phone", "Hermes"],
      [4, "garden", "Garden · Hermes"],
    ]);
  } finally {
    doorbell?.close();
    vi.useRealTimers();
    await store.close();
    await rm(root, { recursive: true, force: true });
  }
});
