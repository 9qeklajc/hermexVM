import { useSyncExternalStore } from "react";
import {
  heardText,
  talkDelay,
  TalkError,
  type TalkAsk,
  type TalkJob,
  type TalkTurn,
} from "./talk";
import { clearVoiceDraft, loadVoiceDraft, saveVoiceDraft } from "./voice-draft";
import type { VoiceRecorderResult } from "./voice";

/** Why a message waits for the user instead of being sent by itself. */
export type Hold =
  /** The recording was cut off, so it may not be finished. */
  | "asked"
  /** It may have arrived; sending it again could run it twice. */
  | "unsure"
  | "silence"
  | "failed"
  /** It was meant for a new conversation that never got an id. */
  | "elsewhere";

type Saved = {
  id: string;
  conversation: string;
  /** Empty until the recording is recognised. */
  transcript: string;
  sent: boolean;
  hold?: Hold;
  /** Starts with the name that opened Talk. */
  named?: boolean;
  clips: number;
  durationMs: number;
};

/**
 * What was said in Talk and has not reached Hermes yet. It belongs to its
 * conversation and not to the panel, so closing the panel, leaving the chat or
 * restarting the app loses nothing. `sent` is saved before the message leaves:
 * after a restart in between, only the user decides whether it goes out again.
 */
export class Spoken implements TalkJob {
  delivery?: unknown;
  /** The open panel takes care of it. */
  claimed = false;
  /** Hermes, or the outbox of the channel, has it. */
  delivered = false;
  /** When its answer came without the panel. */
  answered = 0;
  recordings: VoiceRecorderResult[] = [];

  constructor(readonly saved: Saved) {}
  get id() {
    return this.saved.id;
  }
  get transcript() {
    return this.saved.transcript;
  }
  get hold() {
    return this.saved.hold;
  }
  get sent() {
    return this.saved.sent;
  }
  set sent(sent: boolean) {
    this.saved.sent = sent;
    changed();
  }
}

const KEY = "talk-outbox";
let messages: Spoken[] | undefined;
let version = 0;
const listeners = new Set<() => void>();

function all(): Spoken[] {
  if (messages) return messages;
  let saved: unknown;
  try {
    saved = JSON.parse(localStorage.getItem(KEY) ?? "[]");
  } catch {
    saved = [];
  }
  messages = (Array.isArray(saved) ? (saved as Saved[]) : []).map(
    (item) => new Spoken(item.sent ? { ...item, hold: "unsure" } : item),
  );
  return messages;
}

function changed() {
  version++;
  try {
    localStorage.setItem(KEY, JSON.stringify(all().map(({ saved }) => saved)));
  } catch {
    // No room: they last as long as the app.
  }
  for (const listener of [...listeners]) listener();
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

/** In the order they were spoken. */
export const spokenIn = (conversation: string) =>
  all().filter(({ saved }) => saved.conversation === conversation);

export function useSpoken(conversation: string): Spoken[] {
  useSyncExternalStore(
    subscribe,
    () => version,
    () => version,
  );
  return spokenIn(conversation);
}

const clipKey = (message: Spoken, index: number) =>
  `talk:${message.id}/${index}`;

function dropClips(message: Spoken) {
  message.recordings = [];
  for (let index = 0; index < message.saved.clips; index++)
    void clearVoiceDraft(clipKey(message, index)).catch(() => {});
  message.saved.clips = 0;
}

export function addSpoken(
  conversation: string,
  clip: VoiceRecorderResult,
  options: { hold?: Hold; named?: boolean; claimed?: boolean } = {},
): Spoken {
  const { claimed = false, ...rest } = options;
  const message = new Spoken({
    ...{ id: crypto.randomUUID(), conversation, transcript: "", sent: false },
    ...{ clips: 0, durationMs: 0, ...rest },
  });
  message.claimed = claimed;
  all().push(message);
  addRecording(message, clip);
  return message;
}

/** The user went on speaking: one message in several recordings. */
export function addRecording(message: Spoken, clip: VoiceRecorderResult) {
  const { blob, mimeType, durationMs } = clip;
  message.recordings.push(clip);
  void saveVoiceDraft(
    { blob, mimeType, durationMs },
    clipKey(message, message.saved.clips++),
  ).catch(() => {});
  message.saved.durationMs += durationMs;
  changed();
}

export function holdSpoken(message: Spoken, hold: Hold | undefined) {
  message.saved.hold = hold;
  changed();
}

export function claimSpoken(message: Spoken, claimed: boolean) {
  if (message.claimed === claimed) return;
  message.claimed = claimed;
  changed();
}

/** The user wants it to go out, also if it may have arrived before. */
export function releaseSpoken(message: Spoken) {
  message.delivery = undefined;
  message.saved.sent = false;
  holdSpoken(message, undefined);
}

export function removeSpoken(message: Spoken) {
  messages = all().filter((item) => item !== message);
  dropClips(message);
  changed();
}

/** A new conversation has got its id. */
export function moveSpoken(from: string, to: string) {
  const moved = spokenIn(from);
  for (const { saved } of moved) saved.conversation = to;
  if (moved.length) changed();
}

/** Forget everything, as when the user disconnects this phone. */
export function clearSpoken() {
  for (const message of all()) dropClips(message);
  messages = [];
  changed();
}

/** For tests: what is left after the app was closed. */
export const forgetMemory = () => void (messages = undefined);

/** The words of all its recordings, or "" if there are none. */
export async function recogniseSpoken(
  message: Spoken,
  recognise: (clip: VoiceRecorderResult) => Promise<string>,
  withoutName: (text: string) => string,
): Promise<string> {
  if (message.transcript) return message.transcript;
  const words: string[] = [];
  for (let index = 0; index < message.saved.clips; index++) {
    const clip =
      message.recordings[index] ??
      (await loadVoiceDraft(clipKey(message, index)).catch(() => null));
    if (clip) words.push(heardText(await recognise(clip)));
  }
  const text = words.filter(Boolean).join(" ");
  const question = message.saved.named ? withoutName(text) : text;
  if (text && !heardText(question)) throw new TalkError("noQuestion");
  if (question) {
    message.saved.transcript = question;
    dropClips(message);
    changed();
  }
  return question;
}

/** Ask with it, and remember whether it has arrived. */
export async function deliverSpoken(
  message: Spoken,
  ask: TalkAsk,
  turn: TalkTurn,
  arrived: () => void,
): Promise<string> {
  const delivered = () => {
    if (message.delivered) return;
    message.delivered = true;
    messages = all().filter((item) => item !== message);
    arrived();
    changed();
  };
  try {
    const answer = await ask(message, {
      ...turn,
      stored: delivered,
      accepted: () => {
        delivered();
        turn.accepted();
      },
    });
    delivered();
    return answer;
  } catch (cause) {
    if (!turn.signal.aborted && !message.delivered) {
      if (message.sent) holdSpoken(message, "unsure");
      else if (cause instanceof TalkError && cause.problem === "failed")
        holdSpoken(message, "failed");
    }
    throw cause;
  }
}

const RETRY_MS = 3_000;
/** Then the user decides; the recording may be the problem. */
const ATTEMPTS = 3;

export type SpokenIO = {
  conversation: () => string;
  /** The connection is there. */
  ready: () => boolean;
  recognise: (
    clip: VoiceRecorderResult,
    signal: AbortSignal,
  ) => Promise<string>;
  withoutName: (text: string) => string;
  ask: TalkAsk;
  arrived: (message: Spoken) => void;
};

/**
 * Sends the waiting messages of the conversation on the screen, one after the
 * other and without the panel. The next one waits for the answer to the one
 * before, because Hermes would take it as part of the same task.
 */
export class SpokenQueue {
  private readonly stopped = new AbortController();
  private current?: Spoken;
  private over = new AbortController();

  constructor(private readonly io: SpokenIO) {
    void this.run().catch(() => {});
  }

  stop() {
    this.stopped.abort();
  }

  /** The screen shows another conversation; nothing may go out there. */
  leave() {
    this.over.abort();
  }

  private next = () =>
    spokenIn(this.io.conversation()).find(({ hold }) => !hold);

  /** Settles when everything spoken before this message is done. */
  async turn(message: Spoken, signal: AbortSignal, held: () => void) {
    while (
      (this.current && this.current !== message) ||
      (this.next() ?? message) !== message
    ) {
      held();
      await talkDelay(500, signal);
    }
  }

  private async run() {
    const { signal } = this.stopped;
    while (!signal.aborted) {
      const message = this.next();
      if (!message || message.claimed) await this.change();
      else if (!this.io.ready()) await talkDelay(500, signal);
      else await this.work(message);
    }
  }

  private change() {
    return new Promise<void>((resolve) => {
      const done = () => {
        forget();
        this.stopped.signal.removeEventListener("abort", done);
        resolve();
      };
      const forget = subscribe(done);
      this.stopped.signal.addEventListener("abort", done);
    });
  }

  private async work(message: Spoken) {
    const { recognise, withoutName, ask, arrived } = this.io;
    const over = (this.over = new AbortController());
    const { signal } = over;
    const abort = () => over.abort();
    const forget = subscribe(() => {
      // The panel takes it back, or the user has deleted it.
      const gone = !message.delivered && !all().includes(message);
      if (message.claimed || gone) abort();
    });
    this.stopped.signal.addEventListener("abort", abort);
    this.current = message;
    try {
      const words = await recogniseSpoken(
        message,
        (clip) => recognise(clip, signal),
        withoutName,
      );
      if (signal.aborted) return;
      if (!words) return holdSpoken(message, "silence");
      const noop = () => {};
      await deliverSpoken(
        message,
        ask,
        { signal, held: noop, accepted: noop },
        () => arrived(message),
      );
      message.answered = Date.now();
    } catch (cause) {
      if (signal.aborted || message.delivered || message.hold) return;
      const silent =
        cause instanceof TalkError && cause.problem === "noQuestion";
      if (silent) return holdSpoken(message, "silence");
      if (!message.transcript && this.io.ready() && this.failed(message))
        return holdSpoken(message, "failed");
      await talkDelay(RETRY_MS, signal).catch(() => {});
    } finally {
      this.current = undefined;
      forget();
      this.stopped.signal.removeEventListener("abort", abort);
    }
  }

  private readonly failures = new Map<string, number>();
  private failed({ id }: Spoken): boolean {
    const count = (this.failures.get(id) ?? 0) + 1;
    this.failures.set(id, count);
    if (count < ATTEMPTS) return false;
    this.failures.delete(id);
    return true;
  }
}
