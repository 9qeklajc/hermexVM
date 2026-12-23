import { useCallback, useEffect, useRef, useState } from "react";
import type { HermesChannelMessage } from "@contexcgi/protocol";
import type { ChannelSnapshot } from "../lib/channel";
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
/** What arrives this soon after the app came back was sent in the background. */
const RETURN_MS = 2_000;
/** Talk or a recording: speech would interrupt it or end up in it. */
const BUSY = "dialog[open], .voice-recording";

type Job = { text: string; lang: Language };

async function whyNot(lang: Language): Promise<string> {
  const voices = await speech.listVoices().catch(() => []);
  return selectVoice(voices, lang, preferences().voices[lang])
    ? `Could not read this aloud. Try another ${names[lang]} voice in Settings.`
    : `No offline ${names[lang]} voice is installed. Add one in Android's text-to-speech settings.`;
}

export type Reader = ReturnType<typeof useReader>;

/** Reads replies aloud while its screen shows `scope`, and stops with it. */
export function useReader(scope: string) {
  const [reading, setReading] = useState(false);
  const [error, setError] = useState("");
  const mounted = useRef(false);
  const visibleSince = useRef(0);
  const queue = useRef<Job[]>([]);
  /** The run that owns the speech; 0 when there is none. */
  const run = useRef(0);
  const runs = useRef(0);

  const stop = useCallback(() => {
    queue.current = [];
    setError("");
    if (!run.current) return;
    run.current = 0;
    setReading(false);
    void speech.stop();
  }, []);

  useEffect(() => {
    mounted.current = true;
    const visibility = () => {
      if (document.hidden) stop();
      else visibleSince.current = Date.now();
    };
    document.addEventListener("visibilitychange", visibility);
    return () => {
      mounted.current = false;
      document.removeEventListener("visibilitychange", visibility);
      stop();
    };
  }, [scope, stop]);

  const play = useCallback(async (job: Job) => {
    const own = (run.current = ++runs.current);
    queue.current = [];
    setError("");
    setReading(true);
    for (let next: Job | undefined = job; next; next = queue.current.shift()) {
      const result = await speech.speak(next.text, { lang: next.lang });
      const problem = result === "error" ? await whyNot(next.lang) : "";
      if (run.current !== own) return;
      if (problem) setError(problem);
      if (result === "stopped") break;
    }
    run.current = 0;
    queue.current = [];
    setReading(false);
  }, []);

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

  /** Read a reply that just arrived, after the current one, if the user wants. */
  const readNew = useCallback(
    (markdown: string) => {
      if (
        !mounted.current ||
        document.hidden ||
        Date.now() - visibleSince.current < RETURN_MS ||
        !preferences().auto ||
        document.querySelector(BUSY)
      )
        return;
      const text = speakableText(markdown);
      if (!text) return;
      const job = { text, lang: replyLanguage(text) };
      if (run.current) queue.current.push(job);
      else void play(job);
    },
    [play],
  );

  return { reading, error, read, readNew, stop };
}

/**
 * Hand over the agent messages that arrive while this channel is open. What was
 * sent before it was opened, or while there was no connection, is history.
 */
export function useNewReplies(
  state: ChannelSnapshot,
  channel: string,
  live: boolean,
  onReply: (text: string) => void,
) {
  const client = state.connection?.client;
  const known = useRef<{
    key: unknown[];
    since: number;
    seq: number;
  } | null>(null);
  const { cursor, viewed, messages } = state;
  useEffect(() => {
    if (!live || !client || !cursor || viewed !== channel) {
      known.current = null;
      return;
    }
    const key = [client, cursor.storeId, channel];
    const last = known.current;
    if (!last || key.some((part, index) => part !== last.key[index])) {
      known.current = { key, since: Date.now(), seq: cursor.seq };
      return;
    }
    const isNew = (message: HermesChannelMessage) =>
      message.from === "agent" &&
      message.seq > last.seq &&
      message.at >= last.since;
    const replies = messages.filter(isNew);
    last.seq = Math.max(last.seq, cursor.seq);
    for (const { text } of replies) onReply(text);
  }, [live, client, cursor, viewed, channel, messages, onReply]);
}

export function SpeechStatus({ reader }: { reader: Reader }) {
  if (!reader.reading && !reader.error) return null;
  return (
    <div className="speech-status" role="status">
      <span>{reader.error || "Reading aloud…"}</span>
      <button
        type="button"
        className="button secondary compact"
        onClick={reader.stop}
      >
        {reader.reading ? "Stop" : "Dismiss"}
      </button>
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
  return (
    <button
      type="button"
      onClick={() => {
        close();
        if (reader.reading) reader.stop();
        else reader.read(text);
      }}
    >
      {reader.reading ? "Stop reading" : "Read aloud"}
    </button>
  );
}

export function VoiceSettings() {
  const [settings, setSettings] = useState(preferences);
  const [voices, setVoices] = useState<SpeechVoice[] | null>(null);
  const [lang, setLang] = useState<Language>(() => replyLanguage(""));
  const reader = useReader("settings");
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
      <label className="settings-section-heading settings-heading-row">
        <div>
          <h2>Read new replies aloud</h2>
          <p>Only in the conversation that is open on the screen.</p>
        </div>
        <input
          className="channel-notification-switch"
          type="checkbox"
          role="switch"
          aria-label="Read new replies aloud"
          checked={settings.auto}
          onChange={(event) => update({ auto: event.target.checked })}
        />
      </label>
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
