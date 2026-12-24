import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EndOfSpeech, recordUtterance } from "./talk-record";
import { startVoiceRecording, type VoiceRecorderCallbacks } from "./voice";

vi.mock("./voice", () => ({
  startVoiceRecording: vi.fn(),
  VoiceUnsupportedError: class extends Error {},
}));

const FRAME = 40;
/** Milliseconds until the detector ends, or null. */
function feed(
  detector: EndOfSpeech,
  level: (ms: number) => number,
  ms: number,
) {
  for (let at = 0; at < ms; at += FRAME)
    if (detector.sample(level(at), FRAME)) return at;
  return null;
}
/** Syllables with short gaps over the given noise. */
const speech = (noise: number, loud: number) => (ms: number) =>
  ms % 280 < 200 ? loud : noise;

describe("EndOfSpeech", () => {
  it.each([0.001, 0.02, 0.05])(
    "ends after a real pause over noise of %d",
    (noise) => {
      const detector = new EndOfSpeech();
      expect(feed(detector, () => noise, 1_000)).toBeNull();
      expect(feed(detector, speech(noise, noise * 6 + 0.05), 4_000)).toBeNull();
      expect(feed(detector, () => noise, 2_200)).toBeNull(); // a pause for thought
      expect(feed(detector, speech(noise, noise * 6 + 0.05), 2_000)).toBeNull();
      expect(feed(detector, () => noise, 4_000)).toBeLessThan(2_800);
      expect(detector.heard).toBe(true);
    },
  );

  it("keeps recording while someone goes on softly", () => {
    const detector = new EndOfSpeech();
    feed(detector, () => 0.002, 1_000);
    expect(feed(detector, speech(0.002, 0.05), 2_000)).toBeNull();
    expect(feed(detector, speech(0.002, 0.007), 6_000)).toBeNull();
    expect(feed(detector, () => 0.002, 4_000)).toBeLessThan(2_800);
  });

  it("ends in a room with uneven noise", () => {
    const detector = new EndOfSpeech();
    const room = (ms: number) => 0.02 + 0.012 * Math.abs(Math.sin(ms));
    feed(detector, room, 1_000);
    expect(feed(detector, speech(0.02, 0.2), 3_000)).toBeNull();
    expect(feed(detector, room, 5_000)).not.toBeNull();
  });

  it("hears speech that starts at once", () => {
    const detector = new EndOfSpeech();
    feed(detector, speech(0.004, 0.1), 2_000);
    expect(feed(detector, () => 0.004, 3_000)).not.toBeNull();
  });

  it.each<[string, (ms: number) => number]>([
    ["silence", () => 0.001],
    ["steady noise", () => 0.08],
    ["a fan that starts", (ms) => (ms < 2_000 ? 0.005 : 0.08)],
    ["clicks", (ms) => (ms % 2_000 < FRAME ? 0.5 : 0.005)],
  ])("does not take %s for speech", (_name, level) => {
    const detector = new EndOfSpeech();
    expect(feed(detector, level, 20_000)).toBeNull();
    expect(detector.heard).toBe(false);
  });
});

describe("recordUtterance", () => {
  let level = 0.001;
  let callbacks: VoiceRecorderCallbacks;
  const close = vi.fn(async () => {});
  const stop = vi.fn(() =>
    callbacks.onStop({
      blob: new Blob(["audio"]),
      mimeType: "audio/webm",
      durationMs: 1,
    }),
  );
  const stopNow = vi.fn(() => stop());
  let microphone: AbortSignal;
  const track = new EventTarget();
  const opened = vi.fn();
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    level = 0.001;
    vi.stubGlobal(
      "AudioContext",
      class {
        close = close;
        resume = async () => {};
        createMediaStreamSource = () => ({ connect: () => {} });
        createAnalyser = () => ({
          fftSize: 0,
          getFloatTimeDomainData: (out: Float32Array) => out.fill(level),
        });
      },
    );
    vi.mocked(startVoiceRecording).mockImplementation(async (given, opts) => {
      callbacks = given;
      microphone = opts!.signal!;
      opts!.onStream!({ getAudioTracks: () => [track] } as never);
      return { stop, stopNow, cancel: vi.fn() };
    });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });
  const start = (signal = new AbortController().signal, cut?: AbortSignal) => {
    const result = { value: "pending" };
    recordUtterance(signal, 60_000, opened, cut).then(
      (clip) => (result.value = clip.cut ? "cut clip" : "clip"),
      (cause: Error) => (result.value = cause.message),
    );
    return result;
  };
  const say = async (loud: number, ms: number) => {
    level = loud;
    await vi.advanceTimersByTimeAsync(ms);
  };

  it("ends itself once after speech and releases the microphone", async () => {
    const result = start();
    await say(0.001, 500);
    expect(opened).toHaveBeenCalledTimes(1);
    await say(0.2, 600);
    await say(0.001, 10_000);
    expect(result.value).toBe("clip");
    expect(stop).toHaveBeenCalledTimes(1);
    expect(microphone.aborted).toBe(true);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("stops without a recording when nobody speaks", async () => {
    const result = start();
    await say(0.001, 16_000);
    expect(result.value).toBe("silence");
    expect(microphone.aborted).toBe(true);
    expect(stop).not.toHaveBeenCalled();
  });

  it.each(["mute", "ended"])(
    "releases the microphone when another app causes %s",
    async (event) => {
      const result = start();
      await say(0.2, 400);
      track.dispatchEvent(new Event(event));
      await say(0.001, 5_000);
      expect(result.value).toBe("microphone");
      expect(microphone.aborted).toBe(true);
    },
  );

  it("keeps what was said when it is cut off, with the microphone off at once", async () => {
    const [control, cut] = [new AbortController(), new AbortController()];
    const result = start(control.signal, cut.signal);
    await say(0.001, 400);
    await say(0.2, 600);
    cut.abort();
    expect(stopNow).toHaveBeenCalledTimes(1);
    control.abort(); // Talk closes at the same moment.
    await say(0.001, 5_000);
    expect(result.value).toBe("cut clip");
    expect(microphone.aborted).toBe(true);
  });

  it("keeps nothing if nothing was said before", async () => {
    const cut = new AbortController();
    const result = start(undefined, cut.signal);
    await say(0.001, 400);
    cut.abort();
    expect(microphone.aborted).toBe(true);
    await say(0.001, 400);
    expect(result.value).toBe("Stopped");
    expect(stopNow).not.toHaveBeenCalled();
  });

  it("releases the microphone when Talk is left", async () => {
    const control = new AbortController();
    const result = start(control.signal);
    await say(0.2, 400);
    control.abort();
    expect(microphone.aborted).toBe(true);
    await say(0.001, 5_000);
    expect(result.value).toBe("Stopped");
  });
});
