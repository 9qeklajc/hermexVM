import type { HermesChannelChoice } from "@contexcgi/protocol";

/** Buttons in a notification work for this long at most, whatever the limit is. */
export const ONE_TAP_MS = 5 * 60_000;
// What an open notification shows in full on a small phone.
const LINE_CHARS = 32;
const MAX_LINES = 6;

/** Why a notification offers the app instead of the buttons. */
export type ReviewReason = "long" | "hidden" | "secret" | "choices";

export type ApprovalSource =
  { channel: string } | { agentId: string; chatId: string };

/** One approval as a notification shows it; what was shown is what is answered. */
export type ApprovalNotice = {
  requestId: string;
  source: ApprovalSource;
  /** The channel or agent that asks. */
  from: string;
  /** The whole command, or empty if `review` says why it is not shown. */
  body: string;
  why?: string;
  review?: ReviewReason;
  /** How long the buttons may be used, from now. */
  remainingMs: number;
  /** The request stays open in the app after that. */
  later: boolean;
};

type Asked = {
  body: string;
  description?: string;
  choices: HermesChannelChoice[];
};

// Only characters that look like what they are. A letter of another script, an
// invisible or a combined one needs a look at the card, which names them.
const PLAIN = /^[\n\x20-\x7e€À-ÖØ-öø-ÿ]*$/;
const PLAIN_PROSE = /^[\x20-\x7e€À-ÖØ-öø-ÿ„“”‘’–—]*$/;
/** Text that says it was cut, or room that pushes the rest out of sight. */
const CUT = /(\.\.\.|truncated\W{0,2})\s*$| {8}|\n\s*\n\s*\n/i;
/** The command does something its text does not show. */
const INDIRECT =
  /\b(eval|base64|base32|xxd|uudecode)\b|\\x[0-9a-f]|\\u|\\[0-7]{3}|\$'|\|\s*(sudo\s+)?\S*\b(ba|z|da|k|fi)?sh\b|\|\s*(sudo\s+)?\S*(python|perl|ruby|node|php)|<\(|`|\$[\w({@*!?#-]/i;
const SECRET =
  /pass(word|wd|phrase)|secret|token|credential|authorization|bearer|cookie|(api|private|access)[-_ ]?key|nsec1|\b(gh[a-z]|github_pat|xox[a-z]|sk|pk)[-_]|AKIA|:\/\/[^/\s@]*:[^/\s@]*@|[\w-]{32}/i;

const lines = (text: string) =>
  text
    .split("\n")
    .reduce(
      (sum, line) => sum + Math.max(1, Math.ceil(line.length / LINE_CHARS)),
      0,
    );

/**
 * Why this must be read in the app; undefined if a notification can show all of
 * it. It only ever takes the buttons away, so a wrong guess costs one more tap.
 */
export function reviewReason({
  body,
  description = "",
  choices,
}: Asked): ReviewReason | undefined {
  const offered = choices.map(({ id }) => id);
  if (
    ["once", "deny"].some((id) => offered.filter((o) => o === id).length !== 1)
  )
    return "choices";
  const text = `${body}\n${description}`;
  if (SECRET.test(text)) return "secret";
  if (
    !body.trim() ||
    body === "(unknown command)" ||
    !PLAIN.test(body) ||
    !PLAIN_PROSE.test(description) ||
    CUT.test(body) ||
    INDIRECT.test(body)
  )
    return "hidden";
  const why = description ? lines(description) + 1 : 0;
  return lines(body) + why > MAX_LINES ? "long" : undefined;
}

/** Undefined once the buttons could no longer be used. */
export function approvalNotice(
  requestId: string,
  source: ApprovalSource,
  from: string,
  asked: Asked & { openedAt: number; expiresAt?: number },
  now: number,
): ApprovalNotice | undefined {
  const cap = asked.openedAt + ONE_TAP_MS;
  const end = Math.min(cap, asked.expiresAt ?? cap);
  // An opening time in the future must not add to the limit.
  const remainingMs = Math.min(ONE_TAP_MS, end - now);
  if (!(remainingMs > 0)) return undefined;
  const review = reviewReason(asked);
  const fallback = "channel" in source ? source.channel : "Hermes";
  return {
    requestId,
    source,
    from: PLAIN_PROSE.test(from) && from.trim() ? from.slice(0, 48) : fallback,
    body: review ? "" : asked.body,
    ...(asked.description && !review ? { why: asked.description } : {}),
    ...(review ? { review } : {}),
    remainingMs,
    later: asked.expiresAt === undefined || asked.expiresAt > cap,
  };
}

/** Whether the request is still exactly what the notification showed. */
export const sameNotice = (shown: ApprovalNotice, now: ApprovalNotice) =>
  !shown.review &&
  !now.review &&
  shown.requestId === now.requestId &&
  shown.body === now.body &&
  (shown.why ?? "") === (now.why ?? "") &&
  shown.from === now.from &&
  JSON.stringify(shown.source) === JSON.stringify(now.source);
