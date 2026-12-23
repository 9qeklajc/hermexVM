import { useSyncExternalStore } from "react";
import type { FileTransferDescriptor } from "./api";
import type { ReplyTarget } from "./chat";

export type ChannelDraft = {
  text: string;
  files: FileTransferDescriptor[];
  reply: ReplyTarget | null;
};

const EMPTY: ChannelDraft = { text: "", files: [], reply: null };
const drafts = new Map<string, ChannelDraft>();
const listeners = new Set<() => void>();

export const channelDraft = (key: string) => drafts.get(key) ?? EMPTY;

export function updateChannelDraft(
  key: string,
  change: (draft: ChannelDraft) => Partial<ChannelDraft>,
) {
  const draft = channelDraft(key);
  drafts.set(key, { ...draft, ...change(draft) });
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

/**
 * What is typed but not sent, until the app closes. It belongs to the channel
 * and not to its screen, so leaving loses nothing and a late transcript or
 * upload stays with the channel it was made for.
 */
export function useChannelDraft(key: string): ChannelDraft {
  const snapshot = () => channelDraft(key);
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

/** What remains of `now` once `sent` is saved, e.g. a transcript added since. */
export function withoutSent(
  now: ChannelDraft,
  sent: ChannelDraft,
): ChannelDraft {
  return {
    text: now.text.slice(sent.text.trimEnd().length).trimStart(),
    files: now.files.filter((file) => !sent.files.includes(file)),
    reply: now.reply === sent.reply ? null : now.reply,
  };
}
