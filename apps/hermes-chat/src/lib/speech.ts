export type SpeechVoice = {
  id: string;
  name: string;
  lang: string;
  offline: boolean;
  /** Spoken by the user's own server instead of the phone. */
  server?: boolean;
};
export type SpeakResult = "done" | "stopped" | "error";
export interface SpeechOutput {
  isAvailable(): Promise<boolean>;
  listVoices(): Promise<SpeechVoice[]>;
  speak(
    text: string,
    options?: { lang?: string; voiceId?: string; rate?: number },
  ): Promise<SpeakResult>;
  stop(): Promise<void>;
}
export { getSpeechOutput, speakPieces } from "./speechDriver";
export type { SpeechPiece } from "./speechPieces";
export { speakableText } from "./speechText";
