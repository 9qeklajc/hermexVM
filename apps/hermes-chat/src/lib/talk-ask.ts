import { channelView, type ChannelSnapshot, type ChannelSync } from "./channel";
import { openRequests, isOpen } from "./channel-request";
import type { ChatItem } from "./chat";
import { talkDelay, TalkError, type TalkAsk } from "./talk";

/** How a message from the agent chat ended; "lost" may still be running. */
export type SendOutcome =
  { kind: "answer"; text: string } | { kind: "refused" | "failed" | "lost" };

export type TalkChat = {
  online: boolean;
  /** A turn runs here or on another device, or messages are queued. */
  busy: boolean;
  items: ChatItem[];
};

const LOST_MS = 45_000;
/** The end of the previous turn may arrive a little late. */
const SETTLE_MS = 5_000;

const countOf = (items: ChatItem[], text: string) =>
  items.filter((item) => item.kind === "user" && item.text === text).length;

/**
 * The answer in a transcript from the bridge. Only history rows have an
 * ordinal; what was streamed before a connection loss may be incomplete.
 */
function savedAnswer(items: ChatItem[], text: string, earlier: number) {
  const last = items.at(-1);
  const question = items.filter((item) => item.kind === "user").at(-1);
  return last?.kind === "assistant" &&
    last.ordinal !== undefined &&
    question?.ordinal !== undefined &&
    question.text === text &&
    countOf(items, text) > earlier
    ? last.text
    : null;
}

/** Ask in an agent chat, whose stream ends with the final answer. */
export function askChat(
  chat: () => TalkChat,
  send: (text: string, accepted: () => void) => Promise<SendOutcome>,
): TalkAsk {
  return async (text, { signal, accepted }) => {
    for (let busy = 0; !chat().online || chat().busy; busy += 500) {
      if (!chat().online) busy = 0;
      if (busy >= SETTLE_MS) throw new TalkError("busy");
      await talkDelay(500, signal);
    }
    if (signal.aborted) throw new Error("Stopped");
    const earlier = countOf(chat().items, text);
    const outcome = await send(text, accepted);
    if (outcome.kind === "answer") return outcome.text;
    if (outcome.kind === "refused") throw new TalkError("busy");
    if (outcome.kind === "failed") throw new TalkError("failed");
    // The connection broke. The screen reloads the transcript by itself, so
    // only watch it; sending again could run the turn twice.
    for (let idle = 0; idle < LOST_MS; idle += 1_000) {
      await talkDelay(1_000, signal);
      const { online, busy, items } = chat();
      if (!online || busy) {
        if (busy) accepted();
        idle = 0;
        continue;
      }
      const answer = savedAnswer(items, text, earlier);
      if (answer !== null) return answer;
    }
    throw new TalkError("unconfirmed");
  };
}

/**
 * Hermes asks for approvals, confirmations and choices in a channel with an
 * ordinary message. Every one names the commands or starts with its sign.
 */
export const asksForTap = (text: string) =>
  /^\s*[❓☤]/u.test(text) ||
  /(^|[^\w/])[/!](approve|deny|always|cancel)\b/i.test(text);

/** Whether this message still waits for a tap; an old plugin only sends text. */
function awaitsTap(
  { requests }: Pick<ChannelSnapshot, "requests">,
  { id, text }: { id: string; text: string },
): boolean {
  const request = requests.find(({ messageId }) => messageId === id);
  if (!request) return asksForTap(text);
  return request.state === "answering" || isOpen(request);
}

/** Whether Hermes waits for an approval, a confirmation or an answer here. */
export function hasOpenRequest(
  state: ChannelSnapshot,
  channel: string,
): boolean {
  const { messages } = channelView(state, channel);
  const written = messages.filter(({ from }) => from === "client").at(-1);
  const recent = messages.filter(
    ({ from, seq }) => from === "agent" && seq > (written?.seq ?? 0),
  );
  return (
    openRequests(state, channel).length > 0 ||
    recent.some((message) => awaitsTap(state, message))
  );
}

const POLL_MS = 1_500;
const BUSY_POLL_MS = 3_000;
/**
 * Hermes reports the end of a turn just before it delivers the answer. With a
 * message since then, one more sync without news is enough; else wait longer,
 * because the last message may be a remark from the middle of the turn.
 */
const SETTLED = { answered: 1, silent: 4 };

/**
 * Ask in a channel. Its messages do not say which one is the final answer, but
 * the bridge reports whether a turn runs. Hermes waits for approvals and
 * choices only during a turn, so nothing is sent unless the turn has ended.
 */
export function askChannel(
  engine: Pick<ChannelSync, "snapshot" | "trigger" | "enqueue">,
  channel: string,
): TalkAsk {
  /** The state after a sync that really reached the bridge. */
  const sync = async (signal: AbortSignal) => {
    while (true) {
      const before = engine.snapshot().agents;
      await engine.trigger();
      const state = engine.snapshot();
      if (signal.aborted) throw new Error("Stopped");
      if (state.viewed !== channel) throw new Error("Another channel");
      if (state.connection && state.agents !== before) return state;
      await talkDelay(POLL_MS, signal);
    }
  };

  return async (text, { signal, accepted }) => {
    const before = await sync(signal);
    const { agent, replies } = channelView(before, channel);
    if (!agent) throw new TalkError("unknownState");
    if (agent.busy || replies.length) throw new TalkError("busy");
    if (hasOpenRequest(before, channel)) throw new TalkError("needsTap");

    const id = await engine.enqueue(channel, text, []);
    let quiet = 0;
    let during = 0;
    let known = 0;
    let sent = false;
    for (let lost = 0; lost < LOST_MS; lost += POLL_MS) {
      const state = await sync(signal);
      const seq = state.messages.find((message) => message.id === id)?.seq;
      if (seq === undefined) {
        await talkDelay(POLL_MS, signal);
        continue;
      }
      lost = 0;
      if (!sent) accepted();
      sent = true;
      const answers = state.messages.filter(
        (message) =>
          message.seq > seq &&
          message.from === "agent" &&
          (message.sender ?? "hermes") === "hermes",
      );
      if (answers.some((message) => awaitsTap(state, message)))
        throw new TalkError("needsTap");
      const idle = state.agents[channel]?.busy === false;
      quiet = idle && answers.length === known ? quiet + 1 : 0;
      if (!idle) during = answers.length;
      known = answers.length;
      const answer = answers.filter(({ text }) => text.trim()).at(-1);
      const enough =
        answers.length > during ? SETTLED.answered : SETTLED.silent;
      if (quiet >= enough && answer) return answer.text;
      await talkDelay(idle ? POLL_MS : BUSY_POLL_MS, signal);
    }
    throw new TalkError("unconfirmed");
  };
}
