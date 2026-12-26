import "fake-indexeddb/auto";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  HermesChannel,
  HermesChannelMessage,
  HermesChannelSyncResult,
} from "@contexcgi/protocol";
import {
  CHANNEL_WINDOW,
  channelList,
  ChannelSync,
  channelView,
  deleteChannelDatabase,
  newChannelId,
  openChannelDatabase,
  type ChannelClient,
} from "./channel";

const message = (
  seq: number,
  id = `agent-${seq}`,
  from: "agent" | "client" = "agent",
  channel = "phone",
): HermesChannelMessage => ({
  ...{ seq, id, from, channel, text: id, at: seq, files: [] },
});
const page = (
  storeId: string,
  latestSeq: number,
  ...messages: HermesChannelMessage[]
): HermesChannelSyncResult => ({ storeId, latestSeq, messages });
const fake = () => ({
  syncChannel: vi.fn<ChannelClient["syncChannel"]>(),
  sendChannelMessage: vi.fn<ChannelClient["sendChannelMessage"]>(),
  readChannelFile: vi.fn<ChannelClient["readChannelFile"]>(),
  readFile: vi.fn<ChannelClient["readFile"]>(),
  directRoute: vi.fn<ChannelClient["directRoute"]>(),
  saveChannel: vi.fn<ChannelClient["saveChannel"]>(),
  answerChannelRequest: vi.fn<ChannelClient["answerChannelRequest"]>(),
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
    expect(client.syncChannel.mock.calls).toEqual([
      [0, 0, undefined, 0],
      [1, 0, undefined, 0],
      [2, 0, undefined, 0],
    ]);
    expect(channel.snapshot().messages.map((item) => item.seq)).toEqual([
      1, 2, 3,
    ]);
    expect(channel.snapshot().unread).toBe(3);
    await channel.markSeen(2, "phone", "retired");
    await channel.markSeen(2, "other", "first");
    expect(channel.snapshot().unread).toBe(3);
    await channel.markSeen(2);
    await channel.markSeen(1);
    expect(channel.snapshot().unread).toBe(1);
    await channel.markSeen();
    expect(channel.snapshot().unread).toBe(0);

    const restored = new ChannelSync(db);
    client.syncChannel.mockResolvedValueOnce(page("first", 3));
    restored.setClient(client);
    await restored.trigger();
    expect(client.syncChannel).toHaveBeenLastCalledWith(3, 0, undefined, 0);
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
    expect(client.syncChannel.mock.calls).toEqual([
      [0, 0, undefined, 0],
      [0, 0, undefined, 0],
    ]);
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
    expect(client.syncChannel.mock.calls).toEqual([
      [0, 0, undefined, 0],
      [2, 0, undefined, 0],
      [0, 0, undefined, 0],
    ]);
    expect(channel.snapshot().messages).toEqual([message(1, "replacement")]);
    expect(channel.snapshot().unread).toBe(1);
    const other = new ChannelSync(database());
    const otherClient = fake();
    otherClient.syncChannel.mockResolvedValue(page("unrelated", 0));
    other.setClient(otherClient);
    await other.trigger();
    expect(otherClient.syncChannel).toHaveBeenCalledWith(0, 0, undefined, 0);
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
    await channel.enqueue("phone", "reply", ["upload-id"]);
    await vi.waitFor(() => expect(channel.snapshot().sending.size).toBe(0));
    const id = channel.snapshot().replies[0]?.id;
    if (!id) throw new Error("Failed reply was not retained");
    expect(channel.snapshot().errors.get(id)).toBe("offline");
    expect(client.sendChannelMessage).toHaveBeenCalledWith({
      id,
      channel: "phone",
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
    expect(channel.snapshot().agents.phone?.model).toBe("glm");

    const texts = () =>
      client.sendChannelMessage.mock.calls.map(([input]) => input.text);
    await channel.enqueueInOrder("phone", ["/stop", "/model a", "later"]);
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
    const release = restored.pin(restored.snapshot().viewed);
    client.syncChannel.mockResolvedValue(
      page("s", total + 1, message(total + 1)),
    );
    restored.setClient(client);
    await restored.trigger();
    expect(restored.snapshot().messages[0]?.seq).toBe(1);
    release();
    expect(restored.snapshot().messages).toHaveLength(CHANNEL_WINDOW);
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
    await channel.enqueue("phone", "reply", []);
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
    await expect(
      channel.enqueue("phone", "é".repeat(131_073), []),
    ).rejects.toThrow("256 KB");
    expect(channel.snapshot().replies).toEqual([]);
    await channel.enqueue("phone", "é".repeat(131_072), []);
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

  const channelOf = (id: string, change = {}): HermesChannel => ({
    ...{ id, name: id, purpose: "", createdAt: 1, createdBy: "user" },
    ...change,
  });
  const garden = channelOf("garden");
  const main = channelOf("phone", { name: "Main" });

  it("keeps messages, unread counts and the seen position apart by channel", async () => {
    const db = database();
    const client = fake();
    client.syncChannel
      .mockResolvedValueOnce({
        ...page(
          "s",
          4,
          message(1),
          message(2, "g2", "agent", "garden"),
          message(3, "g3", "agent", "garden"),
          message(4),
        ),
        ...{ channels: [main, garden], channelsSeq: 2 },
        agents: { garden: { busy: true } },
      })
      .mockResolvedValue({ ...page("s", 4), channelsSeq: 2 });
    const sync = new ChannelSync(db);
    sync.setClient(client);
    await sync.trigger();
    // Channels came with the first page, so one more page confirms the end.
    expect(client.syncChannel.mock.calls).toEqual([
      [0, 0, undefined, 0],
      [4, 2, undefined, 0],
    ]);
    const unread = (engine: ChannelSync) => {
      const { unread, summaries } = engine.snapshot();
      return [
        unread,
        ...[...summaries].map(([id, summary]) => [id, summary.unread]),
      ];
    };
    expect(unread(sync)).toEqual([4, ["phone", 2], ["garden", 2]]);
    expect(channelView(sync.snapshot(), "phone").messages).toHaveLength(2);
    expect(channelView(sync.snapshot(), "garden").loaded).toBe(false);

    await sync.view("garden");
    const view = channelView(sync.snapshot(), "garden");
    expect(view.messages.map(({ id }) => id)).toEqual(["g2", "g3"]);
    await sync.markSeen();
    expect(unread(sync)).toEqual([2, ["phone", 2], ["garden", 0]]);

    // Another channel's message counts there and leaves this view alone.
    client.syncChannel.mockResolvedValue({
      ...page("s", 5, message(5)),
      channelsSeq: 2,
    });
    await sync.trigger();
    expect(sync.snapshot().messages).toHaveLength(2);
    expect(unread(sync)[0]).toBe(3);
    expect(channelList(sync.snapshot()).active[0]?.id).toBe("phone");

    const restored = new ChannelSync(db);
    await vi.waitFor(() =>
      expect(unread(restored)).toEqual([3, ["phone", 3], ["garden", 0]]),
    );
    (await db).close();
  });

  it("creates a channel, sends to it and hides it when archived", async () => {
    const db = database();
    const client = fake();
    client.syncChannel.mockResolvedValue({ ...page("s", 0), channelsSeq: 1 });
    const sync = new ChannelSync(db);
    sync.setClient(client);
    await sync.trigger();
    client.saveChannel.mockResolvedValue({ channel: garden });
    client.syncChannel
      .mockResolvedValueOnce({
        ...{ ...page("s", 0), channels: [garden], channelsSeq: 2 },
      })
      .mockResolvedValue({ ...page("s", 0), channelsSeq: 2 });
    await sync.saveChannel({ id: "garden", name: "garden" });
    expect(channelView(sync.snapshot(), "garden").channel).toEqual(garden);
    client.sendChannelMessage.mockRejectedValue(new Error("archived"));
    await sync.enqueue("garden", "water", []);
    await vi.waitFor(() => expect(sync.snapshot().errors.size).toBe(1));
    expect(client.sendChannelMessage).toHaveBeenCalledWith(
      expect.objectContaining({ channel: "garden", text: "water" }),
    );
    expect(channelView(sync.snapshot(), "garden").replies).toHaveLength(1);
    expect(channelView(sync.snapshot(), "phone").replies).toHaveLength(0);

    const archived = { ...garden, archivedAt: 9 };
    client.syncChannel
      .mockResolvedValueOnce({
        ...page("s", 1, message(1, "g1", "agent", "garden")),
        ...{ channels: [archived], channelsSeq: 3 },
      })
      .mockResolvedValue({ ...page("s", 1), channelsSeq: 3 });
    await sync.trigger();
    const list = channelList(sync.snapshot());
    expect(list.active.map(({ id }) => id)).toEqual(["phone"]);
    expect(list.archived).toEqual([archived]);
    expect(sync.snapshot().unread).toBe(0);
    (await db).close();
  });

  it("falls back to Main on a bridge without channels and holds back other replies", async () => {
    const db = database();
    const client = fake();
    const unnamed = { ...message(1), channel: undefined };
    client.syncChannel.mockResolvedValueOnce({
      ...page("s", 1, unnamed),
      agent: { busy: false, model: "m" },
    });
    const sync = new ChannelSync(db);
    sync.setClient(client);
    await sync.trigger();
    const state = sync.snapshot();
    expect(state.multiple).toBe(false);
    expect(state.channels.map(({ name }) => name)).toEqual(["Main"]);
    expect(state.messages).toEqual([message(1)]);
    expect(state.agents.phone?.model).toBe("m");
    await sync.enqueue("garden", "not for Main", []);
    await vi.waitFor(() => expect(sync.snapshot().errors.size).toBe(1));
    expect(client.sendChannelMessage).not.toHaveBeenCalled();
    (await db).close();
  });

  it("upgrades a database from before channels", async () => {
    const name = `channel-test-${++dbId}`;
    await new Promise<void>((resolve, reject) => {
      const old = indexedDB.open(`hermex-agent-channel-${name}`, 1);
      old.onerror = () => reject(old.error);
      old.onupgradeneeded = () => {
        const messages = old.result.createObjectStore("messages", {
          keyPath: "seq",
        });
        messages.createIndex("from", ["from", "seq"]);
        const unnamed = { ...message(1), channel: undefined };
        messages.put(unnamed);
        messages.put(message(2, "g", "agent", "garden")); // From a new bridge.
        messages.put(message(3));
        const replies = old.result.createObjectStore("replies", {
          keyPath: "id",
        });
        replies.put({ id: "r", text: "unsent", at: 1 });
        const state = old.result.createObjectStore("state");
        state.put({ storeId: "s", seq: 3 }, "cursor");
        state.put({ storeId: "s", seq: 2 }, "seen");
      };
      old.onsuccess = () => {
        old.result.close();
        resolve();
      };
    });
    const db = openChannelDatabase(name);
    const sync = new ChannelSync(db);
    await vi.waitFor(() => expect(sync.snapshot().unread).toBe(1));
    expect(sync.snapshot().messages).toEqual([message(1), message(3)]);
    expect(channelView(sync.snapshot(), "phone").replies).toHaveLength(1);
    const client = fake();
    client.syncChannel
      .mockResolvedValueOnce({
        ...{ ...page("s", 3), channels: [main, garden], channelsSeq: 2 },
      })
      .mockResolvedValue({ ...page("s", 3), channelsSeq: 2 });
    sync.setClient(client);
    await sync.trigger();
    // The old position covers every channel.
    expect(sync.snapshot().summaries.get("garden")).toMatchObject({
      unread: 0,
      last: { id: "g" },
    });
    (await db).close();
  });

  it("picks an id that no channel uses", () => {
    const taken = [main, garden, channelOf("garden-2")];
    expect(newChannelId("Garden!", taken)).toBe("garden-3");
    expect(newChannelId("Phone", taken)).toBe("phone-2");
    expect(newChannelId("Дом", taken)).toBe("channel");
    const long = "a".repeat(40);
    expect(newChannelId(long, [channelOf("a".repeat(32))])).toBe(
      `${"a".repeat(30)}-2`,
    );
  });
});
