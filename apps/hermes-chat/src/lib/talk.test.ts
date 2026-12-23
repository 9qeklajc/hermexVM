import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SpeakResult } from "./speech";
import {
  heardText,
  idleTalk,
  OFFLINE_GRACE_MS,
  reduceTalk,
  SPOKEN_MARK,
  TalkError,
  talkLanguage,
  TalkSession,
  WORKING_NOTE_MS,
  type TalkEvent,
  type TalkPhase,
  type TalkState,
  type TalkTurn,
} from "./talk";

const at = (phase: TalkPhase): TalkState => ({ ...idleTalk, phase, turn: 3 });
const PHASES: TalkPhase[] = [
  "idle",
  "listening",
  "transcribing",
  "sending",
  "waiting",
  "speaking",
  "paused",
  "error",
];

describe("reduceTalk", () => {
  const turn = 3;
  const table: [TalkEvent, Partial<Record<TalkPhase, TalkPhase>>][] = [
    [
      { type: "start" },
      { idle: "listening", paused: "listening", error: "listening" },
    ],
    [{ type: "opened", turn }, { listening: "listening" }],
    [{ type: "speechEnded", turn }, { listening: "transcribing" }],
    [{ type: "transcribed", turn, text: "hi" }, { transcribing: "sending" }],
    [{ type: "transcribed", turn, text: "" }, { transcribing: "error" }],
    [{ type: "accepted", turn }, { sending: "waiting" }],
    [
      { type: "answered", turn, text: "yes" },
      { sending: "speaking", waiting: "speaking" },
    ],
    [
      { type: "answered", turn, text: " " },
      { sending: "error", waiting: "error" },
    ],
    [{ type: "spoken", turn }, { speaking: "listening" }],
    [{ type: "interrupted", turn }, { speaking: "listening" }],
  ];
  for (const [event, changes] of table)
    it(`${JSON.stringify(event)} only fits its own phases`, () => {
      for (const phase of PHASES) {
        const state = at(phase);
        const next = reduceTalk(state, event);
        if (changes[phase]) expect(next.phase).toBe(changes[phase]);
        else expect(next).toBe(state);
      }
    });

  it("ends, pauses and fails from every live phase", () => {
    for (const phase of PHASES.slice(1, 6)) {
      expect(reduceTalk(at(phase), { type: "stop" }).phase).toBe("idle");
      expect(reduceTalk(at(phase), { type: "pause" }).phase).toBe("paused");
      expect(
        reduceTalk(at(phase), { type: "fail", turn, problem: "timeout" }),
      ).toMatchObject({ phase: "error", problem: "timeout" });
    }
  });

  it("ignores every result of an earlier turn", () => {
    for (const phase of PHASES)
      for (const [event] of table) {
        if (event.type === "start") continue;
        const state = at(phase);
        expect(reduceTalk(state, { ...event, turn: 2 } as TalkEvent)).toBe(
          state,
        );
      }
  });
});

function later<T>() {
  let resolve!: (value: T) => void;
  let reject!: (cause: unknown) => void;
  const promise = new Promise<T>((yes, no) => ([resolve, reject] = [yes, no]));
  return { promise, resolve, reject };
}
const settle = () => vi.advanceTimersByTimeAsync(0);

function setup() {
  const records: ReturnType<typeof later<string>>[] = [];
  const texts: ReturnType<typeof later<string>>[] = [];
  const answers: (ReturnType<typeof later<string>> & { turn: TalkTurn })[] = [];
  const spoken: { text: string; end: (result: SpeakResult) => void }[] = [];
  const phases: TalkPhase[] = [];
  let microphone = false;
  let speaker = false;
  const speech = {
    isAvailable: vi.fn(async () => true),
    listVoices: async () => [],
    speak: vi.fn((text: string) => {
      expect(microphone).toBe(false);
      speaker = true;
      const { promise, resolve } = later<SpeakResult>();
      const end = (result: SpeakResult) => {
        speaker = false;
        resolve(result);
      };
      spoken.push({ text, end });
      return promise;
    }),
    stop: vi.fn(async () => spoken.at(-1)?.end("stopped")),
  };
  const io = {
    speech,
    language: "en" as const,
    record: vi.fn((signal: AbortSignal, opened: () => void) => {
      expect(speaker).toBe(false);
      microphone = true;
      opened();
      const record = later<string>();
      signal.addEventListener("abort", () => (microphone = false));
      records.push(record);
      return record.promise.finally(() => (microphone = false));
    }),
    transcribe: vi.fn(() => {
      texts.push(later<string>());
      return texts.at(-1)!.promise;
    }),
    ask: vi.fn((_text: string, turn: TalkTurn) => {
      answers.push({ ...later<string>(), turn });
      return answers.at(-1)!.promise;
    }),
  };
  const talk = new TalkSession<string>(io, ({ phase }) => phases.push(phase));
  /** Drive the first turn until `phase`. */
  const until = async (phase: TalkPhase) => {
    talk.start();
    await settle();
    const steps: [TalkPhase, () => void][] = [
      ["listening", () => records[0]!.resolve("clip")],
      ["transcribing", () => texts[0]!.resolve("hello")],
      ["sending", () => answers[0]!.turn.accepted()],
      ["waiting", () => answers[0]!.resolve("Hi there.")],
    ];
    for (const [now, step] of steps) {
      if (talk.state.phase === phase) return;
      expect(talk.state.phase).toBe(now);
      step();
      await settle();
    }
    expect(talk.state.phase).toBe(phase);
  };
  const live = () => microphone;
  return {
    talk,
    io,
    speech,
    records,
    texts,
    answers,
    spoken,
    phases,
    until,
    live,
  };
}

beforeEach(() => void vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("TalkSession", () => {
  it("repeats the loop, sends each turn once and marks it as spoken", async () => {
    const t = setup();
    await t.until("speaking");
    expect(t.io.ask.mock.calls[0]![0]).toBe(`${SPOKEN_MARK}hello`);
    expect(t.spoken.map(({ text }) => text)).toEqual(["Hi there."]);
    expect(t.live()).toBe(false);
    expect(t.io.record).toHaveBeenCalledTimes(1);
    t.spoken[0]!.end("done");
    await settle();
    expect(t.phases.filter((phase, i, all) => phase !== all[i - 1])).toEqual([
      "listening",
      "transcribing",
      "sending",
      "waiting",
      "speaking",
      "listening",
    ]);
    expect(t.talk.state.turn).toBe(2);
    expect(t.live()).toBe(true);
    expect(t.io.ask).toHaveBeenCalledTimes(1);
    t.talk.stop();
    expect(t.live()).toBe(false);
  });

  it.each(PHASES.slice(1, 6))(
    "going to the background while %s releases everything for good",
    async (phase) => {
      const t = setup();
      await t.until(phase);
      const asked = t.io.ask.mock.calls.length;
      t.talk.stop();
      expect(t.live()).toBe(false);
      expect(t.speech.stop).toHaveBeenCalled();
      t.records[0]?.resolve("late");
      t.texts[0]?.resolve("late");
      t.answers[0]?.resolve("late");
      await vi.advanceTimersByTimeAsync(60 * 60_000);
      expect(t.talk.state.phase).toBe("idle");
      expect(t.io.ask).toHaveBeenCalledTimes(asked);
      expect(t.io.record).toHaveBeenCalledTimes(1);
      expect(t.answers[0]?.turn.signal.aborted ?? true).toBe(true);
    },
  );

  it("drops a transcript of an earlier turn after a restart", async () => {
    const t = setup();
    await t.until("transcribing");
    t.talk.stop();
    t.talk.start();
    await settle();
    t.texts[0]!.resolve("old words");
    await settle();
    expect(t.talk.state).toMatchObject({ phase: "listening", transcript: "" });
    expect(t.io.ask).not.toHaveBeenCalled();
    t.talk.stop();
  });

  it("never sends noise or sound descriptions", async () => {
    const t = setup();
    await t.until("transcribing");
    t.texts[0]!.resolve(" [BLANK_AUDIO] (music) ");
    await settle();
    expect(t.talk.state).toMatchObject({ phase: "error", problem: "silence" });
    await vi.advanceTimersByTimeAsync(600_000);
    expect(t.io.record).toHaveBeenCalledTimes(1);
    expect(t.io.ask).not.toHaveBeenCalled();
  });

  it("does not send again after an unconfirmed turn; retry needs new speech", async () => {
    const t = setup();
    await t.until("waiting");
    t.answers[0]!.reject(new TalkError("unconfirmed"));
    await settle();
    expect(t.talk.state.problem).toBe("unconfirmed");
    t.talk.start();
    await settle();
    expect(t.talk.state.phase).toBe("listening");
    expect(t.io.ask).toHaveBeenCalledTimes(1);
    t.talk.stop();
  });

  it("survives a short connection loss mid-turn and ends after a long one", async () => {
    const t = setup();
    await t.until("waiting");
    t.talk.setOnline(false);
    await vi.advanceTimersByTimeAsync(OFFLINE_GRACE_MS - 1);
    t.talk.setOnline(true);
    await vi.advanceTimersByTimeAsync(OFFLINE_GRACE_MS);
    expect(t.talk.state.phase).toBe("waiting");
    t.talk.setOnline(false);
    await vi.advanceTimersByTimeAsync(OFFLINE_GRACE_MS);
    expect(t.talk.state.problem).toBe("offline");
    expect(t.io.ask).toHaveBeenCalledTimes(1);
  });

  it("interrupts the answer and only then opens the microphone", async () => {
    const t = setup();
    await t.until("speaking");
    t.talk.interrupt();
    t.talk.interrupt();
    await settle();
    expect(t.talk.state).toMatchObject({ phase: "listening", turn: 2 });
    expect(t.io.record).toHaveBeenCalledTimes(2);
    t.talk.stop();
  });

  it.each(["error", "stopped"] as const)(
    "stops with a message when playback ends as %s",
    async (result) => {
      const t = setup();
      await t.until("speaking");
      t.spoken[0]!.end(result);
      await settle();
      expect(t.talk.state.problem).toBe("speech");
      expect(t.live()).toBe(false);
    },
  );

  it("does not listen without a voice for the answers", async () => {
    const t = setup();
    t.speech.isAvailable.mockResolvedValue(false);
    t.talk.start();
    await settle();
    expect(t.talk.state.problem).toBe("noVoice");
    expect(t.io.record).not.toHaveBeenCalled();
  });

  it("says once that it is working, and reads the answer after that", async () => {
    const t = setup();
    await t.until("waiting");
    await vi.advanceTimersByTimeAsync(WORKING_NOTE_MS * 5);
    expect(t.spoken.map(({ text }) => text)).toEqual(["I'm working on it."]);
    t.answers[0]!.resolve("Finished.");
    await settle();
    expect(t.spoken).toHaveLength(1);
    t.spoken[0]!.end("done");
    await settle();
    expect(t.spoken[1]!.text).toBe("Finished.");
    t.talk.stop();
  });

  it.each(["prompt", "ask"])(
    "hands an approval over to a tap (%s)",
    async (source) => {
      const t = setup();
      await t.until("waiting");
      if (source === "prompt") t.talk.pause();
      else t.answers[0]!.reject(new TalkError("needsTap"));
      await settle();
      expect(t.talk.state.phase).toBe("paused");
      expect(t.spoken.at(-1)!.text).toMatch(/on the screen/);
      t.answers[0]!.resolve("late");
      await vi.advanceTimersByTimeAsync(600_000);
      expect(t.talk.state.phase).toBe("paused");
      expect(t.io.record).toHaveBeenCalledTimes(1);
      expect(t.io.ask).toHaveBeenCalledTimes(1);
    },
  );

  it("keeps two conversations apart", async () => {
    const [a, b] = [setup(), setup()];
    await a.until("waiting");
    a.talk.stop();
    await b.until("listening");
    a.answers[0]!.resolve("answer for a");
    await settle();
    expect(b.talk.state.phase).toBe("listening");
    expect(a.spoken).toEqual([]);
    expect(b.spoken).toEqual([]);
    b.talk.stop();
  });
});

it("tells speech from descriptions of sounds", () => {
  expect(heardText(" Hallo (kurz) ")).toBe("Hallo (kurz)");
  for (const noise of ["", " ... ", "[Musik]", "*sighs* ♪"])
    expect(heardText(noise)).toBe("");
});

it("recognises German and English, else keeps the app's language", () => {
  expect(talkLanguage("Kannst du mir bitte helfen", "en")).toBe("de");
  expect(talkLanguage("can you please help me", "de")).toBe("en");
  expect(talkLanguage("Docker", "de")).toBe("de");
});
