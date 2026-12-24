import { useSyncExternalStore } from "react";
import type { SpeakResult, SpeechOutput } from "./speech";
import { lastPlace } from "./speechDriver";

/**
 * How far each reply was read, so that no interruption loses the place. On this
 * phone only, like the conversations; it survives a restart of the app.
 */
export type Reading = {
  id: string;
  /** The conversation it belongs to. */
  scope: string;
  text: string;
  lang?: string;
  /** The start of the sentence that was read last. */
  at: number;
  time: number;
  /** The conversation still offers to go on with it. */
  offered: boolean;
};

const KEY = "readings";
const MAX = 10;
const KEEP_MS = 24 * 60 * 60_000;
const MAX_CHARS = 100_000;

const listeners = new Set<() => void>();
let known: { raw: string | null; readings: Reading[] } | undefined;

function readings(): Reading[] {
  let raw: string | null = null;
  try {
    raw = localStorage.getItem(KEY);
  } catch {
    // Without a storage nothing is kept.
  }
  // The same objects while nothing has changed, for React.
  if (known && known.raw === raw) return known.readings;
  let saved: unknown;
  try {
    saved = JSON.parse(raw ?? "[]");
  } catch {
    saved = [];
  }
  const readings = Array.isArray(saved) ? (saved as Reading[]) : [];
  known = { raw, readings };
  return readings;
}

function write(readings: Reading[]) {
  const now = Date.now();
  const kept = readings
    .filter(({ time }) => now - time < KEEP_MS)
    .sort((a, b) => b.time - a.time)
    .slice(0, MAX);
  try {
    localStorage.setItem(KEY, JSON.stringify(kept));
  } catch {
    // No room: the place is lost with the app, but reading goes on.
  }
  for (const listener of listeners) listener();
}

/** Says nothing about the text, as the phone keeps it with the place. */
function readingId(scope: string, text: string): string {
  let [a, b] = [0xdeadbeef, 0x41c6ce57];
  for (const char of `${scope}\n${text}`) {
    const code = char.codePointAt(0)!;
    a = Math.imul(a ^ code, 2654435761);
    b = Math.imul(b ^ code, 1597334677);
  }
  return `${(a >>> 0).toString(36)}-${(b >>> 0).toString(36)}`;
}

const change = (id: string, to: Partial<Reading>) =>
  write(readings().map((item) => (item.id === id ? { ...item, ...to } : item)));

/** What the conversation offers to go on with. */
export const offeredReading = (scope: string): Reading | undefined =>
  readings().find((item) => item.scope === scope && item.offered);

/** Where this reply was interrupted, unless that was in its first sentence. */
export const interruptedReading = (scope: string, text: string) =>
  readings().find(({ id, at }) => at > 0 && id === readingId(scope, text));

export const forgetReading = (id: string) =>
  write(readings().filter((item) => item.id !== id));
/** Its place is still kept for the message itself. */
export const dismissReading = (id: string) => change(id, { offered: false });

export function clearReadings() {
  try {
    localStorage.removeItem(KEY);
  } catch {
    // There is none.
  }
  for (const listener of listeners) listener();
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};
export function useOfferedReading(scope: string | null): Reading | undefined {
  const snapshot = () => (scope === null ? undefined : offeredReading(scope));
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

/** Read from this character on, and keep the place until the end is heard. */
export async function readAloud(
  speech: SpeechOutput,
  { scope, text, lang }: Pick<Reading, "scope" | "text" | "lang">,
  from = 0,
): Promise<SpeakResult> {
  const id = readingId(scope, text);
  if (text.length <= MAX_CHARS)
    write([
      { id, scope, text, lang, at: from, time: Date.now(), offered: true },
      ...readings()
        .filter((item) => item.id !== id)
        // Only the last one is offered.
        .map((item) =>
          item.scope === scope ? { ...item, offered: false } : item,
        ),
    ]);
  const result = await speech.speak(text, {
    ...{ lang, id, from },
    onPlace: (at) => change(id, { at, time: Date.now() }),
  });
  if (result === "done") forgetReading(id);
  return result;
}

let recovered = false;
/** Android may close the app while the phone reads on; the phone knows better. */
export async function recoverReading() {
  if (recovered) return;
  recovered = true;
  const place = await lastPlace();
  const saved = place && readings().find(({ id }) => id === place.id);
  if (!place || !saved) return;
  if (place.done) forgetReading(place.id);
  else if (place.at > saved.at) change(place.id, { at: place.at });
}
