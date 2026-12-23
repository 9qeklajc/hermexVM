import { describe, expect, it, vi } from "vitest";
import { indexedDB as fakeIndexedDB, IDBKeyRange } from "fake-indexeddb";
import {
  channelVoiceKey,
  clearChannelVoiceDrafts,
  clearVoiceDraft,
  loadVoiceDraft,
  saveVoiceDraft,
} from "./voice-draft";

describe("voice draft persistence", () => {
  it("degrades safely when IndexedDB is unavailable", async () => {
    vi.stubGlobal("indexedDB", undefined);
    await expect(
      saveVoiceDraft({
        blob: new Blob(["voice"]),
        mimeType: "audio/webm",
        durationMs: 1000,
      }),
    ).resolves.toBeUndefined();
    await expect(loadVoiceDraft()).resolves.toBeNull();
    await expect(clearVoiceDraft()).resolves.toBeUndefined();
    vi.unstubAllGlobals();
  });

  it("offers an interrupted recording only where it was made", async () => {
    vi.stubGlobal("indexedDB", fakeIndexedDB);
    vi.stubGlobal("IDBKeyRange", IDBKeyRange);
    const recording = (durationMs: number) => ({
      blob: new Blob(["voice"]),
      mimeType: "audio/webm",
      durationMs,
    });
    const garden = channelVoiceKey("one", "garden");
    const office = channelVoiceKey("one", "office");
    const other = channelVoiceKey("two", "garden");
    await saveVoiceDraft(recording(1));
    await saveVoiceDraft(recording(2), garden);
    await saveVoiceDraft(recording(3), other);
    expect(await loadVoiceDraft(office)).toBeNull();
    expect((await loadVoiceDraft(garden))?.durationMs).toBe(2);

    // Removing one bridge, then all of them; the agent chats keep theirs.
    await clearChannelVoiceDrafts("one");
    expect(await loadVoiceDraft(garden)).toBeNull();
    expect((await loadVoiceDraft(other))?.durationMs).toBe(3);
    await clearChannelVoiceDrafts();
    expect(await loadVoiceDraft(other)).toBeNull();
    expect((await loadVoiceDraft())?.durationMs).toBe(1);
    vi.unstubAllGlobals();
  });
});
