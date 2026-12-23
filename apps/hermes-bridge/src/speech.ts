import type {
  HermesSpeechCapabilities,
  HermesSpeechSynthesizeErrorCode,
  HermesSpeechSynthesizeRequest,
  HermesSpeechSynthesizeResult,
  HermesSpeechVoice,
} from "@contexcgi/protocol";

export const MAX_SPEECH_CHARS = 400;
/** What one encrypted reply carries safely, as for channel files. */
const MAX_AUDIO_BYTES = 36 * 1024;
/** The service gives up after 15 s and reports it; this is for a hung one. */
const DEFAULT_TIMEOUT_MS = 20_000;
const HEALTH_TIMEOUT_MS = 2_000;

export type SpeechServiceConfig = {
  /** Base URL of the speech service (/health + /speak); none means off. */
  serviceUrl?: string;
  timeoutMs?: number;
  /** Test seam. */
  fetch?: typeof fetch;
};

const failures: Record<
  HermesSpeechSynthesizeErrorCode,
  { message: string; retryable: boolean }
> = {
  UNSUPPORTED: {
    message: "This voice is not available on this bridge.",
    retryable: false,
  },
  INVALID_TEXT: { message: "This text cannot be spoken.", retryable: false },
  BUSY: { message: "The speech service is busy.", retryable: true },
  TIMEOUT: { message: "The speech service timed out.", retryable: true },
  CANCELLED: { message: "Cancelled.", retryable: false },
  SYNTHESIS_FAILED: { message: "Speech synthesis failed.", retryable: true },
};

function codeForStatus(status: number): HermesSpeechSynthesizeErrorCode {
  if (status === 429 || status === 503) return "BUSY";
  if (status === 408 || status === 504) return "TIMEOUT";
  if (status === 400 || status === 413) return "INVALID_TEXT";
  return "SYNTHESIS_FAILED";
}

function readVoices(value: unknown): HermesSpeechVoice[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((voice: Partial<HermesSpeechVoice> | null) =>
    typeof voice?.id === "string" &&
    typeof voice.name === "string" &&
    Array.isArray(voice.languages)
      ? [
          {
            id: voice.id,
            name: voice.name,
            languages: voice.languages.map(String),
          },
        ]
      : [],
  );
}

/**
 * Adapter for the self-hosted speech service (integrations/hermes-speech).
 * It never logs or repeats the text, only lengths, timings and codes.
 */
export class SpeechService {
  private readonly serviceUrl: string;
  private readonly timeoutMs: number;
  private readonly fetch: typeof fetch;

  constructor(config: SpeechServiceConfig = {}) {
    this.serviceUrl = config.serviceUrl?.replace(/\/+$/, "") ?? "";
    this.timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.fetch = config.fetch ?? globalThis.fetch;
  }

  /** Asks every time: the service may start, stop or restart at any moment. */
  async capabilities(): Promise<HermesSpeechCapabilities> {
    const off = (reason: string): HermesSpeechCapabilities => ({
      available: false,
      voices: [],
      maxChars: MAX_SPEECH_CHARS,
      reason,
    });
    if (!this.serviceUrl) return off("disabled");
    try {
      const response = await this.fetch(`${this.serviceUrl}/health`, {
        signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
      });
      if (!response.ok) return off("service-unavailable");
      const health = (await response.json()) as { voices?: unknown };
      const voices = readVoices(health.voices);
      if (!voices.length) return off("no-voices");
      return { available: true, voices, maxChars: MAX_SPEECH_CHARS };
    } catch {
      return off("service-unavailable");
    }
  }

  async synthesize(
    { requestId, text, lang, voice }: HermesSpeechSynthesizeRequest,
    { signal }: { signal?: AbortSignal } = {},
  ): Promise<HermesSpeechSynthesizeResult> {
    const started = Date.now();
    const fail = (
      code: HermesSpeechSynthesizeErrorCode,
    ): HermesSpeechSynthesizeResult => {
      console.log(
        `[bridge] speech ${code} chars=${text.length} elapsedMs=${Date.now() - started}`,
      );
      return { status: "error", requestId, code, ...failures[code] };
    };
    if (!this.serviceUrl) return fail("UNSUPPORTED");
    if (!text.trim() || text.length > MAX_SPEECH_CHARS)
      return fail("INVALID_TEXT");

    const timeout = AbortSignal.timeout(this.timeoutMs);
    // Closing the connection also stops the synthesis in the service.
    const either = signal ? AbortSignal.any([signal, timeout]) : timeout;
    try {
      const response = await this.fetch(`${this.serviceUrl}/speak`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text, lang, voice }),
        signal: either,
      });
      if (!response.ok) {
        const { code } = (await response.json().catch(() => ({}))) as {
          code?: unknown;
        };
        return fail(
          code === "UNSUPPORTED"
            ? "UNSUPPORTED"
            : codeForStatus(response.status),
        );
      }
      const audio = Buffer.from(await response.arrayBuffer());
      if (
        audio.length > MAX_AUDIO_BYTES ||
        audio.subarray(0, 4).toString("latin1") !== "OggS"
      )
        return fail("SYNTHESIS_FAILED");
      console.log(
        `[bridge] speech ok chars=${text.length} bytes=${audio.length} elapsedMs=${Date.now() - started}`,
      );
      return {
        status: "ok",
        requestId,
        mimeType: "audio/ogg",
        contentBase64: audio.toString("base64"),
        durationSeconds: Number(response.headers.get("x-audio-seconds")) || 0,
      };
    } catch {
      if (signal?.aborted) return fail("CANCELLED");
      if (timeout.aborted) return fail("TIMEOUT");
      // Nobody listens there: the service is not running.
      return fail("UNSUPPORTED");
    }
  }
}
