// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { applyEvent, emptyChat, type ChatViewState } from "../lib/chat";
import { recordUtterance } from "../lib/talk-record";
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
vi.mock("../lib/talk-record", () => ({ recordUtterance: vi.fn() }));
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
