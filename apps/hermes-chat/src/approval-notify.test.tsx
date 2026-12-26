// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { getPublicKey } from "nostr-tools";
import { beforeEach, expect, it, vi } from "vitest";
import { applyEvent, emptyChat, type ChatItem } from "./lib/chat";
import type { HermesChatEvent } from "./lib/api";

const native = vi.hoisted(() => ({
  showApproval: vi.fn(async () => {}),
  settleApprovals: vi.fn(async () => {}),
}));
vi.mock("@capacitor/core", async (original) => ({
  ...(await original<typeof import("@capacitor/core")>()),
  Capacitor: {
    getPlatform: () => "android",
    isNativePlatform: () => true,
    isPluginAvailable: () => false,
  },
  registerPlugin: () => native,
}));
const { useApprovalNotices } = await import("./lib/use-approval-notices");

const secret = (byte: number) => new Uint8Array(32).fill(byte);
const config = {
  privateKey: "03".repeat(32),
  serverPubkey: getPublicKey(secret(2)),
  relays: ["wss://relay.example"],
};

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.clearAllMocks();
});

it("offers each approval of a chat once and takes it back when it ends", async () => {
  const root = createRoot(document.createElement("div"));
  function Chat({ items }: { items: ChatItem[] }) {
    useApprovalNotices(config, "default", "chat-1", items);
    return null;
  }
  let state = emptyChat();
  const apply = async (event: HermesChatEvent) => {
    state = applyEvent(state, event);
    await act(async () => root.render(<Chat items={state.items} />));
  };
  const ask = (requestId?: string): HermesChatEvent => ({
    ...{ type: "approval.request", command: "rm x", requestId },
    ...{ choices: ["once", "always", "deny"], secondsLeft: 60 },
  });
  await apply(ask("srq-1/a"));
  await apply(ask("srq-2/b"));
  await apply(ask()); // An older bridge does not say which request it is.
  await apply({ type: "message.delta", text: "…" });
  expect(native.showApproval).toHaveBeenCalledTimes(2);
  expect(native.showApproval).toHaveBeenCalledWith({
    bridgePubkey: config.serverPubkey,
    clientPubkey: getPublicKey(secret(3)),
    notice: expect.objectContaining({
      ...{ requestId: "srq-1/a", body: "rm x", from: "Hermes" },
      source: { agentId: "default", chatId: "chat-1" },
    }) as unknown,
  });
  expect(native.settleApprovals).not.toHaveBeenCalled();
  await apply({ type: "status", text: "", closedRequest: "srq-1" });
  expect(native.settleApprovals.mock.calls).toEqual([[{ ids: ["srq-1/a"] }]]);
  await apply({ type: "message.complete", text: "" });
  expect(native.settleApprovals).toHaveBeenLastCalledWith({ ids: ["srq-2/b"] });
  await act(async () => root.unmount());
});
