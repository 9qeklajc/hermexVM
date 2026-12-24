import {
  Capacitor,
  registerPlugin,
  type PluginListenerHandle,
} from "@capacitor/core";
import { microphoneClaimed } from "./microphone";
import { TalkError } from "./talk";
import { EndOfSpeech } from "./talk-record";
import type { VoiceRecorderResult } from "./voice";

/** The detector is trained for this name only, so it cannot be changed. */
export const WAKE_NAME = "Matilde";
/** Without a question for this long after the name, nothing is sent. */
export const NO_QUESTION_MS = 8_000;
const MAX_QUESTION_MS = 60_000;
/** Talk must take the question over at once. */
const TAKE_OVER_MS = 5_000;
/** A call or another app may have the microphone. */
const RETRY_MS = 2_000;
const LEVEL_MS = 40;

export type WakeNative = {
  /** Rejects with the code "permission" or a passing reason. */
  start(options: { ask: boolean }): Promise<void>;
  /** Resolves when the microphone is free. */
  stop(): Promise<void>;
  /** Ends the question. */
  take(): Promise<{
    contentBase64: string;
    mimeType: string;
    durationMs: number;
  }>;
  /** With the loudness of the background before the name. */
  addListener(
    event: "heard",
    listener: (event: { floor: number }) => void,
  ): Promise<PluginListenerHandle>;
  addListener(
    event: "ended",
    listener: () => void,
  ): Promise<PluginListenerHandle>;
  /** The loudness of the question, one value per 40 ms. */
  addListener(
    event: "level",
    listener: (event: { levels: number[] }) => void,
  ): Promise<PluginListenerHandle>;
};

export const wakeNative = registerPlugin<WakeNative>("WakeWord");
/** Missing in the browser, and in an app built without the detector. */
export const hasWakeWord = () => Capacitor.isPluginAvailable("WakeWord");

export type WakeSettings = {
  enabled: boolean;
  /** Else the phone goes dark after a while, which ends the listening. */
  screenOn: boolean;
};
const KEY = "wake-settings";
export function wakeSettings(): WakeSettings {
  let saved: Partial<WakeSettings> | null = null;
  try {
    saved = JSON.parse(localStorage.getItem(KEY) ?? "null");
  } catch {
    // Unreadable settings count as none.
  }
  return {
    enabled: saved?.enabled === true,
    screenOn: saved?.screenOn === true,
  };
}
export function saveWakeSettings(settings: WakeSettings) {
  localStorage.setItem(KEY, JSON.stringify(settings));
}

/**
 * The transcript without the name. The recording starts within the name, so
 * its first letters may be missing.
 */
export function questionAfterName(transcript: string): string {
  return transcript
    .trim()
    .replace(
      /^[\s"'„“”.,!?…-]*(?:(?:hey|hallo|hi|ok(?:ay)?)[\s,]+)?(?:m[aeou]t{1,2}h?ie?ld[ea]?(?![\p{L}\p{N}])|(?:\p{L}{0,2}i)?ld[ea](?=[.,!?…]|$))[\s"'“”.,:;!?…-]*/iu,
      "",
    );
}

/** The question that follows the name; its recording already runs. */
export type HeardName = {
  record: (
    signal: AbortSignal,
    opened: () => void,
    /** Ends it at once, but keeps what was said. */
    cut?: AbortSignal,
  ) => Promise<VoiceRecorderResult>;
  /** Drop it and wait for the name again. */
  cancel: () => void;
};

/**
 * - `off`: not wanted now
 * - `waiting`: wanted, but something else has the microphone or the speaker
 * - `heard`: the name was said; the question is being recorded
 * - `permission`: Android does not allow the microphone
 */
export type WakeStatus =
  "off" | "waiting" | "listening" | "heard" | "permission";

/** Waits for the name whenever it is wanted and the microphone is free. */
export class WakeListener {
  status: WakeStatus = "off";
  private wanted = false;
  private closed = false;
  /** Starting and stopping take turns. */
  private work: Promise<void> = Promise.resolve();
  private retry?: ReturnType<typeof setTimeout>;
  private question?: Question;
  private handles: Promise<PluginListenerHandle>[];

  constructor(
    private readonly native: WakeNative,
    private readonly changed: (status: WakeStatus) => void,
    private readonly heard: (question: HeardName) => void,
  ) {
    this.handles = [
      native.addListener("heard", ({ floor }) => this.onHeard(floor)),
      native.addListener("ended", () => this.onEnded()),
      native.addListener("level", ({ levels }) =>
        this.question?.levels(levels),
      ),
    ];
  }

  setWanted(wanted: boolean) {
    if (wanted === this.wanted) return;
    this.wanted = wanted;
    void this.update();
  }

  close() {
    this.closed = true;
    this.wanted = false;
    this.question?.cancel();
    void this.update();
    for (const handle of this.handles)
      void handle.then((item) => item.remove()).catch(() => {});
  }

  /** Settles when the microphone is as it should be. */
  update = (): Promise<void> => {
    clearTimeout(this.retry);
    return (this.work = this.work.then(async () => {
      if (this.question) {
        // A recording by hand goes first.
        if (!microphoneClaimed()) return;
        this.question.cancel();
      }
      const wanted = this.wanted && !this.closed;
      const free = !microphoneClaimed();
      if (wanted && free) {
        if (this.status === "listening") return;
        try {
          await this.native.start({ ask: this.status !== "permission" });
          this.set("listening");
        } catch (cause) {
          const denied = (cause as { code?: string }).code === "permission";
          this.set(denied ? "permission" : "waiting");
          if (!denied) this.retry = setTimeout(this.update, RETRY_MS);
        }
        return;
      }
      if (this.status === "listening" || this.status === "heard")
        await this.native.stop().catch(() => {});
      this.set(wanted ? "waiting" : "off");
    }));
  };

  private set(status: WakeStatus) {
    if (status === this.status) return;
    this.status = status;
    if (!this.closed) this.changed(status);
  }

  private onHeard(floor: number) {
    // Too late: the microphone is about to be released.
    if (!this.wanted || microphoneClaimed() || this.status !== "listening")
      return;
    this.set("heard");
    this.question = new Question(this.native, floor, () => {
      this.question = undefined;
      if (this.status === "heard") this.set("waiting");
      void this.update();
    });
    this.heard(this.question);
  }

  private onEnded() {
    if (this.question) return this.question.end();
    if (this.status !== "listening") return;
    this.set("waiting");
    clearTimeout(this.retry);
    this.retry = setTimeout(this.update, RETRY_MS);
  }
}

class Question implements HeardName {
  private readonly speech = new EndOfSpeech();
  private elapsed = 0;
  private over = false;
  private early?: unknown;
  private settle?: {
    resolve: (clip: VoiceRecorderResult) => void;
    reject: (cause: unknown) => void;
  };
  private readonly takeOver = setTimeout(() => this.cancel(), TAKE_OVER_MS);

  constructor(
    private readonly native: WakeNative,
    floor: number,
    private readonly done: () => void,
  ) {
    // A question in one breath with the name has no quiet moment before it.
    this.speech.sample(floor, LEVEL_MS);
  }

  record = (signal: AbortSignal, opened: () => void, cut?: AbortSignal) =>
    new Promise<VoiceRecorderResult>((resolve, reject) => {
      clearTimeout(this.takeOver);
      if (this.over) return reject(this.early ?? new Error("Stopped"));
      this.settle = { resolve, reject };
      if (signal.aborted) return this.cancel();
      signal.addEventListener("abort", this.cancel, { once: true });
      cut?.addEventListener("abort", this.end, { once: true });
      opened();
    });

  cancel = () => this.fail(new Error("Stopped"));

  /** The microphone is gone; the phone still has what was said. */
  end = () => {
    if (this.over) return;
    if (this.speech.heard) void this.finish(true);
    else this.fail(new TalkError("microphone"));
  };

  levels(levels: number[]) {
    for (const level of levels) {
      if (this.over) return;
      this.elapsed += LEVEL_MS;
      const ended = this.speech.sample(level, LEVEL_MS);
      const { heard, sounding } = this.speech;
      if (ended || (heard && this.elapsed >= MAX_QUESTION_MS))
        void this.finish();
      else if (!heard && !sounding && this.elapsed >= NO_QUESTION_MS)
        this.fail(new TalkError("noQuestion"));
    }
  }

  fail(cause: unknown) {
    if (this.over) return;
    this.over = true;
    this.early = cause;
    clearTimeout(this.takeOver);
    void this.native
      .stop()
      .catch(() => {})
      .then(() => {
        this.settle?.reject(cause);
        this.done();
      });
  }

  private async finish(cut = false) {
    this.over = true;
    clearTimeout(this.takeOver);
    try {
      const { contentBase64, mimeType, durationMs } = await this.native.take();
      const bytes = Uint8Array.from(atob(contentBase64), (char) =>
        char.charCodeAt(0),
      );
      const blob = new Blob([bytes], { type: mimeType });
      const clip = { blob, mimeType, durationMs };
      this.settle?.resolve(cut ? { ...clip, cut } : clip);
    } catch {
      this.early = new TalkError("microphone");
      this.settle?.reject(this.early);
    }
    this.done();
  }
}
