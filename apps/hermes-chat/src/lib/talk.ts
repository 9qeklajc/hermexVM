import type { HermesChannelAnswer } from "@contexcgi/protocol";
import { speakableText, type SpeechOutput } from "./speech";
import {
  askAloud,
  sayings,
  type OpenRequest,
  type SpokenOutcome,
  type SpokenQuestion,
} from "./spoken-answer";

export type TalkPhase =
  | "idle"
  | "listening"
  | "transcribing"
  | "sending"
  /** Recognised, but not sent before Hermes has finished its running task. */
  | "holding"
  | "waiting"
  | "speaking"
  /** Hermes asks something that may be answered by voice. */
  | "question"
  | "paused"
  | "error";

/** What happens to the question right now. */
export type QuestionStep = "reading" | "listening" | "transcribing" | "sending";

/** Why Talk stopped by itself; the panel has a text for each. */
export type TalkProblem =
  | "noVoice"
  | "noTranscription"
  | "microphone"
  | "silence"
  | "transcription"
  | "outbox"
  | "ambiguous"
  | "noQuestion"
  | "unknownState"
  | "offline"
  | "unconfirmed"
  | "failed"
  | "timeout"
  | "speech"
  | "answerUnconfirmed"
  | "taskStopped";

export type TalkState = {
  phase: TalkPhase;
  /** Grows by one each time Talk starts to listen. */
  turn: number;
  /** The microphone records; it opens a moment after the turn starts. */
  open: boolean;
  transcript: string;
  answer: string;
  problem: TalkProblem | null;
  /** How much of the recording is uploaded; null while that is unknown. */
  percent: number | null;
  /** Recognising takes longer than usual. */
  slow: boolean;
  /** The recording is kept, so it can be sent to be recognised again. */
  retry: boolean;
  question: SpokenQuestion | null;
  step: QuestionStep;
};

export type TalkEvent =
  /** Listen, or go on at a later phase of an earlier turn. */
  | { type: "start"; phase?: "sending" | "paused"; transcript?: string }
  /** Recognise the kept recording again. */
  | { type: "retry" }
  | { type: "stop" }
  /** Hermes asks for something that only a tap may answer. */
  | { type: "pause" }
  /** Hermes asks something that may be answered by voice. */
  | { type: "question"; question: SpokenQuestion }
  | { type: "step"; turn: number; step: QuestionStep; heard?: string }
  /** The question is over; go on with an earlier message, or listen. */
  | { type: "questionDone"; turn: number; transcript?: string }
  | { type: "fail"; turn: number; problem: TalkProblem }
  | { type: "opened"; turn: number }
  | { type: "speechEnded"; turn: number }
  | { type: "uploaded"; turn: number; percent: number }
  | { type: "slow"; turn: number }
  | { type: "transcribed"; turn: number; text: string }
  | { type: "held"; turn: number }
  | { type: "accepted"; turn: number }
  | { type: "answered"; turn: number; text: string }
  | { type: "spoken"; turn: number }
  | { type: "interrupted"; turn: number };

export const idleTalk: TalkState = {
  phase: "idle",
  turn: 0,
  open: false,
  transcript: "",
  answer: "",
  problem: null,
  percent: null,
  slow: false,
  retry: false,
  question: null,
  step: "reading",
};

export const isLive = (phase: TalkPhase) =>
  phase !== "idle" && phase !== "paused" && phase !== "error";

/**
 * The whole conversation loop. An event that does not fit the current turn and
 * phase returns the same object, so late and repeated results have no effect.
 */
export function reduceTalk(state: TalkState, event: TalkEvent): TalkState {
  const { phase } = state;
  if (event.type === "start")
    return isLive(phase)
      ? state
      : {
          ...idleTalk,
          phase: event.phase ?? "listening",
          transcript: event.transcript ?? "",
          turn: state.turn + 1,
        };
  if (event.type === "retry")
    return phase === "error" && state.retry
      ? { ...idleTalk, phase: "transcribing", turn: state.turn + 1 }
      : state;
  if (event.type === "stop")
    return phase === "idle" ? state : { ...state, phase: "idle", open: false };
  // Always a new turn, so that nothing recorded before can be the answer.
  if (event.type === "question")
    return {
      ...idleTalk,
      ...{ phase: "question", question: event.question, turn: state.turn + 1 },
    };
  if (!isLive(phase)) return state;
  if (event.type === "pause") return { ...state, phase: "paused", open: false };
  if (event.turn !== state.turn) return state;

  const fail = (problem: TalkProblem): TalkState => ({
    ...state,
    phase: "error",
    open: false,
    problem,
    retry: phase === "transcribing" && !/^(silence|noQuestion)$/.test(problem),
  });
  switch (event.type) {
    case "fail":
      return fail(event.problem);
    case "step":
      return phase === "question"
        ? {
            ...state,
            ...{ step: event.step, open: false },
            transcript: event.heard ?? state.transcript,
          }
        : state;
    case "questionDone":
      return phase === "question"
        ? {
            ...idleTalk,
            phase: event.transcript === undefined ? "listening" : "sending",
            transcript: event.transcript ?? "",
            turn: state.turn + 1,
          }
        : state;
    case "opened":
      return (phase === "listening" ||
        (phase === "question" && state.step === "listening")) &&
        !state.open
        ? { ...state, open: true }
        : state;
    case "speechEnded":
      return phase === "listening"
        ? { ...state, phase: "transcribing", open: false }
        : state;
    case "uploaded":
      return phase === "transcribing" && state.percent !== event.percent
        ? { ...state, percent: event.percent }
        : state;
    case "slow":
      return phase === "transcribing" ? { ...state, slow: true } : state;
    case "transcribed":
      if (phase !== "transcribing") return state;
      return event.text
        ? { ...state, phase: "sending", transcript: event.text, answer: "" }
        : fail("silence");
    case "held":
      return phase === "sending" ? { ...state, phase: "holding" } : state;
    case "accepted":
      return phase === "sending" || phase === "holding"
        ? { ...state, phase: "waiting" }
        : state;
    case "answered":
      if (phase !== "sending" && phase !== "holding" && phase !== "waiting")
        return state;
      return event.text.trim()
        ? { ...state, phase: "speaking", answer: event.text }
        : fail("failed");
    case "spoken":
    case "interrupted":
      return phase === "speaking"
        ? {
            ...state,
            ...{ phase: "listening", turn: state.turn + 1 },
            ...{ percent: null, slow: false },
          }
        : state;
  }
}

export class TalkError extends Error {
  constructor(readonly problem: TalkProblem | "needsTap") {
    super(problem);
  }
}

/**
 * Starts every spoken message. It shows on all devices and to the agent that
 * the text was spoken. It also keeps the text from being a command or one of
 * the bare words ("yes", "ok") that Hermes accepts as approval in a channel.
 */
export const SPOKEN_MARK = "🎙️ ";

/** Whisper describes sounds in brackets; without other words nobody spoke. */
export function heardText(transcript: string): string {
  const words = transcript.replace(/\[[^\]]*\]|\([^)]*\)|\*[^*]*\*|[♪♫]/g, " ");
  return /[\p{L}\p{N}]/u.test(words) ? transcript.trim() : "";
}

export type TalkLanguage = "de" | "en";

/** The language of one utterance; `fallback` if its words do not tell. */
export function talkLanguage(
  text: string,
  fallback: TalkLanguage,
): TalkLanguage {
  const words = text.toLowerCase().match(/\p{L}+/gu) ?? [];
  const count = (list: string) =>
    words.filter((word) => list.split(" ").includes(word)).length;
  const de =
    count(
      "der die das den dem ein eine einen und oder ist sind ich du wir mir mich dir nicht was wie wo wer warum kannst bitte danke mit für auf von zu im noch mal ja nein",
    ) + words.filter((word) => /[äöüß]/.test(word)).length;
  const en = count(
    "the a an and or is are i you we me my not what how where who why can could please thanks with for on of to in it yes no",
  );
  return de === en ? fallback : de > en ? "de" : "en";
}

const SPOKEN = {
  de: {
    working: "Ich arbeite daran.",
    held: "Hermes arbeitet noch. Ich sende es, sobald er fertig ist.",
    tap: "Dafür brauche ich deine Eingabe auf dem Bildschirm.",
  },
  en: {
    working: "I'm working on it.",
    held: "Hermes is still working. I'll send it when that is done.",
    tap: "I need you to answer this on the screen.",
  },
};

export const WORKING_NOTE_MS = 10_000;
/** Recognising a short recording normally takes a few seconds. */
export const SLOW_MS = 15_000;
/** A shorter connection loss does not end Talk. */
export const OFFLINE_GRACE_MS = 20_000;
const LIMIT_MS: Partial<Record<TalkPhase, number>> = {
  listening: 120_000, // includes the permission question
  transcribing: 90_000, // without any progress
  sending: 60_000,
  question: 90_000, // for each step
  holding: 20 * 60_000,
  waiting: 20 * 60_000,
};

/** How often Talk looks whether the question it reads is still open. */
const QUESTION_POLL_MS = 500;
/** An answer is short; a television does not stop. */
export const ANSWER_MS = 20_000;

/** Rejects as soon as `signal` aborts. */
export function talkDelay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new Error("Stopped"));
    const abort = () => {
      clearTimeout(timer);
      reject(new Error("Stopped"));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, ms);
    signal.addEventListener("abort", abort, { once: true });
  });
}

/** The result of `work`, or a rejection as soon as `signal` aborts. */
function unlessAborted<T>(signal: AbortSignal, work: Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(new Error("Stopped"));
    if (signal.aborted) return abort();
    signal.addEventListener("abort", abort, { once: true });
    work
      .then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", abort));
  });
}

/**
 * A spoken message until its answer is there. It outlives the panel, so that
 * Talk can be closed and opened again without losing or repeating it.
 */
export type TalkJob = {
  transcript: string;
  /** Set for good just before the message leaves; it is never sent again. */
  sent: boolean;
  /** What `TalkAsk` needs to find the answer later. */
  delivery?: unknown;
};

export type TalkTurn = {
  /** Aborts when the turn ends for any reason. */
  signal: AbortSignal;
  /** Hermes still works on something else, so nothing has been sent yet. */
  held: () => void;
  /** Hermes has the message. */
  accepted: () => void;
};

/**
 * Send the message unless it is sent already, and give the final answer to it,
 * or a TalkError.
 */
export type TalkAsk = (job: TalkJob, turn: TalkTurn) => Promise<string>;

/** Failures after which the same message can still be sent or answered. */
const RESUMABLE: readonly TalkProblem[] = [
  "timeout",
  "offline",
  "outbox",
  "unknownState",
  "answerUnconfirmed",
];

export type TalkIO<Clip> = {
  /** Resolves at the end of speech with the microphone released. */
  record: (
    signal: AbortSignal,
    opened: () => void,
    maxDurationMs?: number,
  ) => Promise<Clip>;
  transcribe: (
    clip: Clip,
    signal: AbortSignal,
    uploaded: (percent: number) => void,
    language?: TalkLanguage,
  ) => Promise<string>;
  /** What Hermes waits for at this moment. */
  request?: () => OpenRequest;
  /** Answer exactly this request, as a tap does; false if it came too late. */
  answer?: (id: string, answer: HermesChannelAnswer) => Promise<boolean>;
  /** Keep the message for when Talk opens again; null when it is done. */
  keep?: (job: TalkJob | null) => void;
  /** Stop after the answer instead of listening again. */
  once?: boolean;
  ask: TalkAsk;
  speech: SpeechOutput;
  language: TalkLanguage;
};

/** Runs the effect that belongs to each phase when `reduceTalk` enters it. */
export class TalkSession<Clip> {
  state = idleTalk;
  private turn = new AbortController();
  private limit?: ReturnType<typeof setTimeout>;
  private working?: ReturnType<typeof setTimeout>;
  private offline?: ReturnType<typeof setTimeout>;
  private slow?: ReturnType<typeof setTimeout>;
  private note: Promise<unknown> = Promise.resolve();
  private clip?: Clip;
  private resuming = false;
  /** Questions that were answered here, or that need a tap after all. */
  private readonly settled = new Map<string, "answered" | "tap">();

  constructor(
    private readonly io: TalkIO<Clip>,
    private readonly changed: (state: TalkState) => void,
    private job: TalkJob | null = null,
  ) {}

  /** Listen. An unsent earlier message goes out together with the new one. */
  start = () => this.dispatch({ type: "start" });
  /** Go on with the earlier message. */
  resume = () => {
    if (!this.job || isLive(this.state.phase)) return;
    this.resuming = true;
    const { transcript } = this.job;
    this.dispatch({ type: "start", phase: "sending", transcript });
    this.resuming = false;
  };
  /** Ask what Hermes waits for, or only say that a tap is needed. */
  startRequest = () => {
    const open = this.open();
    if (open && open !== "tap")
      this.dispatch({ type: "question", question: open });
    else this.dispatch({ type: "start", phase: "paused" });
  };
  /** Hermes waits for something: ask it aloud, or hand it over to a tap. */
  requested = () => {
    // A question that runs notices by itself that something has changed.
    if (!isLive(this.state.phase) || this.state.phase === "question") return;
    if (this.open()) this.askNext();
  };
  /** What still has to be asked; an answer of this session may not show yet. */
  private open(): OpenRequest {
    const open = this.io.request?.() ?? null;
    if (!open || open === "tap") return open;
    const settled = this.settled.get(open.id);
    return settled === "answered" ? null : (settled ?? open);
  }
  /** Recognise the last recording again; nothing of it was sent. */
  retry = () => this.dispatch({ type: "retry" });
  stop = () => this.dispatch({ type: "stop" });
  pause = () => this.dispatch({ type: "pause" });
  interrupt = () =>
    this.dispatch({ type: "interrupted", turn: this.state.turn });
  fail = (problem: TalkProblem) =>
    this.dispatch({ type: "fail", turn: this.state.turn, problem });

  setOnline(online: boolean) {
    clearTimeout(this.offline);
    if (!online)
      this.offline = setTimeout(() => this.fail("offline"), OFFLINE_GRACE_MS);
  }

  private setJob(job: TalkJob | null) {
    this.job = job;
    this.io.keep?.(job);
  }

  private limitPhase(ms: number) {
    const { turn } = this.state;
    clearTimeout(this.limit);
    this.limit = setTimeout(
      () => this.dispatch({ type: "fail", turn, problem: "timeout" }),
      ms,
    );
  }

  private dispatch(event: TalkEvent) {
    const before = this.state;
    const next = reduceTalk(before, event);
    if (next === before) return;
    this.state = next;
    if (next.phase === before.phase && next.turn === before.turn)
      return this.changed(next);
    clearTimeout(this.limit);
    clearTimeout(this.working);
    clearTimeout(this.slow);
    if (next.phase === "speaking") this.setJob(null);
    else if (next.problem && !RESUMABLE.includes(next.problem) && this.job)
      this.dropAfter(before.phase);
    if (!isLive(next.phase) || next.turn !== before.turn) {
      this.turn.abort();
      this.turn = new AbortController();
    }
    this.changed(next);
    this.enter(next);
  }

  /** A failure while recording or asking does not concern an earlier message. */
  private dropAfter(phase: TalkPhase) {
    if (!["listening", "transcribing", "question"].includes(phase))
      this.setJob(null);
  }

  /** Read one question aloud and pass on the answer, if it is still open. */
  private async ask(
    question: SpokenQuestion,
    turn: number,
    signal: AbortSignal,
  ) {
    const { speech, record, transcribe, answer } = this.io;
    const { language: lang, id } = question;
    const texts = sayings(lang);
    const over = new AbortController();
    const isOpen = () => {
      const open = this.io.request?.();
      return Boolean(open && open !== "tap" && open.id === id);
    };
    const end = () => {
      over.abort();
      void speech.stop().catch(noop);
    };
    let submitted = false;
    const watch = setInterval(() => {
      if (!submitted && !isOpen()) end();
    }, QUESTION_POLL_MS);
    signal.addEventListener("abort", end, { once: true });
    const step = (step: QuestionStep, limit: number, heard?: string) => {
      over.signal.throwIfAborted();
      this.dispatch({ type: "step", turn, step, heard });
      this.limitPhase(limit);
    };
    const say = async (text: string) => {
      step("reading", 60_000 + text.length * 150);
      const result = await speech.speak(text, { lang });
      over.signal.throwIfAborted();
      return result === "done";
    };

    let outcome: SpokenOutcome;
    try {
      outcome = await askAloud(question, {
        say,
        listen: async () => {
          step("listening", LIMIT_MS.question!);
          let clip: Clip;
          try {
            clip = await unlessAborted(
              over.signal,
              record(
                over.signal,
                () => this.dispatch({ type: "opened", turn }),
                ANSWER_MS,
              ),
            );
          } catch (cause) {
            if (cause instanceof TalkError && cause.problem === "silence")
              return "";
            throw cause;
          }
          step("transcribing", LIMIT_MS.question!);
          // Without a text it is asked again, and then left to a tap.
          const text = await unlessAborted(
            over.signal,
            transcribe(clip, over.signal, noop, lang).catch(() => ""),
          );
          const heard = heardText(text);
          step("transcribing", LIMIT_MS.question!, heard);
          return heard;
        },
        submit: async (value) => {
          step("sending", LIMIT_MS.sending!);
          if (!answer || !isOpen()) return false;
          submitted = true;
          try {
            return await answer(id, value);
          } catch {
            throw new TalkError("answerUnconfirmed");
          }
        },
      });
    } catch (cause) {
      if (signal.aborted) return;
      if (!over.signal.aborted) throw cause;
      outcome = { kind: "gone" };
    } finally {
      clearInterval(watch);
      signal.removeEventListener("abort", end);
    }
    if (signal.aborted) return;
    this.settled.set(id, submitted ? "answered" : "tap");
    if (outcome.kind === "tap") return this.dispatch({ type: "pause" });

    if (this.open()) return this.askNext();
    this.dispatch({ type: "step", turn, step: "reading" });
    this.limitPhase(60_000);
    const text =
      outcome.kind === "answered" ? texts.done(outcome.label) : texts.gone;
    await speech.speak(text, { lang });
    if (signal.aborted) return;
    if (this.open()) return this.askNext();
    if (!this.job)
      return this.dispatch(
        this.io.once ? { type: "stop" } : { type: "questionDone", turn },
      );
    this.resuming = true;
    const { transcript } = this.job;
    this.dispatch({ type: "questionDone", turn, transcript });
    this.resuming = false;
  }

  /** Hermes waits for something else already. */
  private askNext() {
    const open = this.open();
    if (open && open !== "tap")
      this.dispatch({ type: "question", question: open });
    else this.dispatch({ type: "pause" });
  }

  private enter(state: TalkState) {
    const { phase, turn } = state;
    const { speech } = this.io;
    const { signal } = this.turn;
    const lang = talkLanguage(state.transcript, this.io.language);
    const limit =
      phase === "speaking"
        ? 60_000 + state.answer.length * 150
        : LIMIT_MS[phase];
    if (limit) this.limitPhase(limit);
    const run = (problem: TalkProblem, work: () => Promise<void>) =>
      void work().catch((cause: unknown) => {
        if (signal.aborted) return;
        if (!(cause instanceof TalkError))
          this.dispatch({ type: "fail", turn, problem });
        else if (cause.problem === "needsTap") {
          this.requested();
          // The request may be gone already, or known from its text only.
          if (this.state.turn === turn) this.dispatch({ type: "pause" });
        } else this.dispatch({ type: "fail", turn, problem: cause.problem });
      });

    switch (phase) {
      case "listening":
        return run("microphone", async () => {
          // The microphone opens only after the phone is silent.
          await speech.stop();
          if (!(await speech.isAvailable())) throw new TalkError("noVoice");
          if (signal.aborted) return;
          const recorded = await this.io.record(signal, () =>
            this.dispatch({ type: "opened", turn }),
          );
          if (signal.aborted) return;
          this.clip = recorded;
          this.dispatch({ type: "speechEnded", turn });
        });
      case "transcribing":
        this.slow = setTimeout(
          () => this.dispatch({ type: "slow", turn }),
          SLOW_MS,
        );
        return run("transcription", async () => {
          const text = await this.io.transcribe(
            this.clip as Clip,
            signal,
            (percent) => {
              if (signal.aborted || this.state.phase !== "transcribing") return;
              if (this.state.percent !== percent)
                this.limitPhase(LIMIT_MS.transcribing!);
              this.dispatch({ type: "uploaded", turn, percent });
            },
          );
          if (signal.aborted) return;
          this.clip = undefined;
          this.dispatch({ type: "transcribed", turn, text: heardText(text) });
        });
      case "sending":
        // The only place that sends, and `ask` sends a job at most once.
        return run("unconfirmed", async () => {
          let { job } = this;
          if (!job || !this.resuming) {
            const { transcript } = state;
            const earlier = job && !job.sent ? `${job.transcript}\n` : "";
            job = { transcript: earlier + transcript, sent: false };
            this.setJob(job);
          }
          const text = await this.io.ask(job, {
            signal,
            held: () => this.dispatch({ type: "held", turn }),
            accepted: () => this.dispatch({ type: "accepted", turn }),
          });
          await this.note;
          this.dispatch({ type: "answered", turn, text });
        });
      case "holding":
      case "waiting":
        this.working = setTimeout(() => {
          const note = phase === "holding" ? "held" : "working";
          this.note = speech.speak(SPOKEN[lang][note], { lang }).catch(noop);
        }, WORKING_NOTE_MS);
        return;
      case "speaking":
        return run("speech", async () => {
          // Without `lang`: the answer may be in another language.
          const text = speakableText(state.answer);
          const result = text ? await speech.speak(text) : "done";
          // "stopped" here is a call or another app that took the speaker.
          if (result !== "done") throw new TalkError("speech");
          this.dispatch(
            this.io.once ? { type: "stop" } : { type: "spoken", turn },
          );
        });
      case "question":
        return run("speech", () => this.ask(state.question!, turn, signal));
      case "paused":
        void speech
          .stop()
          .then(() =>
            signal.aborted
              ? undefined
              : speech.speak(SPOKEN[lang].tap, { lang }),
          )
          .catch(noop);
        return;
      case "idle":
        clearTimeout(this.offline);
        void speech.stop().catch(noop);
        return;
      case "error":
        void speech.stop().catch(noop);
        return;
    }
  }
}

const noop = () => {};
