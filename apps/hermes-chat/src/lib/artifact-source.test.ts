import "fake-indexeddb/auto";
import { describe, expect, it, vi } from "vitest";
import type { HermesChannelMessage } from "@contexcgi/protocol";
import {
  CHANNEL_WINDOW,
  ChannelSync,
  openChannelDatabase,
  type ChannelClient,
} from "./channel";
import { downloadError, FILE_GONE } from "./channel-file";
import { findMessage, type ChatItem } from "./chat";

describe("the message a file came with", () => {
  const item = (ordinal: number, text: string): ChatItem => ({
    ...{ kind: "user", id: `${ordinal}`, text, ordinal },
    digest: `digest ${text}`,
  });
  it("is found by its digest, and by its reference only in the end", () => {
    const items = [item(1, "see a.pdf"), item(2, "a.pdf again"), item(3, "x")];
    const find = { digest: "digest see a.pdf", text: "a.pdf" };
    expect(findMessage(items, find, false)?.ordinal).toBe(1);
    const other = { ...find, digest: "older" };
    expect(findMessage(items, other, false)).toBeUndefined();
    expect(findMessage(items, other, true)?.ordinal).toBe(2);
    expect(findMessage([item(3, "x")], find, true)).toBeUndefined();
  });
});

describe("a long channel history", () => {
  it("has its files listed and its old messages reached at once", async () => {
    const total = CHANNEL_WINDOW * 4;
    const all = Array.from(
      { length: total },
      (_, index): HermesChannelMessage => ({
        ...{ seq: index + 1, id: `m${index + 1}`, from: "agent", at: index },
        channel: index % 2 ? "garden" : "phone",
        text: index === 2 ? "![x](https://example.org/x.png)" : "",
        files: [0, 1, total - 1].includes(index)
          ? [{ name: "a", mimeType: "", sizeBytes: 1, sha256: "a" }]
          : [],
      }),
    );
    const engine = new ChannelSync(openChannelDatabase("artifact-source"));
    expect(engine.snapshot().complete).toBe(false);
    engine.setClient({
      syncChannel: async (after: number) => ({
        ...{ storeId: "s", latestSeq: total },
        messages: all.slice(after, after + 50),
      }),
    } as unknown as ChannelClient);
    await engine.trigger();
    expect(engine.snapshot().complete).toBe(true);
    const seqs = async (after: number, upTo = total) =>
      (await engine.messagesWithFiles(after, upTo)).map(({ seq }) => seq);
    expect(await seqs(0)).toEqual([1, 2, 3, total]);
    expect(await seqs(3)).toEqual([total]);
    expect(await seqs(0, 2)).toEqual([1, 2]);
    expect(await seqs(total)).toEqual([]);

    expect(engine.snapshot().messages[0]!.seq).toBeGreaterThan(1);
    await engine.loadOlder(1);
    await vi.waitFor(() => expect(engine.snapshot().messages[0]!.seq).toBe(1));
    expect(engine.snapshot().messages).toHaveLength(total / 2);
  });
});

it("tells a deleted file from an interrupted download", () => {
  expect(downloadError(new Error("File not found: a"))).toBe(FILE_GONE);
  expect(downloadError(new Error("Relay not found"))).toMatch(/interrupted/);
  expect(downloadError(new Error("timeout"))).toMatch(/interrupted/);
});
