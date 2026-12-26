import { describe, expect, it, vi } from "vitest";
import type {
  HermesArtifact,
  HermesArtifactsInput,
  HermesArtifactsResult,
  HermesChannelMessage,
} from "@contexcgi/protocol";
import {
  channelArtifacts,
  ConversationArtifacts,
  filterArtifacts,
  mergeArtifacts,
  type ArtifactSearch,
} from "./artifacts";
import { MAIN_CHANNEL } from "./channel";

const item = (name: string, at: number): HermesArtifact => ({
  ...{ key: name, name, from: "agent", at, state: "available", fileId: name },
});
const names = (items: { name: string }[]) => items.map(({ name }) => name);

/** One message per file; pages of `size`, as the bridge cuts them. */
function bridge(files: Record<string, HermesArtifact[]>, size = 2) {
  const listArtifacts = vi.fn(
    async (input: HermesArtifactsInput): Promise<HermesArtifactsResult> => {
      const all = files[input.agentId ?? ""] ?? [];
      const { before = Infinity, after = 0 } = input;
      const found = all
        .filter(({ at }) => at < before && at > after)
        .sort((a, b) => b.at - a.at);
      const items = found.slice(0, size);
      const last = items.at(-1)?.at;
      return {
        items,
        latest: Math.max(0, ...all.map(({ at }) => at)),
        ...(found.length > size ? { nextBefore: last, searchedTo: last } : {}),
      };
    },
  );
  return { listArtifacts };
}
const search = (
  client: ReturnType<typeof bridge>,
  agents: string[],
  filter: ArtifactSearch = {},
) => new ConversationArtifacts(client, agents, filter, () => {});
const shown = (from: ConversationArtifacts) =>
  names(mergeArtifacts([], from.list(), from.searchedTo));

describe("search in the bridge's conversations", () => {
  it("shows nothing out of order while the sources are at different ages", async () => {
    const client = bridge({
      a: [item("a9", 9), item("a8", 8), item("a7", 7), item("a1", 1)],
      b: [item("b6", 6), item("b2", 2)],
    });
    const files = search(client, ["a", "b"]);
    await files.more();
    expect(files.started).toBe(true);
    // `a` is only known back to 8, so b6 has to wait.
    expect(shown(files)).toEqual(["a9", "a8"]);
    await files.more();
    expect(files.done).toBe(true);
    expect(shown(files)).toEqual(["a9", "a8", "a7", "b6", "b2", "a1"]);
    await files.more();
    expect(client.listArtifacts).toHaveBeenCalledTimes(4);
  });

  it("adds what is new once and keeps its place in the old pages", async () => {
    const files = { a: [item("a3", 3), item("a2", 2), item("a1", 1)] };
    const client = bridge(files);
    const found = search(client, ["a"]);
    await found.more();
    files.a.push(item("a4", 4), item("a5", 5), item("a6", 6));
    await Promise.all([found.refresh("a"), found.refresh("a")]);
    expect(shown(found)).toEqual(["a6", "a5", "a4", "a3", "a2"]);
    await found.refresh("other");
    await found.more();
    expect(shown(found)).toEqual(["a6", "a5", "a4", "a3", "a2", "a1"]);
  });

  it("searches on when one agent fails, and retries that one", async () => {
    const client = bridge({ b: [item("b1", 1)] });
    const works = client.listArtifacts.getMockImplementation()!;
    client.listArtifacts.mockImplementation(async (input) => {
      if (input.agentId === "a") throw new Error("Database is locked");
      return works(input);
    });
    const found = search(client, ["a", "b"]);
    await found.more();
    expect(found.error).toBe("Database is locked");
    expect(found.pending).toBe(false);
    expect(found.done).toBe(false);
    expect(shown(found)).toEqual(["b1"]);
    client.listArtifacts.mockImplementation(works);
    found.retry();
    await vi.waitFor(() => expect(found.done).toBe(true));
  });

  it("knows an older bridge, and asks for nothing in a channel", async () => {
    const client = bridge({});
    client.listArtifacts.mockRejectedValue(
      new Error("Tool hermes.artifacts.list not found"),
    );
    const found = search(client, ["a"]);
    await found.more();
    expect([found.unsupported, found.done, found.error]).toEqual([
      ...[true, true, undefined],
    ]);
    client.listArtifacts.mockClear();
    const channel = search(client, ["a"], { place: { channel: "phone" } });
    await channel.more();
    expect(channel.done).toBe(true);
    expect(client.listArtifacts).not.toHaveBeenCalled();
  });

  it("asks for one chat only and drops answers after it was closed", async () => {
    const client = bridge({ a: [item("a1", 1)] });
    const found = search(client, ["a", "b"], {
      ...{ query: "x", kind: "image" },
      place: { agentId: "a", chatId: "s1" },
    });
    const loading = found.more();
    found.close();
    await loading;
    expect(found.list()).toEqual([]);
    expect(client.listArtifacts.mock.calls).toEqual([
      [{ agentId: "a", chatId: "s1", query: "x", kind: "image" }],
    ]);
  });
});

describe("files in channels", () => {
  const file = (name: string, mimeType = "") => ({
    ...{ name, mimeType, sizeBytes: 1, sha256: "0".repeat(64) },
  });
  const message = (
    seq: number,
    change: Partial<HermesChannelMessage>,
  ): HermesChannelMessage => ({
    ...{ seq, id: `m${seq}`, from: "agent", at: seq, text: "", files: [] },
    ...change,
  });
  const garden = {
    ...{ id: "garden", name: "Garden", purpose: "", createdAt: 1, seq: 1 },
    createdBy: "user" as const,
    archivedAt: 5,
  };
  const items = channelArtifacts(
    [
      message(1, { files: [file("a.pdf"), file("a.pdf")] }),
      message(2, {
        ...{ channel: "garden", from: "client" },
        files: [file("rose.jpg", "image/jpeg")],
      }),
      message(3, { text: "![Map](https://example.org/map.png) MEDIA:/x.png" }),
    ],
    [MAIN_CHANNEL, garden],
  );

  it("come from every channel, archived ones too, newest first", () => {
    expect(
      items.map(({ name, state, channel }) => [name, state, channel?.name]),
    ).toEqual([
      ["map.png", "link", MAIN_CHANNEL.name],
      ["rose.jpg", "available", "Garden"],
      ["a.pdf", "available", MAIN_CHANNEL.name],
      ["a.pdf", "available", MAIN_CHANNEL.name],
    ]);
    expect(items[1]!.channel).toMatchObject({ archived: true, seq: 2 });
    expect(new Set(items.map(({ key }) => key)).size).toBe(4);
  });

  it("are filtered by name, type and chat", () => {
    const found = (filter: ArtifactSearch) =>
      names(filterArtifacts(items, filter));
    expect(found({ query: "ROSE" })).toEqual(["rose.jpg"]);
    expect(found({ kind: "document" })).toEqual(["a.pdf", "a.pdf"]);
    expect(found({ place: { channel: "garden" } })).toEqual(["rose.jpg"]);
    expect(found({ place: { agentId: "a" } })).toEqual([]);
  });
});
