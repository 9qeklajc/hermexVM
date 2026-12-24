// @vitest-environment jsdom
import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TalkError, type TalkAsk, type TalkTurn } from "./talk";
import {
  addRecording,
  addSpoken,
  claimSpoken,
  clearSpoken,
  forgetMemory,
  moveSpoken,
  releaseSpoken,
  removeSpoken,
  spokenIn,
  SpokenQueue,
} from "./talk-outbox";
import { loadVoiceDraft } from "./voice-draft";

const clip = (name: string) => ({
  ...{ blob: new Blob([name]), mimeType: "audio/webm", durationMs: 1_000 },
});
let ready = true;
const queues: SpokenQueue[] = [];
/** Every message that was asked with, and how to end it. */
let asked: { text: string; turn: TalkTurn; end: (text: string) => void }[];
let refuse: ((job: { sent: boolean }) => Error | null) | undefined;
const recognise = vi.fn();
const ask: TalkAsk = (job, turn) => {
  const error = refuse?.(job);
  if (error) return Promise.reject(error);
  job.sent = true;
  return new Promise((resolve, reject) => {
    turn.signal.addEventListener("abort", () => reject(new Error("Stopped")));
    asked.push({ text: job.transcript, turn, end: resolve });
  });
};
const texts = () => asked.map(({ text }) => text);
const states = (conversation = "a") =>
  spokenIn(conversation).map(({ transcript, hold }) => [transcript, hold]);
const run = () => {
  const queue = new SpokenQueue({
    ...{ conversation: () => "a", ready: () => ready },
    ...{ recognise, ask, arrived: () => {} },
    withoutName: (text) => text.replace(/^Matilde\W*/, ""),
  });
  queues.push(queue);
  return queue;
};
const stop = () => queues.splice(0).forEach((queue) => queue.stop());
const settle = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  localStorage.clear();
  ready = true;
  asked = [];
  refuse = undefined;
  let count = 0;
  recognise.mockReset().mockImplementation(async () => `text ${++count}`);
});
afterEach(() => {
  stop();
  clearSpoken();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("saves that a message leaves before it does", async () => {
  addSpoken("a", clip("one"));
  run();
  await settle();
  expect(texts()).toEqual(["text 1"]);
  expect(JSON.parse(localStorage.getItem("talk-outbox")!)).toMatchObject([
    { transcript: "text 1", sent: true },
  ]);
  stop();
  forgetMemory();
  run();
  await settle(60_000);
  expect(texts()).toHaveLength(1);
  expect(states()).toEqual([["text 1", "unsure"]]);
  releaseSpoken(spokenIn("a")[0]!);
  await settle();
  expect(texts()).toHaveLength(2);
});

it("does not call a message lost that another place has saved", async () => {
  addSpoken("a", clip("one"));
  run();
  await settle();
  asked[0]!.turn.stored!();
  expect(spokenIn("a")).toEqual([]);
});

it("holds a message whose arrival is unknown, and goes on with the next", async () => {
  addSpoken("a", clip("one"));
  addSpoken("a", clip("two"));
  let first = true;
  refuse = (job) => {
    if (!first) return null;
    first = false;
    job.sent = true;
    return new TalkError("unconfirmed");
  };
  run();
  await settle(10_000);
  expect(texts()).toEqual(["text 2"]);
  expect(states()[0]).toEqual(["text 1", "unsure"]);
});

it("waits while Hermes waits for a tap, and does not answer it", async () => {
  addSpoken("a", clip("one"));
  refuse = () => new TalkError("needsTap");
  run();
  await settle(60_000);
  expect(states()).toEqual([["text 1", undefined]]);
  refuse = undefined;
  await settle(5_000);
  expect(texts()).toEqual(["text 1"]);
});

it("waits for the connection, and gives up on a recording after some attempts", async () => {
  addSpoken("a", clip("one"));
  ready = false;
  recognise.mockRejectedValue(new Error("broken"));
  run();
  await settle(60_000);
  expect(recognise).not.toHaveBeenCalled();
  ready = true;
  await settle(60_000);
  expect(recognise).toHaveBeenCalledTimes(3);
  expect(states()).toEqual([["", "failed"]]);
});

it("leaves a message to the panel, and stops at once when it is deleted", async () => {
  const [one, two] = [addSpoken("a", clip("one")), addSpoken("a", clip("two"))];
  claimSpoken(one, true);
  run();
  await settle(5_000);
  expect(recognise).not.toHaveBeenCalled();
  claimSpoken(one, false);
  await settle();
  expect(texts()).toEqual(["text 1"]);
  removeSpoken(two);
  asked[0]!.turn.accepted();
  asked[0]!.end("answer");
  await settle(5_000);
  expect(texts()).toEqual(["text 1"]);
});

it("drops the name, and asks when only the name was said", async () => {
  recognise
    .mockResolvedValueOnce("Matilde, how are you?")
    .mockResolvedValueOnce("Matilde.");
  addSpoken("a", clip("one"), { named: true });
  addSpoken("a", clip("two"), { named: true });
  run();
  await settle();
  expect(texts()).toEqual(["how are you?"]);
  asked[0]!.end("Fine.");
  await settle();
  expect(states()).toEqual([["", "silence"]]);
});

it("keeps recordings on the phone until they are recognised", async () => {
  vi.useRealTimers();
  vi.stubGlobal("indexedDB", new IDBFactory());
  // jsdom blobs cannot be cloned; the size is all that matters here.
  const raw = { ...clip("one"), blob: { size: 3 } as Blob };
  const message = addSpoken("a", raw, { hold: "asked" });
  addRecording(message, { ...raw, durationMs: 2_000 });
  const key = `talk:${message.id}/1`;
  await vi.waitFor(async () => expect(await loadVoiceDraft(key)).toBeTruthy());
  forgetMemory();
  run();
  releaseSpoken(spokenIn("a")[0]!);
  await vi.waitFor(() => expect(texts()).toEqual(["text 1 text 2"]));
  expect(recognise.mock.calls.map(([{ durationMs }]) => durationMs)).toEqual([
    1_000, 2_000,
  ]);
  await vi.waitFor(async () => expect(await loadVoiceDraft(key)).toBeNull());
});

it("stays in its conversation, also when that gets its id", async () => {
  addSpoken("b", clip("one"));
  run();
  await settle(5_000);
  expect(texts()).toEqual([]);
  addSpoken("new", clip("two"));
  moveSpoken("new", "a");
  await settle();
  expect(texts()).toEqual(["text 1"]);
  expect(spokenIn("new")).toEqual([]);
});
