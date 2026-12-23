import { useCallback, useEffect, useRef, useState } from "react";
import {
  getSpeechOutput,
  speakableText,
  type SpeechVoice,
} from "../lib/speech";
import { preferences, savePreferences } from "../lib/speechDriver";
import { replyLanguage } from "../lib/speechText";
const speech = getSpeechOutput();
const names = { de: "German", en: "English", nl: "Dutch", ar: "Arabic" };
const samples = {
  de: "Hallo, das ist meine Stimme.",
  en: "Hello, this is my voice.",
  nl: "Dit is mijn stem.",
  ar: "مرحبا، هذا صوتي.",
};
export function useReader(scope: string) {
  const [reading, setReading] = useState(false);
  const [error, setError] = useState("");
  const active = useRef(false);
  const seq = useRef(0);
  const stop = useCallback(() => {
    seq.current++;
    setReading(false);
    void speech.stop();
  }, []);
  useEffect(() => {
    active.current = true;
    const hide = () => {
      if (document.hidden) stop();
    };
    document.addEventListener("visibilitychange", hide);
    return () => {
      active.current = false;
      document.removeEventListener("visibilitychange", hide);
      stop();
    };
  }, [scope, stop]);
  const read = useCallback(
    async (markdown: string, automatic = false, lang?: keyof typeof names) => {
      if (
        !active.current ||
        document.hidden ||
        (automatic && !preferences().auto)
      )
        return;
      const text = speakableText(markdown);
      if (!text) return;
      const ticket = ++seq.current;
      setError("");
      setReading(true);
      const language = lang ?? replyLanguage(text);
      const result = await speech.speak(text, { lang: language });
      if (ticket !== seq.current || !active.current) return;
      setReading(false);
      if (result === "error")
        setError(
          `Could not read in ${names[language]}. Check the voice in Settings or install a matching voice on your device.`,
        );
    },
    [],
  );
  return { reading, error, read, stop };
}
export function SpeechStatus({
  reader,
}: {
  reader: ReturnType<typeof useReader>;
}) {
  return reader.reading ? (
    <button type="button" onClick={reader.stop}>
      Stop reading
    </button>
  ) : reader.error ? (
    <small role="status">{reader.error}</small>
  ) : null;
}
export function SpeechAction({
  reader,
  text,
  close,
}: {
  reader: ReturnType<typeof useReader>;
  text: string;
  close: () => void;
}) {
  return (
    <button
      type="button"
      onClick={() => {
        close();
        if (reader.reading) reader.stop();
        else void reader.read(text);
      }}
    >
      {reader.reading ? "Stop" : "Read aloud"}
    </button>
  );
}
export function VoiceSettings() {
  const [p, setP] = useState(preferences);
  const [voices, setVoices] = useState<SpeechVoice[]>([]);
  const [lang, setLang] = useState<keyof typeof names>("en");
  const reader = useReader("settings");
  const update = (next: typeof p) => {
    savePreferences(next);
    setP(next);
  };
  useEffect(() => {
    let mounted = true;
    const refresh = () =>
      void speech
        .listVoices()
        .then((v) => {
          if (mounted) setVoices(v);
        })
        .catch(() => {});
    refresh();
    globalThis.speechSynthesis?.addEventListener("voiceschanged", refresh);
    return () => {
      mounted = false;
      globalThis.speechSynthesis?.removeEventListener("voiceschanged", refresh);
    };
  }, []);
  const choices = voices.filter(
    (v) => v.lang.toLowerCase().split(/[-_]/)[0] === lang,
  );
  return (
    <section className="settings-section">
      <h2>Spoken replies</h2>
      <label>
        <input
          type="checkbox"
          checked={p.auto}
          onChange={(e) => update({ ...p, auto: e.target.checked })}
        />{" "}
        Read new replies aloud
      </label>
      <label>
        Language{" "}
        <select
          value={lang}
          onChange={(e) => setLang(e.target.value as typeof lang)}
        >
          {Object.entries(names).map(([id, name]) => (
            <option key={id} value={id}>
              {name}
            </option>
          ))}
        </select>
      </label>
      <label>
        Voice{" "}
        <select
          value={p.voices[lang] ?? ""}
          onChange={(e) =>
            update({ ...p, voices: { ...p.voices, [lang]: e.target.value } })
          }
        >
          <option value="">Automatic (offline only)</option>
          {choices.map((v) => (
            <option key={v.id} value={v.id}>
              {v.name} — {v.offline ? "offline" : "network"}
            </option>
          ))}
        </select>
      </label>
      {!choices.some((v) => v.offline) && (
        <small>
          No offline {names[lang]} voice found. Install one in Android
          text-to-speech settings.
        </small>
      )}
      <small>
        Choosing a network voice allows its provider to receive the text.
      </small>
      <label>
        Speed: {p.rate}×{" "}
        <input
          type="range"
          min="0.5"
          max="2"
          step="0.1"
          value={p.rate}
          onChange={(e) => update({ ...p, rate: Number(e.target.value) })}
        />
      </label>
      <button
        type="button"
        onClick={() => void reader.read(samples[lang], false, lang)}
      >
        Test voice
      </button>
      <SpeechStatus reader={reader} />
    </section>
  );
}
