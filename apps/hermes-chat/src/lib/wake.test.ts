import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { claimMicrophone, onMicrophoneClaim } from "./microphone";
import {
  NO_QUESTION_MS,
  questionAfterName,
  WakeListener,
  type HeardName,
  type WakeStatus,
} from "./wake";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => vi.useRealTimers());
const settle = () => vi.advanceTimersByTimeAsync(0);

function setup() {
  const listeners: Record<string, (event?: unknown) => void> = {};
  let microphone = false;
  const refuse: { code?: string } = {};
  const native = {
    start: vi.fn<(options: { ask: boolean }) => Promise<void>>(async () => {
      if (refuse.code)
        throw Object.assign(new Error("no"), { code: refuse.code });
      expect(microphone).toBe(false);
      microphone = true;
    }),
    stop: vi.fn(async () => void (microphone = false)),
    take: vi.fn(async () => {
      microphone = false;
      return { contentBase64: "aGk=", mimeType: "audio/aac", durationMs: 900 };
    }),
    addListener: vi.fn(async (event: string, listener: never) => {
      listeners[event] = listener;
      return { remove: async () => {} };
    }),
  };
  const statuses: WakeStatus[] = [];
  const questions: HeardName[] = [];
  const wake = new WakeListener(
    native as never,
    (status) => statuses.push(status),
    (question) => questions.push(question),
  );
  const unclaim = onMicrophoneClaim(wake.update);
  /** `ms` of sound or silence after the name. */
  const sound = (ms: number, level = 0.2) => {
    for (let at = 0; at < ms; at += 80)
      listeners["level"]!({ levels: [level, level] });
  };
  return {
    wake,
    native,
    statuses,
    questions,
    refuse,
    sound,
    emit: (event: string) => listeners[event]!({ floor: 0.002 }),
    live: () => microphone,
    done: () => {
      wake.close();
      unclaim();
    },
  };
}

it("waits for the name, records one question and waits again", async () => {
  const t = setup();
  expect(t.native.start).not.toHaveBeenCalled();
  t.wake.setWanted(true);
  await settle();
  expect(t.wake.status).toBe("listening");
  t.emit("heard");
  expect(t.wake.status).toBe("heard");
  // Talk opens, so the name is not wanted; the recording goes on.
  t.wake.setWanted(false);
  const opened = vi.fn();
  const clip = t.questions[0]!.record(new AbortController().signal, opened);
  expect(opened).toHaveBeenCalled();
  await settle();
  expect(t.live()).toBe(true);
  t.sound(2_000, 0.001); // A pause after the name does not end it.
  t.sound(1_000);
  expect(t.native.take).not.toHaveBeenCalled();
  t.sound(2_800, 0.001);
  await settle();
  expect((await clip).mimeType).toBe("audio/aac");
  expect((await clip).blob.size).toBe(2);
  expect(t.live()).toBe(false);
  expect(t.wake.status).toBe("off");
  t.wake.setWanted(true);
  await settle();
  expect(t.wake.status).toBe("listening");
  expect(t.questions).toHaveLength(1);
  t.done();
});

it("returns quietly when no question follows the name", async () => {
  const t = setup();
  t.wake.setWanted(true);
  await settle();
  t.emit("heard");
  const clip = t.questions[0]!.record(new AbortController().signal, () => {});
  const failed = expect(clip).rejects.toMatchObject({ problem: "noQuestion" });
  t.sound(NO_QUESTION_MS - 80, 0.001);
  expect(t.wake.status).toBe("heard");
  t.sound(80, 0.001);
  await settle();
  await failed;
  expect(t.native.take).not.toHaveBeenCalled();
  expect(t.wake.status).toBe("listening");
  t.done();
});

it.each(["heard", "listening"])(
  "gives the microphone to a recording by hand while %s",
  async (status) => {
    const t = setup();
    t.wake.setWanted(true);
    await settle();
    if (status === "heard") t.emit("heard");
    const release = await claimMicrophone();
    expect(t.live()).toBe(false);
    expect(t.wake.status).toBe("waiting");
    t.emit("heard"); // From before it stopped.
    expect(t.questions).toHaveLength(status === "heard" ? 1 : 0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(t.live()).toBe(false);
    release();
    release();
    await settle();
    expect(t.wake.status).toBe("listening");
    t.done();
  },
);

it("releases the microphone in the background and when it is left", async () => {
  const t = setup();
  t.wake.setWanted(true);
  await settle();
  t.wake.setWanted(false);
  await settle();
  expect(t.live()).toBe(false);
  t.emit("heard");
  expect(t.questions).toHaveLength(0);
  t.wake.setWanted(true);
  await settle();
  t.wake.close();
  await settle();
  expect(t.live()).toBe(false);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(t.live()).toBe(false);
});

it.each(["the phone ends it", "Talk is left"])(
  "keeps what was said after the name when %s",
  async (how) => {
    const t = setup();
    t.wake.setWanted(true);
    await settle();
    t.emit("heard");
    const [left, cut] = [new AbortController(), new AbortController()];
    const clip = t.questions[0]!.record(left.signal, () => {}, cut.signal);
    t.sound(400, 0.001);
    t.sound(1_000);
    if (how === "Talk is left") {
      cut.abort();
      left.abort();
    } else t.emit("ended");
    await settle();
    expect(await clip).toMatchObject({ cut: true, durationMs: 900 });
    expect(t.native.take).toHaveBeenCalledTimes(1);
    t.done();
  },
);

it("drops the question when Talk is closed or does not take it over", async () => {
  const t = setup();
  t.wake.setWanted(true);
  await settle();
  t.emit("heard");
  const closed = new AbortController();
  const clip = t.questions[0]!.record(closed.signal, () => {});
  closed.abort();
  await expect(clip).rejects.toThrow("Stopped");
  expect(t.native.take).not.toHaveBeenCalled();
  await settle();
  expect(t.wake.status).toBe("listening");
  t.emit("heard");
  await vi.advanceTimersByTimeAsync(5_000);
  expect(t.wake.status).toBe("listening");
  t.done();
});

it("waits for the end of a call or of Hermes' answer", async () => {
  const t = setup();
  t.wake.setWanted(true);
  await settle();
  t.refuse.code = "speaking";
  await t.native.stop();
  t.emit("ended");
  expect(t.wake.status).toBe("waiting");
  await vi.advanceTimersByTimeAsync(20_000);
  expect(t.wake.status).toBe("waiting");
  delete t.refuse.code;
  await vi.advanceTimersByTimeAsync(2_000);
  expect(t.wake.status).toBe("listening");
  t.done();
});

it("asks for the permission once, not again and again", async () => {
  const t = setup();
  t.refuse.code = "permission";
  t.wake.setWanted(true);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(t.wake.status).toBe("permission");
  expect(t.native.start).toHaveBeenCalledTimes(1);
  t.wake.setWanted(false);
  t.wake.setWanted(true);
  await settle();
  expect(t.native.start.mock.calls.filter(([{ ask }]) => ask)).toHaveLength(1);
  t.done();
});

it("removes the name, also cut or written differently, and nothing else", () => {
  for (const [said, question] of [
    ["Matilde, wie wird das Wetter?", "wie wird das Wetter?"],
    [" Mathilde wie spät ist es", "wie spät ist es"],
    ["Hey Matilda! What's new?", "What's new?"],
    ["Hilde, was ist neu?", "was ist neu?"],
    ["tilda. What is new?", "What is new?"],
    ["Matilde.", ""],
    ["Da, wo ich wohne, regnet es?", "Da, wo ich wohne, regnet es?"],
    ["Hilde kommt heute?", "Hilde kommt heute?"],
    ["Ist Matilde da?", "Ist Matilde da?"],
  ])
    expect(questionAfterName(said!)).toBe(question);
});
