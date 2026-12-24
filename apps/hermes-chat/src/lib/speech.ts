export type SpeechVoice = {
  id: string;
  name: string;
  lang: string;
  offline: boolean;
  /** Spoken by the user's own server instead of the phone. */
  server?: boolean;
};
export type SpeakResult = "done" | "stopped" | "error";
export type SpeakOptions = {
  lang?: string;
  voiceId?: string;
  rate?: number;
  /** Begin at this character, the start of a sentence. */
  from?: number;
  /** Names a reply that is read on while the screen is off. */
  id?: string;
  /** The start of each sentence, when it is heard. */
  onPlace?: (at: number) => void;
};
export interface SpeechOutput {
  isAvailable(): Promise<boolean>;
  listVoices(): Promise<SpeechVoice[]>;
  speak(text: string, options?: SpeakOptions): Promise<SpeakResult>;
  stop(): Promise<void>;
  /** By the user, a call or another player. speak() ends only later. */
  pause?(): Promise<void>;
  resume?(): Promise<void>;
  isPaused?(): boolean;
  onPaused?(listener: () => void): () => void;
}
export { getSpeechOutput, speakPieces } from "./speechDriver";
export type { SpeechPiece } from "./speechPieces";
export { speakableText } from "./speechText";
