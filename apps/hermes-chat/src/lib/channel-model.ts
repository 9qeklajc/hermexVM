import type {
  HermesChannelAgent,
  HermesChannelMessage,
} from "@contexcgi/protocol";
import type { ChannelReply } from "./channel";
import { parseReplyMessage } from "./chat";
import { COMMAND_LABELS, contextCommand } from "./context-care";

/** A `/model` command, the only way to switch the gateway's conversation. */
export type ModelSwitch = {
  model: string;
  provider: string;
  /** Also make it the Hermes default, for every new conversation. */
  global: boolean;
};

// Hermes splits on whitespace and rewrites Unicode dashes into flags, so an id
// or slug is exactly one printable ASCII token that is not a flag itself.
const TOKEN = /^(?!-)[\x21-\x7e]+$/;

/** Throws when the names cannot be passed on unambiguously. */
export function modelCommand({ model, provider, global }: ModelSwitch): string {
  // `/model reset` clears the override instead of selecting a model.
  if (
    !TOKEN.test(model) ||
    !TOKEN.test(provider) ||
    model.toLowerCase() === "reset"
  )
    throw new Error("Hermes can't switch to this model by name.");
  // An explicit scope: Hermes can be configured to persist plain switches.
  return `/model ${model} --provider ${provider} ${global ? "--global" : "--session"}`;
}

/** Undefined for anything but a complete switch, so other text stays as typed. */
export function parseModelCommand(text: string): ModelSwitch | undefined {
  const match =
    /^\/model +(\S+) +--provider +(\S+)(?: +(--global|--session))?$/.exec(
      text.trim(),
    );
  if (!match) return undefined;
  const [, model = "", provider = "", scope] = match;
  if (!TOKEN.test(model) || !TOKEN.test(provider)) return undefined;
  return { model, provider, global: scope === "--global" };
}

const ACRONYMS = /^(gpt|glm)$/i;

/** "anthropic/claude-opus-5-6" → "Claude Opus 5.6" */
export function modelLabel(model: string): string {
  const name = model
    .slice(model.lastIndexOf("/") + 1)
    .replace(/(?<=-\d{1,2})-(?=\d{1,2}(?:-|$))/g, ".");
  return name
    .split("-")
    .filter(Boolean)
    .map((word) =>
      ACRONYMS.test(word)
        ? word.toUpperCase()
        : word.charAt(0).toUpperCase() + word.slice(1),
    )
    .join(" ");
}

export const providerLabel = (slug: string) => slug.replace(/^custom:/, "");

/** What copying or quoting a message takes: its text as the channel shows it. */
export function readableText({
  from,
  text,
  files,
}: Pick<HermesChannelMessage, "from" | "text"> & {
  /** Names, or how many when only that is known. */
  files: string[] | number;
}): string {
  const target = from === "client" ? parseModelCommand(text) : undefined;
  if (target)
    return `Switch to ${modelLabel(target.model)} (${providerLabel(target.provider)}${
      target.global ? ", also for new conversations" : ""
    })`;
  const care = from === "client" ? contextCommand(text) : undefined;
  if (care) return COMMAND_LABELS[care];
  if (text.trim()) return text;
  return typeof files === "number"
    ? `${files} attachment${files === 1 ? "" : "s"}`
    : files.join("\n");
}

/** A message as one line of plain text for the channel list. */
export function messagePreview({
  from,
  text,
  files,
}: HermesChannelMessage): string {
  const target = from === "client" ? parseModelCommand(text) : undefined;
  const care = from === "client" ? contextCommand(text) : undefined;
  const reply = from === "client" ? parseReplyMessage(text) : null;
  const line = target
    ? `Switch to ${modelLabel(target.model)}`
    : care
      ? COMMAND_LABELS[care]
      : (reply?.message ?? text)
          .slice(0, 400)
          .replace(/```\w*|[*`]+/g, "")
          .replace(/(^|\s)[#>|]+(?=\s)/g, " ")
          .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
          .replace(/\s+/g, " ")
          .trim() || files.map(({ name }) => name).join(", ");
  return from === "client" ? `You: ${line}` : line;
}

/** The models switched to in the loaded messages, newest first. */
export function recentSwitches(
  messages: HermesChannelMessage[],
): ModelSwitch[] {
  const recent = new Map<string, ModelSwitch>();
  for (const message of [...messages].reverse()) {
    if (message.from !== "client") continue;
    const target = parseModelCommand(message.text);
    const key = target && `${target.provider} ${target.model}`;
    if (key && !recent.has(key)) recent.set(key, target);
    if (recent.size === 4) break;
  }
  return [...recent.values()];
}

/**
 * The id of a switch that Hermes answered but did not make because a task is
 * still running. Only the user's latest message qualifies, never an old one.
 */
export function blockedSwitch({
  agent,
  messages,
  replies,
}: {
  agent: HermesChannelAgent | null;
  messages: HermesChannelMessage[];
  replies: ChannelReply[];
}): string | undefined {
  if (!agent?.busy || !agent.model || replies.length) return undefined;
  let index = messages.length - 1;
  while (index >= 0 && messages[index]?.from !== "client") index -= 1;
  const message = messages[index];
  const target = message && parseModelCommand(message.text);
  if (!target || index === messages.length - 1) return undefined;
  return target.model === agent.model && target.provider === agent.provider
    ? undefined
    : message.id;
}
