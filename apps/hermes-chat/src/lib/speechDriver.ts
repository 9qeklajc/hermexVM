import { Capacitor, registerPlugin } from "@capacitor/core";
import type { SpeechOutput, SpeechVoice, SpeakResult } from "./speech";
import { speechPieces, type SpeechPiece } from "./speechPieces";
import {
  SERVER_LIMIT_MS,
  serverAudio,
  serverVoices,
  serverWasLate,
} from "./speechServer";
import { replyLanguage } from "./speechText";

/**
 * A reply in several parts keeps audio focus from the first part until stop().
 * If a call or another app takes the focus in between, `next` is "stopped".
 */
type Part = "first" | "next";
const native = registerPlugin<{
  listVoices(): Promise<{ voices: SpeechVoice[] }>;
  speak(o: {
    text: string;
    voiceId: string;
    rate: number;
    allowNetwork: boolean;
    /** Missing when this is all there is to say. */
    part?: Part;
  }): Promise<{ result: SpeakResult }>;
  /** Resolves when the audio has been heard to its end. */
  play(o: {
    audio: string;
    rate: number;
    part: Part;
  }): Promise<{ result: SpeakResult }>;
  stop(): Promise<void>;
}>("SpeechOutput");
const android = () => Capacitor.getPlatform() === "android";
const synth = () => globalThis.speechSynthesis;
export type Preferences = {
  /** Read new replies aloud. */
  auto: boolean;
  rate: number;
  /** The chosen voice by language, such as `de`; none means automatic. */
  voices: Record<string, string>;
};
const KEY = "speech-settings";
const speed = (rate: number) => Math.min(2, Math.max(0.5, rate));
export const languageOf = (tag: string) => tag.toLowerCase().split(/[-_]/)[0]!;

export function preferences(): Preferences {
  let saved: Partial<Preferences> | null = null;
  try {
    saved = JSON.parse(localStorage.getItem(KEY) ?? "null");
  } catch {
    // Unreadable settings count as none.
  }
  return {
    auto: saved?.auto === true,
    rate: speed(Number(saved?.rate) || 1),
    voices: saved?.voices ?? {},
  };
}
export function savePreferences(preferences: Preferences) {
  localStorage.setItem(KEY, JSON.stringify(preferences));
}
async function phoneVoices(): Promise<SpeechVoice[]> {
  if (android()) return (await native.listVoices()).voices;
  return (synth()?.getVoices() ?? []).map((v) => ({
    id: v.voiceURI,
    name: v.name,
    lang: v.lang,
    offline: v.localService,
  }));
}

async function listVoices(): Promise<SpeechVoice[]> {
  const [server, phone] = await Promise.all([serverVoices(), phoneVoices()]);
  return [...server, ...phone];
}

/**
 * The chosen voice, or else the server's, or else an offline one; never of
 * another language. For the phone's voices, the
 * region the user knows comes first: the phone's own, or else the common one.
 */
export function selectVoice(voices: SpeechVoice[], lang: string, id?: string) {
  const language = languageOf(lang);
  const matching = voices.filter(
    (voice) => languageOf(voice.lang) === language,
  );
  const chosen = id && matching.find((voice) => voice.id === id);
  if (chosen) return chosen;
  const server = matching.find((voice) => voice.server);
  if (server) return server;
  const offline = matching.filter((voice) => voice.offline);
  const own = [lang, ...(globalThis.navigator?.languages ?? [])];
  const regions = [
    ...own.filter((tag) => /[-_]/.test(tag)),
    language === "en" ? "en-US" : `${language}-${language}`,
  ].map((tag) => tag.toLowerCase().replace("_", "-"));
  for (const region of regions) {
    const voice = offline.find(
      ({ lang }) => lang.toLowerCase().replace("_", "-") === region,
    );
    if (voice) return voice;
  }
  return offline[0];
}

let generation = 0;
let cancelPending: (() => void) | undefined;
let browserAudio: HTMLAudioElement | undefined;
async function stop() {
  generation++;
  cancelPending?.();
  cancelPending = undefined;
  browserAudio?.pause();
  browserAudio = undefined;
  if (android()) await native.stop().catch(() => {});
  else synth()?.cancel();
}

function playInBrowser(text: string, voice: SpeechVoice, rate: number) {
  return new Promise<SpeakResult>((resolve) => {
    const chosen = synth()
      .getVoices()
      .find(({ voiceURI }) => voiceURI === voice.id);
    if (!chosen) return resolve("error");
    const utterance = new SpeechSynthesisUtterance(text);
    utterance.voice = chosen;
    utterance.lang = voice.lang;
    utterance.rate = rate;
    utterance.onend = () => resolve("done");
    utterance.onerror = () => resolve("error");
    synth().speak(utterance);
  });
}

function playAudioInBrowser(audio: string, rate: number) {
  return new Promise<SpeakResult>((resolve) => {
    const player = new Audio(`data:audio/ogg;base64,${audio}`);
    browserAudio = player;
    player.playbackRate = rate;
    player.onended = () => resolve("done");
    player.onerror = () => resolve("error");
    player.play().catch(() => resolve("error"));
  });
}

type Options = { lang: string; voiceId?: string; rate?: number };
/** Requested ahead, so that one piece follows the other without a gap. */
const AHEAD = 2;

/** `null` if the audio does not arrive in time or at all. */
function inTime(audio: Promise<string>, ms: number): Promise<string | null> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      serverWasLate();
      resolve(null);
    }, ms);
    const settle = (value: string | null) => {
      clearTimeout(timer);
      resolve(value);
    };
    audio.then(settle, () => settle(null));
  });
}

/**
 * Speaks one reply. `pieces` says what, once it is known whose voice reads it.
 * Playback of a piece starts while the next ones are fetched. If the server
 * fails, the phone's voice reads the rest, from the start of the sentence.
 */
function speakReply(
  pieces: (
    server: boolean,
  ) => Iterable<SpeechPiece> | AsyncIterable<SpeechPiece>,
  { lang, voiceId, rate: wantedRate }: Options,
  /** The phone's voice gets the whole reply in one piece. */
  whole = false,
): Promise<SpeakResult> {
  const stopping = stop();
  const turn = generation;
  const abort = new AbortController();
  const stopped = new Promise<SpeakResult>((resolve) => {
    cancelPending = () => {
      abort.abort();
      resolve("stopped");
    };
  });
  const over = () => turn !== generation || document.hidden;

  const play = async (): Promise<SpeakResult> => {
    await stopping;
    const saved = preferences();
    const id = voiceId ?? saved.voices[languageOf(lang)];
    const rate = speed(wantedRate ?? saved.rate);
    // Also wakes the phone's voice up, in case it has to take over.
    const phone = phoneVoices();
    phone.catch(() => {});
    const onPhone = async () => selectVoice(await phone, lang, id);
    const find = async () => {
      const server = await serverVoices();
      const voice = server.length && selectVoice(server, lang, id);
      if (!voice) return undefined;
      // A phone voice that the user chose stays the choice.
      const chosen =
        id && id !== voice.id && (await onPhone().catch(() => null));
      return chosen && chosen.id === id ? undefined : voice;
    };
    const asked = Date.now();
    let server = await find();
    // The first piece shares its limit with the search for the voice.
    let limit = SERVER_LIMIT_MS - (Date.now() - asked);
    if (over()) return "stopped";

    const phoneVoice = async (text: string, part?: Part) => {
      const voice = await onPhone();
      if (over()) return "stopped";
      if (!voice || !text.trim()) return "error";
      if (!android()) return playInBrowser(text, voice, rate);
      const { result } = await native.speak({
        text,
        rate,
        voiceId: voice.id,
        allowNetwork: id === voice.id,
        ...(part && { part }),
      });
      return result;
    };

    async function* take() {
      yield* pieces(Boolean(server));
    }
    const source = take();
    const next = async () => {
      const { value } = await source.next();
      if (!value) return null;
      const audio =
        server && !abort.signal.aborted
          ? serverAudio(value.text, server, abort.signal)
          : null;
      audio?.catch(() => {});
      return { ...value, audio };
    };
    const queue = [next()];
    let started = false;
    let sentence = "";
    const single = whole && !server;
    let result = "done" as SpeakResult;
    const speakAll = async () => {
      while (result === "done") {
        while (queue.length <= AHEAD) queue.push(next());
        const piece = await queue.shift()!;
        if (over() || !piece) return;
        const part: Part = started ? "next" : "first";
        result = "error";
        if (server) {
          const audio = piece.audio && (await inTime(piece.audio, limit));
          if (over()) return;
          limit = SERVER_LIMIT_MS;
          if (audio)
            result = android()
              ? await native.play({ audio, rate, part }).then(
                  (played) => played.result,
                  () => "error" as const,
                )
              : await playAudioInBrowser(audio, rate);
          if (result === "error") {
            // The phone reads on. Two voices in one sentence sound broken, so it
            // begins this sentence again.
            server = undefined;
            abort.abort();
            result = await phoneVoice(`${sentence} ${piece.text}`.trim(), part);
          }
        } else result = await phoneVoice(piece.text, single ? undefined : part);
        started = true;
        sentence = piece.ends ? "" : `${sentence} ${piece.text}`.trim();
      }
    };
    try {
      await speakAll();
    } finally {
      void source.return().catch(() => {});
    }
    if (over()) return "stopped" as const;
    // Gives audio focus back; what was playing before may go on.
    if (android() && !single && result !== "stopped")
      await native.stop().catch(() => {});
    return started ? result : "error";
  };
  return Promise.race([
    stopped,
    play()
      .catch(() => "error" as const)
      .finally(() => abort.abort()),
  ]);
}

/**
 * Speak a reply that is still being written: yield each piece as soon as it is
 * complete. One speech at a time, like speak(); stop() ends it, and `pieces`
 * should then end too. Resolves when the last piece has been heard.
 */
export function speakPieces(
  pieces: AsyncIterable<SpeechPiece>,
  options: Options,
): Promise<SpeakResult> {
  return speakReply(() => pieces, options);
}

/** One speech at a time: a new one stops the one before. */
const driver: SpeechOutput = {
  listVoices,
  isAvailable: async () => {
    try {
      const chosen = Object.values(preferences().voices);
      const phone = await phoneVoices().catch(() => []);
      return (
        phone.some(({ id, offline }) => offline || chosen.includes(id)) ||
        (await serverVoices()).length > 0
      );
    } catch {
      return false;
    }
  },
  stop,
  speak: (text, options = {}) =>
    speakReply(
      (server) =>
        server ? speechPieces(text) : text.trim() ? [{ text, ends: true }] : [],
      { ...options, lang: options.lang ?? replyLanguage(text) },
      true,
    ),
};
export function getSpeechOutput(): SpeechOutput {
  return driver;
}
