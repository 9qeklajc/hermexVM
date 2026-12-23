import { useEffect, useRef, useState } from "react";
import { App } from "@capacitor/app";
import { channelNative, hasNativeChannel } from "../lib/channel-native";
import { onMicrophoneClaim } from "../lib/microphone";
import {
  hasWakeWord,
  saveWakeSettings,
  WAKE_NAME,
  WakeListener,
  wakeNative,
  wakeSettings,
  type HeardName,
  type WakeStatus,
} from "../lib/wake";
import "./wake.css";

const en = {
  status: {
    off: "",
    waiting: `Not listening for “${WAKE_NAME}” right now`,
    listening: `Say “${WAKE_NAME}”`,
    heard: "I'm listening…",
    permission: `“${WAKE_NAME}” needs the microphone permission`,
  } satisfies Record<WakeStatus, string>,
  title: `Listen for “${WAKE_NAME}”`,
  about: `Say “${WAKE_NAME}”, then your question. The answer is read aloud.`,
  details: `Works only while a conversation is open on the screen, not in the background or on the lock screen. The phone itself listens for the name: what is said before it is neither stored nor sent. It can miss the name, or hear it by mistake.`,
  screen: "Keep the screen on meanwhile",
  screenHelp:
    "Uses more battery. Without it, listening ends when the screen turns off.",
};
const de: typeof en = {
  status: {
    off: "",
    waiting: `„${WAKE_NAME}“ hört gerade nicht zu`,
    listening: `Sag „${WAKE_NAME}“`,
    heard: "Ich höre zu…",
    permission: `„${WAKE_NAME}“ braucht die Mikrofon-Berechtigung`,
  },
  title: `Auf „${WAKE_NAME}“ hören`,
  about: `Sag „${WAKE_NAME}“ und dann deine Frage. Die Antwort wird vorgelesen.`,
  details: `Geht nur, solange ein Gespräch auf dem Bildschirm offen ist, nicht im Hintergrund und nicht bei gesperrtem Telefon. Das Telefon selbst achtet auf den Namen: Was davor gesagt wird, wird weder gespeichert noch gesendet. Es kann den Namen überhören oder ihn irrtümlich hören.`,
  screen: "Bildschirm dabei anlassen",
  screenHelp:
    "Braucht mehr Akku. Sonst endet das Zuhören, wenn der Bildschirm ausgeht.",
};
const texts = () =>
  navigator.language.toLowerCase().startsWith("de") ? de : en;

/** Waits for the name while `allowed`, the app is visible and it is turned on. */
export function useWake(
  allowed: boolean,
  onHeard: (question: HeardName) => void,
): WakeStatus {
  const [{ enabled, screenOn }] = useState(wakeSettings);
  const on = enabled && hasWakeWord();
  const [status, setStatus] = useState<WakeStatus>("off");
  const [visible, setVisible] = useState(
    () => typeof document === "undefined" || !document.hidden,
  );
  const listener = useRef<WakeListener | null>(null);
  const heard = useRef(onHeard);
  heard.current = onHeard;

  useEffect(() => {
    if (!on) return;
    const wake = new WakeListener(wakeNative, setStatus, (question) =>
      heard.current(question),
    );
    listener.current = wake;
    const unclaim = onMicrophoneClaim(wake.update);
    const visibility = () => setVisible(!document.hidden);
    document.addEventListener("visibilitychange", visibility);
    const app = App.addListener("appStateChange", ({ isActive }) =>
      setVisible(isActive),
    );
    return () => {
      wake.close();
      unclaim();
      listener.current = null;
      document.removeEventListener("visibilitychange", visibility);
      void app.then((handle) => handle.remove()).catch(() => {});
    };
  }, [on]);
  useEffect(
    () => listener.current?.setWanted(allowed && visible),
    [allowed, visible, on],
  );

  const keep = screenOn && status === "listening";
  useEffect(() => {
    if (!keep || !hasNativeChannel) return;
    const set = (on: boolean) =>
      void channelNative.keepScreenOn({ on }).catch(() => {});
    set(true);
    return () => set(false);
  }, [keep]);
  return status;
}

/** Always visible while the microphone listens for the name. */
export function WakeNotice({ status }: { status: WakeStatus }) {
  if (status === "off") return null;
  return (
    <div className="wake-notice" role="status" data-status={status}>
      {texts().status[status]}
    </div>
  );
}

export function WakeSettingsSection() {
  const t = texts();
  const [settings, setSettings] = useState(wakeSettings);
  if (!hasWakeWord()) return null;
  const update = (change: Partial<typeof settings>) => {
    const next = { ...settings, ...change };
    saveWakeSettings(next);
    setSettings(next);
  };
  return (
    <section className="settings-section speech-settings">
      <label className="settings-section-heading settings-heading-row">
        <div>
          <h2>{t.title}</h2>
          <p>{t.about}</p>
        </div>
        <input
          className="channel-notification-switch"
          type="checkbox"
          role="switch"
          aria-label={t.title}
          checked={settings.enabled}
          onChange={(event) => update({ enabled: event.target.checked })}
        />
      </label>
      <p className="settings-note">{t.details}</p>
      {settings.enabled ? (
        <label className="settings-heading-row">
          <div>
            <span>{t.screen}</span>
            <p className="settings-note">{t.screenHelp}</p>
          </div>
          <input
            className="channel-notification-switch"
            type="checkbox"
            role="switch"
            aria-label={t.screen}
            checked={settings.screenOn}
            onChange={(event) => update({ screenOn: event.target.checked })}
          />
        </label>
      ) : null}
    </section>
  );
}
