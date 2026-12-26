import {
  Capacitor,
  registerPlugin,
  type PluginListenerHandle,
} from "@capacitor/core";
import { getPublicKey, nip44 } from "nostr-tools";
import { bytesToHex } from "nostr-tools/utils";
import { privateKeyBytes, publicKeyHex, type HermesConfig } from "./api";
import type { ApprovalNotice } from "./approval-notice";
import type { ChannelSeen } from "./channel";

export type ChannelIdentity = { bridgePubkey: string; clientPubkey: string };

type ChannelPlugin = {
  start(
    options: ChannelIdentity & {
      relays: string[];
      conversationKey: string;
      seen?: ChannelSeen;
    },
  ): Promise<void>;
  stop(): Promise<void>;
  setSeen(options: ChannelSeen): Promise<void>;
  requestBatteryExemption(): Promise<void>;
  /** Forget one identity, or everything when none is given. */
  forget(options: Partial<ChannelIdentity>): Promise<void>;
  /** Not shown while the app is on the screen or its notifications are off. */
  showApproval(
    options: ChannelIdentity & { notice: ApprovalNotice },
  ): Promise<void>;
  /** Take down the notifications of requests that have ended. */
  settleApprovals(options: { ids: string[] }): Promise<void>;
  status(): Promise<
    Partial<ChannelIdentity> & {
      notificationsAllowed: boolean;
      unrestricted: boolean;
    }
  >;
  hashFile(options: { path: string }): Promise<{ sha256: string }>;
  openFile(options: { path: string; mimeType: string }): Promise<void>;
  /** Only while the app is on screen; Android drops it with the activity. */
  keepScreenOn(options: { on: boolean }): Promise<void>;
  addListener(
    event: "channelTap",
    listener: (event: ChannelIdentity & { channel?: string }) => void,
  ): Promise<PluginListenerHandle>;
};

export const channelNative = registerPlugin<ChannelPlugin>("Channel");
export const hasNativeChannel = Capacitor.getPlatform() === "android";

/** The canonical identity pair, or null when either configured key is invalid. */
export function channelIdentity(config: HermesConfig): ChannelIdentity | null {
  const bridgePubkey = publicKeyHex(config.serverPubkey);
  const secret = privateKeyBytes(config.privateKey);
  return bridgePubkey && secret
    ? { bridgePubkey, clientPubkey: getPublicKey(secret) }
    : null;
}

export function channelNamespace(identity: ChannelIdentity) {
  return `${identity.bridgePubkey}-${identity.clientPubkey}`;
}

export function channelConversationKey(
  config: HermesConfig,
  bridgePubkey: string,
) {
  const secret = privateKeyBytes(config.privateKey);
  if (!secret) throw new Error("Invalid client key");
  return bytesToHex(nip44.getConversationKey(secret, bridgePubkey));
}

let nativeWork = Promise.resolve();
export function runChannelNative(action: () => Promise<void>): Promise<void> {
  if (!hasNativeChannel) return Promise.resolve();
  const work = nativeWork.then(action);
  nativeWork = work.catch(() => {});
  return work;
}
