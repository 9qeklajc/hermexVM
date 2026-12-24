// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  SpeechAction,
  SpeechStatus,
  useNewReplies,
  useReader,
  VoiceSettings,
} from "./components/SpeechControls";
import { EMPTY_CHANNEL, type ChannelSnapshot } from "./lib/channel";
import type { SpeakResult } from "./lib/speech";
import { preferences, savePreferences } from "./lib/speechDriver";

const speech = vi.hoisted(() => ({
  isAvailable: vi.fn(),
  listVoices: vi.fn(),
  speak: vi.fn(),
  stop: vi.fn(),
}));
vi.mock("./lib/speech", async () => ({
  getSpeechOutput: () => speech,
  speakableText: (await import("./lib/speechText")).speakableText,
}));

const screenHolders = vi.hoisted(() => ({ count: 0 }));
vi.mock("./lib/screen", () => ({
  holdScreen: () => {
    screenHolders.count++;
    return () => void screenHolders.count--;
  },
}));

let root: Root;
let box: HTMLElement;
let finish: (result: SpeakResult) => void;
let hidden = false;
const spoken = () => speech.speak.mock.calls.map(([text]) => text);
const button = (name: string) =>
  [...box.querySelectorAll("button")].find((b) => b.textContent === name);

function Screen({ state, id }: { state: ChannelSnapshot; id: string }) {
  const reader = useReader(id);
  useNewReplies(state, id, true, reader.readNew);
  return (
    <>
      <SpeechStatus reader={reader} />
      <SpeechAction reader={reader} text="Read this" close={() => {}} />
    </>
  );
}

const connect = (): ChannelSnapshot["connection"] => ({
  client: {} as never,
  signal: new AbortController().signal,
});
const T0 = 1_000_000;
const message = (seq: number, text: string, at: number, from = "agent") =>
  ({ id: `${seq}`, seq, at, from, text }) as never;
let state: ChannelSnapshot;
const show = (change: Partial<ChannelSnapshot> = {}, id = "main") => {
  state = { ...state, ...change };
  return act(async () => root.render(<Screen state={state} id={id} />));
};
/** The way ChannelSync publishes a sync. */
const receive = (seq: number, text: string, at = Date.now(), from = "agent") =>
  show({
    cursor: { storeId: "s", seq },
    messages: [...state.messages, message(seq, text, at, from)],
  });
const setHidden = (value: boolean) =>
  act(async () => {
    hidden = value;
    document.dispatchEvent(new Event("visibilitychange"));
  });

beforeEach(() => {
  // Node's own localStorage hides the one of jsdom.
  const stored = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => stored.set(key, value),
    clear: () => stored.clear(),
  });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers({ now: T0 });
  hidden = false;
  Object.defineProperty(document, "hidden", {
    configurable: true,
    get: () => hidden,
  });
  speech.listVoices.mockResolvedValue([]);
  speech.stop.mockImplementation(async () => finish?.("stopped"));
  speech.speak.mockImplementation(
    () => new Promise((resolve) => (finish = resolve)),
  );
  savePreferences({ auto: true, rate: 1, voices: {} });
  box = document.body.appendChild(document.createElement("div"));
  root = createRoot(box);
  state = {
    ...EMPTY_CHANNEL,
    viewed: "main",
    connection: connect(),
    cursor: { storeId: "s", seq: 2 },
    messages: [message(1, "Old one", T0 - 9), message(2, "Old two", T0 - 5)],
  };
});
afterEach(async () => {
  await act(async () => root.unmount());
  box.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

it("reads and stops one message", async () => {
  await show();
  await act(async () => button("Read aloud")!.click());
  expect(spoken()).toEqual(["Read this"]);
  await act(async () => button("Stop reading")!.click());
  expect(speech.stop).toHaveBeenCalled();
  expect(button("Read aloud")).toBeTruthy();
});

it("reads two quick replies one after the other, but no history", async () => {
  await show();
  await receive(3, "My question", Date.now(), "client");
  expect(spoken()).toEqual([]);
  await receive(4, "First");
  await receive(5, "Second");
  expect(spoken()).toEqual(["First"]);
  await act(async () => finish("done"));
  expect(spoken()).toEqual(["First", "Second"]);
  await act(async () => finish("done"));
  expect(button("Read aloud")).toBeTruthy();
});

it("drops the waiting replies when stopped", async () => {
  await show();
  await receive(3, "First");
  await receive(4, "Second");
  await act(async () => button("Stop")!.click());
  expect(spoken()).toEqual(["First"]);
  expect(button("Stop")).toBeUndefined();
});

it("reads nothing by itself unless the user turned it on", async () => {
  savePreferences({ auto: false, rate: 1, voices: {} });
  await show();
  await receive(3, "New");
  expect(spoken()).toEqual([]);
});

it("does not read old or missed messages after a reconnect", async () => {
  await show();
  await receive(3, "First");
  await act(async () => finish("done"));
  await show({ connection: null });
  vi.advanceTimersByTime(60_000);
  const missed = Date.now() - 30_000;
  await show({ connection: connect() });
  await receive(4, "Missed", missed);
  expect(spoken()).toEqual(["First"]);
  await receive(5, "Live again");
  expect(spoken()).toEqual(["First", "Live again"]);
});

it("does not read the history of a channel that is opened", async () => {
  await show();
  await show({ viewed: "other", messages: [] }, "other");
  await show({ messages: [message(1, "Older", T0 - 50)] }, "other");
  expect(spoken()).toEqual([]);
});

it("reads on while the screen is off, but not what arrives there", async () => {
  await show();
  await receive(3, "First");
  await setHidden(true);
  expect(speech.stop).not.toHaveBeenCalled();
  await receive(4, "In the background");
  await act(async () => finish("done"));
  await setHidden(false);
  await receive(5, "Delivered on return");
  expect(spoken()).toEqual(["First"]);
  vi.advanceTimersByTime(5_000);
  await receive(6, "Live");
  expect(spoken()).toEqual(["First", "Live"]);
});

/** The phone says that the sentence at this character begins. */
const place = (at: number) =>
  act(async () => speech.speak.mock.lastCall![1].onPlace(at));
const REPLY = "One is here. Two is here. Three is here.";

it("continues where a call or another player ended the reading", async () => {
  await show();
  await receive(3, REPLY);
  await receive(4, "The next reply");
  await place(REPLY.indexOf("Two"));
  await setHidden(true);
  await act(async () => finish("stopped"));
  await setHidden(false);
  expect(box.textContent).toContain("Reading stopped");
  expect(spoken()).toHaveLength(1);
  await act(async () => button("Continue reading")!.click());
  expect(speech.speak.mock.lastCall![0]).toBe(REPLY);
  expect(speech.speak.mock.lastCall![1]).toMatchObject({
    from: REPLY.indexOf("Two"),
  });
  // What waited behind it is not lost either.
  await act(async () => finish("done"));
  expect(spoken().at(-1)).toBe("The next reply");
  await act(async () => finish("done"));
  expect(button("Continue reading")).toBeUndefined();
});

it("keeps the place after Stop, after leaving and after a restart", async () => {
  await show();
  await receive(3, REPLY);
  await place(REPLY.indexOf("Three"));
  await act(async () => button("Stop")!.click());
  expect(button("Continue reading")).toBeTruthy();
  await act(async () => root.unmount());
  root = createRoot(box);
  await show({}, "other");
  expect(button("Continue reading")).toBeUndefined();
  await show();
  await act(async () => button("Start over")!.click());
  expect(speech.speak.mock.lastCall![1]).toMatchObject({ from: 0 });
  await place(REPLY.indexOf("Two"));
  await act(async () => button("Stop")!.click());
  await act(async () =>
    box.querySelector<HTMLElement>("[aria-label^='Do not']")!.click(),
  );
  expect(button("Continue reading")).toBeUndefined();
});

it("offers to continue at the message itself", async () => {
  const Message = () => {
    const reader = useReader("main");
    return <SpeechAction reader={reader} text={REPLY} close={() => {}} />;
  };
  await act(async () => root.render(<Message />));
  await act(async () => button("Read aloud")!.click());
  await place(REPLY.indexOf("Two"));
  await act(async () => button("Stop reading")!.click());
  expect(button("Read from the start")).toBeTruthy();
  await act(async () => button("Continue reading")!.click());
  expect(speech.speak.mock.lastCall![1]).toMatchObject({
    from: REPLY.indexOf("Two"),
  });
});

it("keeps the screen on while it reads, and lets it go in a pause", async () => {
  let paused = false;
  let tell = () => {};
  Object.assign(speech, {
    pause: vi.fn(),
    resume: vi.fn(),
    isPaused: () => paused,
    onPaused: (listener: () => void) => {
      tell = listener;
      return () => {};
    },
  });
  const pause = (now: boolean) =>
    act(async () => {
      paused = now;
      tell();
    });
  await show();
  expect(screenHolders.count).toBe(0);
  await receive(3, REPLY);
  expect(screenHolders.count).toBe(1);
  await act(async () => button("Pause")!.click());
  expect(speech).toHaveProperty("pause.mock.calls.length", 1);
  await pause(true);
  expect(screenHolders.count).toBe(0);
  expect(box.textContent).toContain("Paused");
  await act(async () => button("Continue reading")!.click());
  expect(speech).toHaveProperty("resume.mock.calls.length", 1);
  // As after a short call, when the phone goes on by itself.
  await pause(false);
  expect(screenHolders.count).toBe(1);
  await act(async () => finish("done"));
  expect(screenHolders.count).toBe(0);
  for (const name of ["pause", "resume", "isPaused", "onPaused"])
    delete (speech as Record<string, unknown>)[name];
});

it("keeps quiet while Talk or a recording runs", async () => {
  await show();
  const talk = document.body.appendChild(document.createElement("dialog"));
  talk.setAttribute("open", "");
  await receive(3, "Talk reads this");
  talk.remove();
  expect(spoken()).toEqual([]);
});

it("stops its own speech on unmount, and only its own", async () => {
  await show();
  await act(async () => root.unmount());
  expect(speech.stop).not.toHaveBeenCalled();
  root = createRoot(box);
  await show();
  await act(async () => button("Read aloud")!.click());
  await act(async () => root.unmount());
  expect(speech.stop).toHaveBeenCalledTimes(1);
  root = createRoot(box);
});

it("says which voice is missing", async () => {
  await show();
  await receive(3, "Das ist fertig und geprüft.");
  await act(async () => finish("error"));
  expect(box.textContent).toContain("No offline German voice is installed");
  await act(async () => button("Dismiss")!.click());
  expect(box.textContent).not.toContain("German");
});

it("has settings for reading, voice and speed, and a test", async () => {
  localStorage.clear();
  speech.listVoices.mockResolvedValue([
    { id: "a", name: "a", lang: "en-US", offline: true },
    { id: "b", name: "b", lang: "en-GB", offline: false },
    { id: "c", name: "c", lang: "de-DE", offline: true },
  ]);
  await act(async () => root.render(<VoiceSettings />));
  const auto = box.querySelector<HTMLInputElement>("[role=switch]")!;
  expect(auto.checked).toBe(false);
  await act(async () => auto.click());
  expect(preferences().auto).toBe(true);
  const voices = [...box.querySelectorAll("select")[1]!.options];
  expect(voices.map(({ text }) => text)).toEqual([
    "Automatic (offline)",
    "Voice 1 (en-US)",
    "Voice 2 (en-GB, online)",
  ]);
  await act(async () => button("Test voice")!.click());
  expect(speech.speak.mock.calls[0]![1]).toEqual({ lang: "en" });
});

it("offers the voice of the own server as the automatic one", async () => {
  localStorage.clear();
  const matilde = { id: "server:matilde", name: "Matilde (own server)" };
  speech.listVoices.mockResolvedValue([
    { ...matilde, lang: "en", offline: false, server: true },
    { id: "a", name: "a", lang: "en-US", offline: true },
  ]);
  await act(async () => root.render(<VoiceSettings />));
  const select = box.querySelectorAll("select")[1]!;
  expect([...select.options].map(({ text }) => text)).toEqual([
    "Automatic (Matilde (own server))",
    "Matilde (own server)",
    "Phone voice 1 (en-US)",
  ]);
  expect(box.textContent).toContain("is a computer voice");
  expect(box.textContent).not.toContain("to its provider");
});
