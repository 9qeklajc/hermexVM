import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { requireAllowedPublicKeys } from "@contexcgi/bridge-auth";
import {
  EncryptionMode,
  NostrServerTransport,
  PrivateKeySigner,
} from "@contextvm/sdk";
import { ResilientRelayPool } from "@contexcgi/bridge-relay";
import { CONTEXTVM_OVERSIZED_TEXT_TRANSFER } from "@contexcgi/protocol";
import {
  HermesGateway,
  hermesGatewayCommand,
  type GatewayCommand,
} from "./gateway.js";
import { registerHermesTools } from "./tools.js";
import {
  WhisperTranscriptionService,
  type WhisperTranscriptionConfig,
} from "./transcription.js";
import { SpeechService, type SpeechServiceConfig } from "./speech.js";
import { registerSpeechTools } from "./speech-tools.js";
import { ChunkedUploadBuffer } from "./upload-buffer.js";
import { HandoffStore } from "./handoff-store.js";
import {
  RelayConfiguration,
  loadPersistedRelays,
  mergeRelayUrls,
} from "./relay-config.js";
import { registerRelayTools } from "./relay-tools.js";
import {
  FileTransferRegistry,
  registerFileTransferTools,
} from "@contexcgi/file-transfer";
import type { RoutstrMediaConfig } from "./media.js";
import { ActivityTracker } from "./activity.js";
import { Artifacts, registerArtifactTools } from "./artifacts.js";
import { ChannelStore } from "./channel-store.js";
import { registerChannelTools } from "./channel-tools.js";
import { Costs, registerCostTools } from "./cost-tools.js";
import { ChannelDoorbell } from "./channel-doorbell.js";
import {
  DirectServer,
  registerDirectTools,
  type DirectConfig,
} from "./direct.js";
import {
  ContextWindows,
  hermesContextWindow,
  type ResolveContextWindow,
} from "./context-window.js";

export type HermesBridgeConfig = {
  /** Nostr secret key (hex) that identifies this bridge to clients. */
  privateKey: string;
  relays: string[];
  /** Hermes source root (the hermes-agent checkout with its venv). */
  agentRoot: string;
  /** Root HERMES_HOME (default profile); named profiles live under it. */
  hermesHome: string;
  /** Bridge-owned durable metadata root (never Hermes state.db). */
  dataRoot?: string;
  public?: boolean;
  requireEncryption?: boolean;
  /** Authorized ContextVM client identities, normalized to hex pubkeys. */
  allowedPublicKeys: string[];
  /** Test seam: launch a fake gateway child instead of the real one. */
  gatewayCommand?: GatewayCommand;
  /** Test seam: context windows without a Hermes install. */
  resolveContextWindow?: ResolveContextWindow;
  /** Local voice transcription (whisper.cpp). Omit or leave disabled to skip it. */
  transcription?: WhisperTranscriptionConfig;
  /** Self-hosted voice for reading replies aloud. Omit to skip it. */
  speech?: SpeechServiceConfig;
  /** Root directory for file transfer uploads. When set, file transfer tools are registered. */
  fileTransferRoot?: string;
  /** Direct path for files over a private mesh. Omit to use ContextVM only. */
  direct?: DirectConfig;
  /** Pi's session files, for the spending page. Omit to leave Pi out. */
  piSessions?: string;
  /** Optional direct routstr-rs node URL + prepaid sk- key for image/video generation. */
  routstrMedia?: RoutstrMediaConfig;
};

export async function startHermesBridge(config: HermesBridgeConfig): Promise<{
  server: McpServer;
  transport: NostrServerTransport;
  gateway: HermesGateway;
  publicKey: string;
  relays: string[];
  transcription: WhisperTranscriptionService;
  speech: SpeechService;
  close(): Promise<void>;
}> {
  const signer = new PrivateKeySigner(config.privateKey);
  const publicKey = await signer.getPublicKey();
  const allowedPublicKeys = requireAllowedPublicKeys(config.allowedPublicKeys);

  const server = new McpServer({ name: "hermes-bridge", version: "0.1.0" });
  const gateway = new HermesGateway({
    command:
      config.gatewayCommand ??
      hermesGatewayCommand(config.agentRoot, config.hermesHome),
  });
  const transcription = new WhisperTranscriptionService(
    config.transcription ?? { enabled: false },
  );
  const speech = new SpeechService(config.speech);
  const uploadBuffer = new ChunkedUploadBuffer();
  const dataRoot =
    config.dataRoot ?? `${config.hermesHome}/../.hermes-bridge/data`;
  const handoffStore = new HandoffStore(dataRoot);
  await handoffStore.recoverStartup();
  const relayConfigPath = join(dataRoot, "relays.json");
  const relays = mergeRelayUrls(
    config.relays,
    await loadPersistedRelays(relayConfigPath),
  );
  const relayPool = new ResilientRelayPool(relays);
  // File transfer registry is created up front when a root is configured so
  // the Hermes voice tools can transcribe recordings uploaded through the
  // resumable contexcgi.fileTransfer.* tools.
  const fileTransferRegistry = config.fileTransferRoot
    ? new FileTransferRegistry({ root: config.fileTransferRoot })
    : undefined;
  const activity = new ActivityTracker();
  const contextWindows = new ContextWindows(
    config.resolveContextWindow ??
      (config.gatewayCommand
        ? undefined
        : hermesContextWindow(config.agentRoot)),
  );
  registerHermesTools(
    server,
    gateway,
    {
      hermesHome: config.hermesHome,
      contextWindows,
      handoffStore,
      fileTransferRegistry,
      routstrMedia: config.routstrMedia,
    },
    transcription,
    uploadBuffer,
    activity,
  );
  registerSpeechTools(server, speech);
  registerRelayTools(
    server,
    new RelayConfiguration(relayPool, relayConfigPath),
  );

  // Register file transfer tools (upload/download/list/delete) so the app
  // can upload arbitrary files through the bridge. The registry persists
  // uploads to disk; the agent can read them via the absolutePath metadata.
  if (fileTransferRegistry) {
    registerFileTransferTools({
      server,
      registry: fileTransferRegistry,
      getClientPubkey: (extra: { _meta?: Record<string, unknown> }) => {
        const meta = extra._meta as { clientPubkey?: unknown } | undefined;
        return typeof meta?.clientPubkey === "string" &&
          meta.clientPubkey.length > 0
          ? meta.clientPubkey
          : undefined;
      },
    });
  }

  const transport = new NostrServerTransport({
    signer,
    // Disable the pool's liveness ping/rebuild: some relays (nostr.chaima.info)
    // never EOSE the `limit:0` ping, so the default 20s timeout rebuilds the
    // pool every ~2min and drops in-flight responses / live streams. See the
    // matching note in packages/client/src/hermes.ts.
    // Use the SDK default liveness ping (120s) so the pool detects and
    // rebuilds stale/dead websocket connections. A ~never ping leaves zombie
    // sockets that silently drop tool calls after ~12h.
    relayHandler: relayPool,
    encryptionMode: config.requireEncryption
      ? EncryptionMode.REQUIRED
      : EncryptionMode.OPTIONAL,
    isAnnouncedServer: config.public ?? false,
    publishRelayList: config.public ?? false,
    relayListUrls: relays,
    allowedPublicKeys,
    serverInfo: {
      name: "Hermes Bridge",
      about:
        "ContextVM bridge to a local Hermes Agent install (agent profiles, conversations, live-streamed chat turns).",
    },
    openStream: {
      enabled: true,
      policy: {
        closeGracePeriodMs: 120_000,
        idleTimeoutMs: 600_000,
        probeTimeoutMs: 60_000,
        maxBufferedChunksPerStream: 5_000,
        maxBufferedBytesPerStream: 64 * 1024 * 1024,
      },
    },
    // Match every text-heavy client: CEP-22 reassembles long inbound prompts
    // and fragments oversized final MCP results before NIP-44 encryption.
    oversizedTransfer: CONTEXTVM_OVERSIZED_TEXT_TRANSFER,
    injectClientPubkey: true,
  });

  const channelStore = new ChannelStore(dataRoot, "bridge");
  registerChannelTools(
    server,
    channelStore,
    fileTransferRegistry,
    config.hermesHome,
    contextWindows,
  );
  registerArtifactTools(
    server,
    new Artifacts(config.hermesHome, fileTransferRegistry),
  );
  const direct =
    config.direct &&
    new DirectServer(config.direct, channelStore, fileTransferRegistry);
  if (direct) {
    registerDirectTools(server, direct);
    direct.listen();
  }
  // A display must not keep the bridge from starting.
  let costs: Costs | undefined;
  try {
    costs = new Costs(config.hermesHome, dataRoot, config.piSessions);
    registerCostTools(server, costs);
  } catch (error) {
    console.warn("[bridge] costs are unavailable:", String(error));
  }
  const doorbell = new ChannelDoorbell(
    channelStore,
    activity,
    Buffer.from(config.privateKey, "hex"),
    new Set(allowedPublicKeys),
    (event, options) => relayPool.publish(event, options),
  );
  try {
    await server.connect(transport);
    await relayPool.watchDelivery(signer, publicKey);
  } catch (error) {
    doorbell.close();
    direct?.close();
    costs?.close();
    await channelStore.close();
    await relayPool.disconnect();
    throw error;
  }
  return {
    server,
    transport,
    gateway,
    publicKey,
    relays,
    transcription,
    speech,
    close: async () => {
      doorbell.close();
      direct?.close();
      costs?.close();
      // Drain while clients can still receive the replies to their sends.
      await channelStore.close();
      await server.close();
      await gateway.stop();
      uploadBuffer.dispose();
    },
  };
}
