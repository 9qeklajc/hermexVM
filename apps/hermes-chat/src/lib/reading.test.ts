// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  clearReadings,
  forgetReading,
  interruptedReading,
  offeredReading,
  readAloud,
} from "./reading";
import type { SpeakOptions, SpeakResult, SpeechOutput } from "./speech";

const lastPlace = vi.hoisted(() => vi.fn());
vi.mock("./speechDriver", () => ({ lastPlace }));

const TEXT = "One is here. Two is here.";
const TWO = TEXT.indexOf("Two");
let finish: (result: SpeakResult) => void;
let options: SpeakOptions;
const speech = {
  speak: (_text: string, given: SpeakOptions) => {
    options = given;
    return new Promise<SpeakResult>((resolve) => (finish = resolve));
  },
} as unknown as SpeechOutput;
const read = (text = TEXT, scope = "a", from?: number) =>
  readAloud(speech, { scope, text }, from);
const interrupt = async (text?: string, scope?: string, at = TWO) => {
  const reading = read(text, scope);
  options.onPlace!(at);
  finish("stopped");
  await reading;
};

beforeEach(() => {
  const stored = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => stored.set(key, value),
    removeItem: (key: string) => stored.delete(key),
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("keeps the sentence of an interruption, and nothing after the end", async () => {
  await interrupt();
  expect(offeredReading("a")).toMatchObject({ text: TEXT, at: TWO });
  expect(offeredReading("b")).toBeUndefined();
  const reading = read(TEXT, "a", TWO);
  expect(options).toMatchObject({ from: TWO });
  finish("done");
  expect(await reading).toBe("done");
  expect(offeredReading("a")).toBeUndefined();
  expect(interruptedReading("a", TEXT)).toBeUndefined();
});

it("offers only the last one, but knows the others at their message", async () => {
  await interrupt("First one. Two is here.", "a", 11);
  await interrupt();
  expect(offeredReading("a")!.text).toBe(TEXT);
  forgetReading(offeredReading("a")!.id);
  expect(offeredReading("a")).toBeUndefined();
  expect(interruptedReading("a", "First one. Two is here.")!.at).toBe(11);
});

it("forgets after a day, and on request", async () => {
  vi.useFakeTimers();
  await interrupt();
  vi.advanceTimersByTime(25 * 60 * 60_000);
  await interrupt("Another one. And two.", "b", 13);
  expect(offeredReading("a")).toBeUndefined();
  expect(offeredReading("b")).toBeTruthy();
  clearReadings();
  expect(offeredReading("b")).toBeUndefined();
});

it("survives a storage that is full or broken", async () => {
  localStorage.setItem("readings", "{");
  expect(offeredReading("a")).toBeUndefined();
  vi.stubGlobal("localStorage", {
    getItem: () => null,
    setItem: () => {
      throw new Error("full");
    },
  });
  const reading = read();
  options.onPlace!(TWO);
  finish("done");
  expect(await reading).toBe("done");
});

it.each([
  ["came further than the page knew", { at: TWO, done: false }, TWO],
  ["reached the end", { at: TEXT.length, done: true }, undefined],
])(
  "believes the phone after a restart, if it %s",
  async (_, place, expected) => {
    await interrupt(TEXT, "a", 0);
    const { id } = offeredReading("a")!;
    lastPlace.mockResolvedValue({ id, ...place });
    vi.resetModules();
    const fresh = await import("./reading");
    await fresh.recoverReading();
    expect(fresh.offeredReading("a")?.at).toBe(expected);
  },
);
