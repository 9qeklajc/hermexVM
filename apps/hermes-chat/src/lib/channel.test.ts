import "fake-indexeddb/auto";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  HermesChannelMessage,
  HermesChannelSyncResult,
} from "@contexcgi/protocol";
import {
  CHANNEL_WINDOW,
  ChannelSync,
  deleteChannelDatabase,
  openChannelDatabase,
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
  readChannelFile: vi.fn<ChannelClient["readChannelFile"]>(),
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
    const channel = new ChannelSync(db);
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
    expect(channel.snapshot().unread).toBe(3);
    await channel.markSeen();
    expect(channel.snapshot().unread).toBe(0);

    const restored = new ChannelSync(db);
    client.syncChannel.mockResolvedValueOnce(page("first", 3));
    restored.setClient(client);
    await restored.trigger();
    expect(client.syncChannel).toHaveBeenLastCalledWith(3);
    expect(restored.snapshot().unread).toBe(0);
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
        if (key === "cursor") throw new Error("simulated interruption");
        return oldPut.call(this, value, key);
      });
    const channel = new ChannelSync(db);
    channel.setClient(client);
    await channel.trigger();
    expect(channel.snapshot().messages).toEqual([]);
    expect(channel.snapshot().cursor).toBeNull();
    fail.mockRestore();
    const restored = new ChannelSync(db);
    await vi.waitFor(() =>
      expect(restored.snapshot()).not.toBe(channel.snapshot()),
    );
    restored.setClient(client);
    await restored.trigger();
    expect(client.syncChannel.mock.calls).toEqual([[0], [0]]);
    expect(restored.snapshot().messages).toEqual([message(1)]);
    (await db).close();
  });

  it("starts at zero on store replacement and keeps other namespaces isolated", async () => {
    const db = database();
    const client = fake();
    client.syncChannel
      .mockResolvedValueOnce(page("old", 2, message(1), message(2)))
      .mockResolvedValueOnce(page("new", 1))
      .mockResolvedValueOnce(page("new", 1, message(1, "replacement")));
    const channel = new ChannelSync(db);
    channel.setClient(client);
    await channel.trigger();
    await channel.markSeen();
    await channel.trigger();
    expect(client.syncChannel.mock.calls).toEqual([[0], [2], [0]]);
    expect(channel.snapshot().messages).toEqual([message(1, "replacement")]);
    expect(channel.snapshot().unread).toBe(1);
    const other = new ChannelSync(database());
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
      new Error("Tool hermes.channel.sync not found"),
    );
    const channel = new ChannelSync(db);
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
    const channel = new ChannelSync(db);
    channel.setClient(client);
    await channel.trigger();
    await channel.enqueue("reply", ["upload-id"]);
    await vi.waitFor(() => expect(channel.snapshot().sending.size).toBe(0));
    const id = channel.snapshot().replies[0]?.id;
    if (!id) throw new Error("Failed reply was not retained");
    expect(channel.snapshot().errors.get(id)).toBe("offline");
    expect(client.sendChannelMessage).toHaveBeenCalledWith({
      id,
      text: "reply",
      fileIds: ["upload-id"],
    });

    const restored = new ChannelSync(db);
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
    expect(restored.snapshot().unread).toBe(0);
    (await db).close();
  });

  it("sends an ordered batch one by one and holds the rest after a failure", async () => {
    const db = database();
    const client = fake();
    client.syncChannel.mockResolvedValue({
      ...page("order", 0),
      agent: { model: "glm", provider: "custom", busy: true },
    });
    let arrive!: () => void;
    client.sendChannelMessage
      .mockImplementationOnce(
        ({ id }) =>
          new Promise((resolve) => {
            arrive = () => resolve({ message: message(1, id, "client") });
          }),
      )
      .mockRejectedValue(new Error("offline"));
    const channel = new ChannelSync(db);
    channel.setClient(client);
    await channel.trigger();
    expect(channel.snapshot().agent?.model).toBe("glm");

    const texts = () =>
      client.sendChannelMessage.mock.calls.map(([input]) => input.text);
    await channel.enqueueInOrder(["/stop", "/model a", "later"]);
    await vi.waitFor(() => expect(texts()).toEqual(["/stop"]));
    arrive();
    await vi.waitFor(() => expect(channel.snapshot().errors.size).toBe(1));
    expect(texts()).toEqual(["/stop", "/model a"]);

    const restored = new ChannelSync(db);
    await vi.waitFor(() =>
      expect(restored.snapshot().replies.map((reply) => reply.text)).toEqual([
        "/stop",
        "/model a",
        "later",
      ]),
    );
    (await db).close();
  });

  it("keeps a bounded window, pages older messages and counts unread by index", async () => {
    const db = database();
    const client = fake();
    const total = CHANNEL_WINDOW * 2 + 30;
    const all = Array.from({ length: total }, (_, index) =>
      message(index + 1, `m-${index + 1}`, index % 10 ? "agent" : "client"),
    );
    client.syncChannel.mockImplementation((after) =>
      Promise.resolve(page("s", total, ...all.slice(after, after + 50))),
    );
    const channel = new ChannelSync(db);
    channel.setClient(client);
    await channel.trigger();
    expect(channel.snapshot().messages).toEqual(all.slice(-CHANNEL_WINDOW));
    expect(channel.snapshot().hasOlder).toBe(true);
    expect(channel.snapshot().unread).toBe(207);

    const restored = new ChannelSync(db);
    await vi.waitFor(() => expect(restored.snapshot().unread).toBe(207));
    expect(restored.snapshot().messages).toEqual(all.slice(-CHANNEL_WINDOW));
    await Promise.all([restored.loadOlder(), restored.loadOlder()]);
    expect(restored.snapshot().messages).toEqual(all.slice(30));
    await restored.loadOlder();
    expect(restored.snapshot().messages).toEqual(all);
    expect(restored.snapshot().hasOlder).toBe(false);
    (await db).close();
  });

  it("abandons work of a replaced client and continues on the current one", async () => {
    const db = database();
    const stuck = fake();
    stuck.syncChannel.mockResolvedValueOnce(page("s", 0));
    const channel = new ChannelSync(db);
    channel.setClient(stuck);
    await channel.trigger();
    const never = new Promise<never>(() => {});
    stuck.syncChannel.mockReturnValue(never);
    stuck.sendChannelMessage.mockReturnValue(never);
    void channel.trigger();
    await channel.enqueue("reply", []);
    await vi.waitFor(() => expect(channel.snapshot().sending.size).toBe(1));

    const current = fake();
    current.syncChannel.mockResolvedValue(page("s", 1, message(1)));
    channel.setClient(current);
    await vi.waitFor(() =>
      expect(channel.snapshot().messages).toEqual([message(1)]),
    );
    expect(channel.snapshot().sending.size).toBe(0);
    expect(channel.snapshot().replies).toHaveLength(1);
    expect(stuck.syncChannel).toHaveBeenCalledTimes(2);
    (await db).close();
  });

  it("rejects oversized UTF-8 before saving and discards a failed reply for good", async () => {
    const db = database();
    const client = fake();
    client.syncChannel.mockResolvedValue(page("s", 0));
    client.sendChannelMessage.mockRejectedValue(new Error("upload expired"));
    const channel = new ChannelSync(db);
    channel.setClient(client);
    await expect(channel.enqueue("é".repeat(131_073), [])).rejects.toThrow(
      "256 KB",
    );
    expect(channel.snapshot().replies).toEqual([]);
    await channel.enqueue("é".repeat(131_072), []);
    const id = channel.snapshot().replies[0]!.id;
    await vi.waitFor(() =>
      expect(channel.snapshot().errors.get(id)).toBe("upload expired"),
    );
    await channel.discard(id);
    expect(channel.snapshot().replies).toEqual([]);
    const restored = new ChannelSync(db);
    restored.setClient(client);
    await restored.trigger();
    expect(restored.snapshot().replies).toEqual([]);
    (await db).close();
  });

  it("deletes one namespace while it is open, then every namespace", async () => {
    const client = fake();
    client.syncChannel.mockResolvedValue(page("s", 1, message(1)));
    const open = async (name: string) => {
      const channel = new ChannelSync(openChannelDatabase(name));
      channel.setClient(client);
      await channel.trigger();
      channel.setClient(null);
      return channel;
    };
    const load = async (name: string) => {
      const db = await openChannelDatabase(name);
      const count = db.transaction("messages").objectStore("messages").count();
      await new Promise((resolve) => (count.onsuccess = resolve));
      return count.result;
    };
    await open("wiped");
    await open("kept");
    await deleteChannelDatabase("wiped");
    expect(await load("wiped")).toBe(0);
    expect(await load("kept")).toBe(1);
    await deleteChannelDatabase();
    expect(await load("kept")).toBe(0);
  });
});
