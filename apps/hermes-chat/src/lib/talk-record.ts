import { TalkError } from "./talk";
import {
  startVoiceRecording,
  VoiceUnsupportedError,
  type VoiceRecorderHandle,
  type VoiceRecorderResult,
} from "./voice";

const FRAME_MS = 40;
/** The quietest moment of this time is the background noise. */
const NOISE_WINDOW_MS = 3_000;
/** Shorter sounds are clicks. */
const MIN_SOUND_MS = 80;
const MIN_SPEECH_MS = 250;
/** Longer than a pause for thought between two words. */
const END_SILENCE_MS = 2_500;
const NO_SPEECH_MS = 15_000;

const isHidden = () => globalThis.document?.hidden === true;

/** Decides from the loudness alone when someone has spoken and stopped. */
export class EndOfSpeech {
  private now = 0;
  private recent: { at: number; rms: number }[] = [];
  private spoken = 0;
  private quiet = 0;
  private audible = 0;
  private sound = { ms: 0, sum: 0 };

  /** Speech was heard. Steady noise counts only until the window absorbs it. */
  get heard() {
    const { ms } = this.sound;
    return this.spoken + (ms >= MIN_SOUND_MS ? ms : 0) >= MIN_SPEECH_MS;
  }

  get sounding() {
    return this.sound.ms > 0;
  }

  /** Whether the utterance is complete. */
  sample(rms: number, ms: number): boolean {
    this.now += ms;
    this.recent.push({ at: this.now, rms });
    while (this.recent[0]!.at < this.now - NOISE_WINDOW_MS) this.recent.shift();
    const noise = Math.min(...this.recent.map((frame) => frame.rms));
    // Speech must be clear to begin, but its soft words and endings keep it going.
    this.audible = rms > Math.max(0.005, noise * 2) ? this.audible + ms : 0;
    this.quiet = this.audible >= MIN_SOUND_MS ? 0 : this.quiet + ms;
    if (rms > Math.max(0.01, noise * 3)) {
      this.sound = { ms: this.sound.ms + ms, sum: this.sound.sum + rms * ms };
      return false;
    }
    const { ms: length, sum } = this.sound;
    // Speech ends by getting quieter. If instead the background caught up with
    // the sound, it was a fan or an engine.
    if (length >= MIN_SOUND_MS && rms < (sum / length) * 0.6)
      this.spoken += length;
    this.sound = { ms: 0, sum: 0 };
    return this.heard && this.quiet >= END_SILENCE_MS;
  }
}

/**
 * Record one utterance; rejects without speech, and on every abort. `cut`, a
 * call or another app that takes the microphone ends it at once, but keeps what
 * was said.
 */
export function recordUtterance(
  signal: AbortSignal,
  maxDurationMs: number,
  opened: () => void,
  cut?: AbortSignal,
): Promise<VoiceRecorderResult> {
  return new Promise((resolve, reject) => {
    const speech = new EndOfSpeech();
    const recording = new AbortController();
    let context: AudioContext | undefined;
    let handle: VoiceRecorderHandle | undefined;
    let timer: ReturnType<typeof setInterval> | undefined;
    const release = () => {
      clearInterval(timer);
      signal.removeEventListener("abort", stopped);
      cut?.removeEventListener("abort", cutOff);
      void context?.close().catch(() => {});
      context = undefined;
      recording.abort(); // releases the microphone, also while it still opens
    };
    const fail = (cause: unknown) => {
      release();
      reject(
        cause instanceof VoiceUnsupportedError
          ? new TalkError("noTranscription")
          : cause,
      );
    };
    const stopped = () => fail(new Error("Stopped"));
    let early = false;
    const endEarly = (cause: Error) => {
      if (early) return;
      if (!handle || !speech.heard) return fail(cause);
      early = true;
      clearInterval(timer);
      signal.removeEventListener("abort", stopped);
      handle.stopNow();
    };
    const cutOff = () => endEarly(new Error("Stopped"));
    if (signal.aborted || cut?.aborted) return stopped();
    signal.addEventListener("abort", stopped, { once: true });
    cut?.addEventListener("abort", cutOff, { once: true });

    const watch = (stream: MediaStream) => {
      for (const track of stream.getAudioTracks())
        for (const event of ["mute", "ended"])
          track.addEventListener(
            event,
            () => endEarly(new TalkError("microphone")),
            { once: true, signal: recording.signal },
          );
      context = new AudioContext();
      const analyser = context.createAnalyser();
      analyser.fftSize = 2048;
      context.createMediaStreamSource(stream).connect(analyser);
      void context.resume().catch(fail);
      const samples = new Float32Array(analyser.fftSize);
      const start = performance.now();
      let last = start;
      timer = setInterval(() => {
        analyser.getFloatTimeDomainData(samples);
        const rms = Math.sqrt(
          samples.reduce((sum, value) => sum + value * value, 0) /
            samples.length,
        );
        const now = performance.now();
        const ended = speech.sample(rms, now - last);
        last = now;
        if (ended) handle?.stop();
        else if (
          !speech.heard &&
          !speech.sounding &&
          now - start > NO_SPEECH_MS
        )
          fail(new TalkError("silence"));
      }, FRAME_MS);
    };

    startVoiceRecording(
      {
        onError: fail,
        onStop: (clip) => {
          if (!speech.heard || !clip.blob.size)
            return fail(new TalkError("silence"));
          release();
          // voice.ts ends it too when the app leaves the screen.
          resolve(early || isHidden() ? { ...clip, cut: true } : clip);
        },
      },
      { signal: recording.signal, onStream: watch, maxDurationMs },
    ).then((started) => {
      handle = started;
      if (!recording.signal.aborted) opened();
    }, fail);
  });
}
