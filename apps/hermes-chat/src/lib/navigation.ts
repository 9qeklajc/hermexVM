import type { CachedRoute } from "./ui-cache";
import type { ArtifactsView } from "./artifacts";

export type Screen =
  | { kind: "connect" }
  | { kind: "channels" }
  /** `seq` is the message to show first instead of the latest. */
  | { kind: "channel"; channel: string; seq?: number }
  | { kind: "agents" }
  /** `view` is where the list was when something was opened from it. */
  | { kind: "artifacts"; view?: ArtifactsView }
  | { kind: "settings" }
  | { kind: "spending" }
  | {
      kind: "profile-settings";
      agentId: string;
      agentName: string;
      currentModel?: string;
    }
  | { kind: "chats"; agentId: string; agentName: string }
  | {
      kind: "chat";
      agentId: string;
      agentName: string;
      /** null → a brand-new conversation; the first send fills it in. */
      chatId: string | null;
      title?: string;
      /** The message to look for in the history and show first. */
      find?: { digest: string; text: string };
    };

/** The top-level sections, which the tab bar switches between. */
export type Section = "channels" | "agents" | "artifacts";
export const START: Screen[] = [{ kind: "channels" }];

/** The stack after Android's back button, or null to leave the app. */
export function goBack(stack: Screen[]): Screen[] | null {
  if (stack.length > 1) return stack.slice(0, -1);
  const { kind } = stack[0] ?? {};
  return kind === "agents" || kind === "artifacts" ? START : null;
}

/** The stack with this channel on top and the channel list below it. */
export function openChannel(stack: Screen[], channel: string): Screen[] {
  const top = stack.at(-1);
  return top?.kind === "channel" && top.channel === channel
    ? stack
    : [...START, { kind: "channel", channel }];
}

/** Rebuild the way to a cached route; anything else starts at the channels. */
export function cachedRouteStack(route: CachedRoute | null): Screen[] {
  if (!route || route.kind === "start") return START;
  const chats: Screen = {
    kind: "chats",
    agentId: route.agentId,
    agentName: route.agentName,
  };
  const below: Screen[] = [{ kind: "agents" }, chats];
  return route.kind === "chats" ? below : [...below, route];
}
