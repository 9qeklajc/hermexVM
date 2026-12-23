import { speakableText, type SpeechOutput } from "./speech";

export type TalkPhase =
  | "idle"
  | "listening"
  | "transcribing"
  | "sending"
  | "waiting"
  | "speaking"
  | "paused"
  | "error";

/** Why Talk stopped by itself; the panel has a text for each. */
export type TalkProblem =
  | "noVoice"
  | "noTranscription"
  | "microphone"
  | "silence"
  | "transcription"
  | "busy"
  | "unknownState"
  | "offline"
  | "unconfirmed"
  | "failed"
  | "timeout"
  | "speech"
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
};

export type TalkEvent =
  | { type: "start" }
  | { type: "stop" }
  /** Hermes asks for something that only a tap may answer. */
  | { type: "pause" }
  | { type: "fail"; turn: number; problem: TalkProblem }
  | { type: "opened"; turn: number }
  | { type: "speechEnded"; turn: number }
  | { type: "transcribed"; turn: number; text: string }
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
      : { ...idleTalk, phase: "listening", turn: state.turn + 1 };
  if (event.type === "stop")
    return phase === "idle" ? state : { ...state, phase: "idle", open: false };
  if (!isLive(phase)) return state;
  if (event.type === "pause") return { ...state, phase: "paused", open: false };
  if (event.turn !== state.turn) return state;

  const fail = (problem: TalkProblem): TalkState => ({
    ...state,
    phase: "error",
    open: false,
    problem,
  });
  switch (event.type) {
    case "fail":
      return fail(event.problem);
    case "opened":
      return phase === "listening" && !state.open
        ? { ...state, open: true }
        : state;
    case "speechEnded":
      return phase === "listening"
        ? { ...state, phase: "transcribing", open: false }
        : state;
    case "transcribed":
      if (phase !== "transcribing") return state;
      return event.text
        ? { ...state, phase: "sending", transcript: event.text, answer: "" }
        : fail("silence");
    case "accepted":
      return phase === "sending" ? { ...state, phase: "waiting" } : state;
    case "answered":
      if (phase !== "sending" && phase !== "waiting") return state;
      return event.text.trim()
        ? { ...state, phase: "speaking", answer: event.text }
        : fail("failed");
    case "spoken":
    case "interrupted":
      return phase === "speaking"
        ? { ...state, phase: "listening", turn: state.turn + 1 }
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
    tap: "Dafür brauche ich deine Eingabe auf dem Bildschirm.",
  },
  en: {
    working: "I'm working on it.",
    tap: "I need you to answer this on the screen.",
  },
};

export const WORKING_NOTE_MS = 10_000;
/** A shorter connection loss does not end Talk. */
export const OFFLINE_GRACE_MS = 20_000;
const LIMIT_MS: Partial<Record<TalkPhase, number>> = {
  listening: 120_000, // includes the permission question
  transcribing: 90_000,
  sending: 60_000,
  waiting: 20 * 60_000,
};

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

export type TalkTurn = {
  /** Aborts when the turn ends for any reason. */
  signal: AbortSignal;
  /** Hermes has the message. */
  accepted: () => void;
};

/** Send one message once and give the final answer to it, or a TalkError. */
export type TalkAsk = (text: string, turn: TalkTurn) => Promise<string>;

export type TalkIO<Clip> = {
  /** Resolves at the end of speech with the microphone released. */
  record: (signal: AbortSignal, opened: () => void) => Promise<Clip>;
  transcribe: (clip: Clip, signal: AbortSignal) => Promise<string>;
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
  private note: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly io: TalkIO<Clip>,
    private readonly changed: (state: TalkState) => void,
  ) {}

  start = () => this.dispatch({ type: "start" });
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

  private dispatch(event: TalkEvent, clip?: Clip) {
    const before = this.state;
    const next = reduceTalk(before, event);
    if (next === before) return;
    this.state = next;
    if (next.phase === before.phase && next.turn === before.turn)
      return this.changed(next);
    clearTimeout(this.limit);
    clearTimeout(this.working);
    if (!isLive(next.phase) || next.turn !== before.turn) {
      this.turn.abort();
      this.turn = new AbortController();
    }
    this.changed(next);
    this.enter(next, clip);
  }

  private enter(state: TalkState, clip?: Clip) {
    const { phase, turn } = state;
    const { speech } = this.io;
    const { signal } = this.turn;
    const lang = talkLanguage(state.transcript, this.io.language);
    const limit =
      phase === "speaking"
        ? 60_000 + state.answer.length * 150
        : LIMIT_MS[phase];
    if (limit)
      this.limit = setTimeout(
        () => this.dispatch({ type: "fail", turn, problem: "timeout" }),
        limit,
      );
    const run = (problem: TalkProblem, work: () => Promise<void>) =>
      void work().catch((cause: unknown) => {
        if (signal.aborted) return;
        if (!(cause instanceof TalkError))
          this.dispatch({ type: "fail", turn, problem });
        else if (cause.problem === "needsTap") this.dispatch({ type: "pause" });
        else this.dispatch({ type: "fail", turn, problem: cause.problem });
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
          this.dispatch({ type: "speechEnded", turn }, recorded);
        });
      case "transcribing":
        return run("transcription", async () => {
          const text = await this.io.transcribe(clip as Clip, signal);
          this.dispatch({ type: "transcribed", turn, text: heardText(text) });
        });
      case "sending":
        // The only place that sends: a turn enters this phase at most once.
        return run("unconfirmed", async () => {
          const text = await this.io.ask(SPOKEN_MARK + state.transcript, {
            signal,
            accepted: () => this.dispatch({ type: "accepted", turn }),
          });
          await this.note;
          this.dispatch({ type: "answered", turn, text });
        });
      case "waiting":
        this.working = setTimeout(() => {
          this.note = speech.speak(SPOKEN[lang].working, { lang }).catch(noop);
        }, WORKING_NOTE_MS);
        return;
      case "speaking":
        return run("speech", async () => {
          // Without `lang`: the answer may be in another language.
          const text = speakableText(state.answer);
          const result = text ? await speech.speak(text) : "done";
          // "stopped" here is a call or another app that took the speaker.
          if (result !== "done") throw new TalkError("speech");
          this.dispatch({ type: "spoken", turn });
        });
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
