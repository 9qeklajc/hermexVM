// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { VoiceRecorder } from "./VoiceRecorder";
import { startVoiceRecording } from "../lib/voice";
import { saveVoiceDraft } from "../lib/voice-draft";

vi.mock("../lib/voice", () => ({
  startVoiceRecording: vi.fn(),
  blobToBase64: async () => "audio",
  formatElapsed: () => "0:00",
  VoiceUnsupportedError: Error,
}));
vi.mock("../lib/voice-draft", () => ({
  loadVoiceDraft: async () => null,
  clearVoiceDraft: async () => {},
  saveVoiceDraft: vi.fn(async () => {}),
}));
vi.mock("@capacitor/preferences", () => ({
  Preferences: { get: async () => ({ value: null }) },
}));
const client = () => ({
  transcriptionCapabilities: async () => ({ available: true }),
  transcribeAudio: vi.fn(async () => ({ transcript: "done" })),
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});
async function record() {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const node = document.createElement("div");
  const root = createRoot(node);
  const onTranscript = vi.fn();
  const render = (c: ReturnType<typeof client>) =>
    act(async () =>
      root.render(
        <VoiceRecorder client={c as never} onTranscript={onTranscript} />,
      ),
    );
  const first = client();
  const stop = vi.fn(() =>
    vi.mocked(startVoiceRecording).mock.calls[0]![0].onStop({
      blob: new Blob(["hi"]),
      durationMs: 100,
      mimeType: "audio/webm",
    }),
  );
  vi.mocked(startVoiceRecording).mockResolvedValue({
    stop,
    cancel: vi.fn(),
  } as never);
  await render(first);
  const click = (label: string) =>
    act(async () =>
      node.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!.click(),
    );
  await click("Record a voice message");
  return {
    node,
    first,
    render,
    click,
    onTranscript,
    unmount: () => act(async () => root.unmount()),
  };
}
it("keeps Stop available on reconnect and transcribes through the replacement client", async () => {
  const r = await record();
  try {
    const next = client();
    await r.render(next);
    expect(
      r.node.querySelector('[aria-label="Stop recording"]'),
    ).not.toBeNull();
    await r.click("Stop recording");
    expect(next.transcribeAudio).toHaveBeenCalledOnce();
    expect(r.onTranscript).toHaveBeenCalledWith("done");
  } finally {
    await r.unmount();
  }
});
it("keeps the draft without uploading if navigation happens while saving audio", async () => {
  let saved!: () => void;
  vi.mocked(saveVoiceDraft).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        saved = resolve;
      }),
  );
  const r = await record();
  await r.click("Stop recording");
  await r.unmount();
  saved();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(r.first.transcribeAudio).not.toHaveBeenCalled();
});
