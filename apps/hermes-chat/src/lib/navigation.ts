import type { CachedRoute } from "./ui-cache";

export type Screen =
  | { kind: "connect" }
  | { kind: "channels" }
  | { kind: "channel"; channel: string }
  | { kind: "agents" }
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
    };

/** The two top-level sections, which the tab bar switches between. */
export type Section = "channels" | "agents";
export const START: Screen[] = [{ kind: "channels" }];

/** The stack after Android's back button, or null to leave the app. */
export function goBack(stack: Screen[]): Screen[] | null {
  if (stack.length > 1) return stack.slice(0, -1);
  return stack[0]?.kind === "agents" ? START : null;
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
