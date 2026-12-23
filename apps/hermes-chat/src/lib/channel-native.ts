import {
  Capacitor,
  registerPlugin,
  type PluginListenerHandle,
} from "@capacitor/core";
import { getPublicKey, nip19, nip44 } from "nostr-tools";
import { bytesToHex } from "nostr-tools/utils";
import { npubFromPublicKey, privateKeyBytes, type HermesConfig } from "./api";

type ChannelSeen = { storeId: string; seq: number };
type ChannelIdentity = { bridgePubkey: string; clientPubkey: string };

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
  status(): Promise<Partial<ChannelIdentity> & { unrestricted: boolean }>;
  hashFile(options: { path: string }): Promise<{ sha256: string }>;
  openFile(options: { path: string; mimeType: string }): Promise<void>;
  addListener(
    event: "channelTap",
    listener: (event: ChannelIdentity) => void,
  ): Promise<PluginListenerHandle>;
};

export const channelNative = registerPlugin<ChannelPlugin>("Channel");
export const hasNativeChannel = Capacitor.getPlatform() === "android";

export function channelBridgePubkey(
  config: HermesConfig | null,
): string | null {
  const npub = config && npubFromPublicKey(config.serverPubkey);
  if (!npub) return null;
  const decoded = nip19.decode(npub);
  return decoded.type === "npub" ? decoded.data : null;
}

export function channelNativeIdentity(
  config: HermesConfig,
  bridgePubkey: string,
) {
  const secret = privateKeyBytes(config.privateKey);
  if (!secret) return null;
  return {
    bridgePubkey,
    clientPubkey: getPublicKey(secret),
    conversationKey: bytesToHex(nip44.getConversationKey(secret, bridgePubkey)),
  };
}

let nativeWork = Promise.resolve();
export function runChannelNative(action: () => Promise<void>): Promise<void> {
  if (!hasNativeChannel) return Promise.resolve();
  const work = nativeWork.then(action);
  nativeWork = work.catch(() => {});
  return work;
}

export function stopChannelNotifications() {
  return runChannelNative(() => channelNative.stop());
}
