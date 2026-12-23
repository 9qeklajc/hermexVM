// Integration stub. Replace this entire file with feat/voice-output.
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
export function getSpeechOutput(): SpeechOutput {
  return {
    isAvailable: async () => false,
    listVoices: async () => [],
    speak: async () => "error",
    stop: async () => {},
  };
}
export function speakableText(markdown: string): string {
  return markdown.trim();
}
