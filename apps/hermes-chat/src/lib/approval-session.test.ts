import { getPublicKey } from "nostr-tools";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  HermesChannelRequest,
  HermesChatEvent,
} from "@contexcgi/protocol";
import type { ApprovalNotice } from "./approval-notice";
import {
  ApprovalSession,
  type ApprovalAccount,
  type ApprovalClient,
} from "./approval-session";

const secret = (byte: number) => new Uint8Array(32).fill(byte);
const config = {
  privateKey: "03".repeat(32),
  serverPubkey: getPublicKey(secret(2)),
  relays: ["ws://127.0.0.1:1"],
};
const identity = {
  bridgePubkey: config.serverPubkey,
  clientPubkey: getPublicKey(secret(3)),
};

/** A bridge with the rules of channel-store.ts for requests. */
class FakeBridge {
  storeId = "store";
  rows: { rev: number; request: HermesChannelRequest }[] = [];
  rev = 0;
  names: Record<string, string> = { phone: "Main", garden: "Garden" };
  answers: unknown[] = [];
  open(id: string, change: Partial<HermesChannelRequest> = {}) {
    this.set({
      ...{ id, messageId: `m-${id}`, channel: "phone", kind: "approval" },
      ...{ body: `rm ${id}`, state: "open" },
      choices: ["once", "always", "deny"].map((c) => ({ id: c, label: c })),
      ...{ openedAt: Date.now(), expiresAt: Date.now() + 60_000 },
      ...change,
    });
  }
  set(request: HermesChannelRequest) {
    this.rows = this.rows.filter((row) => row.request.id !== request.id);
    this.rows.push({ rev: ++this.rev, request });
  }
  change(id: string, change: Partial<HermesChannelRequest>) {
    const row = this.rows.find((item) => item.request.id === id)!;
    this.set({ ...row.request, ...change });
  }
  syncChannel = vi.fn<ApprovalClient["syncChannel"]>(
    async (_after, channelsAfter = 0, _limit, requestsAfter = 0) => {
      const page = this.rows
        .filter((row) => row.rev > requestsAfter)
        .slice(0, 2);
      return {
        ...{ storeId: this.storeId, messages: [], latestSeq: 0 },
        channelsSeq: 1,
        ...(channelsAfter < 1
          ? {
              channels: Object.entries(this.names).map(([id, name]) => ({
                ...{ id, name, purpose: "", createdAt: 0 },
                createdBy: "user" as const,
              })),
            }
          : {}),
        ...(page.length ? { requests: page.map((row) => row.request) } : {}),
        requestsSeq: page.at(-1)?.rev ?? requestsAfter,
        now: Date.now(),
      };
    },
  );
  answerChannelRequest = vi.fn<ApprovalClient["answerChannelRequest"]>(
    async ({ id, choices }) => {
      this.answers.push([id, choices]);
      const { request } = this.rows.find((row) => row.request.id === id)!;
      const accepted =
        request.state === "open" && request.expiresAt! > Date.now();
      if (accepted)
        this.change(id, { state: "answering", answer: { choices } });
      return { accepted, request };
    },
  );
  approve = vi.fn<ApprovalClient["approve"]>(async (_a, _c, _r, choice) => ({
    choice,
  }));
  events: HermesChatEvent[] = [];
  aborted = 0;
  watchTurn = vi.fn<ApprovalClient["watchTurn"]>(async () => ({
    events: (async function* (events) {
      yield* events;
      await new Promise(() => {});
    })(this.events),
    result: new Promise<never>(() => {}),
    abort: async () => void this.aborted++,
  }));
  connect = vi.fn(async () => {});
  close = vi.fn(async () => {});
}

let bridge: FakeBridge;
let account: ApprovalAccount | null;
let session: ApprovalSession;
const saveCursor = vi.fn();
const create = vi.fn(() => bridge as ApprovalClient);
const start = () => new ApprovalSession(() => account, saveCursor, create);
const shown = async (id: string) =>
  (await session.open(0)).approvals.find((item) => item.requestId === id)!;

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  bridge = new FakeBridge();
  account = { ...identity, config };
  session = start();
});
afterEach(() => vi.useRealTimers());

describe("what is open", () => {
  it("lists open approvals of every channel and what only the app can answer", async () => {
    bridge.open("a");
    bridge.open("b", { channel: "garden" });
    bridge.open("done", { state: "answered" });
    bridge.open("late", { expiresAt: Date.now() });
    bridge.open("ask", { kind: "clarify", channel: "kitchen" });
    const { approvals, asking } = await session.open(7);
    expect(
      approvals.map(({ requestId, from, body }) => [requestId, from, body]),
    ).toEqual([
      ["a", "Main", "rm a"],
      ["b", "Garden", "rm b"],
    ]);
    expect(asking).toEqual(["kitchen"]);
    expect(bridge.syncChannel.mock.calls[0]).toEqual([7, 0, 1, 0]);
    // Reading again is one short page, and shows what ended meanwhile.
    bridge.change("a", { state: "answered" });
    bridge.syncChannel.mockClear();
    expect((await session.open(7)).approvals.map((a) => a.requestId)).toEqual([
      "b",
    ]);
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("tells channels with the same name apart", async () => {
    bridge.names = { phone: "Main", garden: "Main" };
    bridge.open("b", { channel: "garden" });
    expect((await shown("b")).from).toBe("Main (garden)");
  });

  it("goes on where nothing was open, unless the store is another one", async () => {
    bridge.open("a");
    await session.open(0);
    expect(saveCursor).not.toHaveBeenCalled();
    bridge.change("a", { state: "closed" });
    await session.open(0);
    expect(saveCursor).toHaveBeenLastCalledWith("store", 2);

    account!.cursor = { storeId: "store", seq: 2 };
    session = start();
    bridge.open("b");
    bridge.syncChannel.mockClear();
    expect((await session.open(0)).approvals).toHaveLength(1);
    expect(bridge.syncChannel.mock.calls[0]![3]).toBe(2);

    account!.cursor = { storeId: "store", seq: 99 };
    bridge.storeId = "new";
    session = start();
    expect((await session.open(0)).approvals).toHaveLength(1);
  });

  it("fails with a bridge that does not know requests", async () => {
    bridge.syncChannel.mockResolvedValue({
      ...{ storeId: "s", messages: [], latestSeq: 0 },
    });
    await expect(session.open(0)).rejects.toThrow();
  });
});

describe("answer", () => {
  it("reaches exactly the request that was shown, with either choice", async () => {
    for (const id of ["a", "b", "c"]) bridge.open(id);
    const [b, c] = [await shown("b"), await shown("c")];
    const results = [session.answer(b, "deny"), session.answer(c, "once")];
    expect(await Promise.all(results)).toEqual(["accepted", "accepted"]);
    expect(bridge.answers).toEqual(
      expect.arrayContaining([
        ["b", ["deny"]],
        ["c", ["once"]],
      ]),
    );
    expect(bridge.answers).toHaveLength(2);
    expect((await session.open(0)).approvals.map((a) => a.requestId)).toEqual([
      "a",
    ]);
  });

  it("sends only once or deny, and nothing twice", async () => {
    bridge.open("a");
    const a = await shown("a");
    for (const choice of ["always", "session", "", "yes"])
      expect(await session.answer(a, choice)).toBe("changed");
    const taps = [session.answer(a, "once"), session.answer(a, "deny")];
    expect(await Promise.all(taps)).toEqual(["accepted", "closed"]);
    expect(await session.answer(a, "once")).toBe("unconfirmed");
    expect(bridge.answers).toEqual([["a", ["once"]]]);
  });

  it("sends nothing for a request that ended or is not the one shown", async () => {
    const cases: [Partial<HermesChannelRequest>, string][] = [
      [{ state: "answered" }, "closed"],
      [{ state: "answering" }, "closed"],
      [{ state: "closed" }, "closed"],
      [{ state: "expired" }, "expired"],
      [{ expiresAt: 1 }, "expired"],
      [{ body: "rm -rf ~" }, "changed"],
      [{ channel: "garden" }, "changed"],
      [{ choices: [{ id: "deny", label: "x" }] }, "changed"],
      [{ kind: "confirm" }, "expired"],
    ];
    for (const [change, result] of cases) {
      const id = JSON.stringify(change);
      bridge.open(id);
      const item = await shown(id);
      bridge.change(id, change);
      expect(await session.answer(item, "once"), id).toBe(result);
    }
    bridge.open("gone");
    const gone = await shown("gone");
    bridge.rows = [];
    bridge.storeId = "restored";
    expect(await session.answer(gone, "once")).toBe("closed");
    expect(bridge.answers).toEqual([]);
  });

  it("ends with the five minutes even if the bridge waits longer", async () => {
    bridge.open("a", { expiresAt: Date.now() + 3_600_000 });
    const a = await shown("a");
    vi.advanceTimersByTime(5 * 60_000);
    expect(await session.answer(a, "once")).toBe("expired");
    expect(bridge.answers).toEqual([]);
  });

  it("needs the account it was shown for", async () => {
    bridge.open("a");
    const a = await shown("a");
    account = null; // logout
    expect(await session.answer(a, "once")).toBe("unsent");
    account = {
      ...identity,
      config: { ...config, privateKey: "04".repeat(32) },
    };
    expect(await session.answer(a, "once")).toBe("unsent");
    account = { ...identity, bridgePubkey: "00".repeat(32), config };
    expect(await session.answer(a, "once")).toBe("unsent");
    expect(bridge.answers).toEqual([]);
    expect(bridge.close).toHaveBeenCalled();
  });

  it("does not send if the account changes while it reads", async () => {
    bridge.open("a");
    const a = await shown("a");
    const sync = bridge.syncChannel.getMockImplementation()!;
    bridge.syncChannel.mockImplementationOnce(async (...args) => {
      account = null;
      return sync(...args);
    });
    expect(await session.answer(a, "once")).toBe("unsent");
    expect(bridge.answers).toEqual([]);
  });

  it("says that nothing was sent while offline, and can be tapped again", async () => {
    bridge.open("a");
    const a = await shown("a");
    session.close();
    bridge.connect.mockImplementation(() => new Promise(() => {}));
    const offline = session.answer(a, "once");
    await vi.advanceTimersByTimeAsync(14_000);
    expect(await offline).toBe("unsent");
    bridge.connect.mockImplementation(async () => {});
    const sync = bridge.syncChannel.getMockImplementation()!;
    bridge.syncChannel.mockImplementation(() => new Promise(() => {}));
    const silent = session.answer(a, "once");
    await vi.advanceTimersByTimeAsync(16_000);
    expect(await silent).toBe("unsent");
    bridge.syncChannel.mockImplementation(sync);
    expect(bridge.answers).toEqual([]);
    expect(await session.answer(a, "once")).toBe("accepted");
  });

  it("connects and reads once more when a message was lost", async () => {
    bridge.open("a");
    bridge.connect.mockImplementationOnce(() => new Promise(() => {}));
    bridge.syncChannel.mockImplementationOnce(() => new Promise(() => {}));
    const open = session.open(0);
    await vi.advanceTimersByTimeAsync(16_000);
    expect((await open).approvals).toHaveLength(1);
    expect(create).toHaveBeenCalledTimes(3);
  });

  it("asks the bridge what became of an answer without a reply, and never repeats it", async () => {
    const lost = (then: () => void) =>
      bridge.answerChannelRequest.mockImplementationOnce(async () => {
        then();
        return new Promise(() => {});
      });
    const outcome = async (id: string, then: () => void) => {
      bridge.open(id);
      const item = await shown(id);
      lost(then);
      const result = session.answer(item, "once");
      await vi.advanceTimersByTimeAsync(20_000);
      return result;
    };
    const answering = (id: string, choice: string) => () =>
      bridge.change(id, { state: "answering", answer: { choices: [choice] } });
    expect(await outcome("a", answering("a", "once"))).toBe("accepted");
    expect(await outcome("b", answering("b", "deny"))).toBe("closed");
    expect(await outcome("c", () => {})).toBe("unconfirmed");
    expect(bridge.answerChannelRequest).toHaveBeenCalledTimes(3);
  });
});

describe("agent chat", () => {
  const source = { agentId: "default", chatId: "chat-1" };
  const notice: ApprovalNotice = {
    ...{ requestId: "srq-1/a", source, from: "Hermes", body: "rm x" },
    ...{ remainingMs: 60_000, later: false },
  };
  const request = (change: object = {}): HermesChatEvent => ({
    ...{ type: "approval.request", command: "rm x", requestId: "srq-1/a" },
    ...{ choices: ["once", "deny"], secondsLeft: 50, ...change },
  });
  const started: HermesChatEvent = {
    ...{ type: "chat.started", ...source, created: false },
  };

  it("is answered in its chat after the bridge showed the same request", async () => {
    bridge.events = [started, request({ requestId: "srq-0/a" }), request()];
    expect(await session.answer(notice, "deny")).toBe("accepted");
    expect(bridge.approve.mock.calls).toEqual([
      ["default", "chat-1", "srq-1/a", "deny"],
    ]);
    expect(bridge.aborted).toBe(1);
  });

  it("is not answered when the id now means something else, or nothing", async () => {
    bridge.events = [started, request({ command: "rm -rf ~" })];
    expect(await session.answer(notice, "once")).toBe("changed");
    bridge.events = [started];
    const gone = session.answer(notice, "once");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await gone).toBe("closed");
    bridge.events = [];
    const silent = session.answer(notice, "once");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await silent).toBe("unsent");
    expect(bridge.approve).not.toHaveBeenCalled();
  });

  it("reports late and unknown answers as such", async () => {
    bridge.events = [started, request()];
    bridge.approve.mockRejectedValueOnce(
      new Error("this request is no longer open"),
    );
    expect(await session.answer(notice, "once")).toBe("closed");
    session = start();
    bridge.approve.mockRejectedValueOnce(new Error("Connection closed"));
    expect(await session.answer(notice, "once")).toBe("unconfirmed");
    expect(await session.answer(notice, "once")).toBe("unconfirmed");
    expect(bridge.approve).toHaveBeenCalledTimes(2);
  });

  it("does not outlive the time that was left at the tap", async () => {
    bridge.events = [started, request()];
    bridge.watchTurn.mockImplementationOnce(async () => {
      vi.advanceTimersByTime(3_000);
      return bridge.watchTurn(source.agentId, source.chatId);
    });
    expect(
      await session.answer({ ...notice, remainingMs: 2_000 }, "once"),
    ).toBe("expired");
    expect(bridge.approve).not.toHaveBeenCalled();
  });
});
