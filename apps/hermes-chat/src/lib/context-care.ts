import {
  HERMES_COMPRESS_KEEP,
  type HermesChannelAgent,
  type HermesChannelMessage,
  type HermesContext,
} from "@contexcgi/protocol";
import type { ChannelReply } from "./channel";

/** Hermes' own commands, the only way to reach the gateway's conversation. */
export const TIDY_COMMAND = `/compress here ${HERMES_COMPRESS_KEEP}`;
export const FRESH_COMMAND = "/new";

/** How the app names them in place of the raw command. */
export const COMMAND_LABELS = { tidy: "Tidy up", fresh: "Start fresh" };

/**
 * Hermes prepares a compression from 12 % below its threshold on
 * (PREPARE_BAND_RATIO), so from there tidying up is about to happen anyway.
 */
const NEAR = 0.88;

export type ContextLevel = "unknown" | "calm" | "near" | "full";

/** Measured by where Hermes compresses; without that there is no alarm. */
export function contextLevel({
  used,
  size,
  compressAt,
}: HermesContext): ContextLevel {
  if (!used || !size) return "unknown";
  if (!compressAt || used < compressAt * NEAR) return "calm";
  return used < compressAt ? "near" : "full";
}

const percent = (part: number, size: number) =>
  Math.min(100, Math.max(1, Math.round((part / size) * 100)));

export function contextPercent({ used, size }: HermesContext) {
  return used && size ? percent(used, size) : undefined;
}

export function thresholdPercent({ compressAt, size }: HermesContext) {
  return compressAt && size ? percent(compressAt, size) : undefined;
}

/** 178235 → "178k", 1050000 → "1.05M" */
export function formatTokens(tokens: number): string {
  if (tokens < 1_000) return String(tokens);
  return tokens < 999_500
    ? `${Math.round(tokens / 1_000)}k`
    : `${Number((tokens / 1_000_000).toFixed(2))}M`;
}

/** The commands above, also when typed; other forms stay as typed. */
export function contextCommand(text: string): "tidy" | "fresh" | undefined {
  if (/^\/compress(?: here(?: \d+)?)?$/.test(text.trim())) return "tidy";
  return /^\/(?:new|reset)(?: .*)?$/.test(text.trim()) ? "fresh" : undefined;
}

/**
 * Ids of the answers with which Hermes confirmed a reset. They start with "✨"
 * in every language; its question whether to go ahead and its refusals do not.
 */
export function freshStarts(messages: HermesChannelMessage[]): Set<string> {
  const starts = new Set<string>();
  let asked = false;
  for (const { id, from, text } of messages) {
    if (from === "client") asked ||= contextCommand(text) === "fresh";
    else if (asked && text.startsWith("✨")) {
      starts.add(id);
      asked = false;
    }
  }
  return starts;
}

/** What Hermes answers (in English) → plain words; the first match counts. */
const OUTCOMES: [RegExp, string][] = [
  [/^\W*Compressed:/, "Tidied up."],
  [
    /^\W*Compressed with fallback/,
    "Tidied up, but without a summary: the agent no longer knows the older messages.",
  ],
  [
    /Not enough conversation|Nothing to compress|No changes from compression/,
    "There was nothing to tidy up yet.",
  ],
  [
    /already (?:in progress|running)|a \/compress is running|Compression skipped/i,
    "Hermes is already tidying up. Wait a moment.",
  ],
  [
    /Agent is running|session busy/,
    "The agent was still working, so nothing was tidied up.",
  ],
  [
    /Compression (?:aborted|refused)/,
    "Tidying up did not work. The conversation is unchanged.",
  ],
  [
    /unknown (?:method|command|tool)|tool .*not found/i,
    "This Hermes can't tidy up on request.",
  ],
  [/No provider configured|Compression failed/, "Tidying up did not work."],
];

/** Undefined if the answer is not a known one; it then speaks for itself. */
export function tidyOutcome(answer: string): string | undefined {
  return OUTCOMES.find(([pattern]) => pattern.test(answer))?.[1];
}

/** The plain words for each answer to a tidy command, by message id. */
export function tidyOutcomes(
  messages: HermesChannelMessage[],
): Map<string, string> {
  const outcomes = new Map<string, string>();
  let asked = false;
  for (const { id, from, text } of messages) {
    if (from === "client") {
      asked = contextCommand(text) === "tidy";
      continue;
    }
    const outcome = asked ? tidyOutcome(text) : undefined;
    if (outcome) {
      outcomes.set(id, outcome);
      asked = false;
    }
  }
  return outcomes;
}

/**
 * The id of the user's latest message if it asked to tidy up and Hermes refused
 * because of the task that is still running.
 */
export function blockedTidy({
  agent,
  messages,
  replies,
}: {
  agent: HermesChannelAgent | null;
  messages: HermesChannelMessage[];
  replies: ChannelReply[];
}): string | undefined {
  if (!agent?.busy || replies.length) return undefined;
  const index = messages.map(({ from }) => from).lastIndexOf("client");
  const message = messages[index];
  return message &&
    contextCommand(message.text) === "tidy" &&
    // The refusal names the way out in every language.
    messages.slice(index + 1).some(({ text }) => text.includes("/stop"))
    ? message.id
    : undefined;
}

const HINT_PREFIX = "hermexvm.context-hint.";

/** True once per filling-up: again only after the context had room meanwhile. */
export function takeContextHint(
  conversation: string,
  context: HermesContext,
  storage: Pick<Storage, "getItem" | "setItem" | "removeItem"> = localStorage,
): boolean {
  const key = HINT_PREFIX + conversation;
  const level = contextLevel(context);
  // An estimate is too rough to bother anyone with.
  if (level === "unknown" || context.estimated) return false;
  if (level === "calm") {
    storage.removeItem(key);
    return false;
  }
  if (storage.getItem(key)) return false;
  storage.setItem(key, "shown");
  return true;
}
