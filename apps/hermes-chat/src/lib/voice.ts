import { claimMicrophone } from "./microphone";
import { getSpeechOutput } from "./speech";

/**
 * Voice recording + transcript helpers for the composer/description fields.
 * Recording talks to the browser's MediaRecorder API directly; transcription
 * itself happens on the bridge (see @contexcgi/client `transcribeAudio`).
 */

export const MAX_RECORDING_MS = 60_000;

/** Containers MediaRecorder commonly produces, best (smallest/clearest) first. */
const MIME_PREFERENCE = [
  "audio/webm;codecs=opus",
  "audio/webm",
  "audio/ogg;codecs=opus",
  "audio/ogg",
  "audio/mp4",
  "audio/aac",
];

export function pickSupportedMimeType(
  isTypeSupported: (mimeType: string) => boolean,
  candidates: string[] = MIME_PREFERENCE,
): string | null {
  for (const candidate of candidates) {
    if (isTypeSupported(candidate)) return candidate;
  }
  return null;
}

export async function blobToBase64(blob: Blob): Promise<string> {
  const buffer = await blob.arrayBuffer();
  return arrayBufferToBase64(buffer);
}

export function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  if (typeof btoa === "function") return btoa(binary);
  return Buffer.from(bytes).toString("base64");
}

/** mm:ss, for the recording timer. */
export function formatElapsed(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(kb < 10 ? 1 : 0)}KB`;
  const mb = kb / 1024;
  return `${mb.toFixed(mb < 10 ? 1 : 0)}MB`;
}

/**
 * Appends a transcript to whatever the user already typed: keeps the existing
 * draft untouched, separates with exactly one blank line, and never sends
 * anything itself — the caller stays in control of the (still editable) text.
 */
export function appendTranscript(current: string, transcript: string): string {
  const trimmedTranscript = transcript.trim();
  if (!trimmedTranscript) return current;
  const trimmedCurrent = current.replace(/\s+$/, "");
  if (!trimmedCurrent) return trimmedTranscript;
  return `${trimmedCurrent}\n\n${trimmedTranscript}`;
}

export class VoiceUnsupportedError extends Error {}

export type VoiceRecorderResult = {
  blob: Blob;
  mimeType: string;
  durationMs: number;
  /** It ended before the user had finished. */
  cut?: boolean;
};

export type VoiceRecorderCallbacks = {
  onStop: (result: VoiceRecorderResult) => void;
  onError: (error: Error) => void;
};

export type VoiceRecorderHandle = {
  /** Finish recording and emit onStop with whatever was captured. */
  stop: () => void;
  /** Like stop(), but the microphone is off before this returns. */
  stopNow: () => void;
  /** Finish recording and emit nothing — the caller is discarding it. */
  cancel: () => void;
};

const isHidden = () => globalThis.document?.hidden === true;

/**
 * Starts recording from the microphone. Auto-stops at `maxDurationMs`
 * (default 60s) and always releases the microphone track on stop/cancel/error
 * — including if MediaRecorder construction/start itself throws.
 */
export async function startVoiceRecording(
  callbacks: VoiceRecorderCallbacks,
  opts: {
    maxDurationMs?: number;
    onStream?: (stream: MediaStream) => void;
    signal?: AbortSignal;
  } = {},
): Promise<VoiceRecorderHandle> {
  if (
    typeof navigator === "undefined" ||
    !navigator.mediaDevices?.getUserMedia
  ) {
    throw new VoiceUnsupportedError("This device can't record audio.");
  }
  if (typeof MediaRecorder === "undefined") {
    throw new VoiceUnsupportedError("This device can't record audio.");
  }
  const mimeType = pickSupportedMimeType((type) =>
    MediaRecorder.isTypeSupported(type),
  );
  if (!mimeType) {
    throw new VoiceUnsupportedError(
      "No supported audio recording format was found.",
    );
  }

  const release = await claimMicrophone();
  let stream: MediaStream;
  try {
    // The microphone must not hear a reply that is being read aloud.
    await getSpeechOutput().stop();
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch (cause) {
    release();
    throw cause;
  }
  const stopTracks = () => {
    for (const track of stream.getTracks()) track.stop();
    release();
  };

  // Anything that throws from here through a successful `recorder.start()`
  // must not leak the now-live microphone track.
  let recorder: MediaRecorder;
  try {
    opts.signal?.throwIfAborted();
    if (isHidden()) throw new Error("The app is not on the screen.");
    opts.onStream?.(stream);
    recorder = new MediaRecorder(stream, { mimeType });
  } catch (cause) {
    stopTracks();
    throw cause;
  }

  const chunks: BlobPart[] = [];
  const startedAt = Date.now();
  let settled = false;
  let cancelled = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  // Exactly one of onStop/onError ever reaches the caller, tracks are always
  // released, and the max-duration timer is always cleared — regardless of
  // whether a natural stop, an explicit stop()/cancel(), or a MediaRecorder
  // error got here first.
  const finalize = (emit: () => void) => {
    if (settled) return;
    settled = true;
    opts.signal?.removeEventListener("abort", cancel);
    globalThis.document?.removeEventListener?.("visibilitychange", hidden);
    if (timer) clearTimeout(timer);
    stopTracks();
    emit();
  };

  recorder.ondataavailable = (event) => {
    if (event.data && event.data.size > 0) chunks.push(event.data);
  };
  recorder.onerror = (event) => {
    finalize(() => {
      if (cancelled) return;
      const message =
        (event as unknown as { error?: Error }).error?.message ??
        "Recording failed.";
      callbacks.onError(new Error(message));
    });
  };
  recorder.onstop = () => {
    finalize(() => {
      if (cancelled) return;
      callbacks.onStop({
        blob: new Blob(chunks, { type: mimeType }),
        mimeType,
        durationMs: Date.now() - startedAt,
      });
    });
  };

  // If the OS/browser silently ends a track (audio focus loss on Android,
  // device switch, WebView backgrounding), MediaRecorder may never fire
  // onstop on its own — route through requestStop so the recording always
  // finalizes and the caller's UI never gets stuck in "recording".
  for (const track of stream.getTracks()) {
    track.addEventListener?.("ended", () => requestStop(), { once: true });
  }

  let stopping = false;
  const requestStop = () => {
    if (stopping) return; // Its sound comes with onstop.
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (settled || recorder.state === "inactive") {
      // Already finished, or never actually reached "recording" (e.g. the
      // OS/browser ended the track) — onstop may never fire, so finalize
      // directly AND emit onStop. Without the emit the caller's UI would be
      // stuck in "recording" with a live timer interval that then leaks into
      // the next recording (two intervals fighting over the elapsed display).
      // If we already settled, the emit is a no-op (finalize guards it).
      finalize(() => {
        if (cancelled) return;
        callbacks.onStop({
          blob: new Blob(chunks, { type: mimeType }),
          mimeType,
          durationMs: Date.now() - startedAt,
        });
      });
      return;
    }
    stopping = true;
    recorder.stop();
  };
  const stopNow = () => {
    requestStop();
    stopTracks();
  };
  // Nothing is recorded while the app is not on the screen.
  const hidden = () => {
    if (isHidden()) stopNow();
  };

  const cancel = () => {
    cancelled = true;
    requestStop();
    stopTracks();
  };
  try {
    recorder.start();
  } catch (cause) {
    stopTracks();
    throw cause;
  }

  timer = setTimeout(requestStop, opts.maxDurationMs ?? MAX_RECORDING_MS);

  opts.signal?.addEventListener("abort", cancel, { once: true });
  globalThis.document?.addEventListener?.("visibilitychange", hidden);
  return {
    stop: requestStop,
    stopNow,
    cancel,
  };
}
