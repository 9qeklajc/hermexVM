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
  auto: boolean;
  rate: number;
  voices: Record<string, string>;
};
export function preferences(): Preferences {
  try {
    return {
      auto: false,
      rate: 1,
      voices: {},
      ...JSON.parse(localStorage.getItem("speech-settings") || "{}"),
    };
  } catch {
    return { auto: false, rate: 1, voices: {} };
  }
}
export function savePreferences(p: Preferences) {
  localStorage.setItem("speech-settings", JSON.stringify(p));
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
export function selectVoice(voices: SpeechVoice[], lang: string, id?: string) {
  const candidates = voices.filter(
    (v) =>
      v.lang.toLowerCase().split(/[-_]/)[0] ===
      lang.toLowerCase().split(/[-_]/)[0],
  );
  return id
    ? candidates.find((v) => v.id === id)
    : candidates.find((v) => v.offline);
}
let generation = 0;
let cancelPending: (() => void) | undefined;
async function stop() {
  generation++;
  cancelPending?.();
  cancelPending = undefined;
  if (android()) await native.stop();
  else synth()?.cancel();
}
const driver: SpeechOutput = {
  listVoices,
  isAvailable: async () => {
    try {
      return (await listVoices()).length > 0;
    } catch {
      return false;
    }
  },
  stop,
  async speak(text, options = {}) {
    const stopping = stop();
    const turn = generation;
    try {
      await stopping;
      const p = preferences();
      const lang = options.lang ?? replyLanguage(text);
      const id = options.voiceId ?? p.voices[lang];
      const voice = selectVoice(await listVoices(), lang, id);
      if (turn !== generation || document.hidden) return "stopped";
      if (!voice || !text.trim()) return "error";
      const rate = Math.min(2, Math.max(0.5, options.rate ?? p.rate));
      if (android())
        return (
          await native.speak({
            text,
            rate,
            voiceId: voice.id,
            allowNetwork: id === voice.id,
          })
        ).result;
      const chosen = synth()
        .getVoices()
        .find((v) => v.voiceURI === voice.id);
      if (!chosen) return "error";
      return await new Promise<SpeakResult>((resolve) => {
        const u = new SpeechSynthesisUtterance(text);
        u.voice = chosen;
        u.lang = voice.lang;
        u.rate = rate;
        const finish = (r: SpeakResult) => {
          if (turn === generation) cancelPending = undefined;
          resolve(r);
        };
        cancelPending = () => finish("stopped");
        u.onend = () => finish("done");
        u.onerror = () => finish("error");
        synth().speak(u);
      });
    } catch {
      return turn === generation ? "error" : "stopped";
    }
  },
};
export function getSpeechOutput(): SpeechOutput {
  return driver;
}
