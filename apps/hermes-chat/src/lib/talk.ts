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
export type TalkState = {
  phase: TalkPhase;
  turn: number;
  transcript: string;
  answer: string;
  detail: string;
};
export interface TalkIO<Clip> {
  record(signal: AbortSignal): Promise<Clip>;
  transcribe(clip: Clip, signal: AbortSignal): Promise<string>;
  send(
    text: string,
    waiting: () => void,
    pause: () => void,
  ): Promise<string | undefined>;
  speech: SpeechOutput;
  lang: string;
}
export const idleTalk: TalkState = {
  phase: "idle",
  turn: 0,
  transcript: "",
  answer: "",
  detail: "",
};
export class TalkSession<C> {
  state = { ...idleTalk };
  private controller?: AbortController;
  private timer?: ReturnType<typeof setTimeout>;
  private progress?: ReturnType<typeof setTimeout>;
  constructor(
    private io: TalkIO<C>,
    private changed: (s: TalkState) => void,
  ) {}
  private set(phase: TalkPhase, extra: Partial<TalkState> = {}) {
    this.state = { ...this.state, ...extra, phase };
    this.changed(this.state);
  }
  private clear() {
    clearTimeout(this.timer);
    clearTimeout(this.progress);
    this.controller?.abort();
    this.controller = undefined;
  }
  stop(phase: "idle" | "paused" | "error" = "idle", detail = "") {
    this.clear();
    void this.io.speech.stop().catch(() => {});
    this.set(phase, { detail });
  }
  async interrupt() {
    if (this.state.phase !== "speaking") return;
    const current = this.controller;
    this.clear();
    const interruption = new AbortController();
    this.controller = interruption;
    this.set("waiting");
    try {
      await this.io.speech.stop();
      if (this.controller === interruption && current?.signal.aborted) {
        this.clear();
        void this.start();
      }
    } catch {
      this.stop("error", "Playback failed");
    }
  }
  async start() {
    if (this.controller) return;
    const c = new AbortController();
    this.controller = c;
    const active = () => this.controller === c && !c.signal.aborted;
    const de = this.io.lang.startsWith("de");
    const timeout = (ms: number) => {
      clearTimeout(this.timer);
      this.timer = setTimeout(() => {
        if (active())
          this.stop("error", de ? "Zeitüberschreitung" : "Timed out");
      }, ms);
    };
    try {
      while (active()) {
        this.set("listening", { turn: this.state.turn + 1, detail: "" });
        timeout(75000);
        if (!(await this.io.speech.isAvailable()))
          throw Error(de ? "Keine Stimme verfügbar" : "No voice available");
        if (!active()) return;
        const clip = await this.io.record(c.signal);
        if (!active()) return;
        this.set("transcribing");
        timeout(90000);
        const text = (await this.io.transcribe(clip, c.signal)).trim();
        if (!active()) return;
        if (!text)
          throw Error(de ? "Keine Sprache erkannt" : "No speech detected");
        this.set("sending", { transcript: text });
        if (text.startsWith("/")) {
          this.stop(
            "paused",
            de ? "Befehle bitte tippen" : "Type commands instead",
          );
          return;
        }
        const turn = this.state.turn;
        const owns = () => active() && this.state.turn === turn;
        const working = de ? "Ich arbeite daran." : "I'm working on it.";
        let pending: Promise<unknown> | undefined;
        timeout(180000);
        const answer = await this.io.send(
          text,
          () => {
            if (!owns() || this.state.phase !== "sending") return;
            this.set("waiting");
            this.progress = setTimeout(() => {
              if (owns())
                pending = this.io.speech
                  .speak(working, { lang: this.io.lang })
                  .catch(() => {});
            }, 12000);
          },
          () => {
            if (owns())
              this.stop(
                "paused",
                de ? "Bitte auf dem Bildschirm antworten" : "Answer on screen",
              );
          },
        );
        clearTimeout(this.progress);
        if (!owns()) return;
        if (pending) await pending;
        if (!owns()) return;
        if (!answer?.trim())
          throw Error(de ? "Keine bestätigte Antwort" : "No confirmed answer");
        this.set("speaking", { answer });
        timeout(300000);
        const spoken = speakableText(answer);
        if (
          !spoken ||
          (await this.io.speech.speak(spoken, { lang: this.io.lang })) !==
            "done"
        ) {
          if (owns())
            throw Error(de ? "Wiedergabe beendet" : "Playback stopped");
          return;
        }
      }
    } catch (e) {
      if (active())
        this.stop("error", e instanceof Error ? e.message : String(e));
    }
  }
}
