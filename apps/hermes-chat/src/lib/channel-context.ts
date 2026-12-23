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
  EMPTY_CHANNEL,
  openChannelDatabase,
  type ChannelClient,
} from "./channel";
import {
  channelBridgePubkey,
  channelNative,
  channelNativeIdentity,
  hasNativeChannel,
  runChannelNative,
} from "./channel-native";
import type { HermesConfig } from "./api";

const PREFERENCE_KEY = "hermex.channel.backgroundNotifications";
let database: ReturnType<typeof openChannelDatabase> | undefined;
const emptySnapshot = () => EMPTY_CHANNEL;
const noSubscription = () => () => {};

export const ChannelContext = createContext<ReturnType<
  typeof useChannelController
> | null>(null);

export function useChannel() {
  const value = useContext(ChannelContext);
  if (!value) throw new Error("ChannelContext missing");
  return value;
}

export function useChannelController({
  config,
  client,
  ready,
  viewing,
  openChannel,
}: {
  config: HermesConfig | null;
  client: ChannelClient | null;
  ready: boolean;
  viewing: boolean;
  openChannel: () => void;
}) {
  const bridgePubkey = channelBridgePubkey(config);
  const engine = useMemo(
    () =>
      bridgePubkey
        ? new ChannelSync(bridgePubkey, (database ??= openChannelDatabase()))
        : null,
    [bridgePubkey],
  );
  const state = useSyncExternalStore(
    engine?.subscribe ?? noSubscription,
    engine?.snapshot ?? emptySnapshot,
  );
  const [active, setActive] = useState(!document.hidden);
  const [background, setBackground] = useState<boolean | null>(null);
  const [unrestricted, setUnrestricted] = useState(false);
  const [nativeSeenReady, setNativeSeenReady] = useState(false);
  const identity = useMemo(
    () =>
      hasNativeChannel && config && bridgePubkey
        ? channelNativeIdentity(config, bridgePubkey)
        : null,
    [config, bridgePubkey],
  );

  useEffect(() => {
    if (!engine) return;
    engine.setClient(client);
    if (!client) return;
    const timer = setInterval(() => void engine.trigger(), 60_000);
    return () => {
      clearInterval(timer);
      engine.setClient(null);
    };
  }, [engine, client]);

  useEffect(() => {
    const listener = CapApp.addListener("appStateChange", ({ isActive }) => {
      setActive(isActive);
      if (isActive) {
        void engine?.trigger();
        if (hasNativeChannel) {
          void channelNative
            .status()
            .then((status) => setUnrestricted(status.unrestricted))
            .catch(() => {});
        }
      }
    });
    return () => void listener.then((handle) => handle.remove());
  }, [engine]);

  useEffect(() => {
    if (viewing && active) void engine?.markSeen().catch(() => {});
  }, [active, engine, state.cursor, viewing]);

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
        relays: config.relays,
        seen:
          latest?.seen ??
          (latest?.cursor
            ? { storeId: latest.cursor.storeId, seq: 0 }
            : undefined),
      });
      if (!cancelled) setNativeSeenReady(true);
    }).catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [active, ready, background, engine, identity, config, state.availability]);

  const storeId = state.cursor?.storeId;
  const seenSeq = state.seen?.seq ?? 0;
  useEffect(() => {
    if (!identity || !storeId || !background || !nativeSeenReady) return;
    let cancelled = false;
    void runChannelNative(async () => {
      if (cancelled) return;
      const status = await channelNative.status();
      if (
        !cancelled &&
        status.bridgePubkey === identity.bridgePubkey &&
        status.clientPubkey === identity.clientPubkey
      ) {
        await channelNative.setSeen({ storeId, seq: seenSeq });
      }
    }).catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [background, identity, nativeSeenReady, seenSeq, storeId]);

  useEffect(() => {
    if (!identity) return;
    const listener = channelNative.addListener(
      "channelTap",
      ({ bridgePubkey, clientPubkey }) => {
        if (
          bridgePubkey === identity.bridgePubkey &&
          clientPubkey === identity.clientPubkey
        ) {
          openChannel();
          void engine?.trigger();
        }
      },
    );
    return () =>
      void listener.then((handle) => handle.remove()).catch(() => {});
  }, [engine, identity, openChannel]);

  return {
    bridgePubkey,
    engine,
    state,
    background,
    setBackgroundNotifications,
    unrestricted,
  };
}
