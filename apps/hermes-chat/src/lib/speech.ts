export type SpeechVoice = {
  id: string;
  name: string;
  lang: string;
  offline: boolean;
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
export { getSpeechOutput } from "./speechDriver";
export { speakableText } from "./speechText";
