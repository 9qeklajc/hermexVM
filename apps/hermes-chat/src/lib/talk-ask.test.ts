import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  HermesChannelMessage,
  HermesChannelRequest,
} from "@contexcgi/protocol";
import { EMPTY_CHANNEL, type ChannelSnapshot } from "./channel";
import { applyEvent, emptyChat, fromHistory, withUserMessage } from "./chat";
import { SPOKEN_MARK, type TalkJob } from "./talk";
import {
  asksForTap,
  askChannel,
  askChat,
  channelRequest,
  chatRequest,
  hasOpenRequest,
  type SendOutcome,
  type TalkChat,
} from "./talk-ask";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

/** The outcome so far; "pending" while there is none. */
function track(work: Promise<string>) {
  const result = { value: "pending" };
  work.then(
    (text) => (result.value = text),
    (cause: Error) => (result.value = `! ${cause.message}`),
  );
  return result;
}
const turn = () => ({
  signal: new AbortController().signal,
  accepted: vi.fn(),
  held: vi.fn(),
});
const say = (transcript: string): TalkJob => ({ transcript, sent: false });

describe("askChat", () => {
  const history = (...rows: [role: "user" | "assistant", text: string][]) =>
    fromHistory(
      rows.map(([role, text], ordinal) => ({ role, text, ordinal }) as never),
    ).items;

  it("returns the streamed answer; a message during a turn waits for its end", async () => {
    const chat: TalkChat = { online: true, busy: false, items: [] };
    const send = vi.fn(async () => ({ kind: "answer", text: "42" }) as const);
    const ask = askChat(() => chat, send);
    await expect(ask(say("q"), turn())).resolves.toBe("42");
    chat.busy = true;
    const now = turn();
    const waiting = track(ask(say("q"), now));
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(waiting.value).toBe("pending");
    expect(now.held).toHaveBeenCalled();
    expect(now.accepted).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledTimes(1);
    chat.busy = false;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(waiting.value).toBe("42");
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("goes on with the same message after Talk was closed, without sending again", async () => {
    const chat: TalkChat = { online: true, busy: false, items: [] };
    let finish!: (outcome: SendOutcome) => void;
    const send = vi.fn((_text: string, accepted: () => void) => {
      accepted();
      return new Promise<SendOutcome>((resolve) => (finish = resolve));
    });
    const ask = askChat(() => chat, send);
    const job = say("q");
    const closed = new AbortController();
    track(ask(job, { ...turn(), signal: closed.signal }));
    await vi.advanceTimersByTimeAsync(0);
    closed.abort();
    chat.busy = true;
    const again = turn();
    const result = track(ask(job, again));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(again.accepted).toHaveBeenCalled();
    finish({ kind: "answer", text: "42" });
    await vi.advanceTimersByTimeAsync(0);
    expect(result.value).toBe("42");
    expect(send).toHaveBeenCalledTimes(1);

    // The screen was left and opened again; its transcript has the answer.
    const text = `${SPOKEN_MARK}q`;
    chat.items = history(["user", text], ["assistant", "from history"]);
    chat.busy = false;
    const reopened = track(askChat(() => chat, send)(job, turn()));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(reopened.value).toBe("from history");
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("waits again when another turn was faster", async () => {
    const chat: TalkChat = { online: true, busy: false, items: [] };
    const send = vi
      .fn<() => Promise<SendOutcome>>()
      .mockResolvedValueOnce({ kind: "refused" })
      .mockResolvedValue({ kind: "answer", text: "42" });
    const result = track(askChat(() => chat, send)(say("q"), turn()));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(result.value).toBe("42");
  });

  it("waits for the connection before it sends", async () => {
    const chat: TalkChat = { online: false, busy: false, items: [] };
    const send = vi.fn(async () => ({ kind: "answer", text: "42" }) as const);
    const result = track(askChat(() => chat, send)(say("q"), turn()));
    await vi.advanceTimersByTimeAsync(15_000);
    expect(send).not.toHaveBeenCalled();
    chat.online = true;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(result.value).toBe("42");
  });

  it("takes the answer from the saved transcript after a reconnect", async () => {
    const old = history(
      ["user", SPOKEN_MARK + "ja"],
      ["assistant", "old answer"],
    );
    let chat: TalkChat = { online: true, busy: false, items: old };
    const send = vi.fn(async () => ({ kind: "lost" }) as const);
    const result = track(askChat(() => chat, send)(say("ja"), turn()));
    await vi.advanceTimersByTimeAsync(3_000);
    // The same words were said before; that answer is not the new one.
    expect(result.value).toBe("pending");
    // What was streamed before the loss is not final either.
    let partial = withUserMessage(
      { ...emptyChat(), items: old },
      SPOKEN_MARK + "ja",
    );
    partial = applyEvent(partial, { type: "message.interim", text: "Let me" });
    chat = { online: false, busy: false, items: partial.items };
    await vi.advanceTimersByTimeAsync(3_000);
    chat = { online: true, busy: false, items: partial.items };
    await vi.advanceTimersByTimeAsync(3_000);
    chat = { online: true, busy: true, items: partial.items };
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(result.value).toBe("pending");
    const rows = history(
      ["user", SPOKEN_MARK + "ja"],
      ["assistant", "old answer"],
      ["user", SPOKEN_MARK + "ja"],
      ["assistant", "new answer"],
    );
    chat = { online: true, busy: false, items: rows };
    await vi.advanceTimersByTimeAsync(1_000);
    expect(result.value).toBe("new answer");
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("gives up without sending again when nothing arrived", async () => {
    const send = vi.fn(async () => ({ kind: "lost" }) as const);
    const chat: TalkChat = { online: true, busy: false, items: [] };
    const result = track(askChat(() => chat, send)(say("q"), turn()));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(result.value).toBe("! unconfirmed");
    expect(send).toHaveBeenCalledTimes(1);
  });
});

describe("askChannel", () => {
  function channel(busy: boolean | null = false, earlier: string[] = []) {
    const messages: HermesChannelMessage[] = [];
    const requests: HermesChannelRequest[] = [];
    const add = (from: "agent" | "client", text: string, extra = {}) =>
      messages.push({
        ...{ seq: messages.length + 1, id: `m${messages.length}` },
        ...{ from, text, files: [], at: 0, ...extra },
      });
    for (const text of earlier) add("agent", text, { sender: "hermes" });
    let state: ChannelSnapshot = { ...EMPTY_CHANNEL, connection: {} as never };
    const bridge = { busy, online: true, deliver: true };
    const engine = {
      snapshot: () => state,
      trigger: vi.fn(async () => {
        if (!bridge.online) return;
        const { busy } = bridge;
        const agents: ChannelSnapshot["agents"] =
          busy === null ? {} : { phone: { busy } };
        state = {
          ...state,
          agents,
          messages: [...messages],
          requests: requests.map((item) => ({ ...item })),
        };
      }),
      enqueue: vi.fn(async (_channel: string, text: string) => {
        if (bridge.deliver) add("client", text, { id: "sent" });
        return "sent";
      }),
    };
    const say = (text: string, sender = "hermes") =>
      add("agent", text, { sender });
    const accepted = vi.fn();
    const control = new AbortController();
    const held = vi.fn();
    const job: TalkJob = { transcript: "hello", sent: false };
    const start = (signal = control.signal) =>
      track(
        askChannel(engine, "phone")(job, {
          signal,
          held,
          accepted,
        }),
      );
    const type = (text: string) => add("client", text);
    /** A card, whose message says nothing that a reader could recognise. */
    const request = (change: Partial<HermesChannelRequest> = {}) => {
      add("agent", "Please decide.", { sender: "hermes" });
      requests.push({
        ...{ id: `r${requests.length}`, messageId: messages.at(-1)!.id },
        ...{ channel: "phone", kind: "approval", body: "rm x", choices: [] },
        ...{ state: "open", openedAt: 0, ...change },
      });
      return requests.at(-1)!;
    };
    return {
      ...{ engine, bridge, say, type, request },
      ...{ start, accepted, held, job, control },
    };
  }

  it("speaks only the last message, and only after the turn ended", async () => {
    const c = channel();
    const result = c.start();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(c.accepted).toHaveBeenCalled();
    c.bridge.busy = true;
    c.say("Let me look.");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(result.value).toBe("pending");
    // The gateway reports the end shortly before it delivers the answer.
    c.bridge.busy = false;
    await vi.advanceTimersByTimeAsync(3_000);
    c.say("It is done.");
    c.say("Build finished", "builder");
    await vi.advanceTimersByTimeAsync(6_000);
    expect(result.value).toBe("It is done.");
    expect(c.engine.enqueue).toHaveBeenCalledTimes(1);
  });

  it.each([
    [true, [], "pending"],
    [true, ["❓ What is the name?"], "! needsTap"],
    [null, [], "! unknownState"],
    [false, ["❓ Which one?\n\n1. A\n2. B"], "! needsTap"],
    [false, ["Reload? Reply `/approve`, `/always` or `/cancel`"], "! needsTap"],
  ] as const)(
    "sends nothing if busy is %s and the last messages are %j",
    async (busy, earlier, expected) => {
      const c = channel(busy, [...earlier]);
      const result = c.start();
      await vi.advanceTimersByTimeAsync(100);
      expect(result.value).toBe(expected);
      expect(c.engine.enqueue).not.toHaveBeenCalled();
    },
  );

  it("does not trust the state of an earlier sync", async () => {
    const c = channel();
    c.bridge.online = false;
    const result = c.start();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(c.engine.enqueue).not.toHaveBeenCalled();
    c.bridge.busy = true;
    c.bridge.online = true;
    await vi.advanceTimersByTimeAsync(3_000);
    expect(result.value).toBe("pending");
    expect(c.held).toHaveBeenCalled();
    expect(c.engine.enqueue).not.toHaveBeenCalled();
  });

  it("holds a message during a turn and gives it its own answer", async () => {
    const c = channel(true);
    const result = c.start();
    c.say("Working on the build.");
    await vi.advanceTimersByTimeAsync(15 * 60_000);
    expect(c.engine.enqueue).not.toHaveBeenCalled();
    // The gateway reports the end shortly before it delivers the answer.
    c.bridge.busy = false;
    await vi.advanceTimersByTimeAsync(3_000);
    expect(c.engine.enqueue).not.toHaveBeenCalled();
    c.say("The build is done.");
    await vi.advanceTimersByTimeAsync(4_000);
    expect(c.engine.enqueue).toHaveBeenCalledTimes(1);
    c.bridge.busy = true;
    await vi.advanceTimersByTimeAsync(4_000);
    c.say("Hello to you.");
    c.bridge.busy = false;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(result.value).toBe("Hello to you.");
    expect(c.engine.enqueue).toHaveBeenCalledTimes(1);
  });

  it.each(["❓ What is the name?", "Run it? Reply `/approve` or `/deny`"])(
    "never sends into a request that opens while the message waits: %s",
    async (request) => {
      const c = channel(true);
      const result = c.start();
      await vi.advanceTimersByTimeAsync(5_000);
      c.say(request);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(result.value).toBe("! needsTap");
      expect(c.engine.enqueue).not.toHaveBeenCalled();
      // Answered by hand; the message still waits for the end of the turn.
      c.type("/approve");
      const next = c.start();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(next.value).toBe("pending");
      expect(c.engine.enqueue).not.toHaveBeenCalled();
      c.bridge.busy = false;
      await vi.advanceTimersByTimeAsync(10_000);
      expect(c.engine.enqueue).toHaveBeenCalledTimes(1);
    },
  );

  it("holds a message by the state of the request, not by its text", async () => {
    const c = channel(true);
    const request = c.request();
    const stopped = c.start();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(stopped.value).toBe("! needsTap");
    // Tapped, but not confirmed yet: nothing may slip in between.
    request.state = "answering";
    c.bridge.busy = false;
    const next = c.start();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(next.value).toBe("pending");
    expect(c.engine.enqueue).not.toHaveBeenCalled();
    request.state = "answered";
    await vi.advanceTimersByTimeAsync(10_000);
    expect(c.engine.enqueue).toHaveBeenCalledTimes(1);
  });

  it("does not send into a request whose time ends by this clock only", async () => {
    const c = channel(false);
    c.request({ expiresAt: Date.now() + 2_000 });
    await vi.advanceTimersByTimeAsync(3_000);
    c.start();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(c.engine.enqueue).not.toHaveBeenCalled();
  });

  it("waits past an answered card, and does not read the question as answer", async () => {
    const c = channel();
    const result = c.start();
    await vi.advanceTimersByTimeAsync(3_000);
    c.bridge.busy = true;
    const request = c.request({
      ...{ kind: "clarify", state: "answered", answer: { choices: ["0"] } },
      choices: [{ id: "0", label: "Berlin" }],
    });
    c.type("berlin");
    c.bridge.busy = false;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(result.value).toBe("pending");
    c.say("Berlin it is.");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(result.value).toBe("Berlin it is.");
    // Other words were a message of their own.
    request.answer = { choices: ["1"] };
    const mixed = c.start();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(mixed.value).toBe("! ambiguous");
  });

  it("resumes waiting after Talk was closed, also past an approval", async () => {
    const c = channel();
    const closed = new AbortController();
    c.start(closed.signal);
    await vi.advanceTimersByTimeAsync(3_000);
    closed.abort();
    c.bridge.busy = true;
    c.say("Run it? Reply `/approve` or `/deny`");
    c.type("/approve");
    const result = c.start();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(result.value).toBe("pending");
    c.say("Done.");
    c.bridge.busy = false;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(result.value).toBe("Done.");
    expect(c.engine.enqueue).toHaveBeenCalledTimes(1);
  });

  it("does not guess when another message went in between", async () => {
    const c = channel();
    const result = c.start();
    await vi.advanceTimersByTimeAsync(3_000);
    c.bridge.busy = true;
    c.type("and also this");
    c.say("Answer to one of them");
    c.bridge.busy = false;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(result.value).toBe("! ambiguous");
  });

  it("stops at an approval request during the turn", async () => {
    const c = channel();
    const result = c.start();
    c.bridge.busy = true;
    await vi.advanceTimersByTimeAsync(3_000);
    c.say("⚠️ **Hermes möchte …**\nAntworten Sie mit `/approve`, oder `/deny`");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(result.value).toBe("! needsTap");
  });

  it("reports an undelivered message and queues it only once", async () => {
    const c = channel();
    c.bridge.deliver = false;
    const result = c.start();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(result.value).toBe("! unconfirmed");
    expect(c.accepted).not.toHaveBeenCalled();
    expect(c.engine.enqueue).toHaveBeenCalledTimes(1);
  });

  it("sends nothing after Talk was left", async () => {
    const c = channel();
    c.start();
    c.control.abort();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(c.engine.enqueue).not.toHaveBeenCalled();
  });
});

it("reads the texts of an old bridge as open until the user writes", () => {
  const open = (...rows: [from: string, text: string][]) =>
    hasOpenRequest(
      {
        ...EMPTY_CHANNEL,
        messages: rows.map(([from, text]) => ({ from, text })) as never,
      },
      "phone",
    );
  const asked = [
    ["agent", "❓ Which?"],
    ["agent", "Still waiting"],
  ] as [string, string][];
  expect(open(...asked)).toBe(true);
  expect(open(...asked, ["client", "2"])).toBe(false);
  expect(open()).toBe(false);
});

it("recognises prompts, not ordinary answers", () => {
  for (const text of [
    "❓ Which?",
    "☤ **Update needs your input:**",
    "Use /deny",
  ])
    expect(asksForTap(text)).toBe(true);
  for (const text of ["Done?", "See src/approve/index.ts", "I approve"])
    expect(asksForTap(text)).toBe(false);
});

describe("what may be asked aloud", () => {
  const card = (
    change: Partial<HermesChannelRequest> = {},
  ): HermesChannelRequest => ({
    ...{ id: "r1", messageId: "m1", channel: "phone", kind: "clarify" },
    ...{ body: "Is the meeting on Monday?", freeText: true, state: "open" },
    choices: ["Yes", "No"].map((label, id) => ({ id: `${id}`, label })),
    ...{ openedAt: 0, ...change },
  });
  const inChannel = (...requests: HermesChannelRequest[]) =>
    channelRequest({ ...EMPTY_CHANNEL, requests }, "phone");

  it("is one ordinary question in a channel, and nothing else", () => {
    expect(inChannel(card())).toMatchObject({ id: "r1", freeText: true });
    expect(inChannel()).toBeNull();
    expect(inChannel(card({ channel: "garden" }))).toBeNull();
    for (const state of ["answering", "answered", "expired", "closed"] as const)
      expect(inChannel(card({ state }))).toBeNull();
    expect(inChannel(card({ expiresAt: Date.now() - 1 }))).toBeNull();
    // The same harmless words, but not as a question of the agent.
    expect(inChannel(card({ kind: "approval" }))).toBe("tap");
    expect(inChannel(card({ kind: "confirm" }))).toBe("tap");
    expect(inChannel(card({ body: "Shall I delete the data?" }))).toBe("tap");
  });

  it("is never one of several requests", () => {
    expect(inChannel(card(), card({ id: "r2" }))).toBe("tap");
    expect(inChannel(card(), card({ id: "r2", kind: "approval" }))).toBe("tap");
    const text = "Run it? Reply `/approve` or `/deny`";
    const messages = [{ ...{ seq: 1, id: "m9", from: "agent" }, text }];
    const state = { ...EMPTY_CHANNEL, messages } as unknown as ChannelSnapshot;
    expect(channelRequest(state, "phone")).toBe("tap");
    expect(channelRequest({ ...state, requests: [card()] }, "phone")).toBe(
      "tap",
    );
  });

  it("follows the questions of an agent chat until they are closed", () => {
    const ask = (requestId: string, question: string) =>
      ({ type: "clarify.request", requestId, question }) as const;
    const now = (state: { items: TalkChat["items"] }, busy = true) =>
      chatRequest({ online: true, busy, items: state.items });
    const one = applyEvent(emptyChat(), ask("a/q0", "What is the name?"));
    expect(now(one)).toMatchObject({ id: "a/q0", freeText: true });
    expect(now(one, false)).toBeNull();
    const two = applyEvent(one, ask("a/q1", "What is the colour?"));
    expect(now(two)).toBe("tap");
    const status = { type: "status", text: "working…" } as const;
    const left = applyEvent(two, { ...status, closedRequest: "a/q0" });
    expect(now(left)).toMatchObject({ id: "a/q1" });
    expect(now(applyEvent(two, { ...status, closedRequest: "a" }))).toBeNull();
    const approval = applyEvent(one, {
      ...{ type: "approval.request", command: "ls", requestId: "b/1" },
      choices: ["once", "deny"],
    });
    expect(now(approval)).toBe("tap");
    // Alone too, and with its id; afterwards the question can be asked again.
    const alone = applyEvent(approval, { ...status, closedRequest: "a" });
    expect(now(alone)).toBe("tap");
    const allowed = { ...status, closedRequest: "b/1", outcome: "once" };
    expect(now(applyEvent(approval, allowed as never))).toMatchObject({
      id: "a/q0",
    });
  });
});
