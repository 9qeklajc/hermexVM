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
  openReading: vi.fn(),
  restVoice: vi.fn(),
  pause: vi.fn(),
  resume: vi.fn(),
  addListener: vi.fn(),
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
/** Tells the page something, as the plugin does. */
const tell: Record<string, (event: unknown) => void> = {};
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
  manual = false;
  // The phone plays what it is given one after the other, and answers all of it
  // when it is stopped. After an error it wants the rest again.
  type Sound = { what: string; end: (result: SpeakResult) => void };
  const waiting: Sound[] = [];
  let current: Sound | undefined;
  const advance = () => {
    current = waiting.shift();
    if (!current) return;
    heard.push(current.what);
    if (!manual) finish!("done");
  };
  finish = (result) => {
    const sound = current;
    current = undefined;
    sound?.end(result);
    if (result === "done") return advance();
    for (const { end } of waiting.splice(0)) end(result);
  };
  const sound = (what: string) =>
    new Promise<{ result: SpeakResult }>((resolve) => {
      waiting.push({ what, end: (result) => resolve({ result }) });
      if (!current) advance();
    });
  phone.play.mockImplementation(({ audio }: Played) =>
    sound(`server:${/\((.*)\)/.exec(audio!)![1]}`),
  );
  phone.speak.mockImplementation(({ text }: Played) => sound(`phone:${text}`));
  // The plugin answers the running call before it answers stop().
  phone.stop.mockImplementation(async () => finish?.("stopped"));
  phone.addListener.mockImplementation(
    async (event: string, listener: (event: unknown) => void) => {
      tell[event] = listener;
    },
  );
  for (const command of [phone.openReading, phone.restVoice, phone.resume])
    command.mockResolvedValue(undefined);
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
    // The first reply was handed over ahead, and nothing of it is heard later.
    expect(parts()).toEqual(["first", "next", "next", "first"]);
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

describe("a reading that goes on while the screen is off", () => {
  let hidden = false;
  const setHidden = (value: boolean) => {
    hidden = value;
    document.dispatchEvent(new Event("visibilitychange"));
  };
  const placed: number[] = [];
  const read = (text = DE, from = 0) =>
    speech.speak(text, {
      ...{ id: "r1", from },
      onPlace: (at) => void placed.push(at),
    });
  beforeEach(() => {
    placed.length = 0;
    hidden = false;
    Object.defineProperty(document, "hidden", {
      configurable: true,
      get: () => hidden,
    });
    manual = true;
  });
  afterEach(() => void (hidden = false));

  it("reads to the end and tells where each sentence starts", async () => {
    const reading = read();
    await vi.waitFor(() => expect(phone.play).toHaveBeenCalledTimes(3));
    expect(phone.openReading).toHaveBeenCalledWith({
      ...{ id: "r1", text: DE, rate: 1 },
      cuts: [0, DE.indexOf(B), DE.indexOf(C)],
    });
    expect(phone.restVoice).toHaveBeenCalledWith({
      ...{ id: "r1", voiceId: "phone-de-DE", allowNetwork: false },
    });
    expect(phone.play.mock.calls[1]![0]).toMatchObject({
      ...{ part: "next", at: DE.indexOf(B), end: DE.indexOf(B) + B.length },
    });
    setHidden(true);
    finish!("done");
    finish!("done");
    finish!("done");
    expect(await reading).toBe("done");
    expect(heard).toEqual([A, B, C].map((text) => `server:${text}`));
    expect(placed).toEqual([0, DE.indexOf(B), DE.indexOf(C)]);
  });

  it("continues in the middle", async () => {
    manual = false;
    expect(await read(DE, DE.indexOf(B))).toBe("done");
    expect(heard).toEqual([`server:${B}`, `server:${C}`]);
    expect(phone.openReading.mock.lastCall![0].cuts[0]).toBe(DE.indexOf(B));
    expect(placed).toEqual([DE.indexOf(B), DE.indexOf(C)]);
  });

  it("hands everything over as soon as the screen is off", async () => {
    const long = Array.from(
      { length: 30 },
      (_, index) => `Das ist der Satz mit der Nummer ${index} hier.`,
    ).join(" ");
    const reading = read(long);
    await vi.waitFor(() => expect(phone.play).toHaveBeenCalledTimes(8));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(phone.play).toHaveBeenCalledTimes(8);
    setHidden(true);
    await vi.waitFor(() => expect(phone.play).toHaveBeenCalledTimes(30));
    await speech.stop();
    expect(await reading).toBe("stopped");
  });

  it("does not begin without the screen, and phrases end with it", async () => {
    setHidden(true);
    expect(await read()).toBe("stopped");
    expect(phone.openReading).not.toHaveBeenCalled();
    setHidden(false);
    const phrase = speech.speak(DE);
    await vi.waitFor(() => expect(heard).toHaveLength(1));
    setHidden(true);
    finish!("stopped"); // The plugin does this when the app leaves the screen.
    expect(await phrase).toBe("stopped");
  });

  it("goes on with the phone's voice when the connection is gone", async () => {
    server.synthesizeSpeech.mockImplementation(async ({ text }) => {
      if (text !== A) throw new Error("offline");
      return audioOf(text);
    });
    const reading = read();
    await vi.waitFor(() => expect(heard).toHaveLength(1));
    setHidden(true);
    await vi.waitFor(() => expect(phone.speak).toHaveBeenCalledTimes(2));
    for (let count = 0; count < 3; count++) finish!("done");
    expect(await reading).toBe("done");
    expect(heard).toEqual([`server:${A}`, `phone:${B}`, `phone:${C}`]);
  });

  it("replaces what cannot be played, once and from its sentence", async () => {
    const reading = read();
    await vi.waitFor(() => expect(phone.play).toHaveBeenCalledTimes(3));
    finish!("done");
    finish!("error");
    await vi.waitFor(() => expect(phone.speak).toHaveBeenCalledTimes(2));
    expect(phone.speak.mock.calls[0]![0]).toMatchObject({
      ...{ again: true, at: DE.indexOf(B), text: B },
    });
    finish!("done");
    finish!("done");
    expect(await reading).toBe("done");
    expect(heard.slice(2)).toEqual([`phone:${B}`, `phone:${C}`]);
  });

  it("knows the places of the phone's voice, and when the phone pauses", async () => {
    savePreferences({ auto: false, rate: 1, voices: { de: "phone-de-DE" } });
    const reading = read();
    await vi.waitFor(() => expect(heard).toEqual([`phone:${DE}`]));
    tell["place"]!({ id: "other", at: 1 });
    tell["place"]!({ id: "r1", at: DE.indexOf(B) });
    expect(placed).toEqual([0, DE.indexOf(B)]);
    const changes = vi.fn();
    const forget = speech.onPaused!(changes);
    tell["reading"]!({ state: "paused" });
    expect(speech.isPaused!()).toBe(true);
    await speech.resume!();
    expect(phone.resume).toHaveBeenCalled();
    tell["reading"]!({ state: "playing" });
    expect(speech.isPaused!()).toBe(false);
    expect(changes).toHaveBeenCalledTimes(2);
    forget();
    // Stop in the notification.
    finish!("stopped");
    tell["reading"]!({ state: "ended" });
    expect(await reading).toBe("stopped");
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
