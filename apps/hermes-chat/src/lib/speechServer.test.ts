// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { HermesSpeechError, type HermesChatClient } from "@contexcgi/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getSpeechOutput, speakPieces, type SpeakResult } from "./speech";
import { savePreferences } from "./speechDriver";
import type { SpeechPiece } from "./speechPieces";
import {
  PHRASES,
  SERVER_LIMIT_MS,
  clearSpeechCache,
  setSpeechServer,
} from "./speechServer";
import { startVoiceRecording } from "./voice";

type Played = { part?: string; audio?: string; text?: string };
const phone = vi.hoisted(() => ({
  listVoices: vi.fn(),
  speak: vi.fn(),
  play: vi.fn(),
  stop: vi.fn(),
}));
vi.mock("@capacitor/core", () => ({
  Capacitor: { getPlatform: () => "android" },
  registerPlugin: () => phone,
}));

const speech = getSpeechOutput();
const DE = "Der erste Satz ist hier. Der zweite Satz folgt. Und der dritte.";
const [A, B, C] = [
  "Der erste Satz ist hier.",
  "Der zweite Satz folgt.",
  "Und der dritte.",
] as const;

/** What was heard, in order: "server:" or "phone:" and the text. */
let heard: string[];
/** Ends the playback that runs now. */
let finish: ((result: SpeakResult) => void) | undefined;
let manual: boolean;
const parts = () => phone.play.mock.calls.map(([o]) => (o as Played).part);

type Audio = { contentBase64: string; durationSeconds: number };
const audioOf = (text: string): Audio => ({
  contentBase64: `audio(${text})`,
  durationSeconds: 1,
});
const bridge = () => ({
  speechCapabilities: vi.fn(async () => ({
    available: true,
    voices: [{ id: "matilde", name: "Matilde", languages: ["de", "en"] }],
    maxChars: 400,
  })),
  synthesizeSpeech: vi.fn<HermesChatClient["synthesizeSpeech"]>(
    async ({ text }) => audioOf(text),
  ),
});
let server: ReturnType<typeof bridge>;
const asked = () => server.synthesizeSpeech.mock.calls.map(([o]) => o.text);
const connect = () => setSpeechServer((server = bridge()));

beforeEach(() => {
  const stored = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => stored.set(key, value),
    removeItem: (key: string) => stored.delete(key),
  });
  heard = [];
  finish = undefined;
  manual = false;
  const sound = (what: string) =>
    new Promise<{ result: SpeakResult }>((resolve) => {
      heard.push(what);
      if (manual) finish = (result) => resolve({ result });
      else resolve({ result: "done" });
    });
  phone.play.mockImplementation(({ audio }: Played) =>
    sound(`server:${/\((.*)\)/.exec(audio!)![1]}`),
  );
  phone.speak.mockImplementation(({ text }: Played) => sound(`phone:${text}`));
  // The plugin answers the running call before it answers stop().
  phone.stop.mockImplementation(async () => finish?.("stopped"));
  phone.listVoices.mockResolvedValue({
    voices: ["de-DE", "en-US", "nl-NL"].map((lang) => ({
      ...{ id: `phone-${lang}`, name: lang, lang, offline: true },
    })),
  });
  connect();
});
afterEach(async () => {
  await speech.stop();
  setSpeechServer(null);
  clearSpeechCache();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

describe("the voice of the own server", () => {
  it("reads German and English, sentence by sentence and in order", async () => {
    expect(await speech.speak(DE)).toBe("done");
    expect(heard).toEqual([A, B, C].map((text) => `server:${text}`));
    expect(await speech.speak("The build is green, and it is done.")).toBe(
      "done",
    );
    expect(server.synthesizeSpeech.mock.lastCall![0]).toEqual({
      ...{ text: "The build is green, and it is done." },
      ...{ lang: "en", voice: "matilde" },
    });
    expect(phone.speak).not.toHaveBeenCalled();
  });

  it("keeps audio focus from the first sentence to the last", async () => {
    await speech.speak(DE);
    expect(parts()).toEqual(["first", "next", "next"]);
    // Once before the reply, once to give the focus back.
    expect(phone.stop).toHaveBeenCalledTimes(2);
  });

  it("plays the first sentence at once and fetches the next meanwhile", async () => {
    manual = true;
    const waiting = new Map<string, (audio: Audio) => void>();
    server.synthesizeSpeech.mockImplementation(
      ({ text }) => new Promise((resolve) => waiting.set(text, resolve)),
    );
    const speaking = speech.speak(DE);
    await vi.waitFor(() => expect(asked()).toEqual([A, B, C]));
    // Out of order: the second one must wait for the first.
    waiting.get(B)!(audioOf(B));
    await Promise.resolve();
    expect(heard).toEqual([]);
    waiting.get(A)!(audioOf(A));
    await vi.waitFor(() => expect(heard).toEqual([`server:${A}`]));
    finish!("done");
    await vi.waitFor(() => expect(heard).toHaveLength(2));
    waiting.get(C)!(audioOf(C));
    finish!("done");
    await vi.waitFor(() => expect(heard).toHaveLength(3));

    // Not over before the last sentence has really been heard.
    let result = "";
    void speaking.then((value) => (result = value));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(result).toBe("");
    finish!("done");
    expect(await speaking).toBe("done");
  });

  it("leaves the phone's voice to a user who chose it, and to other languages", async () => {
    savePreferences({ auto: false, rate: 1, voices: { de: "phone-de-DE" } });
    await speech.speak(DE);
    expect(heard).toEqual([`phone:${DE}`]);
    await speech.speak("Dit is mijn antwoord, het werkt niet.");
    expect(heard[1]).toMatch(/^phone:Dit/);
    // A choice for German says nothing about English.
    await speech.speak("The build is green.");
    expect(heard[2]).toBe("server:The build is green.");
    savePreferences({ auto: false, rate: 1, voices: { de: "removed" } });
    await speech.speak("Fertig und gut.");
    expect(heard[3]).toBe("server:Fertig und gut.");
  });

  it("is listed for both languages and enough on its own", async () => {
    phone.listVoices.mockResolvedValue({ voices: [] });
    expect(await speech.isAvailable()).toBe(true);
    expect(await speech.listVoices()).toEqual(
      ["de", "en"].map((lang) => ({
        ...{ id: "server:matilde", name: "Matilde (own server)", lang },
        ...{ offline: false, server: true },
      })),
    );
    phone.listVoices.mockRejectedValue(new Error("no engine"));
    expect(await speech.speak(A)).toBe("done");
  });
});

describe("stop and interruption", () => {
  it("stops in the middle: silence, no more requests, late audio is dropped", async () => {
    manual = true;
    let late: (audio: Audio) => void = () => {};
    const signals: AbortSignal[] = [];
    server.synthesizeSpeech.mockImplementation(({ text }, options) => {
      signals.push(options!.signal!);
      return text === A
        ? Promise.resolve(audioOf(text))
        : new Promise((resolve) => (late = resolve));
    });
    const speaking = speech.speak(DE);
    await vi.waitFor(() => expect(heard).toHaveLength(1));
    await speech.stop();
    expect(await speaking).toBe("stopped");
    expect(signals.every((signal) => signal.aborted)).toBe(true);
    late(audioOf(C));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(heard).toEqual([`server:${A}`]);
    expect(phone.speak).not.toHaveBeenCalled();
  });

  it("stops while the first sentence is still being fetched", async () => {
    server.synthesizeSpeech.mockReturnValue(new Promise(() => {}));
    const speaking = speech.speak(DE);
    await vi.waitFor(() => expect(asked()).toHaveLength(3));
    void speech.stop();
    expect(await speaking).toBe("stopped");
    expect(heard).toEqual([]);
  });

  it("a second answer replaces the first one completely", async () => {
    manual = true;
    const first = speech.speak(DE);
    await vi.waitFor(() => expect(heard).toHaveLength(1));
    const second = speech.speak("Das ist die neue Antwort.");
    expect(await first).toBe("stopped");
    await vi.waitFor(() => expect(heard).toHaveLength(2));
    finish!("done");
    expect(await second).toBe("done");
    expect(heard).toEqual([`server:${A}`, "server:Das ist die neue Antwort."]);
    expect(parts()).toEqual(["first", "first"]);
  });

  it("a phone call ends the whole reply, also for the phone's voice", async () => {
    manual = true;
    const speaking = speech.speak(DE);
    await vi.waitFor(() => expect(heard).toHaveLength(1));
    finish!("stopped"); // Audio focus was lost.
    expect(await speaking).toBe("stopped");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(heard).toHaveLength(1);
  });

  it("opens the microphone only after the voice is silent", async () => {
    manual = true;
    const order: string[] = [];
    vi.stubGlobal("MediaRecorder", { isTypeSupported: () => true });
    vi.stubGlobal("navigator", {
      ...{ language: "de-DE", languages: ["de-DE"] },
      mediaDevices: {
        getUserMedia: async () => {
          order.push("microphone");
          throw new Error("enough");
        },
      },
    });
    const speaking = speech.speak(DE);
    await vi.waitFor(() => expect(heard).toHaveLength(1));
    phone.stop.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      order.push("silence");
      finish!("stopped");
    });
    await expect(
      startVoiceRecording({ onStop: () => {}, onError: () => {} }),
    ).rejects.toThrow("enough");
    expect(order).toEqual(["silence", "microphone"]);
    expect(await speaking).toBe("stopped");
  });
});

describe("the phone's voice as fallback", () => {
  const busy = new HermesSpeechError("BUSY", "busy", true);

  it("takes over at a sentence and stays until the reply ends", async () => {
    server.synthesizeSpeech.mockImplementation(async ({ text }) => {
      if (text === B) throw busy;
      return audioOf(text);
    });
    expect(await speech.speak(DE)).toBe("done");
    expect(heard).toEqual([`server:${A}`, `phone:${B}`, `phone:${C}`]);
    // Still the same reply, so audio focus goes on.
    expect(phone.speak.mock.calls.map(([o]) => (o as Played).part)).toEqual([
      "next",
      "next",
    ]);
    // The next reply has the server's voice again.
    await speech.speak(A);
    expect(heard.at(-1)).toBe(`server:${A}`);
  });

  it("begins a sentence again that was already cut", async () => {
    const start =
      "Klar, ich hab kurz nachgesehen: Dein Termin ist morgen um 14:30 Uhr,";
    const end = "und du brauchst ungefähr 25 Minuten bis dorthin.";
    server.synthesizeSpeech.mockImplementation(async ({ text }) => {
      if (text === end) throw busy;
      return audioOf(text);
    });
    await speech.speak(`${start} ${end} Alles klar so?`);
    expect(heard).toEqual([
      `server:${start}`,
      `phone:${start} ${end}`,
      "phone:Alles klar so?",
    ]);
  });

  it("takes over when the first sentence is too slow, but not before", async () => {
    vi.useFakeTimers();
    let signal: AbortSignal | undefined;
    server.synthesizeSpeech.mockImplementation((_input, options) => {
      signal = options!.signal;
      return new Promise(() => {});
    });
    const speaking = speech.speak(DE);
    await vi.advanceTimersByTimeAsync(SERVER_LIMIT_MS - 100);
    expect(heard).toEqual([]);
    await vi.advanceTimersByTimeAsync(200);
    expect(await speaking).toBe("done");
    expect(heard).toEqual([`phone:${A}`, `phone:${B}`, `phone:${C}`]);
    expect(signal!.aborted).toBe(true);
  });

  it("does not wait again and again for a server that is always late", async () => {
    vi.useFakeTimers();
    server.synthesizeSpeech.mockReturnValue(new Promise(() => {}));
    for (let count = 0; count < 2; count++) {
      const speaking = speech.speak(A);
      await vi.advanceTimersByTimeAsync(SERVER_LIMIT_MS + 100);
      await speaking;
    }
    const third = speech.speak(A);
    await vi.advanceTimersByTimeAsync(10);
    expect(heard).toHaveLength(3);
    expect(await third).toBe("done");
  });

  it("asks a server that is gone only after a while", async () => {
    vi.useFakeTimers();
    server.synthesizeSpeech.mockRejectedValue(
      new HermesSpeechError("UNSUPPORTED", "gone", false),
    );
    await speech.speak(A);
    await speech.speak(B);
    expect(server.synthesizeSpeech).toHaveBeenCalledTimes(1);
    expect(heard).toEqual([`phone:${A}`, `phone:${B}`]);
    server.synthesizeSpeech.mockImplementation(async ({ text }) =>
      audioOf(text),
    );
    await vi.advanceTimersByTimeAsync(61_000);
    await speech.speak(A); // Uses the phone, and asks the server meanwhile.
    await vi.advanceTimersByTimeAsync(10);
    await speech.speak(B);
    expect(heard.slice(2)).toEqual([`phone:${A}`, `server:${B}`]);
  });

  it("works with an old bridge as before", async () => {
    server = bridge();
    server.speechCapabilities.mockResolvedValue({
      ...{ available: false, voices: [], maxChars: 0 },
    });
    setSpeechServer(server);
    expect(await speech.speak(DE)).toBe("done");
    expect(phone.speak.mock.calls).toEqual([
      [{ text: DE, rate: 1, voiceId: "phone-de-DE", allowNetwork: false }],
    ]);
    expect(server.synthesizeSpeech).not.toHaveBeenCalled();
  });

  it("takes over when the audio cannot be played", async () => {
    phone.play.mockRejectedValueOnce(new Error("not implemented"));
    expect(await speech.speak(A)).toBe("done");
    expect(heard).toEqual([`phone:${A}`]);
  });

  it("reports an error only when no voice is left", async () => {
    phone.listVoices.mockResolvedValue({ voices: [] });
    server.synthesizeSpeech.mockRejectedValue(busy);
    expect(await speech.speak(A)).toBe("error");
  });
});

describe("kept audio", () => {
  it("does not fetch a repeated message twice", async () => {
    const text = "Diese Nachricht wird wiederholt.";
    await speech.speak(text);
    await speech.speak(text);
    expect(asked()).toEqual([text]);
    expect(heard).toHaveLength(2);
  });

  it("keeps only the fixed phrases on the phone", async () => {
    await speech.speak("Ich arbeite daran.");
    await speech.speak("Das bleibt nicht gespeichert.");
    const stored = localStorage.getItem("speech-phrases")!;
    expect(stored).toContain("Ich arbeite daran.");
    expect(stored).not.toContain("gespeichert");
  });

  it("knows every phrase of Talk", () => {
    const talk = readFileSync(`${import.meta.dirname}/talk.ts`, "utf8");
    const block = /const SPOKEN = \{[\s\S]*?\n\};/.exec(talk)![0];
    const phrases = [...block.matchAll(/: "([^"]+)"/g)].map((m) => m[1]);
    expect(phrases.length).toBeGreaterThanOrEqual(4);
    for (const phrase of phrases) expect(PHRASES).toContain(phrase);
  });
});

it("can speak a reply that is still being written", async () => {
  let write: (piece: SpeechPiece | null) => void = () => {};
  let ended = false;
  async function* reply() {
    try {
      for (;;) {
        const piece = await new Promise<SpeechPiece | null>(
          (resolve) => (write = resolve),
        );
        if (!piece) return;
        yield piece;
      }
    } finally {
      ended = true;
    }
  }
  const speaking = speakPieces(reply(), { lang: "de" });
  await vi.waitFor(() => expect(server.speechCapabilities).toHaveBeenCalled());
  await new Promise((resolve) => setTimeout(resolve, 5));
  write({ text: A, ends: true });
  await vi.waitFor(() => expect(heard).toEqual([`server:${A}`]));
  write({ text: B, ends: true });
  await vi.waitFor(() => expect(heard).toHaveLength(2));
  write(null);
  expect(await speaking).toBe("done");
  expect(parts()).toEqual(["first", "next"]);
  expect(ended).toBe(true);
});
