import { Capacitor, registerPlugin } from "@capacitor/core";
import type { SpeechOutput, SpeechVoice, SpeakResult } from "./speech";
import { replyLanguage } from "./speechText";
const native = registerPlugin<{
  listVoices(): Promise<{ voices: SpeechVoice[] }>;
  speak(o: {
    text: string;
    voiceId: string;
    rate: number;
    allowNetwork: boolean;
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
async function listVoices(): Promise<SpeechVoice[]> {
  if (android()) return (await native.listVoices()).voices;
  return (synth()?.getVoices() ?? []).map((v) => ({
    id: v.voiceURI,
    name: v.name,
    lang: v.lang,
    offline: v.localService,
  }));
}

/**
 * The chosen voice, or else an offline one; never of another language. The
 * region the user knows comes first: the phone's own, or else the common one.
 */
export function selectVoice(voices: SpeechVoice[], lang: string, id?: string) {
  const language = languageOf(lang);
  const matching = voices.filter(
    (voice) => languageOf(voice.lang) === language,
  );
  const chosen = id && matching.find((voice) => voice.id === id);
  if (chosen) return chosen;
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
async function stop() {
  generation++;
  cancelPending?.();
  cancelPending = undefined;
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

/** One speech at a time: a new one stops the one before. */
const driver: SpeechOutput = {
  listVoices,
  isAvailable: async () => {
    try {
      const chosen = Object.values(preferences().voices);
      return (await listVoices()).some(
        ({ id, offline }) => offline || chosen.includes(id),
      );
    } catch {
      return false;
    }
  },
  stop,
  async speak(text, options = {}) {
    const stopping = stop();
    const turn = generation;
    const stopped = new Promise<SpeakResult>((resolve) => {
      cancelPending = () => resolve("stopped");
    });
    const play = async (): Promise<SpeakResult> => {
      await stopping;
      const saved = preferences();
      const lang = options.lang ?? replyLanguage(text);
      const id = options.voiceId ?? saved.voices[languageOf(lang)];
      const voice = selectVoice(await listVoices(), lang, id);
      if (turn !== generation || document.hidden) return "stopped";
      if (!voice || !text.trim()) return "error";
      const rate = speed(options.rate ?? saved.rate);
      if (!android()) return playInBrowser(text, voice, rate);
      const { result } = await native.speak({
        text,
        rate,
        voiceId: voice.id,
        allowNetwork: id === voice.id,
      });
      return result;
    };
    return Promise.race([stopped, play().catch(() => "error" as const)]);
  },
};
export function getSpeechOutput(): SpeechOutput {
  return driver;
}
