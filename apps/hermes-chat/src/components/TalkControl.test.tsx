// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { applyEvent, emptyChat, type ChatViewState } from "../lib/chat";
import { recordUtterance } from "../lib/talk-record";
import { clearSpoken } from "../lib/talk-outbox";
import { chatJobs, ChatTalk } from "./TalkControl";

const speech = vi.hoisted(() => ({
  isAvailable: async () => true,
  listVoices: async () => [],
  speak: vi.fn(),
  stop: vi.fn(async () => {}),
}));
const app = vi.hoisted(() => ({
  change: (() => {}) as (state: { isActive: boolean }) => void,
}));
vi.mock("../lib/speech", () => ({
  getSpeechOutput: () => speech,
  speakableText: (text: string) => text,
}));
vi.mock("../lib/talk-record", async (original) => ({
  ...(await original<object>()),
  recordUtterance: vi.fn(),
}));
const wake = vi.hoisted(() => ({
  listeners: {} as Record<string, (event?: unknown) => void>,
  native: {
    start: vi.fn(),
    stop: vi.fn(),
    take: vi.fn(),
    addListener: vi.fn(),
  },
}));
vi.mock("../lib/wake", async (original) => ({
  ...(await original<object>()),
  hasWakeWord: () => true,
  wakeNative: wake.native,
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
let recording: { signal: AbortSignal; finish: () => void };
const client = {
  transcriptionCapabilities: async () => ({
    available: true,
    maxDurationSeconds: 60,
  }),
  transcribeAudio: vi.fn(async () => ({ transcript: "what is new" })),
};
const send = vi.fn((_text: string, accepted: () => void) => {
  accepted();
  return new Promise<never>(() => {});
});
const stopTask = vi.fn();
const clarify = vi.fn<Parameters<typeof ChatTalk>[0]["onClarify"]>(
  async () => true,
);
const render = (
  props: Partial<Parameters<typeof ChatTalk>[0]> = {},
  chat: ChatViewState = emptyChat(),
) =>
  act(async () =>
    root.render(
      <ChatTalk
        client={client as never}
        conversation="a/1"
        chat={chat}
        online
        busy={false}
        recording={false}
        send={send}
        onClarify={clarify}
        onStopTask={stopTask}
        {...props}
      />,
    ),
  );
const button = (label: string) =>
  [...node.querySelectorAll("button")].find(
    (item) => (item.getAttribute("aria-label") ?? item.textContent) === label,
  );
const click = (label: string) => act(async () => button(label)!.click());
const phase = () => node.querySelector("h2")!.dataset["phase"];

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.clearAllMocks();
  // Also drops a transcript that the test before did not use.
  client.transcribeAudio
    .mockReset()
    .mockImplementation(async () => ({ transcript: "what is new" }));
  // jsdom has no dialogs.
  HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
  };
  HTMLDialogElement.prototype.close = function () {
    this.open = false;
  };
  speech.speak.mockImplementation(() => new Promise(() => {}));
  vi.mocked(recordUtterance).mockImplementation(
    (signal, _max, opened) =>
      new Promise((resolve) => {
        opened();
        const blob = new Blob(["audio"]);
        blob.arrayBuffer = async () => new ArrayBuffer(1);
        recording = {
          signal,
          finish: () =>
            resolve({ blob, mimeType: "audio/webm", durationMs: 1 }),
        };
      }),
  );
  node = document.createElement("div");
  root = createRoot(node);
  await render();
});
afterEach(async () => {
  await act(async () => root.unmount());
  chatJobs.clear();
  clearSpoken();
  vi.unstubAllGlobals();
});
const speak = async () => {
  await act(async () => {
    recording.finish();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
};

it("starts with one tap, shows the recognised text and offers both stops", async () => {
  await click("Talk hands-free");
  expect(phase()).toBe("listening");
  await speak();
  expect(phase()).toBe("waiting");
  expect(node.querySelector("dd")!.textContent).toBe("what is new");
  await click("Stop the agent's task");
  expect(stopTask).toHaveBeenCalledTimes(1);
  expect(phase()).toBe("error");
  await click("Stop Talk");
  expect(node.querySelector("dialog")!.open).toBe(false);
  expect(stopTask).toHaveBeenCalledTimes(1);
});

it.each<[string, () => Promise<void>]>([
  ["app is left", () => act(async () => app.change({ isActive: false }))],
  ["screen is unmounted", () => act(async () => root.render(null))],
  ["conversation changes", () => render({ conversation: "a/2" })],
])("releases the microphone when the %s", async (_name, leave) => {
  await click("Talk hands-free");
  expect(recording.signal.aborted).toBe(false);
  await leave();
  expect(recording.signal.aborted).toBe(true);
  recording.finish();
  await act(async () => {});
  expect(client.transcribeAudio).not.toHaveBeenCalled();
});

it("goes on when a new conversation gets its id or the client is replaced", async () => {
  await render({ conversation: null });
  await click("Talk hands-free");
  await render({ conversation: "a/9" });
  await render({ conversation: "a/9", client: { ...client } as never });
  await render({ conversation: "a/9", online: false });
  expect(recording.signal.aborted).toBe(false);
  expect(phase()).toBe("listening");
});

it("pauses for an approval and cannot start while it is open", async () => {
  await click("Talk hands-free");
  await speak();
  const asking = applyEvent(emptyChat(), {
    type: "approval.request",
    command: "rm -r build",
  } as never);
  await render({ busy: true }, asking);
  expect(phase()).toBe("paused");
  expect(speech.speak.mock.calls.at(-1)![0]).toMatch(/on the screen/);
  await click("Show the request");
  await click("Talk hands-free");
  expect(phase()).toBe("paused");
  expect(recordUtterance).toHaveBeenCalledTimes(1);
  expect(send).toHaveBeenCalledTimes(1);
});

it("asks an ordinary question aloud and answers it by its id", async () => {
  const question = {
    ...{ type: "clarify.request", requestId: "srq/q0" },
    ...{ question: "Which city do you like?", choices: ["Berlin", "Rome"] },
  };
  const asking = applyEvent(emptyChat(), question as never);
  let read!: (result: string) => void;
  speech.speak.mockImplementation(() => new Promise((done) => (read = done)));
  await render({ busy: true }, asking);
  await click("Talk hands-free");
  expect(phase()).toBe("question");
  expect(node.textContent).toContain("Listen to the question first.");
  expect(node.textContent).toContain("Which city do you like?BerlinRome");
  expect(recordUtterance).not.toHaveBeenCalled();
  await act(async () => read("done"));
  expect(node.textContent).toContain("Speak your answer now.");
  expect(vi.mocked(recordUtterance).mock.calls[0]![1]).toBe(20_000);
  client.transcribeAudio.mockResolvedValueOnce({ transcript: "Rome." });
  await speak();
  expect(clarify.mock.calls).toEqual([["srq/q0", "Rome"]]);
  expect(send).not.toHaveBeenCalled();
  // The language of the question, as one word is too short to tell.
  expect(client.transcribeAudio).toHaveBeenCalledWith(
    expect.objectContaining({ language: "en" }),
    expect.anything(),
  );
  // Closed on another device while the next one is read.
  await render(
    { busy: true },
    applyEvent(asking, {
      ...{ type: "status", text: "working…", closedRequest: "srq" },
    }),
  );
  await act(async () => read("done"));
  expect(phase()).toBe("listening");
  expect(clarify).toHaveBeenCalledTimes(1);
});

it("opens while Hermes works, holds the message and sends it once later", async () => {
  await render({ busy: true });
  await click("Talk hands-free");
  expect(phase()).toBe("listening");
  expect(node.textContent).toContain("Hermes is working.");
  await speak();
  expect(phase()).toBe("holding");
  await click("Stop Talk");
  await click("Talk hands-free");
  expect(phase()).toBe("holding");
  expect(recordUtterance).toHaveBeenCalledTimes(1);
  expect(send).not.toHaveBeenCalled();
  await render({ busy: false });
  await act(() => new Promise((resolve) => setTimeout(resolve, 600)));
  expect(phase()).toBe("waiting");
  await click("Stop Talk");
  await render({ busy: true });
  await click("Talk hands-free");
  expect(phase()).toBe("waiting");
  expect(send).toHaveBeenCalledTimes(1);
});

it("drops an unsent message on request, and keeps conversations apart", async () => {
  await render({ busy: true });
  await click("Talk hands-free");
  await speak();
  await render({ busy: false, conversation: "a/2" });
  await click("Talk hands-free");
  expect(phase()).toBe("listening");
  await click("Stop Talk");
  await render({ busy: true, conversation: "a/1" });
  await click("Talk hands-free");
  expect(phase()).toBe("holding");
  await click("Do not send");
  await click("Talk hands-free");
  expect(phase()).toBe("listening");
  expect(send).not.toHaveBeenCalled();
});

it("shows the upload and offers the same recording again", async () => {
  let fail!: (cause: Error) => void;
  client.transcribeAudio.mockImplementationOnce(((
    _input: unknown,
    options: { onProgress: (progress: object) => void },
  ) => {
    options.onProgress({ phase: "uploading", percent: 41.7 });
    return new Promise((_, reject) => (fail = reject));
  }) as never);
  await click("Talk hands-free");
  await speak();
  expect(node.querySelector("h2")!.textContent).toBe(
    "Sending the recording… 41%",
  );
  await act(async () => fail(new Error("connection")));
  expect(node.textContent).toContain("Your recording is kept.");
  await click("Send again");
  await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
  expect(phase()).toBe("waiting");
  expect(recordUtterance).toHaveBeenCalledTimes(1);
  expect(send).toHaveBeenCalledTimes(1);
});

/** After the name: a question, and the end of it. */
const askByName = async (transcript: string) => {
  client.transcribeAudio.mockResolvedValueOnce({ transcript });
  await act(async () => wake.listeners["heard"]!({ floor: 0.002 }));
  await act(async () => {
    for (const level of [...Array(20).fill(0.2), ...Array(70).fill(0.001)])
      wake.listeners["level"]!({ levels: [level] });
  });
  await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
};
const withName = async (props: Parameters<typeof render>[0] = {}) => {
  Blob.prototype.arrayBuffer ??= async () => new ArrayBuffer(1); // Not in jsdom.
  localStorage.setItem("wake-settings", JSON.stringify({ enabled: true }));
  wake.native.start.mockResolvedValue(undefined);
  wake.native.stop.mockResolvedValue(undefined);
  wake.native.take.mockImplementation(async () => ({
    ...{ contentBase64: "aGk=", mimeType: "audio/aac", durationMs: 900 },
  }));
  wake.native.addListener.mockImplementation(
    async (event: string, listener: () => void) => {
      wake.listeners[event] = listener;
      return { remove: async () => {} };
    },
  );
  await act(async () => root.unmount());
  root = createRoot(node);
  await render(props);
};
const notice = () => node.querySelector<HTMLElement>(".wake-notice");
afterEach(() => localStorage.clear());

it("does not listen for the name unless it is turned on", () => {
  expect(notice()).toBeNull();
  expect(wake.native.start).not.toHaveBeenCalled();
});

it("answers one question after the name and then waits for it again", async () => {
  await withName();
  expect(notice()!.textContent).toBe("Say “Matilde”");
  send.mockImplementationOnce(((_text: string, accepted: () => void) => {
    accepted();
    return Promise.resolve({ kind: "answer", text: "Sunny." });
  }) as never);
  let spoken!: (result: string) => void;
  speech.speak.mockImplementation(
    () => new Promise((resolve) => (spoken = resolve)),
  );
  await askByName("Matilde, how is the weather?");
  expect(send.mock.calls[0]![0]).toMatch(/^🎙️ how is the weather\?$/u);
  expect(phase()).toBe("speaking");
  // While Hermes speaks nobody listens for the name.
  expect(notice()).toBeNull();
  expect(wake.native.start).toHaveBeenCalledTimes(1);
  await act(async () => spoken("done"));
  expect(node.querySelector("dialog")!.open).toBe(false);
  expect(notice()!.dataset["status"]).toBe("listening");
  expect(recordUtterance).not.toHaveBeenCalled();
  expect(send).toHaveBeenCalledTimes(1);
});

it("sends nothing and closes when only the name was said", async () => {
  await withName();
  await askByName("Matilde.");
  expect(node.querySelector("dialog")!.open).toBe(false);
  expect(send).not.toHaveBeenCalled();
  expect(notice()!.dataset["status"]).toBe("listening");
});

it("never answers an open approval by name", async () => {
  const asking = applyEvent(emptyChat(), {
    type: "approval.request",
    command: "rm -r build",
  } as never);
  await withName({ busy: true, chat: asking });
  await askByName("Matilde, yes.");
  expect(phase()).toBe("paused");
  expect(send).not.toHaveBeenCalled();
  expect(client.transcribeAudio).not.toHaveBeenCalled();
});

it("records a new answer when Hermes asks back after the name", async () => {
  await withName();
  await askByName("Matilde, book a trip.");
  expect(phase()).toBe("waiting");
  speech.speak.mockImplementation(async () => "done");
  const asking = applyEvent(emptyChat(), {
    ...{ type: "clarify.request", requestId: "srq/q0" },
    ...{ question: "Which city do you like?", choices: ["Berlin", "Rome"] },
  } as never);
  await render({ busy: true }, asking);
  expect(phase()).toBe("question");
  expect(recordUtterance).toHaveBeenCalledTimes(1);
  client.transcribeAudio.mockResolvedValueOnce({ transcript: "Rome." });
  await speak();
  expect(clarify.mock.calls).toEqual([["srq/q0", "Rome"]]);
  expect(send).toHaveBeenCalledTimes(1);
});

it("reads an open question first when the name is said", async () => {
  const asking = applyEvent(emptyChat(), {
    ...{ type: "clarify.request", requestId: "srq/q0" },
    ...{ question: "Which city do you like?", choices: ["Berlin", "Rome"] },
  } as never);
  await withName({ busy: true, chat: asking });
  await askByName("Matilde, Rome.");
  expect(phase()).toBe("question");
  expect(client.transcribeAudio).not.toHaveBeenCalled();
  expect(clarify).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
});

it("holds a question asked by name while Hermes works", async () => {
  await withName({ busy: true });
  await askByName("Matilde, how far are you?");
  expect(phase()).toBe("holding");
  expect(send).not.toHaveBeenCalled();
});

it.each<[string, () => Promise<void>]>([
  ["the app is left", () => act(async () => app.change({ isActive: false }))],
  ["the manual recorder runs", () => withoutName({ recording: true })],
  ["Talk is opened by hand", () => click("Talk hands-free")],
  ["the connection is lost", () => withoutName({ online: false })],
])("stops listening for the name when %s", async (_name, change) => {
  await withName();
  await change();
  expect(notice()).toBeNull();
  expect(wake.native.stop).toHaveBeenCalled();
});
const withoutName = (props: Parameters<typeof render>[0]) => render(props);
