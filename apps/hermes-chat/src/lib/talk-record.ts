import {
  startVoiceRecording,
  type VoiceRecorderResult,
  type VoiceRecorderHandle,
} from "./voice";
// 40 ms frames: reject isolated clicks and require a sustained quiet tail.
export class Endpoint {
  private floor = 0.005;
  private frames = 0;
  private voice = 0;
  private quiet = 0;
  heard = false;
  sample(rms: number) {
    this.frames++;
    if (this.frames <= 5) {
      this.floor = Math.min(
        0.06,
        Math.max(0.003, this.floor * 0.6 + rms * 0.4),
      );
      return false;
    }
    if (rms > Math.max(0.012, this.floor * 2.7)) {
      this.quiet = 0;
      if (++this.voice >= 5) this.heard = true;
    } else {
      this.voice = 0;
      this.quiet++;
      this.floor = this.floor * 0.96 + Math.min(rms, 0.09) * 0.04;
    }
    return this.heard && this.quiet >= 18;
  }
}
export function recordUtterance(
  signal: AbortSignal,
): Promise<VoiceRecorderResult> {
  return new Promise((resolve, reject) => {
    const detector = new Endpoint();
    let ctx: AudioContext | undefined,
      handle: VoiceRecorderHandle | undefined,
      interval: ReturnType<typeof setInterval> | undefined;
    const local = new AbortController();
    const clean = () => {
      clearInterval(interval);
      signal.removeEventListener("abort", abort);
      if (ctx) {
        void ctx.close().catch(() => {});
        ctx = undefined;
      }
      local.abort();
    };
    const fail = (e: unknown) => {
      clean();
      reject(e);
    };
    const abort = () => fail(new Error("Stopped"));
    if (signal.aborted) {
      abort();
      return;
    }
    signal.addEventListener("abort", abort, { once: true });
    void startVoiceRecording(
      {
        onError: fail,
        onStop: (clip) => {
          clean();
          if (detector.heard && clip.blob.size) resolve(clip);
          else reject(new Error("No speech detected"));
        },
      },
      {
        signal: local.signal,
        onStream(stream) {
          ctx = new AudioContext();
          const source = ctx.createMediaStreamSource(stream),
            analyser = ctx.createAnalyser();
          source.connect(analyser);
          analyser.fftSize = 1024;
          const samples = new Float32Array(analyser.fftSize);
          const start = performance.now();
          for (const track of stream.getAudioTracks())
            for (const event of ["mute", "ended"])
              track.addEventListener(
                event,
                () => fail(new Error("Microphone interrupted")),
                { once: true, signal: local.signal },
              );
          void ctx.resume().catch(fail);
          interval = setInterval(() => {
            analyser.getFloatTimeDomainData(samples);
            let sum = 0;
            for (const x of samples) sum += x * x;
            if (detector.sample(Math.sqrt(sum / samples.length)))
              handle?.stop();
            else if (!detector.heard && performance.now() - start > 12000)
              fail(new Error("No speech detected"));
          }, 40);
        },
      },
    ).then((h) => {
      handle = h;
      if (local.signal.aborted) h.cancel();
    }, fail);
  });
}
