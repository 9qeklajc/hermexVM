import type {
  HermesChannelAnswer,
  HermesChannelRequest,
} from "@contexcgi/protocol";
import type { ChannelSnapshot } from "./channel";

/** Whether an answer can still be given; the bridge has the last word. */
export const isOpen = (
  { state, expiresAt }: HermesChannelRequest,
  now = Date.now(),
) => state === "open" && (expiresAt === undefined || expiresAt > now);

export const openRequests = (
  { requests }: Pick<ChannelSnapshot, "requests">,
  channel: string,
) => requests.filter((item) => item.channel === channel && isOpen(item));

const YES = new Set(["yes", "y", "ok", "okay", "ja"]);
const NO = new Set(["no", "n", "nein"]);
const word = (text: string) => text.trim().toLowerCase();

export const isBareAnswer = (text: string) =>
  YES.has(word(text)) || NO.has(word(text));

/**
 * What a typed message answers. Only a bare word counts, so a spoken one with
 * its mark never does, and "yes" is never more than once. Undefined: send it as
 * a message. "several": it does not say which request it means.
 */
export function typedAnswer(
  text: string,
  open: HermesChannelRequest[],
): { id: string; answer: HermesChannelAnswer } | "several" | undefined {
  if (!isBareAnswer(text) || !open.length) return undefined;
  if (open.length > 1) return "several";
  const { id, choices } = open[0]!;
  const wanted = YES.has(word(text)) ? ["once"] : ["deny", "cancel"];
  const choice = choices.find((offered) => wanted.includes(offered.id));
  return choice && { id, answer: { choices: [choice.id] } };
}
