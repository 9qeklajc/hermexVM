import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  dismissReading,
  forgetReading,
  interruptedReading,
  offeredReading,
  readAloud,
  recoverReading,
  useOfferedReading,
} from "../lib/reading";
import { holdScreen } from "../lib/screen";
import {
  getSpeechOutput,
  speakableText,
  type SpeechVoice,
} from "../lib/speech";
import {
  languageOf,
  preferences,
  savePreferences,
  selectVoice,
} from "../lib/speechDriver";
import { onSpeechServerChange } from "../lib/speechServer";
import { replyLanguage, type Language } from "../lib/speechText";

const speech = getSpeechOutput();
const names: Record<Language, string> = {
  de: "German",
  en: "English",
  nl: "Dutch",
  ar: "Arabic",
};
const languages = Object.keys(names) as Language[];
const samples: Record<Language, string> = {
  de: "Hallo, so klingen meine Antworten.",
  en: "Hello, this is how my replies sound.",
  nl: "Hallo, zo klinken mijn antwoorden.",
  ar: "مرحبا، هكذا تبدو ردودي.",
};

type Job = { text: string; lang: Language };

async function whyNot(lang: Language): Promise<string> {
  const voices = await speech.listVoices().catch(() => []);
  return selectVoice(voices, lang, preferences().voices[lang])
    ? `Could not read this aloud. Try another ${names[lang]} voice in Settings.`
    : `No offline ${names[lang]} voice is installed. Add one in Android's text-to-speech settings.`;
}

export type Reader = ReturnType<typeof useReader>;

const watchPause = (listener: () => void) =>
  speech.onPaused?.(listener) ?? (() => {});
const isPaused = () => speech.isPaused?.() ?? false;

/**
 * Reads replies aloud for the screen that shows `scope`, and stops with it. It
 * goes on while the phone's screen is off. Without a scope nothing is kept.
 */
export function useReader(scope: string | null) {
  const [reading, setReading] = useState(false);
  const [error, setError] = useState("");
  const paused = useSyncExternalStore(watchPause, isPaused, isPaused);
  const offered = useOfferedReading(scope);
  const mounted = useRef(false);
  /** The run that owns the speech; 0 when there is none. */
  const run = useRef(0);
  const runs = useRef(0);

  const stop = useCallback(() => {
    setError("");
    if (!run.current) return;
    run.current = 0;
    setReading(false);
    void speech.stop();
  }, []);

  useEffect(() => {
    mounted.current = true;
    void recoverReading();
    return () => {
      mounted.current = false;
      stop();
    };
  }, [scope, stop]);

  const awake = reading && !paused;
  useEffect(() => {
    if (awake) return holdScreen();
  }, [awake]);

  const play = useCallback(
    async ({ text, lang }: Job, from = 0) => {
      const own = (run.current = ++runs.current);
      setError("");
      setReading(true);
      const result = await (scope === null
        ? speech.speak(text, { lang })
        : readAloud(speech, { scope, text, lang }, from));
      const problem = result === "error" ? await whyNot(lang) : "";
      if (run.current !== own) return;
      if (problem) {
        setError(problem);
        const saved = scope !== null && offeredReading(scope);
        if (saved && !saved.at) forgetReading(saved.id);
      }
      run.current = 0;
      setReading(false);
    },
    [scope],
  );

  /** Read this now, instead of what is being read. */
  const read = useCallback(
    (markdown: string, lang?: Language) => {
      const text = speakableText(markdown);
      if (!mounted.current || document.hidden) return;
      if (!text) setError("There is nothing to read aloud in this message.");
      else void play({ text, lang: lang ?? replyLanguage(text) });
    },
    [play],
  );

  /** Go on with what was interrupted, or with this message. */
  const resume = useCallback(
    (markdown?: string) => {
      if (!mounted.current || document.hidden || scope === null) return;
      if (run.current) return void speech.resume?.();
      const saved =
        markdown === undefined
          ? offeredReading(scope)
          : interruptedReading(scope, speakableText(markdown));
      if (!saved) return;
      const { text, at } = saved;
      const lang = (saved.lang as Language) ?? replyLanguage(text);
      void play({ text, lang }, at < text.length ? at : 0);
    },
    [play, scope],
  );

  const restart = useCallback(() => {
    const saved = scope === null ? undefined : offeredReading(scope);
    if (saved) read(saved.text, saved.lang as Language);
  }, [read, scope]);

  const pause = useCallback(() => void speech.pause?.(), []);

  const dismiss = useCallback(() => {
    const saved = scope === null ? undefined : offeredReading(scope);
    if (saved) dismissReading(saved.id);
  }, [scope]);

  /** Whether this message was read in part. */
  const wasInterrupted = useCallback(
    (markdown: string) =>
      scope !== null &&
      Boolean(interruptedReading(scope, speakableText(markdown))),
    [scope],
  );

  return {
    ...{ reading, paused, error, offered: reading ? undefined : offered },
    ...{ read, stop, pause, resume, restart, dismiss, wasInterrupted },
  };
}

const Small = ({ label, onClick }: { label: string; onClick: () => void }) => (
  <button type="button" className="button secondary compact" onClick={onClick}>
    {label}
  </button>
);

export function SpeechStatus({ reader }: { reader: Reader }) {
  const { reading, paused, error, offered } = reader;
  if (!reading && !error && !offered) return null;
  return (
    <div className="speech-status" role="status">
      <span>
        {error ||
          (!reading ? "Reading stopped" : paused ? "Paused" : "Reading aloud…")}
      </span>
      <div className="speech-status-actions">
        {error ? (
          <Small
            label={reading ? "Stop" : "Dismiss"}
            onClick={() => reader.stop()}
          />
        ) : reading ? (
          <>
            {paused ? (
              <Small label="Continue reading" onClick={() => reader.resume()} />
            ) : speech.pause ? (
              <Small label="Pause" onClick={reader.pause} />
            ) : null}
            <Small label="Stop" onClick={reader.stop} />
          </>
        ) : (
          <>
            <Small label="Continue reading" onClick={() => reader.resume()} />
            {offered!.at > 0 ? (
              <Small label="Start over" onClick={reader.restart} />
            ) : null}
            <button
              type="button"
              className="icon-button"
              aria-label="Do not continue reading"
              onClick={reader.dismiss}
            >
              ×
            </button>
          </>
        )}
      </div>
    </div>
  );
}

/** For the MessageActions of an assistant message. */
export function SpeechAction({
  reader,
  text,
  close,
}: {
  reader: Reader;
  text: string;
  close: () => void;
}) {
  const item = (label: string, action: () => void) => (
    <button
      type="button"
      onClick={() => {
        close();
        action();
      }}
    >
      {label}
    </button>
  );
  if (reader.reading) return item("Stop reading", reader.stop);
  if (!reader.wasInterrupted(text))
    return item("Read aloud", () => reader.read(text));
  return (
    <>
      {item("Continue reading", () => reader.resume(text))}
      {item("Read from the start", () => reader.read(text))}
    </>
  );
}

export function VoiceSettings() {
  const [settings, setSettings] = useState(preferences);
  const [voices, setVoices] = useState<SpeechVoice[] | null>(null);
  const [lang, setLang] = useState<Language>(() => replyLanguage(""));
  const reader = useReader(null);
  const update = (change: Partial<typeof settings>) => {
    const next = { ...settings, ...change };
    savePreferences(next);
    setSettings(next);
  };
  useEffect(() => {
    let mounted = true;
    // Also when the user returns from installing a voice.
    const refresh = () => {
      if (document.hidden) return;
      void speech
        .listVoices()
        .catch(() => [])
        .then((found) => {
          if (mounted) setVoices(found);
        });
    };
    refresh();
    document.addEventListener("visibilitychange", refresh);
    const browser = globalThis.speechSynthesis;
    browser?.addEventListener?.("voiceschanged", refresh);
    const forget = onSpeechServerChange(refresh);
    return () => {
      mounted = false;
      forget();
      document.removeEventListener("visibilitychange", refresh);
      browser?.removeEventListener?.("voiceschanged", refresh);
    };
  }, []);
  const choices = (voices ?? []).filter(
    (voice) => languageOf(voice.lang) === lang,
  );
  const server = choices.find((voice) => voice.server);
  const chosen = choices.find(({ id }) => id === settings.voices[lang]);
  return (
    <section className="settings-section speech-settings">
      <div className="settings-section-heading">
        <h2>Reading aloud</h2>
        <p>
          The chat stays quiet until you hold a message and choose “Read aloud”.
          Talk speaks its answers by itself.
        </p>
      </div>
      <label>
        <span>Language</span>
        <select
          value={lang}
          onChange={(event) => setLang(event.target.value as Language)}
        >
          {languages.map((id) => (
            <option key={id} value={id}>
              {names[id]}
            </option>
          ))}
        </select>
      </label>
      <label>
        <span>{names[lang]} voice</span>
        <select
          value={chosen?.id ?? ""}
          onChange={(event) =>
            update({
              voices: { ...settings.voices, [lang]: event.target.value },
            })
          }
        >
          <option value="">
            Automatic ({server ? server.name : "offline"})
          </option>
          {server ? <option value={server.id}>{server.name}</option> : null}
          {choices
            .filter((voice) => !voice.server)
            .map((voice, index) => (
              <option key={voice.id} value={voice.id}>
                {server ? "Phone voice" : "Voice"} {index + 1} ({voice.lang}
                {voice.offline ? "" : ", online"})
              </option>
            ))}
        </select>
      </label>
      {voices && !choices.some(({ offline }) => offline) ? (
        <p className="settings-note">
          No offline {names[lang]} voice is installed. Add one in Android&apos;s
          text-to-speech settings.
        </p>
      ) : null}
      {server && (!chosen || chosen.server) ? (
        <p className="settings-note">
          {server.name} is a computer voice. Your own server speaks; a phone
          voice takes over when it does not answer in time.
        </p>
      ) : null}
      {chosen && !chosen.offline && !chosen.server ? (
        <p className="settings-note">
          An online voice sends the text of your replies to its provider.
        </p>
      ) : null}
      <label>
        <span>Speed: {settings.rate}×</span>
        <input
          type="range"
          min="0.5"
          max="2"
          step="0.1"
          value={settings.rate}
          onChange={(event) => update({ rate: Number(event.target.value) })}
        />
      </label>
      <button
        type="button"
        className="button secondary compact"
        onClick={() => reader.read(samples[lang], lang)}
      >
        Test voice
      </button>
      <SpeechStatus reader={reader} />
    </section>
  );
}
