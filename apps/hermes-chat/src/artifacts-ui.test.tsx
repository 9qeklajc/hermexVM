// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { act, useSyncExternalStore } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type {
  HermesArtifact,
  HermesArtifactsInput,
  HermesArtifactsResult,
  HermesChannelMessage,
} from "@contexcgi/protocol";
import type { ArtifactsView } from "./lib/artifacts";
import {
  ChannelSync,
  openChannelDatabase,
  type ChannelClient,
} from "./lib/channel";
import type { Screen } from "./lib/navigation";
import { ArtifactsScreen } from "./screens/Artifacts";

const mocks = vi.hoisted(() => ({
  client: null as object | null,
  bridge: "one",
  engine: null as unknown,
  activity: {} as object,
  nav: { stack: [], push: vi.fn(), replaceTop: vi.fn(), reset: vi.fn() },
}));
vi.mock("./lib/store", () => ({
  useNav: () => mocks.nav,
  useActivity: () => mocks.activity,
  useConnectionState: () => ({
    client: mocks.client,
    activeBridgeId: mocks.bridge,
    activeBridgeName: mocks.bridge,
  }),
}));
vi.mock("./lib/channel-context", () => ({
  useChannel: () => {
    const engine = mocks.engine as ChannelSync;
    const state = useSyncExternalStore(engine.subscribe, engine.snapshot);
    return { engine, namespace: mocks.bridge, state, active: true };
  },
}));

const DAY = 86_400_000;
const chatFile = (
  name: string,
  day: number,
  change: Partial<HermesArtifact> = {},
): HermesArtifact => ({
  ...{ key: name, name, from: "agent", at: day * DAY, state: "available" },
  ...{ fileId: name, sizeBytes: 2_000 },
  chat: {
    ...{ agentId: "default", chatId: "s1", title: "Trip", source: "contextvm" },
  },
  find: { digest: `digest of ${name}`, text: name },
  ...change,
});
const channelFile = (
  seq: number,
  name: string,
  day: number,
): HermesChannelMessage => ({
  ...{ seq, id: `m${seq}`, from: "client", channel: "phone", text: "" },
  at: day * DAY,
  files: [{ name, mimeType: "", sizeBytes: 5, sha256: "0".repeat(64) }],
});

let root: Root;
let box: HTMLElement;
let databases = 0;
let messages: HermesChannelMessage[];
const listArtifacts =
  vi.fn<(input: HermesArtifactsInput) => Promise<HermesArtifactsResult>>();
const getFile = vi.fn();
const readFile = vi.fn();

/** A bridge whose channel history arrives in pages of two. */
function connect(bridge = "one") {
  mocks.bridge = bridge;
  const engine = new ChannelSync(
    openChannelDatabase(`artifacts-${++databases}`),
  );
  const client = {
    listAgents: async () => [{ id: "default", name: "Hermes" }],
    syncChannel: async (after: number) => ({
      storeId: bridge,
      latestSeq: messages.at(-1)?.seq ?? 0,
      messages: messages.filter(({ seq }) => seq > after).slice(0, 2),
    }),
    ...{ listArtifacts, getFile, readFile },
  };
  engine.setClient(client as unknown as ChannelClient);
  mocks.engine = engine;
  mocks.client = client;
  return engine;
}
let queries: QueryClient;
const settle = () =>
  act(async () => {
    await new Promise((done) => setTimeout(done, 60));
  });
const show = async (view?: ArtifactsView) => {
  await act(async () =>
    root.render(
      <QueryClientProvider client={queries}>
        <ArtifactsScreen view={view} />
      </QueryClientProvider>,
    ),
  );
  await settle();
};
const rows = () =>
  [...box.querySelectorAll(".artifact-row .row-title")].map(
    (row) => row.textContent,
  );
const button = (text: string) =>
  [...box.querySelectorAll("button")].find((node) =>
    node.textContent!.includes(text),
  )!;
const tap = async (text: string) => {
  await act(async () => button(text).click());
  await settle();
};

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  queries = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  mocks.activity = { snapshotSeq: 0, lastCompleted: null };
  mocks.nav.push.mockReset();
  mocks.nav.replaceTop.mockReset();
  getFile.mockReset().mockImplementation(() => new Promise(() => {}));
  readFile.mockReset();
  messages = [];
  listArtifacts
    .mockReset()
    .mockImplementation(async () => ({ items: [], latest: 0 }));
  box = document.createElement("div");
  document.body.append(box);
  root = createRoot(box);
});
afterEach(async () => {
  await act(async () => root.unmount());
  box.remove();
  vi.unstubAllGlobals();
});
const serve = (...pages: HermesArtifact[][]) =>
  listArtifacts.mockImplementation(async ({ agentId, before, after }) => {
    if (!agentId || after !== undefined) return { items: [], latest: 9 };
    const index = before === undefined ? 0 : pages.length - before;
    const left = pages.length - index - 1;
    return {
      ...{ items: pages[index]!, latest: 9 },
      ...(left
        ? { nextBefore: left, searchedTo: pages[index]!.at(-1)?.at ?? 50 * DAY }
        : {}),
    };
  });

it("lists all pages of channels and chats together, without loading a file", async () => {
  messages = [
    channelFile(1, "first.pdf", 1),
    channelFile(2, "plain.txt", 3),
    channelFile(3, "last.png", 9),
  ];
  serve([chatFile("new.png", 8)], [], [chatFile("oldest.pdf", 0.5)]);
  connect();
  await show();
  expect(rows()).toEqual([
    ...["last.png", "new.png", "plain.txt", "first.pdf", "oldest.pdf"],
  ]);
  expect(box.textContent).toContain("That is everything");
  expect(getFile).not.toHaveBeenCalled();
  expect(readFile).not.toHaveBeenCalled();
});

it("searches by name, type and chat, also on the bridge", async () => {
  messages = [channelFile(1, "a.pdf", 1), channelFile(2, "b.png", 2)];
  connect();
  await show();
  await tap("Documents");
  expect(rows()).toEqual(["a.pdf"]);
  expect(listArtifacts).toHaveBeenLastCalledWith({ kind: "document" });
  await tap("All");
  const input = box.querySelector("input")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )!.set!.call(input, "B.p");
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await new Promise((done) => setTimeout(done, 400));
  });
  await settle();
  expect(rows()).toEqual(["b.png"]);
  expect(listArtifacts).toHaveBeenCalledWith({
    ...{ agentId: "default", query: "B.p" },
  });
  // In one channel the bridge has nothing to search.
  listArtifacts.mockClear();
  const select = box.querySelector("select")!;
  await act(async () => {
    select.value = '{"channel":"phone"}';
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await settle();
  expect(rows()).toEqual(["b.png"]);
  expect(listArtifacts).not.toHaveBeenCalled();
});

it("shows date, source and why a file cannot be opened", async () => {
  serve([
    chatFile("gone.pdf", 5, { state: "missing", fileId: undefined }),
    chatFile("host.txt", 4, { state: "host", fileId: undefined }),
    chatFile("old.zip", 3, {
      chat: {
        ...{ agentId: "default", chatId: "s2", title: "", source: "telegram" },
        archived: true,
      },
    }),
  ]);
  connect();
  await show();
  const text = [...box.querySelectorAll(".artifact-row")].map(
    (row) => row.textContent,
  );
  expect(text[0]).toMatch(/Received · No longer available.*Trip/);
  expect(text[1]).toContain("Only on the bridge’s computer");
  expect(text[2]).toContain("Untitled chat · archived");
  await tap("gone.pdf");
  const sheet = () => box.querySelector('[role="dialog"]')!.textContent;
  expect(sheet()).toContain("It was deleted or has expired");
  expect(getFile).not.toHaveBeenCalled();
  await tap("Close");
  // It was there when it was listed, but is not any more.
  getFile.mockRejectedValue(new Error("File not found: old.zip"));
  await tap("old.zip");
  expect(sheet()).toContain("It was deleted or has expired");
  await tap("Close");
  getFile.mockResolvedValue({
    ...{ sizeBytes: 2_000, sha256: "1".repeat(64), mimeType: "" },
  });
  await tap("old.zip");
  expect(sheet()).toContain("Download");
  expect(readFile).not.toHaveBeenCalled();
});

it("opens the message a file came with and remembers the list", async () => {
  messages = [channelFile(7, "a.pdf", 1)];
  serve([chatFile("b.png", 2)]);
  connect();
  await show();
  await tap("b.png");
  await tap("Show in chat");
  expect(mocks.nav.push).toHaveBeenLastCalledWith({
    ...{ kind: "chat", agentId: "default", agentName: "Hermes" },
    ...{ chatId: "s1", title: "Trip" },
    find: { digest: "digest of b.png", text: "b.png" },
  } satisfies Screen);
  await tap("a.pdf");
  await tap("Show in channel");
  expect(mocks.nav.push).toHaveBeenLastCalledWith({
    ...{ kind: "channel", channel: "phone", seq: 7 },
  });
  expect(mocks.nav.replaceTop.mock.lastCall![0]).toMatchObject({
    kind: "artifacts",
    view: { shown: 40, scroll: 0 },
  });
});

it("adds new files from a channel and from a finished turn", async () => {
  messages = [channelFile(1, "a.pdf", 1)];
  serve([chatFile("b.png", 2)]);
  const engine = connect();
  await show();
  messages.push(channelFile(2, "live.png", 5));
  await act(async () => engine.trigger());
  await settle();
  expect(rows()).toEqual(["live.png", "b.png", "a.pdf"]);
  listArtifacts.mockImplementation(async ({ agentId, after }) => ({
    items: agentId && after === 9 ? [chatFile("turn.png", 6)] : [],
    latest: 10,
  }));
  mocks.activity = {
    snapshotSeq: 0,
    lastCompleted: { agentId: "default", chatId: "s1", seq: 1 },
  };
  await show();
  expect(rows()).toEqual(["turn.png", "live.png", "b.png", "a.pdf"]);
});

it("shows nothing of one bridge after switching to another", async () => {
  messages = [channelFile(1, "private.pdf", 1)];
  serve([chatFile("secret.png", 2)]);
  connect("one");
  await show();
  expect(rows()).toEqual(["secret.png", "private.pdf"]);
  // The same agent and the same search, but no answer from there yet.
  messages = [];
  listArtifacts.mockImplementation(() => new Promise(() => {}));
  connect("two");
  await show();
  expect(rows()).toEqual([]);
  expect(box.textContent).not.toMatch(/private|secret|Trip/);
});

it("lists the channels offline and explains what is missing", async () => {
  messages = [channelFile(1, "a.pdf", 1)];
  serve([chatFile("b.png", 2)]);
  connect();
  await show();
  mocks.client = null;
  await show();
  expect(rows()).toEqual(["a.pdf"]);
  expect(box.textContent).toContain("Offline: files from agent chats");
  expect(box.textContent).not.toContain("That is everything");
});

it("works with a bridge that cannot list files, or refuses to", async () => {
  messages = [channelFile(1, "a.pdf", 1)];
  listArtifacts.mockRejectedValue(
    new Error("Tool hermes.artifacts.list not found"),
  );
  connect();
  await show();
  expect(rows()).toEqual(["a.pdf"]);
  expect(box.textContent).toContain("Update the bridge");
  listArtifacts.mockRejectedValue(new Error("Unauthorized"));
  connect("two");
  await show();
  expect(rows()).toEqual(["a.pdf"]);
  expect(box.textContent).toContain("could not be searched");
  serve([chatFile("b.png", 2)]);
  await tap("Retry");
  expect(rows()).toEqual(["b.png", "a.pdf"]);
});
