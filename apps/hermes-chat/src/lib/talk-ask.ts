import { channelView, type ChannelSnapshot, type ChannelSync } from "./channel";
import { isBareAnswer, isOpen, openRequests } from "./channel-request";
import { isOpenApproval, type ChatItem } from "./chat";
import { spokenQuestion, type OpenRequest } from "./spoken-answer";
import type {
  HermesChannelMessage,
  HermesChannelRequest,
} from "@contexcgi/protocol";
import { SPOKEN_MARK, talkDelay, TalkError, type TalkAsk } from "./talk";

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

type ChatDelivery = {
  /** The screen that sent it; its stream ends with that screen. */
  via: object;
  outcome: Promise<SendOutcome>;
  /** The same words were said this often before. */
  earlier: number;
  accepted: boolean;
  notify: () => void;
};

/**
 * Ask in an agent chat, whose stream ends with the final answer. Like a typed
 * message, a spoken one waits until the running turn and the queue are done.
 */
export function askChat(
  chat: () => TalkChat,
  send: (text: string, accepted: () => void) => Promise<SendOutcome>,
): TalkAsk {
  const via = {};
  return async (job, { signal, held, accepted }) => {
    const text = SPOKEN_MARK + job.transcript;
    let outcome: SendOutcome = { kind: "refused" };
    while (outcome.kind === "refused") {
      while (!job.sent && (!chat().online || chat().busy)) {
        if (chat().busy) held();
        await talkDelay(500, signal);
      }
      if (signal.aborted) throw new Error("Stopped");
      if (!job.sent) {
        job.sent = true;
        const started: Omit<ChatDelivery, "outcome"> = {
          ...{ via, earlier: countOf(chat().items, text) },
          ...{ accepted: false, notify: accepted },
        };
        const outcome = send(text, () => {
          started.accepted = true;
          started.notify();
        });
        job.delivery = Object.assign(started, { outcome });
      }
      const delivery = job.delivery as ChatDelivery;
      delivery.notify = accepted;
      if (delivery.accepted) accepted();
      // Another screen may never learn the outcome, but the transcript has it.
      outcome =
        delivery.via === via ? await delivery.outcome : { kind: "lost" };
      if (signal.aborted) throw new Error("Stopped");
      if (outcome.kind === "refused") {
        job.sent = false; // Not sent: another turn was a moment faster.
        await talkDelay(500, signal);
      }
    }
    if (outcome.kind === "answer") return outcome.text;
    if (outcome.kind === "failed") throw new TalkError("failed");
    const { earlier } = job.delivery as ChatDelivery;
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

/** The messages since the user last wrote. */
function unanswered(messages: readonly HermesChannelMessage[]) {
  const written = messages.map(({ from }) => from).lastIndexOf("client");
  return messages.slice(written + 1);
}

const requestOf = (
  { requests }: Pick<ChannelSnapshot, "requests">,
  message: HermesChannelMessage,
) => requests.find(({ messageId }) => messageId === message.id);

/**
 * Whether Hermes waits for an approval, a confirmation or an answer here. The
 * state of the requests decides; a message is read only if it has none, as with
 * an old bridge or plugin.
 */
export function hasOpenRequest(
  state: ChannelSnapshot,
  channel: string,
): boolean {
  return (
    openRequests(state, channel).length > 0 ||
    unanswered(channelView(state, channel).messages).some(
      (message) => !requestOf(state, message) && asksForTap(message.text),
    )
  );
}

/** What Hermes waits for in a channel. Of several, only a tap says which. */
export function channelRequest(
  state: ChannelSnapshot,
  channel: string,
): OpenRequest {
  if (!hasOpenRequest(state, channel)) return null;
  const [request, ...others] = openRequests(state, channel);
  const texts = unanswered(channelView(state, channel).messages).some(
    (message) => !requestOf(state, message) && asksForTap(message.text),
  );
  return request?.kind === "clarify" && !others.length && !texts
    ? (spokenQuestion(request) ?? "tap")
    : "tap";
}

/** What Hermes waits for in an agent chat. */
export function chatRequest({ busy, items }: TalkChat): OpenRequest {
  // A question that is still open after its turn no longer waits.
  if (!busy) return null;
  const open = items.filter(
    (item) =>
      isOpenApproval(item) ||
      (item.kind === "clarify" && !item.resolved && !item.closed),
  );
  const [item] = open;
  if (!item) return null;
  if (item.kind !== "clarify" || open.length > 1) return "tap";
  return (
    spokenQuestion({
      ...{ id: item.requestId, body: item.question },
      choices: item.choices.map((label) => ({ id: label, label })),
      freeText: !item.choices.length,
    }) ?? "tap"
  );
}

/** An answer or the end of the time that the gateway has not confirmed yet. */
const isSettling = ({ requests }: ChannelSnapshot, channel: string) =>
  requests.some(
    (request) =>
      request.channel === channel &&
      (request.state === "answering" ||
        (request.state === "open" && !isOpen(request))),
  );

/** Whether a typed message is the answer this request got. */
function answeredBy(
  { state, choices, answer }: HermesChannelRequest,
  text: string,
): boolean {
  const said = text.trim().toLowerCase();
  if (state !== "answered") return false;
  return (
    isBareAnswer(text) ||
    answer?.text?.trim().toLowerCase() === said ||
    choices.some(
      ({ id, label }, index) =>
        answer?.choices?.includes(id) &&
        [String(index + 1), label.trim().toLowerCase()].includes(said),
    )
  );
}

/**
 * Whether the user wrote something else after the question. Hermes then folds
 * it into the running turn or answers it separately; the messages do not tell,
 * so no answer can be matched. Replies to a request of Hermes do not count.
 */
function mixedUp(
  state: ChannelSnapshot,
  messages: readonly HermesChannelMessage[],
) {
  return messages.some(
    ({ from, text }, index) =>
      from === "client" &&
      !/^\/(approve|deny|always|cancel)\b/i.test(text) &&
      !unanswered(messages.slice(0, index)).some((message) => {
        const request = requestOf(state, message);
        return request ? answeredBy(request, text) : asksForTap(message.text);
      }),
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

type ChannelDelivery = {
  id: Promise<string>;
  /** Known once the bridge has the message. */
  seq?: number;
};

/**
 * Ask in a channel. Its messages do not say which one is the final answer, but
 * the bridge reports whether a turn runs.
 *
 * A message that arrives during a turn would interrupt or change the running
 * task, and Hermes takes any text as the answer to an open question. It waits
 * for approvals and answers only during a turn, so the message stays here until
 * the turn has ended and its answer has arrived.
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

  /** Returns right after a sync that allows to send. */
  const untilIdle = async (signal: AbortSignal, held: () => void) => {
    let worked = engine.snapshot().agents[channel]?.busy === true;
    let quiet = 0;
    let news = false;
    let known: number | undefined;
    while (true) {
      const state = await sync(signal);
      const { agent, messages, replies } = channelView(state, channel);
      if (!agent) throw new TalkError("unknownState");
      if (hasOpenRequest(state, channel)) throw new TalkError("needsTap");
      const last = messages.at(-1)?.seq ?? 0;
      const sending = replies.some(({ id }) => state.sending.has(id));
      if (agent.busy || sending || isSettling(state, channel)) {
        worked = true;
        news = false;
        quiet = 0;
      } else {
        if (replies.length) throw new TalkError("outbox");
        if (!worked) return;
        const fresh = known !== undefined && last !== known;
        news ||= fresh;
        quiet = fresh ? 0 : quiet + 1;
        if (quiet >= (news ? SETTLED.answered : SETTLED.silent)) return;
      }
      known = last;
      held();
      await talkDelay(agent.busy ? BUSY_POLL_MS : POLL_MS, signal);
    }
  };

  return async (job, { signal, held, accepted, stored }) => {
    if (!job.sent) {
      await untilIdle(signal, held);
      job.sent = true;
      const text = SPOKEN_MARK + job.transcript;
      job.delivery = { id: engine.enqueue(channel, text, []) };
    }
    const delivery = job.delivery as ChannelDelivery;
    const id = await delivery.id;
    stored?.(); // The outbox of the channel sends it from now on.
    let quiet = 0;
    let during = 0;
    let known = 0;
    for (let lost = 0; lost < LOST_MS; lost += POLL_MS) {
      const state = await sync(signal);
      delivery.seq ??= state.messages.find((message) => message.id === id)?.seq;
      const { seq } = delivery;
      if (seq === undefined) {
        await talkDelay(POLL_MS, signal);
        continue;
      }
      lost = 0;
      accepted();
      const later = state.messages.filter((message) => message.seq > seq);
      if (hasOpenRequest(state, channel)) throw new TalkError("needsTap");
      if (mixedUp(state, later)) throw new TalkError("ambiguous");
      const answers = later.filter(
        (message) =>
          message.from === "agent" &&
          (message.sender ?? "hermes") === "hermes" &&
          !requestOf(state, message),
      );
      const idle =
        state.agents[channel]?.busy === false && !isSettling(state, channel);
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
