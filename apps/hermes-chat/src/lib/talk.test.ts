import { afterEach, describe, expect, it, vi } from "vitest";
import { TalkSession, type TalkIO, type TalkState } from "./talk";
import { Endpoint } from "./talk-record";
function deferred<T>() {
  let resolve!: (t: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { resolve, promise };
}
const tick = async () => {
  for (let i = 0; i < 12; i++) await Promise.resolve();
};
function setup() {
  const clip = deferred<string>(),
    text = deferred<string>(),
    answer = deferred<string>(),
    end = deferred<"done" | "error">();
  const states: TalkState[] = [];
  let pause = () => {};
  const io = {
    lang: "en",
    record: vi
      .fn<TalkIO<string>["record"]>()
      .mockImplementationOnce(() => clip.promise)
      .mockImplementation(() => new Promise(() => {})),
    transcribe: vi.fn(() => text.promise),
    send: vi.fn((_s: string, w: () => void, p: () => void) => {
      pause = p;
      w();
      return answer.promise;
    }),
    speech: {
      isAvailable: async () => true,
      listVoices: async () => [],
      speak: vi.fn(() => end.promise),
      stop: vi.fn(async () => {}),
    },
  };
  const s = new TalkSession(io, (state) => states.push(state));
  void s.start();
  return { s, states, io, clip, text, answer, end, pause: () => pause() };
}
afterEach(() => vi.useRealTimers());
describe("Talk ownership", () => {
  it("sends once and waits for playback before listening again", async () => {
    const f = setup();
    await tick();
    f.clip.resolve("a");
    f.clip.resolve("duplicate");
    await tick();
    f.text.resolve("hello");
    await tick();
    f.answer.resolve("final");
    await tick();
    expect(f.io.record).toHaveBeenCalledTimes(1);
    f.end.resolve("done");
    await tick();
    expect(f.states.map((s) => s.phase)).toEqual([
      "listening",
      "transcribing",
      "sending",
      "waiting",
      "speaking",
      "listening",
    ]);
    expect(f.s.state.turn).toBe(2);
    expect(f.io.send).toHaveBeenCalledTimes(1);
    f.s.stop();
  });
  it.each(["listening", "transcribing", "waiting", "speaking"])(
    "drops late completions after stopping in %s",
    async (phase) => {
      const f = setup();
      await tick();
      if (phase !== "listening") {
        f.clip.resolve("a");
        await tick();
      }
      if (["waiting", "speaking"].includes(phase)) {
        f.text.resolve("hello");
        await tick();
      }
      if (phase === "speaking") {
        f.answer.resolve("reply");
        await tick();
      }
      const count = f.io.send.mock.calls.length;
      f.s.stop();
      expect(f.io.record.mock.calls[0]?.[0].aborted).toBe(true);
      f.clip.resolve("late");
      f.text.resolve("late");
      f.answer.resolve("late");
      f.end.resolve("done");
      await tick();
      expect(f.s.state.phase).toBe("idle");
      expect(f.io.send).toHaveBeenCalledTimes(count);
      expect(f.io.record).toHaveBeenCalledTimes(1);
    },
  );
  it("does not read an unrelated reply during transcription or across conversations", async () => {
    const a = setup(),
      b = setup();
    await tick();
    a.clip.resolve("a");
    await tick();
    a.answer.resolve("old");
    a.s.stop();
    a.text.resolve("late");
    await tick();
    expect(a.io.send).not.toHaveBeenCalled();
    expect(b.io.speech.speak).not.toHaveBeenCalled();
    b.s.stop();
  });
  it("pauses on a prompt and ignores the later result", async () => {
    const f = setup();
    await tick();
    f.clip.resolve("a");
    f.text.resolve("hello");
    await tick();
    f.pause();
    f.answer.resolve("late");
    await tick();
    expect(f.s.state.phase).toBe("paused");
    expect(f.io.record).toHaveBeenCalledTimes(1);
  });
  it("does not send silence or replay a failed turn", async () => {
    const f = setup();
    f.clip.resolve("a");
    f.text.resolve(" ");
    await tick();
    expect(f.s.state.phase).toBe("error");
    void f.s.start();
    await tick();
    expect(f.io.send).not.toHaveBeenCalled();
    f.s.stop();
  });
  it("stops on playback error", async () => {
    const f = setup();
    f.clip.resolve("a");
    f.text.resolve("hi");
    f.answer.resolve("reply");
    f.end.resolve("error");
    await tick();
    expect(f.s.state.phase).toBe("error");
  });
  it("announces long work only once", async () => {
    vi.useFakeTimers();
    const f = setup();
    f.clip.resolve("a");
    f.text.resolve("hi");
    await tick();
    await vi.advanceTimersByTimeAsync(30000);
    expect(f.io.speech.speak).toHaveBeenCalledTimes(1);
    f.s.stop();
  });
});
it("endpoints only sustained activity followed by a quiet tail", () => {
  const e = new Endpoint();
  for (let i = 0; i < 100; i++) expect(e.sample(0.02)).toBe(false);
  for (let i = 0; i < 2; i++) e.sample(0.3);
  for (let i = 0; i < 25; i++) expect(e.sample(0.02)).toBe(false);
  for (let i = 0; i < 8; i++) e.sample(0.3);
  for (let i = 0; i < 17; i++) expect(e.sample(0.02)).toBe(false);
  expect(e.sample(0.02)).toBe(true);
});
