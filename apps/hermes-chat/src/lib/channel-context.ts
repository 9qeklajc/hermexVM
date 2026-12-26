import { clearPlaces } from "./places";
import { App as CapApp } from "@capacitor/app";
import { Preferences } from "@capacitor/preferences";
import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
} from "react";
import {
  ChannelSync,
  deleteChannelDatabase,
  EMPTY_CHANNEL,
  openChannelDatabase,
  type ChannelClient,
  type ChannelSnapshot,
} from "./channel";
import { deleteChannelFiles } from "./channel-file";
import { clearChannelDrafts } from "./channel-draft";
import { clearChannelVoiceDrafts } from "./voice-draft";
import {
  channelConversationKey,
  channelIdentity,
  channelNamespace,
  channelNative,
  hasNativeChannel,
  runChannelNative,
} from "./channel-native";
import { settleApprovals } from "./notify";
import { HERMES_MAIN_CHANNEL_ID } from "@contexcgi/protocol";
import type { HermesConfig } from "./api";

const SYNC_MS = 60_000;
const ACTIVE_SYNC_MS = 5_000;
/** How long an unanswered message counts as about to be worked on. */
const PICKUP_MS = 2 * 60_000;
const PREFERENCE_KEY = "hermex.channel.backgroundNotifications";
const emptySnapshot = () => EMPTY_CHANNEL;
const noSubscription = () => () => {};

/** Whether a turn runs or is about to; nothing announces its start and end. */
function awaitsAgent({ summaries, agents }: ChannelSnapshot): boolean {
  return (
    Object.values(agents).some(({ busy }) => busy) ||
    [...summaries.values()].some(
      ({ last }) => last?.from === "client" && Date.now() - last.at < PICKUP_MS,
    )
  );
}

export const ChannelContext = createContext<ReturnType<
  typeof useChannelController
> | null>(null);

export function useChannel() {
  const value = useContext(ChannelContext);
  if (!value) throw new Error("ChannelContext missing");
  return value;
}

/**
 * Erase channel history, downloads, unsent recordings and notification state of one connection,
 * or of every connection when none is given.
 */
export async function deleteChannelData(config?: HermesConfig) {
  const identity = config ? channelIdentity(config) : null;
  if (config && !identity) return;
  const namespace = identity ? channelNamespace(identity) : undefined;
  clearChannelDrafts(namespace);
  clearPlaces("channel", namespace);
  await Promise.all([
    runChannelNative(() => channelNative.forget(identity ?? {})),
    deleteChannelDatabase(namespace),
    clearChannelVoiceDrafts(namespace),
    hasNativeChannel ? deleteChannelFiles(namespace) : null,
  ]);
}

export function useChannelController({
  config,
  client,
  ready,
  openChannel,
}: {
  config: HermesConfig | null;
  client: ChannelClient | null;
  ready: boolean;
  openChannel: (channel: string) => void;
}) {
  const identity = useMemo(() => config && channelIdentity(config), [config]);
  // A string, so relay-only edits keep the engine and its history.
  const namespace = identity && channelNamespace(identity);
  const engine = useMemo(
    () => (namespace ? new ChannelSync(openChannelDatabase(namespace)) : null),
    [namespace],
  );
  const state = useSyncExternalStore(
    engine?.subscribe ?? noSubscription,
    engine?.snapshot ?? emptySnapshot,
  );
  const [active, setActive] = useState(!document.hidden);
  const [background, setBackground] = useState<boolean | null>(null);
  const [unrestricted, setUnrestricted] = useState(false);
  const [notificationsAllowed, setNotificationsAllowed] = useState(true);
  const [nativeSeenReady, setNativeSeenReady] = useState(false);

  useEffect(() => {
    if (!engine) return;
    engine.setClient(client);
    return () => engine.setClient(null);
  }, [engine, client]);

  const quick = active && awaitsAgent(state);
  useEffect(() => {
    if (!engine || !client) return;
    const timer = setInterval(
      () => void engine.trigger(),
      quick ? ACTIVE_SYNC_MS : SYNC_MS,
    );
    return () => clearInterval(timer);
  }, [engine, client, quick]);

  useEffect(() => {
    const listener = CapApp.addListener("appStateChange", ({ isActive }) => {
      setActive(isActive);
      if (isActive) {
        void engine?.trigger();
        if (hasNativeChannel) {
          void channelNative
            .status()
            .then((status) => {
              setUnrestricted(status.unrestricted);
              setNotificationsAllowed(status.notificationsAllowed);
            })
            .catch(() => {});
        }
      }
    });
    return () => void listener.then((handle) => handle.remove());
  }, [engine]);

  useEffect(() => {
    if (!hasNativeChannel) return;
    void Preferences.get({ key: PREFERENCE_KEY })
      .then(({ value }) => setBackground(value !== "off"))
      .catch(() => {});
  }, []);

  const setBackgroundNotifications = async (enabled: boolean) => {
    await Preferences.set({
      key: PREFERENCE_KEY,
      value: enabled ? "on" : "off",
    });
    setBackground(enabled);
  };

  useEffect(() => {
    if (!hasNativeChannel || !ready || background === null) return;
    let cancelled = false;
    setNativeSeenReady(false);
    void runChannelNative(async () => {
      if (cancelled) return;
      if (
        !identity ||
        !config ||
        !background ||
        state.availability === "unavailable"
      ) {
        await channelNative.stop();
        return;
      }
      const status = await channelNative.status();
      if (cancelled) return;
      setUnrestricted(status.unrestricted);
      setNotificationsAllowed(status.notificationsAllowed);
      if (!status.notificationsAllowed) {
        // A listener that cannot alert only costs battery.
        await channelNative.stop();
        return;
      }
      const matches =
        status.bridgePubkey === identity.bridgePubkey &&
        status.clientPubkey === identity.clientPubkey;
      if (state.availability !== "available" || !active) {
        // Leave the matching sticky service alone while the bridge is offline.
        if (status.bridgePubkey && !matches) await channelNative.stop();
        return;
      }
      const latest = engine?.snapshot();
      await channelNative.start({
        ...identity,
        conversationKey: channelConversationKey(config, identity.bridgePubkey),
        relays: config.relays,
        seen:
          latest?.seen ??
          (latest?.cursor
            ? { storeId: latest.cursor.storeId, seq: 0 }
            : undefined),
      });
      if (!cancelled) setNativeSeenReady(true);
      // A rejected start is tried again when `active` next turns true.
    }).catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [
    active,
    ready,
    background,
    notificationsAllowed,
    engine,
    identity,
    config,
    state.availability,
  ]);

  const storeId = state.cursor?.storeId;
  const { seen } = state;
  useEffect(() => {
    if (
      !hasNativeChannel ||
      !identity ||
      !storeId ||
      !background ||
      !nativeSeenReady
    )
      return;
    let cancelled = false;
    void runChannelNative(async () => {
      if (cancelled) return;
      const status = await channelNative.status();
      if (
        !cancelled &&
        status.bridgePubkey === identity.bridgePubkey &&
        status.clientPubkey === identity.clientPubkey
      ) {
        await channelNative.setSeen(seen ?? { storeId, seq: 0 });
      }
    }).catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [background, identity, nativeSeenReady, seen, storeId]);

  const { requests } = state;
  useEffect(() => {
    void settleApprovals(
      requests.filter((item) => item.state !== "open").map(({ id }) => id),
    );
  }, [requests]);

  useEffect(() => {
    if (!hasNativeChannel || !identity) return;
    const listener = channelNative.addListener(
      "channelTap",
      ({ bridgePubkey, clientPubkey, channel }) => {
        if (
          bridgePubkey === identity.bridgePubkey &&
          clientPubkey === identity.clientPubkey
        ) {
          openChannel(channel ?? HERMES_MAIN_CHANNEL_ID);
          void engine?.trigger();
        }
      },
    );
    return () =>
      void listener.then((handle) => handle.remove()).catch(() => {});
  }, [engine, identity, openChannel]);

  return {
    namespace,
    engine,
    state,
    active,
    background,
    setBackgroundNotifications,
    notificationsAllowed,
    unrestricted,
  };
}
