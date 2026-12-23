import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HermesChannelMessage } from "@contexcgi/protocol";
import { EMPTY_CHANNEL, type ChannelSnapshot } from "./channel";
import { applyEvent, emptyChat, fromHistory, withUserMessage } from "./chat";
import { asksForTap, askChannel, askChat, type TalkChat } from "./talk-ask";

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
});

describe("askChat", () => {
  const history = (...rows: [role: "user" | "assistant", text: string][]) =>
    fromHistory(
      rows.map(([role, text], ordinal) => ({ role, text, ordinal }) as never),
    ).items;

  it("returns the streamed answer and never sends while Hermes works", async () => {
    const chat: TalkChat = { online: true, busy: false, items: [] };
    const send = vi.fn(async () => ({ kind: "answer", text: "42" }) as const);
    const ask = askChat(() => chat, send);
    await expect(ask("q", turn())).resolves.toBe("42");
    chat.busy = true;
    const refused = track(ask("q", turn()));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(refused.value).toBe("! busy");
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("waits for the connection before it sends", async () => {
    const chat: TalkChat = { online: false, busy: false, items: [] };
    const send = vi.fn(async () => ({ kind: "answer", text: "42" }) as const);
    const result = track(askChat(() => chat, send)("q", turn()));
    await vi.advanceTimersByTimeAsync(15_000);
    expect(send).not.toHaveBeenCalled();
    chat.online = true;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(result.value).toBe("42");
  });

  it("takes the answer from the saved transcript after a reconnect", async () => {
    const old = history(["user", "ja"], ["assistant", "old answer"]);
    let chat: TalkChat = { online: true, busy: false, items: old };
    const send = vi.fn(async () => ({ kind: "lost" }) as const);
    const result = track(askChat(() => chat, send)("ja", turn()));
    await vi.advanceTimersByTimeAsync(3_000);
    // The same words were said before; that answer is not the new one.
    expect(result.value).toBe("pending");
    // What was streamed before the loss is not final either.
    let partial = withUserMessage({ ...emptyChat(), items: old }, "ja");
    partial = applyEvent(partial, { type: "message.interim", text: "Let me" });
    chat = { online: false, busy: false, items: partial.items };
    await vi.advanceTimersByTimeAsync(3_000);
    chat = { online: true, busy: false, items: partial.items };
    await vi.advanceTimersByTimeAsync(3_000);
    chat = { online: true, busy: true, items: partial.items };
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(result.value).toBe("pending");
    const rows = history(
      ["user", "ja"],
      ["assistant", "old answer"],
      ["user", "ja"],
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
    const result = track(askChat(() => chat, send)("q", turn()));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(result.value).toBe("! unconfirmed");
    expect(send).toHaveBeenCalledTimes(1);
  });
});

describe("askChannel", () => {
  function channel(busy: boolean | null = false, earlier: string[] = []) {
    const messages: HermesChannelMessage[] = [];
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
        state = { ...state, agents, messages: [...messages] };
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
    const start = () =>
      track(
        askChannel(engine, "phone")("hello", {
          signal: control.signal,
          accepted,
        }),
      );
    return { engine, bridge, say, start, accepted, control };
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
    [true, [], "! busy"],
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
    expect(result.value).toBe("! busy");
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
