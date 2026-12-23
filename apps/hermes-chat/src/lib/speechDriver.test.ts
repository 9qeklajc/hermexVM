// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getSpeechOutput, speakableText, type SpeakResult } from "./speech";
import { preferences, savePreferences, selectVoice } from "./speechDriver";
import { replyLanguage } from "./speechText";

const phone = vi.hoisted(() => ({
  listVoices: vi.fn(),
  speak: vi.fn(),
  stop: vi.fn(),
}));
const platform = vi.hoisted(() => ({ name: "web" }));
vi.mock("@capacitor/core", () => ({
  Capacitor: { getPlatform: () => platform.name },
  registerPlugin: () => phone,
}));

const speech = getSpeechOutput();
const voice = (id: string, lang: string, offline = true) => ({
  ...{ id, name: id, lang, offline },
});
const browser = vi.fn();

beforeEach(() => {
  // Node's own localStorage hides the one of jsdom.
  const stored = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => stored.set(key, value),
    clear: () => stored.clear(),
  });
  platform.name = "web";
  vi.stubGlobal("SpeechSynthesisUtterance", class {});
  vi.stubGlobal("speechSynthesis", {
    cancel: vi.fn(),
    speak: browser,
    getVoices: () => [
      { voiceURI: "local", lang: "en-US", name: "Test", localService: true },
    ],
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

describe("speech output in the browser", () => {
  it("resolves at the end of playback, and at once when stopped", async () => {
    const first = speech.speak("Hello");
    await vi.waitFor(() => expect(browser).toHaveBeenCalledTimes(1));
    const second = speech.speak("Thanks");
    expect(await first).toBe("stopped");
    await vi.waitFor(() => expect(browser).toHaveBeenCalledTimes(2));
    browser.mock.calls[0]![0].onend(); // Late, and not about the second one.
    await speech.stop();
    expect(await second).toBe("stopped");
    const last = speech.speak("Hi");
    await vi.waitFor(() => expect(browser).toHaveBeenCalledTimes(3));
    browser.mock.calls[2]![0].onend();
    expect(await last).toBe("done");
  });

  it("does not start what was stopped before its voice was found", async () => {
    const speaking = speech.speak("Hello");
    void speech.stop();
    expect(await speaking).toBe("stopped");
    await Promise.resolve();
    expect(browser).not.toHaveBeenCalled();
  });

  it("does not read German with an English voice", async () => {
    expect(await speech.speak("Guten Morgen")).toBe("error");
    expect(browser).not.toHaveBeenCalled();
  });
});

describe("speech output on Android", () => {
  beforeEach(() => {
    platform.name = "android";
    phone.stop.mockResolvedValue(undefined);
    phone.speak.mockResolvedValue({ result: "done" as SpeakResult });
  });

  it("uses an online voice only when the user chose it", async () => {
    const voices = [voice("cloud", "de-DE", false)];
    phone.listVoices.mockResolvedValue({ voices });
    expect(await speech.isAvailable()).toBe(false);
    expect(await speech.speak("Guten Morgen")).toBe("error");
    expect(phone.speak).not.toHaveBeenCalled();

    savePreferences({ auto: false, rate: 1.5, voices: { de: "cloud" } });
    expect(await speech.isAvailable()).toBe(true);
    // A full language tag finds the choice for its language.
    expect(await speech.speak("Fertig", { lang: "de-AT" })).toBe("done");
    expect(phone.speak).toHaveBeenCalledWith({
      ...{ text: "Fertig", rate: 1.5, voiceId: "cloud", allowNetwork: true },
    });
  });

  it("reports missing voices and a failing plugin as errors", async () => {
    phone.listVoices.mockResolvedValue({ voices: [] });
    expect(await speech.speak("Hello")).toBe("error");
    phone.listVoices.mockRejectedValue(new Error("no engine"));
    expect(await speech.isAvailable()).toBe(false);
    expect(await speech.speak("Hello")).toBe("error");
  });

  it("stops without waiting for the phone", async () => {
    phone.listVoices.mockResolvedValue({ voices: [voice("en", "en-GB")] });
    phone.speak.mockReturnValue(new Promise(() => {}));
    const speaking = speech.speak("Hello");
    await vi.waitFor(() => expect(phone.speak).toHaveBeenCalled());
    void speech.stop();
    expect(await speaking).toBe("stopped");
    expect(phone.stop).toHaveBeenCalledTimes(2);
  });
});

describe("voice choice", () => {
  it("prefers the choice, then an offline voice of the usual region", () => {
    const voices = [
      voice("cloud", "de-DE", false),
      voice("austria", "de-AT"),
      voice("germany", "de-DE"),
      voice("english", "en-US"),
    ];
    expect(selectVoice(voices, "de")?.id).toBe("germany");
    expect(selectVoice(voices, "de-AT")?.id).toBe("austria");
    expect(selectVoice(voices, "de", "cloud")?.id).toBe("cloud");
    // A choice that is gone or of another language is not used.
    expect(selectVoice(voices, "de", "removed")?.id).toBe("germany");
    expect(selectVoice(voices, "de", "english")?.id).toBe("germany");
    expect(selectVoice(voices, "ar")).toBeUndefined();
  });

  it("starts with automatic reading off and survives broken settings", () => {
    const defaults = { auto: false, rate: 1, voices: {} };
    expect(preferences()).toEqual(defaults);
    for (const broken of ["{", "null", '{"rate":"x","voices":null}']) {
      localStorage.setItem("speech-settings", broken);
      expect(preferences()).toEqual(defaults);
    }
  });
});

describe("reply language", () => {
  it.each([
    ["Ich habe den Build repariert.", "de"],
    ["Die Änderungen laufen, the build is grün und fertig.", "de"],
    ["The build is green and I pushed it.", "en"],
    ["Müller asked for this and we have it.", "en"],
    ["Dit is mijn antwoord, het werkt niet.", "nl"],
    ["مرحبا، تم إصلاح build", "ar"],
    ["The word مرحبا means hello.", "en"],
  ])("%s is %s", (text, language) => {
    expect(replyLanguage(text)).toBe(language);
  });

  it("falls back to the language of the phone", () => {
    expect(replyLanguage("Commit 123")).toBe("en");
    vi.stubGlobal("navigator", { language: "de-DE" });
    expect(replyLanguage("Commit 123")).toBe("de");
  });
});

describe("speakable text", () => {
  it.each([
    [
      "**Hallo** 😀 [Welt](https://example.org)\n```js\nfoo()\n```\n| x | y |\n|---|---|\n| 1 | 2 |",
      "Hallo Welt. Code im Chat. Tabelle im Chat.",
    ],
    [
      "## The result\n\n- [x] tests pass ✅\n- see https://example.org/a?b=c.\n1. next step\n\n---\nDone!",
      "The result. tests pass. see. 1. next step. Done!",
    ],
    [
      "a | b\n--- | ---\n1 | 2\n\nThis is after.",
      "Table in chat. This is after.",
    ],
    ["This is\n~~~\nnot closed", "This is. Code in chat."],
    [
      "The file `/home/me/src/app_main.ts` and/or src/lib/x.ts, not 1/2/2026.",
      "The file app main.ts and/or x.ts, not 1/2/2026.",
    ],
    [
      "<think>secret</think>[tool] ls\nThis <b>is</b> it 🇩🇪<tool_result>log",
      "This is it",
    ],
    ["👍", ""],
    ["2 < 3 and a line\nthat wraps", "2 < 3 and a line that wraps"],
  ])("%j", (markdown, spoken) => {
    expect(speakableText(markdown)).toBe(spoken);
  });

  it("stays fast on long and odd input", () => {
    const start = performance.now();
    for (const part of ["| ", "[", "a/", "_", "<", "\n\n", "- |-"])
      speakableText(part.repeat(20_000));
    expect(performance.now() - start).toBeLessThan(3_000);
  });
});
