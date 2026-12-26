import { HermesChatClient } from "@contexcgi/client";
import { getPublicKey, nip19, nip44 } from "nostr-tools";
import { hexToBytes } from "nostr-tools/utils";
import { directPort, hasDirect } from "./direct";

export {
  HERMES_REASONING_EFFORT_LEVELS,
  HermesChatClient,
  isHermesAutoContinueNote,
  isVisibleHermesHandoffMessage,
} from "@contexcgi/client";
export type {
  HermesAgentProfile,
  HermesChatEvent,
  HermesChatHistoryResult,
  HermesChatMessage,
  HermesChatSummary,
  HermesChatTurn,
  HermesApprovalChoice,
  HermesClarifyAnswerResult,
  HermesConversationRef,
  HermesGenerateImageInput,
  HermesGenerateImageResult,
  HermesGenerateVideoInput,
  HermesGenerateVideoResult,
  HermesHandoffMessageRef,
  HermesHandoffPreview,
  HermesHandoffPreviewInput,
  HermesHandoffRecord,
  HermesHandoffSendInput,
  HermesHandoffSendResult,
  HermesImageModelInfo,
  HermesModelCapabilities,
  HermesModelOptions,
  HermesModelProvider,
  HermesModelSwitchResult,
  HermesReasoningEffort,
  HermesReasoningSetResult,
  HermesSendResult,
  HermesProject,
  HermesProjectLane,
  HermesProjectRepo,
  HermesProjectsResult,
  HermesSetCwdResult,
  HermesSetTitleResult,
  HermesSkill,
  HermesSkillsResult,
  HermesVideoModelInfo,
  FileTransferDescriptor,
  ListFileTransfersRequest,
} from "@contexcgi/client";

/** What the app persists and connects with — a ContextVM identity, not HTTP. */
export type HermesConfig = {
  /** Client Nostr secret key (hex or nsec). */
  privateKey: string;
  /** The bridge's Nostr public key (hex, npub, or nprofile). */
  serverPubkey: string;
  /** Relay URLs the bridge is reachable on. */
  relays: string[];
};

// Non-secret deployment defaults may be injected at build time. Client secret
// keys must never be supplied through Vite env: VITE_* values are bundled into
// the public app. Each install generates and persists its own client identity.
export const DEFAULT_RELAYS = parseRelays(
  import.meta.env.VITE_HERMEX_DEFAULT_RELAYS ?? "wss://relay.contextvm.org",
);
export const DEFAULT_SERVER_PUBKEY =
  import.meta.env.VITE_HERMEX_DEFAULT_SERVER_PUBKEY?.trim() ?? "";

export function privateKeyBytes(privateKey: string): Uint8Array | null {
  const value = privateKey.trim();
  try {
    const secret = value.startsWith("nsec1")
      ? (() => {
          const decoded = nip19.decode(value);
          if (decoded.type !== "nsec") return null;
          return decoded.data;
        })()
      : hexToBytes(value);
    if (!(secret instanceof Uint8Array) || secret.length !== 32) return null;
    // Also reject out-of-range secp256k1 scalars.
    getPublicKey(secret);
    return secret;
  } catch {
    return null;
  }
}

export function clientNpubFromPrivateKey(privateKey: string): string | null {
  const secret = privateKeyBytes(privateKey);
  return secret ? nip19.npubEncode(getPublicKey(secret)) : null;
}

/** Return the canonical nsec representation used by the settings screen. */
export function clientNsecFromPrivateKey(privateKey: string): string | null {
  const secret = privateKeyBytes(privateKey);
  return secret ? nip19.nsecEncode(secret) : null;
}

const PROBE_SECRET = new Uint8Array(32).fill(1);

/** Canonical hex of a bridge hex/npub/nprofile key, or null if it is unusable. */
export function publicKeyHex(publicKey: string): string | null {
  const value = publicKey.trim();
  try {
    let hex = value.toLowerCase();
    if (/^(npub|nprofile)1/.test(value)) {
      const decoded = nip19.decode(value);
      if (decoded.type === "npub") hex = decoded.data;
      else if (decoded.type === "nprofile") hex = decoded.data.pubkey;
    }
    if (!/^[0-9a-f]{64}$/.test(hex)) return null;
    // Half of all 32-byte strings are not a curve point; key agreement throws.
    nip44.getConversationKey(PROBE_SECRET, hex);
    return hex;
  } catch {
    return null;
  }
}

/** Normalize a bridge hex/npub/nprofile public key for display and copying. */
export function npubFromPublicKey(publicKey: string): string | null {
  const hex = publicKeyHex(publicKey);
  return hex && nip19.npubEncode(hex);
}

export function parseRelays(input: string): string[] {
  return input
    .split(/[\n,]/)
    .map((relay) => relay.trim())
    .filter(Boolean);
}

export function isValidRelayUrl(relay: string): boolean {
  try {
    const url = new URL(relay);
    return (
      (url.protocol === "wss:" || url.protocol === "ws:") && Boolean(url.host)
    );
  } catch {
    return false;
  }
}

export type RelayReachability = {
  url: string;
  ok: boolean;
  ms: number;
  error?: string;
};

/**
 * Open a raw WebSocket to each relay from *this device* and report which ones
 * actually connect — turns a blind "timed out" into a per-relay diagnosis.
 */
export function probeRelays(
  relays: string[],
  timeoutMs = 6000,
): Promise<RelayReachability[]> {
  return Promise.all(
    relays.map(
      (url) =>
        new Promise<RelayReachability>((resolve) => {
          const started = Date.now();
          let settled = false;
          let ws: WebSocket | null = null;
          const done = (ok: boolean, error?: string) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            try {
              ws?.close();
            } catch {
              // ignore
            }
            resolve({ url, ok, ms: Date.now() - started, error });
          };
          const timer = setTimeout(
            () => done(false, "no connection within timeout"),
            timeoutMs,
          );
          try {
            ws = new WebSocket(url);
            ws.onopen = () => done(true);
            ws.onerror = () => done(false, "connection error");
          } catch (cause) {
            done(
              false,
              cause instanceof Error ? cause.message : "invalid relay URL",
            );
          }
        }),
    ),
  );
}

/** Names a bridge in what the app stores for it. */
export const bridgeKey = ({ serverPubkey }: HermesConfig) =>
  publicKeyHex(serverPubkey) ?? serverPubkey;

export function makeClient(config: HermesConfig): HermesChatClient {
  return new HermesChatClient({
    privateKey: config.privateKey,
    serverPubkey: config.serverPubkey,
    relays: config.relays,
    direct: hasDirect ? directPort(bridgeKey(config)) : undefined,
  });
}
