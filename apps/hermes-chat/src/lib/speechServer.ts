import { HermesSpeechError, type HermesChatClient } from "@contexcgi/client";
import type { SpeechVoice } from "./speech";

/**
 * How long a piece may take before the phone's voice takes over. The first one
 * normally needs 1 to 2.5 s from request to audio, measured on a busy server.
 */
export const SERVER_LIMIT_MS = 5_000;
/** After a failure, use the phone's voice for this long without asking. */
const RETRY_MS = 60_000;
const PREFIX = "server:";
const STORE_KEY = "speech-phrases";
const CACHE_CHARS = 4_000_000;

/** What Talk says again and again (see SPOKEN in talk.ts); kept on the phone. */
export const PHRASES = new Set([
  "Ich arbeite daran.",
  "Hermes arbeitet noch. Ich sende es, sobald er fertig ist.",
  "Dafür brauche ich deine Eingabe auf dem Bildschirm.",
  "I'm working on it.",
  "Hermes is still working. I'll send it when that is done.",
  "I need you to answer this on the screen.",
]);

type SpeechClient = Pick<
  HermesChatClient,
  "speechCapabilities" | "synthesizeSpeech"
>;

let client: SpeechClient | null = null;
let voices: Promise<SpeechVoice[]> = Promise.resolve([]);
/** Do not ask the server before this time. */
let quietUntil = 0;
/** Pieces in a row that did not arrive in time. */
let late = 0;
const listeners = new Set<() => void>();
/** Base64 audio by voice, language and text; the oldest entry is first. */
const cache = new Map<string, string>();
let cached = 0;

function ask() {
  const own = client;
  quietUntil = Infinity; // Until there is an answer.
  voices = own
    ? own
        .speechCapabilities({ timeout: SERVER_LIMIT_MS })
        .then(
          (found) => {
            if (own === client)
              quietUntil = found.available ? 0 : Date.now() + RETRY_MS;
            return found.available
              ? found.voices.flatMap(({ id, name, languages }) =>
                  languages.map((lang) => ({
                    id: PREFIX + id,
                    name: `${name} (own server)`,
                    lang,
                    offline: false,
                    server: true,
                  })),
                )
              : [];
          },
          () => {
            if (own === client) quietUntil = Date.now() + RETRY_MS;
            return [];
          },
        )
        .then((found) => {
          if (own === client) for (const listener of listeners) listener();
          return found;
        })
    : Promise.resolve([]);
}

/** Use the voices of this bridge from now on; null while not connected. */
export function setSpeechServer(next: SpeechClient | null) {
  if (next === client) return;
  client = next;
  late = 0;
  ask();
  if (!next) for (const listener of listeners) listener();
}

export function onSpeechServerChange(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** None while the server is known to be unavailable; asks again after a while. */
export async function serverVoices(): Promise<SpeechVoice[]> {
  if (client && quietUntil !== Infinity && quietUntil) {
    if (Date.now() < quietUntil) return [];
    // Not worth a wait: the next reply has the answer.
    ask();
    return [];
  }
  return voices;
}

/** One slow moment may happen; a server that is always late is not asked. */
export function serverWasLate() {
  if (++late < 2) return;
  late = 0;
  quietUntil = Date.now() + RETRY_MS;
}

function storedPhrases(): Record<string, string> {
  try {
    return JSON.parse(localStorage.getItem(STORE_KEY) ?? "{}") ?? {};
  } catch {
    return {};
  }
}

function keep(key: string, text: string, audio: string) {
  cache.delete(key);
  cache.set(key, audio);
  cached += audio.length;
  for (const [old, { length }] of cache) {
    if (cached <= CACHE_CHARS) break;
    cache.delete(old);
    cached -= length;
  }
  if (!PHRASES.has(text)) return;
  try {
    localStorage.setItem(
      STORE_KEY,
      JSON.stringify({ ...storedPhrases(), [key]: audio }),
    );
  } catch {
    // No room: it is fetched again next time.
  }
}

/** Forget all audio, as when the user disconnects this phone. */
export function clearSpeechCache() {
  cache.clear();
  cached = 0;
  localStorage.removeItem(STORE_KEY);
}

/** Base64 Ogg Opus of one piece. Rejects when the phone has to take over. */
export async function serverAudio(
  text: string,
  voice: SpeechVoice,
  signal: AbortSignal,
): Promise<string> {
  const key = JSON.stringify([voice.id, voice.lang, text]);
  const known = cache.get(key) ?? (PHRASES.has(text) && storedPhrases()[key]);
  if (known) return known;
  const own = client;
  if (!own) throw new Error("Not connected");
  try {
    const { contentBase64 } = await own.synthesizeSpeech(
      { text, lang: voice.lang, voice: voice.id.slice(PREFIX.length) },
      { signal },
    );
    late = 0;
    if (!cache.has(key)) keep(key, text, contentBase64);
    return contentBase64;
  } catch (cause) {
    // Only this piece failed; a service that is gone stays away longer.
    const passes =
      cause instanceof HermesSpeechError && cause.code !== "UNSUPPORTED";
    if (own === client && !signal.aborted && !passes)
      quietUntil = Date.now() + RETRY_MS;
    throw cause;
  }
}
