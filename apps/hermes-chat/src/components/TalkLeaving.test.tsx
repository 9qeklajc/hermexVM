// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { emptyChat, type ChatViewState } from "../lib/chat";
import { recordUtterance } from "../lib/talk-record";
import { clearSpoken, forgetMemory, spokenIn } from "../lib/talk-outbox";
import { chatJobs, ChatTalk } from "./TalkControl";
import { WaitingSpeech } from "./Waiting";

/** What happens to Talk when the screen goes off, or the panel is closed. */

const speech = vi.hoisted(() => ({
  isAvailable: async () => true,
  listVoices: async () => [],
  speak: vi.fn(),
  stop: vi.fn(async () => {}),
}));
const app = vi.hoisted(() => ({
  change: (() => {}) as (state: { isActive: boolean }) => void,
}));
const screenOn = vi.hoisted(() =>
  vi.fn<(options: { on: boolean }) => Promise<void>>(async () => {}),
);
vi.mock("../lib/speech", () => ({
  getSpeechOutput: () => speech,
  speakableText: (text: string) => text,
}));
vi.mock("../lib/channel-native", async (original) => ({
  ...(await original<object>()),
  hasNativeChannel: true,
  channelNative: { keepScreenOn: screenOn },
}));
vi.mock("../lib/talk-record", async (original) => ({
  ...(await original<object>()),
  recordUtterance: vi.fn(),
}));
const wake = vi.hoisted(() => ({
  start: vi.fn(async () => {}),
  stop: vi.fn(async () => {}),
  take: vi.fn(),
  addListener: vi.fn(async () => ({ remove: async () => {} })),
}));
vi.mock("../lib/wake", async (original) => ({
  ...(await original<object>()),
  hasWakeWord: () => true,
  wakeNative: wake,
}));
vi.mock("@capacitor/app", () => ({
  App: {
    addListener: async (_name: string, listener: typeof app.change) => {
      app.change = listener;
      return { remove: async () => {} };
    },
  },
}));
vi.mock("@capacitor/preferences", () => ({
  Preferences: { get: async () => ({ value: null }) },
}));

let node: HTMLElement;
let root: ReturnType<typeof createRoot>;
/** `said`: something was heard already. */
let recording: { signal: AbortSignal; said: boolean; finish: () => void };
let hidden = false;
const client = {
  transcriptionCapabilities: async () => ({
    available: true,
    maxDurationSeconds: 60,
  }),
  transcribeAudio: vi.fn(),
};
const send = vi.fn();
const sent = () => send.mock.calls.map(([text]) => text as string);
let props: Partial<Parameters<typeof ChatTalk>[0]> = {};
const render = (
  change: Partial<Parameters<typeof ChatTalk>[0]> = {},
  chat: ChatViewState = emptyChat(),
) => {
  props = { ...props, chat, ...change };
  return act(async () =>
    root.render(
      <>
        <WaitingSpeech conversation={props.conversation ?? "a/1"} />
        <ChatTalk
          client={client as never}
          conversation="a/1"
          chat={chat}
          online
          busy={false}
          recording={false}
          send={send}
          onClarify={async () => true}
          onStopTask={() => {}}
          {...props}
        />
      </>,
    ),
  );
};
const button = (label: string) =>
  [...node.querySelectorAll("button")].find(
    (item) => (item.getAttribute("aria-label") ?? item.textContent) === label,
  );
const click = (label: string) => act(async () => button(label)!.click());
const phase = () => node.querySelector("h2")!.dataset["phase"];
const panel = () => node.querySelector("dialog")!.open;
const wait = (ms = 0) =>
  act(() => new Promise((resolve) => setTimeout(resolve, ms)));
const speak = async () => {
  await act(async () => recording.finish());
  await wait(20);
};
const setHidden = (value: boolean) =>
  act(async () => {
    hidden = value;
    document.dispatchEvent(new Event("visibilitychange"));
    app.change({ isActive: !value });
  });
const waiting = () =>
  [...node.querySelectorAll(".queue-chip")].map((chip) =>
    [...chip.querySelectorAll("span")].map((part) => part.textContent),
  );
/** Close the app while it runs, and open it again. */
const restart = async () => {
  await act(async () => root.unmount());
  chatJobs.clear();
  forgetMemory();
  root = createRoot(node);
  await render();
};
/** Record one message while Hermes works, and close the panel. */
const leaveMessage = async () => {
  await click("Talk hands-free");
  if (phase() === "holding") await click("Say something else");
  await speak();
  expect(phase()).toBe("holding");
  await click("Stop Talk");
};
const answering = () => {
  let answer!: (text: string) => void;
  send.mockImplementationOnce((_text: string, accepted: () => void) => {
    accepted();
    return new Promise((resolve) => {
      answer = (text) => resolve({ kind: "answer", text });
    });
  });
  return (text: string) => act(async () => answer(text));
};
const screenIsOn = () => screenOn.mock.lastCall?.[0].on ?? false;

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.clearAllMocks();
  localStorage.clear();
  hidden = false;
  props = {};
  Object.defineProperty(document, "hidden", {
    configurable: true,
    get: () => hidden,
  });
  HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
  };
  HTMLDialogElement.prototype.close = function () {
    this.open = false;
  };
  let count = 0;
  client.transcribeAudio
    .mockReset()
    .mockImplementation(async () => ({ transcript: `message ${++count}` }));
  send.mockReset().mockImplementation((_text: string, accepted: () => void) => {
    accepted();
    return new Promise<never>(() => {});
  });
  speech.speak.mockReset().mockImplementation(() => new Promise(() => {}));
  vi.mocked(recordUtterance).mockImplementation(
    (signal, _max, opened, cut) =>
      new Promise((resolve, reject) => {
        opened();
        const blob = new Blob(["audio"]);
        blob.arrayBuffer = async () => new ArrayBuffer(1);
        const clip = { blob, mimeType: "audio/webm", durationMs: 1_000 };
        recording = {
          ...{ signal, said: false },
          finish: () => resolve(clip),
        };
        const own = recording;
        const stop = () => reject(new Error("Stopped"));
        cut!.addEventListener("abort", () => {
          // The sound comes a moment after the microphone is off.
          if (own.said) setTimeout(() => resolve({ ...clip, cut: true }), 5);
          else stop();
        });
        signal.addEventListener("abort", () => !own.said && stop());
      }),
  );
  node = document.createElement("div");
  root = createRoot(node);
});
afterEach(async () => {
  await act(async () => root.unmount());
  chatJobs.clear();
  clearSpoken();
  vi.unstubAllGlobals();
});

it("keeps the screen on for Talk when the name listener lets go of it later", async () => {
  localStorage.setItem(
    "wake-settings",
    JSON.stringify({ enabled: true, screenOn: true }),
  );
  await render();
  expect(screenIsOn()).toBe(true);
  // The microphone of the listener is free only some time after Talk started.
  wake.stop.mockImplementation(
    () => new Promise((resolve) => setTimeout(resolve, 30)),
  );
  await click("Talk hands-free");
  await wait(60);
  expect(phase()).toBe("listening");
  expect(screenIsOn()).toBe(true);
  await speak();
  expect(phase()).toBe("waiting");
  expect(screenIsOn()).toBe(true);
});

it("shows the same panel after the screen was off while Talk waited", async () => {
  await render();
  await click("Talk hands-free");
  await speak();
  expect(phase()).toBe("waiting");
  await setHidden(true);
  await setHidden(false);
  expect(panel()).toBe(true);
  expect(phase()).toBe("waiting");
  expect(sent()).toHaveLength(1);
});

it("sends what was said when the panel is closed while Hermes works", async () => {
  await render({ busy: true });
  await click("Talk hands-free");
  await speak();
  expect(phase()).toBe("holding");
  await click("Stop Talk");
  await render({ busy: false });
  await wait(1_200);
  expect(sent()).toEqual(["🎙️ message 1"]);
});

it("still recognises and sends a recording when the panel is closed meanwhile", async () => {
  let recognised!: (value: object) => void;
  client.transcribeAudio.mockImplementationOnce(
    () => new Promise((resolve) => (recognised = resolve)),
  );
  await render();
  await click("Talk hands-free");
  await speak();
  expect(phase()).toBe("transcribing");
  await click("Stop Talk");
  await act(async () => recognised({ transcript: "late words" }));
  await wait(1_200);
  expect(sent()).toHaveLength(1);
});

it("keeps the screen on in every phase that is live, and only then", async () => {
  await render({ busy: true });
  await click("Talk hands-free");
  expect(screenIsOn()).toBe(true);
  await speak();
  expect(phase()).toBe("holding");
  expect(screenIsOn()).toBe(true);
  const answer = answering();
  await render({ busy: false });
  await wait(600);
  expect(phase()).toBe("waiting");
  await answer("Sunny.");
  expect(phase()).toBe("speaking");
  expect(screenIsOn()).toBe(true);
  await click("Stop Talk");
  expect(screenIsOn()).toBe(false);
});

it("never opens the microphone when an answer ends while the screen is off", async () => {
  let spoken!: (result: string) => void;
  speech.speak.mockImplementation(
    () => new Promise((resolve) => (spoken = resolve)),
  );
  const answer = answering();
  await render();
  await click("Talk hands-free");
  await speak();
  await answer("Sunny.");
  await setHidden(true);
  expect(phase()).toBe("speaking");
  expect(speech.stop).not.toHaveBeenCalledTimes(3);
  await act(async () => spoken("done"));
  await wait(20);
  expect(phase()).toBe("resting");
  await setHidden(false);
  await wait(20);
  // Only a tap opens it again.
  expect(phase()).toBe("resting");
  expect(recordUtterance).toHaveBeenCalledTimes(1);
  await click("Speak");
  expect(recordUtterance).toHaveBeenCalledTimes(2);
});

it("reads an answer that came while the screen was off when the user is back", async () => {
  const answer = answering();
  await render();
  await click("Talk hands-free");
  await speak();
  await setHidden(true);
  await answer("Sunny.");
  expect(phase()).toBe("ready");
  expect(speech.speak).not.toHaveBeenCalled();
  await setHidden(false);
  expect(phase()).toBe("speaking");
  expect(speech.speak.mock.lastCall![0]).toBe("Sunny.");
  expect(sent()).toHaveLength(1);
});

it("recognises again what failed while the screen was off", async () => {
  let fail!: (cause: Error) => void;
  client.transcribeAudio.mockImplementationOnce(
    () => new Promise((_, reject) => (fail = reject)),
  );
  await render();
  await click("Talk hands-free");
  await speak();
  await setHidden(true);
  await act(async () => fail(new Error("socket closed")));
  expect(phase()).toBe("error");
  await render({ online: false });
  await setHidden(false);
  expect(client.transcribeAudio).toHaveBeenCalledTimes(1);
  await render({ online: true });
  await wait(20);
  expect(phase()).toBe("waiting");
  expect(sent()).toHaveLength(1);
});

it("offers what was said before the screen went off, and sends it only then", async () => {
  await render();
  await click("Talk hands-free");
  recording.said = true;
  await setHidden(true);
  expect(recording.signal.aborted).toBe(true);
  await wait(20);
  await setHidden(false);
  await wait(1_000);
  expect(phase()).toBe("kept");
  expect(client.transcribeAudio).not.toHaveBeenCalled();
  await click("Send the recording");
  await wait(20);
  expect(sent()).toEqual(["🎙️ message 1"]);
});

it("joins a recording that was cut off with the rest of it", async () => {
  await render();
  await click("Talk hands-free");
  recording.said = true;
  await setHidden(true);
  await wait(20);
  await setHidden(false);
  await click("Go on speaking");
  expect(phase()).toBe("listening");
  await speak();
  expect(sent()).toEqual(["🎙️ message 1 message 2"]);
});

it("keeps a recording when Talk is closed while the user speaks, but asks", async () => {
  await render();
  await click("Talk hands-free");
  recording.said = true;
  await click("Stop Talk");
  expect(recording.signal.aborted).toBe(true);
  await wait(1_000);
  expect(sent()).toEqual([]);
  expect(waiting()).toEqual([["cut off, not sent", "Recording, 0:01"]]);
  await click("Send");
  await wait(600);
  expect(sent()).toEqual(["🎙️ message 1"]);
  expect(waiting()).toEqual([]);
});

it("continues an answer when Talk is opened again", async () => {
  const text = "One is here. Two is here.";
  const answer = answering();
  await render();
  await click("Talk hands-free");
  await speak();
  await answer(text);
  await act(async () => speech.speak.mock.lastCall![1].onPlace(13));
  await click("Stop Talk");
  await click("Talk hands-free");
  expect(phase()).toBe("unread");
  expect(recordUtterance).toHaveBeenCalledTimes(1);
  await click("Continue the answer");
  expect(phase()).toBe("speaking");
  expect(speech.speak.mock.lastCall![0]).toBe(text);
  expect(speech.speak.mock.lastCall![1]).toMatchObject({ from: 13 });
  // The user has heard enough: it is not offered again.
  await click("Interrupt and speak");
  await click("Stop Talk");
  await click("Talk hands-free");
  expect(phase()).toBe("listening");
});

it("continues the answer after a call, or starts it over", async () => {
  let end!: (result: string) => void;
  speech.speak.mockImplementation(() => new Promise((done) => (end = done)));
  const answer = answering();
  await render();
  await click("Talk hands-free");
  await speak();
  await answer("One is here. Two is here.");
  await act(async () => speech.speak.mock.lastCall![1].onPlace(13));
  await act(async () => end("stopped"));
  expect(phase()).toBe("error");
  await click("Continue the answer");
  expect(speech.speak.mock.lastCall![1]).toMatchObject({ from: 13 });
  await act(async () => end("stopped"));
  await click("Read it from the start");
  expect(speech.speak.mock.lastCall![1]).toMatchObject({ from: 0 });
});

it("sends several messages in order, each once, after the panel was closed", async () => {
  await render({ busy: true });
  for (let count = 0; count < 3; count++) await leaveMessage();
  expect(waiting()).toEqual(
    [1, 2, 3].map((number) => ["waiting", `message ${number}`]),
  );
  expect(sent()).toEqual([]);
  const answers = [answering(), answering(), answering()];
  await render({ busy: false });
  await wait(700);
  // The next one waits for the answer to the one before.
  expect(sent()).toEqual(["🎙️ message 1"]);
  await answers[0]!("one");
  await wait(20);
  expect(sent()).toHaveLength(2);
  await answers[1]!("two");
  await wait(20);
  await answers[2]!("three");
  await wait(600);
  expect(sent()).toEqual(["🎙️ message 1", "🎙️ message 2", "🎙️ message 3"]);
  expect(waiting()).toEqual([]);
});

it("lets the open panel wait behind what was said before", async () => {
  await render({ busy: true });
  await leaveMessage();
  await click("Talk hands-free");
  await click("Say something else");
  await speak();
  const answer = answering();
  await render({ busy: false });
  await wait(700);
  expect(sent()).toEqual(["🎙️ message 1"]);
  expect(phase()).toBe("holding");
  await answer("one");
  await wait(600);
  expect(sent()).toEqual(["🎙️ message 1", "🎙️ message 2"]);
  expect(phase()).toBe("waiting");
});

it("deletes a waiting message for good, on its row and in the panel", async () => {
  await render({ busy: true });
  await leaveMessage();
  await leaveMessage();
  await click("Delete this message");
  expect(waiting()).toEqual([["waiting", "message 2"]]);
  await click("Talk hands-free");
  await click("Do not send");
  expect(waiting()).toEqual([]);
  await render({ busy: false });
  await wait(700);
  expect(sent()).toEqual([]);
  expect(spokenIn("a/1")).toEqual([]);
});

it("keeps waiting messages when the chat is left or the app is closed", async () => {
  await render({ busy: true });
  await leaveMessage();
  await leaveMessage();
  await render({ busy: false, conversation: "a/2" });
  await wait(700);
  expect(sent()).toEqual([]);
  props = { busy: true };
  await restart();
  expect(waiting()).toEqual([
    ["waiting", "message 1"],
    ["waiting", "message 2"],
  ]);
  await render({ busy: false });
  await wait(700);
  expect(sent()).toEqual(["🎙️ message 1"]);
});

it("does not send again after a restart if a message may have arrived", async () => {
  send.mockImplementation(() => new Promise(() => {}));
  await render();
  await click("Talk hands-free");
  await speak();
  expect(sent()).toHaveLength(1);
  await restart();
  await wait(700);
  expect(sent()).toHaveLength(1);
  expect(waiting()).toEqual([["may have arrived", "message 1"]]);
  await click("Send again");
  await wait(700);
  expect(sent()).toHaveLength(2);
});

it("knows after a restart that Hermes already had the message", async () => {
  await render();
  await click("Talk hands-free");
  await speak();
  expect(phase()).toBe("waiting");
  await restart();
  await wait(700);
  expect(waiting()).toEqual([]);
  expect(sent()).toHaveLength(1);
});

it("shows a recording in which nothing was recognised", async () => {
  await render();
  await click("Talk hands-free");
  client.transcribeAudio.mockImplementationOnce(() => new Promise(() => {}));
  client.transcribeAudio.mockResolvedValue({ transcript: "[Musik]" });
  await speak();
  await click("Stop Talk");
  await wait(20);
  expect(waiting()).toEqual([["nothing recognised", "Recording, 0:01"]]);
  await click("Delete this message");
  expect(waiting()).toEqual([]);
  expect(sent()).toEqual([]);
});
