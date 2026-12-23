import { describe, expect, it } from "vitest";
import type { FileTransferDescriptor } from "./api";
import {
  clearChannelDrafts,
  channelDraft,
  updateChannelDraft,
  withoutSent,
} from "./channel-draft";
import { appendTranscript } from "./voice";
import { channelVoiceKey } from "./voice-draft";

const file = (id: string) => ({ id, filename: id }) as FileTransferDescriptor;
const speak = (key: string, transcript: string) =>
  updateChannelDraft(key, ({ text }) => ({
    text: appendTranscript(text, transcript),
  }));

describe("channel draft", () => {
  it("puts a transcript behind the draft of the channel it was spoken in", () => {
    const garden = channelVoiceKey("bridge", "garden");
    const office = channelVoiceKey("bridge", "office");
    updateChannelDraft(garden, () => ({ text: "typed first" }));
    // The user has switched to the office while the garden one is transcribed.
    updateChannelDraft(office, () => ({ text: "about the desk" }));
    speak(garden, " spoken later ");
    expect(channelDraft(garden).text).toBe("typed first\n\nspoken later");
    expect(channelDraft(office).text).toBe("about the desk");
  });

  it("separates the same channel id of two bridges", () => {
    updateChannelDraft(channelVoiceKey("one", "phone"), () => ({ text: "a" }));
    expect(channelDraft(channelVoiceKey("two", "phone")).text).toBe("");
  });

  it("keeps replacement text typed after reopening during a pending send", () => {
    const sent = { text: "previous draft", files: [], reply: null };
    expect(withoutSent({ ...sent, text: "new draft" }, sent).text).toBe(
      "new draft",
    );
  });
  it("forgets drafts for the removed bridge only", () => {
    const one = channelVoiceKey("one", "c"),
      another = channelVoiceKey("one-more", "c");
    speak(one, "private");
    speak(another, "other");
    clearChannelDrafts("one");
    expect(channelDraft(one).text).toBe("");
    expect(channelDraft(another).text).toBe("other");
    clearChannelDrafts();
    expect(channelDraft(another).text).toBe("");
  });
  it("is empty after sending", () => {
    const sent = {
      text: " hello \n",
      files: [file("a")],
      reply: { author: "You", text: "x" },
    };
    expect(withoutSent(sent, sent)).toEqual({
      text: "",
      files: [],
      reply: null,
    });
  });

  it("keeps a transcript and an upload that arrive while a message is saved", () => {
    const a = file("a");
    const b = file("b");
    const sent = { text: "hello \n", files: [a], reply: null };
    const now = {
      text: appendTranscript(sent.text, "and this"),
      files: [a, b],
      reply: null,
    };
    expect(withoutSent(now, sent)).toEqual({
      text: "and this",
      files: [b],
      reply: null,
    });
  });
});
