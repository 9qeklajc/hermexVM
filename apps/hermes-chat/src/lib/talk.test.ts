import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SpeakResult } from "./speech";
import { spokenQuestion, type OpenRequest } from "./spoken-answer";
import {
  heardText,
  idleTalk,
  OFFLINE_GRACE_MS,
  reduceTalk,
  SLOW_MS,
  TalkError,
  talkLanguage,
  TalkSession,
  WORKING_NOTE_MS,
  type TalkEvent,
  type TalkJob,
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
  "holding",
  "waiting",
  "speaking",
  "paused",
  "error",
];

const LIVE = PHASES.slice(1, 7);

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
    [{ type: "held", turn }, { sending: "holding" }],
    [
      { type: "accepted", turn },
      { sending: "waiting", holding: "waiting" },
    ],
    [
      { type: "answered", turn, text: "yes" },
      { sending: "speaking", holding: "speaking", waiting: "speaking" },
    ],
    [
      { type: "answered", turn, text: " " },
      { sending: "error", holding: "error", waiting: "error" },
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
    for (const phase of LIVE) {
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

function setup({ once = false, job = null as TalkJob | null } = {}) {
  const records: ReturnType<typeof later<string>>[] = [];
  const texts: ReturnType<typeof later<string>>[] = [];
  const answers: (ReturnType<typeof later<string>> & { turn: TalkTurn })[] = [];
  const spoken: { text: string; end: (result: SpeakResult) => void }[] = [];
  const phases: TalkPhase[] = [];
  let upload!: (percent: number) => void;
  let microphone = false;
  let speaker = false;
  let visible = true;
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
    once,
    visible: () => visible,
    keep: vi.fn<(job: TalkJob | null) => void>(),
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
    request: vi.fn((): OpenRequest => null),
    answer: vi.fn(async () => true),
    transcribe: vi.fn((_clip: string, _signal: AbortSignal, uploaded) => {
      upload = uploaded;
      texts.push(later<string>());
      return texts.at(-1)!.promise;
    }),
    ask: vi.fn((_job: TalkJob, turn: TalkTurn) => {
      answers.push({ ...later<string>(), turn });
      return answers.at(-1)!.promise;
    }),
  };
  const talk = new TalkSession<string>(
    io,
    ({ phase }) => phases.push(phase),
    job,
  );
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
  const setVisible = (now: boolean) => {
    visible = now;
    if (now) talk.show();
    else talk.hide();
  };
  return {
    talk,
    io,
    setVisible,
    speech,
    records,
    texts,
    answers,
    spoken,
    phases,
    until,
    live,
    upload: (percent: number) => upload(percent),
  };
}

beforeEach(() => void vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("TalkSession", () => {
  it("repeats the loop and sends each turn once", async () => {
    const t = setup();
    await t.until("speaking");
    expect(t.io.ask.mock.calls[0]![0]).toEqual({
      transcript: "hello",
      sent: false,
    });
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

  it.each(LIVE.filter((phase) => phase !== "holding"))(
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

  it("keeps the recording when recognising fails, and never sends twice", async () => {
    const t = setup();
    await t.until("transcribing");
    t.upload(40);
    expect(t.talk.state).toMatchObject({ percent: 40, slow: false });
    await vi.advanceTimersByTimeAsync(SLOW_MS);
    expect(t.talk.state.slow).toBe(true);
    // Slow is not stuck: only a time without progress ends it.
    for (let percent = 41; percent < 50; percent++) {
      await vi.advanceTimersByTimeAsync(60_000);
      t.upload(percent);
    }
    expect(t.talk.state.phase).toBe("transcribing");
    await vi.advanceTimersByTimeAsync(90_000);
    expect(t.talk.state).toMatchObject({ problem: "timeout", retry: true });
    expect(t.io.transcribe.mock.calls[0]![1].aborted).toBe(true);

    t.talk.retry();
    t.talk.retry();
    await settle();
    expect(t.io.record).toHaveBeenCalledTimes(1);
    expect(t.io.transcribe.mock.calls.map(([clip]) => clip)).toEqual([
      "clip",
      "clip",
    ]);
    t.texts[0]!.resolve("late");
    t.texts[1]!.resolve("hello");
    await settle();
    expect(t.io.ask).toHaveBeenCalledTimes(1);
    expect(t.talk.state).toMatchObject({ transcript: "hello", retry: false });
    t.talk.stop();
  });

  it("offers nothing to send again after silence", async () => {
    const t = setup();
    await t.until("transcribing");
    t.texts[0]!.resolve("");
    await settle();
    t.talk.retry();
    expect(t.talk.state).toMatchObject({ phase: "error", retry: false });
  });

  it("keeps a message until it is answered, and resumes it", async () => {
    const t = setup();
    await t.until("sending");
    t.answers[0]!.turn.held();
    expect(t.talk.state.phase).toBe("holding");
    await vi.advanceTimersByTimeAsync(WORKING_NOTE_MS);
    expect(t.spoken[0]!.text).toMatch(/still working/);
    t.talk.stop();
    const job = t.io.keep.mock.calls.at(-1)![0]!;
    expect(job.transcript).toBe("hello");

    const next = setup({ job });
    next.talk.resume();
    await settle();
    expect(next.io.record).not.toHaveBeenCalled();
    expect(next.io.ask.mock.calls[0]![0]).toBe(job);
    expect(next.talk.state.transcript).toBe("hello");
    next.answers[0]!.resolve("Hi.");
    await settle();
    expect(next.talk.state.phase).toBe("speaking");
    expect(next.io.keep).toHaveBeenLastCalledWith(null);
    next.talk.stop();
  });

  it.each([
    [false, "earlier\nhello"],
    [true, "hello"],
  ])(
    "adds new words to an earlier message only if it is unsent (%s)",
    async (sent, transcript) => {
      const t = setup({ job: { transcript: "earlier", sent } });
      await t.until("sending");
      expect(t.io.ask.mock.calls[0]![0].transcript).toBe(transcript);
      t.talk.stop();
    },
  );

  it("only says that a tap is needed when it opens on a request", async () => {
    const t = setup();
    t.io.request.mockReturnValue("tap");
    t.talk.startRequest();
    await settle();
    expect(t.talk.state.phase).toBe("paused");
    expect(t.spoken[0]!.text).toMatch(/on the screen/);
    expect(t.io.record).not.toHaveBeenCalled();
  });

  it("stops after one answer when the name started it", async () => {
    const t = setup({ once: true });
    await t.until("speaking");
    t.spoken[0]!.end("done");
    await settle();
    expect(t.talk.state.phase).toBe("idle");
    expect(t.io.record).toHaveBeenCalledTimes(1);
  });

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

describe("a question of Hermes", () => {
  const question = (id: string, labels = ["Yes", "No"]) =>
    spokenQuestion({
      ...{ id, body: "Is the meeting on Monday?", freeText: true },
      choices: labels.map((label, index) => ({ id: `${index}`, label })),
    })!;
  const asked = async (t: ReturnType<typeof setup>, id = "q1") => {
    t.io.request.mockReturnValue(question(id));
    t.talk.requested();
    await settle();
  };
  /** Let the question be read, then say `words`. */
  const reply = async (t: ReturnType<typeof setup>, words: string) => {
    t.spoken.at(-1)!.end("done");
    await settle();
    expect(t.live()).toBe(true);
    t.records.at(-1)!.resolve("clip");
    await settle();
    t.texts.at(-1)!.resolve(words);
    await settle();
  };

  it("is answered while a message waits; the message goes out later", async () => {
    const t = setup();
    await t.until("sending");
    t.answers[0]!.turn.held();
    await asked(t);
    expect(t.talk.state).toMatchObject({ phase: "question", step: "reading" });
    expect(t.live()).toBe(false);
    await reply(t, "Ja.");
    expect(t.io.answer.mock.calls).toEqual([["q1", { choices: ["0"] }]]);
    expect(t.spoken.at(-1)!.text).toBe("Answered: Yes.");
    // The card may still look open; it is not asked again.
    t.spoken.at(-1)!.end("done");
    await settle();
    expect(t.talk.state).toMatchObject({
      ...{ phase: "sending", transcript: "hello" },
    });
    expect(t.io.ask.mock.calls[1]![0]).toBe(t.io.ask.mock.calls[0]![0]);
    expect(t.io.answer).toHaveBeenCalledTimes(1);
    t.talk.stop();
  });

  it("never takes a recording that began before it was read out", async () => {
    const t = setup();
    await t.until("listening");
    await asked(t);
    t.records[0]!.resolve("early clip");
    await settle();
    expect(t.io.transcribe).not.toHaveBeenCalled();
    const second = setup();
    await second.until("transcribing");
    await asked(second);
    second.texts[0]!.resolve("yes");
    await settle();
    expect(second.io.answer).not.toHaveBeenCalled();
    expect(second.io.ask).not.toHaveBeenCalled();
    expect(second.io.record).toHaveBeenCalledTimes(1);
    t.talk.stop();
    second.talk.stop();
  });

  it.each([
    ["listening", "expired or was answered on another device", null],
    ["listening", "was joined by an approval", "tap"],
    ["transcribing", "expired or was answered on another device", null],
    ["reading", "expired or was answered on another device", null],
  ] as const)("submits nothing if while %s it %s", async (step, _why, now) => {
    const t = setup();
    await t.until("listening");
    await asked(t);
    if (step !== "reading") {
      t.spoken.at(-1)!.end("done");
      await settle();
    }
    if (step === "transcribing") {
      t.records.at(-1)!.resolve("clip");
      await settle();
    }
    expect(t.talk.state.step).toBe(step);
    t.io.request.mockReturnValue(now);
    // The answer comes before Talk has looked again.
    if (step === "transcribing") t.texts.at(-1)!.resolve("yes");
    await vi.advanceTimersByTimeAsync(600);
    expect(t.live()).toBe(false);
    expect(t.io.answer).not.toHaveBeenCalled();
    if (now === "tap") return expect(t.talk.state.phase).toBe("paused");
    expect(t.spoken.at(-1)!.text).toMatch(/no longer open/);
    t.spoken.at(-1)!.end("done");
    await settle();
    expect(t.talk.state.phase).toBe("listening");
    t.talk.stop();
  });

  it("starts over when another question replaces it", async () => {
    const t = setup();
    await t.until("listening");
    await asked(t);
    t.spoken.at(-1)!.end("done");
    await settle();
    t.io.request.mockReturnValue(question("q2", ["No", "Yes"]));
    await vi.advanceTimersByTimeAsync(600);
    expect(t.talk.state).toMatchObject({ phase: "question", step: "reading" });
    t.records.at(-1)!.resolve("old");
    await settle();
    expect(t.io.answer).not.toHaveBeenCalled();
    await reply(t, "yes");
    expect(t.io.answer.mock.calls).toEqual([["q2", { choices: ["1"] }]]);
    t.talk.stop();
  });

  it("asks twice at most, then leaves it to a tap for good", async () => {
    const t = setup();
    await t.until("waiting");
    await asked(t);
    await reply(t, "[Musik]");
    await reply(t, "And now, yes, the football results.");
    // Own words are read back; the television does not say yes to them.
    expect(t.spoken.at(-1)!.text).toMatch(/I understood/);
    await reply(t, "Goal!");
    expect(t.talk.state.phase).toBe("paused");
    expect(t.io.answer).not.toHaveBeenCalled();
    expect(t.io.record).toHaveBeenCalledTimes(4);
    t.talk.requested();
    await settle();
    expect(t.talk.state.phase).toBe("paused");
  });

  it.each(["reading", "listening", "transcribing"])(
    "leaving Talk while %s submits nothing",
    async (step) => {
      const t = setup();
      await t.until("listening");
      await asked(t);
      if (step !== "reading") t.spoken.at(-1)!.end("done");
      await settle();
      if (step === "transcribing") t.records.at(-1)!.resolve("clip");
      await settle();
      t.talk.stop();
      expect(t.live()).toBe(false);
      t.records.at(-1)!.resolve("clip");
      t.texts.at(-1)?.resolve("yes");
      await vi.advanceTimersByTimeAsync(600_000);
      expect(t.io.answer).not.toHaveBeenCalled();
      expect(t.talk.state.phase).toBe("idle");
    },
  );

  it("says so when the answer was lost or came too late, and does not repeat it", async () => {
    const lost = setup();
    await lost.until("listening");
    await asked(lost);
    lost.io.answer.mockRejectedValueOnce(new Error("connection"));
    await reply(lost, "yes");
    expect(lost.talk.state.problem).toBe("answerUnconfirmed");
    await vi.advanceTimersByTimeAsync(600_000);
    expect(lost.io.answer).toHaveBeenCalledTimes(1);

    const late = setup();
    await late.until("listening");
    await asked(late);
    late.io.answer.mockResolvedValueOnce(false);
    await reply(late, "yes");
    expect(late.spoken.at(-1)!.text).toMatch(/no longer open/);
    late.talk.stop();
  });

  it("does not listen if the question could not be heard", async () => {
    const t = setup();
    t.io.request.mockReturnValue(question("q1"));
    t.talk.startRequest();
    await settle();
    t.spoken[0]!.end("stopped");
    await settle();
    expect(t.talk.state.phase).toBe("paused");
    expect(t.io.record).not.toHaveBeenCalled();
  });
});

describe("while the app is not on the screen", () => {
  const question = spokenQuestion({
    ...{ id: "q1", body: "Is the meeting on Monday?", freeText: true },
    choices: [],
  })!;

  it.each(LIVE)("never opens the microphone (%s)", async (phase) => {
    const t = setup();
    await t.until(phase === "holding" ? "sending" : phase);
    if (phase === "holding") t.answers[0]!.turn.held();
    const recorded = t.io.record.mock.calls.length;
    t.setVisible(false);
    await settle();
    expect(t.live()).toBe(false);
    for (const step of [
      () => t.records[0]?.resolve("clip"),
      () => t.texts[0]?.resolve("hello"),
      () => t.answers[0]?.turn.accepted(),
      () => t.answers[0]?.resolve("Hi there."),
      () => t.spoken.at(-1)?.end("done"),
    ]) {
      step();
      await vi.advanceTimersByTimeAsync(60 * 60_000);
    }
    expect(t.io.record).toHaveBeenCalledTimes(recorded);
    expect(t.live()).toBe(false);
    expect(t.io.ask.mock.calls.length).toBe(phase === "listening" ? 0 : 1);
    expect(t.talk.state.phase).toBe(
      phase === "listening" || phase === "speaking" ? "resting" : "ready",
    );
    // Coming back alone does not open it either.
    t.setVisible(true);
    await settle();
    expect(t.io.record).toHaveBeenCalledTimes(recorded);
    t.talk.stop();
  });

  it("neither asks a question nor listens to an answer", async () => {
    const t = setup();
    await t.until("waiting");
    t.setVisible(false);
    t.io.request.mockReturnValue(question);
    t.talk.requested();
    await settle();
    expect(t.talk.state.phase).toBe("resting");
    expect(t.spoken).toEqual([]);

    const during = setup();
    during.io.request.mockReturnValue(question);
    during.talk.startRequest();
    await settle();
    during.spoken[0]!.end("done");
    await settle();
    expect(during.live()).toBe(true);
    during.setVisible(false);
    expect(during.live()).toBe(false);
    during.records[0]!.resolve("yes");
    await vi.advanceTimersByTimeAsync(600_000);
    expect(during.io.answer).not.toHaveBeenCalled();
    expect(during.talk.state.phase).toBe("resting");
  });

  it("does not count the time towards its limits", async () => {
    const t = setup();
    await t.until("waiting");
    t.setVisible(false);
    t.talk.setOnline(false);
    await vi.advanceTimersByTimeAsync(3 * 60 * 60_000);
    t.talk.setOnline(true);
    t.setVisible(true);
    expect(t.talk.state.phase).toBe("waiting");
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    expect(t.talk.state.problem).toBe("timeout");
  });

  it("does not take a pause during a call for a reading that hangs", async () => {
    const t = setup();
    let paused = true;
    Object.assign(t.speech, { isPaused: () => paused });
    await t.until("speaking");
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(t.talk.state.phase).toBe("speaking");
    paused = false;
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect(t.talk.state.problem).toBe("timeout");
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
