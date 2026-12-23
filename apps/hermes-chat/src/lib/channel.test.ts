import "fake-indexeddb/auto";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  HermesChannelMessage,
  HermesChannelSyncResult,
} from "@contexcgi/protocol";
import {
  ChannelSync,
  openChannelDatabase,
  unreadChannelMessages,
  type ChannelClient,
} from "./channel";

const message = (
  seq: number,
  id = `agent-${seq}`,
  from: "agent" | "client" = "agent",
): HermesChannelMessage => ({ seq, id, from, text: id, at: seq, files: [] });
const page = (
  storeId: string,
  latestSeq: number,
  ...messages: HermesChannelMessage[]
): HermesChannelSyncResult => ({ storeId, latestSeq, messages });
const fake = () => ({
  syncChannel: vi.fn<ChannelClient["syncChannel"]>(),
  sendChannelMessage: vi.fn<ChannelClient["sendChannelMessage"]>(),
});
let dbId = 0;
const database = () => openChannelDatabase(`channel-test-${++dbId}`);

afterEach(() => vi.restoreAllMocks());

describe("ChannelSync", () => {
  it("pages by cursor and coalesces triggers during sync into one additional pass", async () => {
    const db = database();
    const client = fake();
    let deliver!: (result: HermesChannelSyncResult) => void;
    client.syncChannel
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            deliver = resolve;
          }),
      )
      .mockResolvedValueOnce(page("first", 2, message(2)))
      .mockResolvedValueOnce(page("first", 3, message(3)));
    const channel = new ChannelSync("bridge", db);
    channel.setClient(client);
    await vi.waitFor(() => expect(client.syncChannel).toHaveBeenCalledTimes(1));
    const inFlight = channel.trigger();
    expect(channel.trigger()).toBe(inFlight);
    expect(channel.trigger()).toBe(inFlight);
    deliver(page("first", 2, message(1)));
    await inFlight;
    expect(client.syncChannel.mock.calls).toEqual([[0], [1], [2]]);
    expect(channel.snapshot().messages.map((item) => item.seq)).toEqual([
      1, 2, 3,
    ]);
    expect(unreadChannelMessages(channel.snapshot())).toBe(3);
    await channel.markSeen();
    expect(unreadChannelMessages(channel.snapshot())).toBe(0);

    const restored = new ChannelSync("bridge", db);
    client.syncChannel.mockResolvedValueOnce(page("first", 3));
    restored.setClient(client);
    await restored.trigger();
    expect(client.syncChannel).toHaveBeenLastCalledWith(3);
    expect(unreadChannelMessages(restored.snapshot())).toBe(0);
    expect(restored.snapshot().messages).toEqual(channel.snapshot().messages);
    (await db).close();
  });

  it("aborts messages and cursor together when a write fails", async () => {
    const db = database();
    const client = fake();
    client.syncChannel.mockResolvedValue(page("store", 1, message(1)));
    const oldPut = IDBObjectStore.prototype.put;
    const fail = vi
      .spyOn(IDBObjectStore.prototype, "put")
      .mockImplementation(function (this: IDBObjectStore, value, key) {
        if (Array.isArray(key) && key[0] === "cursor")
          throw new Error("simulated interruption");
        return oldPut.call(this, value, key);
      });
    const channel = new ChannelSync("bridge", db);
    channel.setClient(client);
    await channel.trigger();
    expect(channel.snapshot().messages).toEqual([]);
    expect(channel.snapshot().cursor).toBeNull();
    fail.mockRestore();
    const restored = new ChannelSync("bridge", db);
    await vi.waitFor(() =>
      expect(restored.snapshot()).not.toBe(channel.snapshot()),
    );
    restored.setClient(client);
    await restored.trigger();
    expect(client.syncChannel.mock.calls).toEqual([[0], [0]]);
    expect(restored.snapshot().messages).toEqual([message(1)]);
    (await db).close();
  });

  it("starts at zero on store replacement and keeps other bridges isolated", async () => {
    const db = database();
    const client = fake();
    client.syncChannel
      .mockResolvedValueOnce(page("old", 2, message(1), message(2)))
      .mockResolvedValueOnce(page("new", 1))
      .mockResolvedValueOnce(page("new", 1, message(1, "replacement")));
    const channel = new ChannelSync("a", db);
    channel.setClient(client);
    await channel.trigger();
    await channel.markSeen();
    await channel.trigger();
    expect(client.syncChannel.mock.calls).toEqual([[0], [2], [0]]);
    expect(channel.snapshot().messages).toEqual([message(1, "replacement")]);
    expect(unreadChannelMessages(channel.snapshot())).toBe(1);
    const other = new ChannelSync("b", db);
    const otherClient = fake();
    otherClient.syncChannel.mockResolvedValue(page("unrelated", 0));
    other.setClient(otherClient);
    await other.trigger();
    expect(otherClient.syncChannel).toHaveBeenCalledWith(0);
    expect(other.snapshot().messages).toEqual([]);
    (await db).close();
  });

  it("quietly disables channel on old bridges until reconnect", async () => {
    const db = database();
    const oldBridge = fake();
    oldBridge.syncChannel.mockRejectedValue(
      new Error("Unknown tool: hermes.channel.sync"),
    );
    const channel = new ChannelSync("bridge", db);
    channel.setClient(oldBridge);
    await channel.trigger();
    expect(channel.snapshot().availability).toBe("unavailable");
    await channel.trigger();
    await channel.trigger();
    expect(oldBridge.syncChannel).toHaveBeenCalledTimes(1);
    const newClient = fake();
    newClient.syncChannel.mockResolvedValue(page("available", 0));
    channel.setClient(newClient);
    await channel.trigger();
    expect(channel.snapshot().availability).toBe("available");
    (await db).close();
  });

  it("retains failed replies across restart and retries with the exact same id", async () => {
    const db = database();
    const client = fake();
    client.syncChannel.mockResolvedValue(page("store", 0));
    client.sendChannelMessage.mockRejectedValueOnce(new Error("offline"));
    const channel = new ChannelSync("bridge", db);
    channel.setClient(client);
    await channel.trigger();
    await channel.enqueue("reply", ["upload-id"]);
    await vi.waitFor(() => expect(channel.snapshot().sending.size).toBe(0));
    const id = channel.snapshot().replies[0]?.id;
    if (!id) throw new Error("Failed reply was not retained");
    expect(client.sendChannelMessage).toHaveBeenCalledWith({
      id,
      text: "reply",
      fileIds: ["upload-id"],
    });

    const restored = new ChannelSync("bridge", db);
    restored.setClient(client);
    await restored.trigger();
    expect(restored.snapshot().replies[0]?.id).toBe(id);
    const delivered = message(1, id, "client");
    client.sendChannelMessage.mockResolvedValueOnce({ message: delivered });
    client.syncChannel.mockResolvedValueOnce(page("store", 1, delivered));
    await restored.retry(id);
    expect(client.sendChannelMessage.mock.calls[0]).toEqual(
      client.sendChannelMessage.mock.calls[1],
    );
    expect(restored.snapshot().replies).toEqual([]);
    expect(restored.snapshot().messages).toEqual([delivered]);
    expect(unreadChannelMessages(restored.snapshot())).toBe(0);
    (await db).close();
  });
});
