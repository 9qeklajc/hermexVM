// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { EMPTY_CHANNEL, type ChannelSnapshot } from "./lib/channel";
import { ChannelScreen } from "./screens/Channel";
import { ChatScreen } from "./screens/Chat";
import { chatKey, savePlace, loadPlace, clearPlaces } from "./lib/places";
import { queryKeys } from "./lib/query";

const mocks = vi.hoisted(() => ({
  state: {} as unknown,
  history: vi.fn(),
  current: () => true,
  seen: vi.fn<(...args: unknown[]) => Promise<void>>(async () => {}),
  // A bridge that never answers; the test hands over the messages itself.
  client: new Proxy(
    {},
    {
      get: (_, key) =>
        key === "chatHistory" ? mocks.history : () => new Promise(() => {}),
    },
  ),
  speak: vi.fn(async () => "done"),
}));
vi.mock("./lib/speech", async () => ({
  getSpeechOutput: () => ({
    isAvailable: async () => true,
    listVoices: async () => [],
    speak: mocks.speak,
    stop: async () => {},
  }),
  speakableText: (await import("./lib/speechText")).speakableText,
}));
vi.mock("./lib/store", () => {
  const connection = () => ({
    client: mocks.client,
    waitForClient: vi.fn(),
    activeBridgeId: "bridge",
    isClientCurrent: mocks.current,
    transportReplacing: false,
  });
  return {
    activityKey: (a: string, c: string) => a + c,
    useActivity: () => ({ running: new Set(), snapshotSeq: 1 }),
    useConnection: connection,
    useConnectionState: connection,
    useNav: () => ({ stack: [], push: vi.fn(), pop: vi.fn() }),
  };
});
vi.mock("./lib/channel-context", () => {
  // Every action of the engine succeeds and does nothing.
  const engine = new Proxy({} as Record<string, unknown>, {
    get: (_, name) =>
      name === "pin"
        ? () => () => {}
        : name === "markSeen"
          ? mocks.seen
          : name === "snapshot"
            ? () => mocks.state
            : name === "subscribe"
              ? () => () => {}
              : async () => {},
  });
  return {
    useChannel: () => ({
      ...{ engine, namespace: "bridge", state: mocks.state, active: true },
    }),
  };
});

afterEach(() => {
  vi.unstubAllGlobals();
  clearPlaces("chat");
  vi.restoreAllMocks();
});

it("keeps cached history from consuming newer agent answers and stops paging", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const box = document.body.appendChild(document.createElement("div"));
  const root = createRoot(box);
  const queries = new QueryClient({
    defaultOptions: { queries: { enabled: false } },
  });
  const key = chatKey("bridge", "default", "demo");
  const page = (ordinal: number) => ({
    chatId: "demo",
    messages: [{ ordinal, role: "assistant", text: `Answer ${ordinal}` }],
    nextBeforeOrdinal: ordinal || undefined,
  });
  queries.setQueryData(queryKeys.history("bridge", "default", "demo"), page(0));
  savePlace(key, { through: 0 });
  mocks.history.mockImplementation(async (_a, _c, before) =>
    page(before === undefined ? 7 : before - 1),
  );
  try {
    await act(async () =>
      root.render(
        <QueryClientProvider client={queries}>
          <ChatScreen agentId="default" agentName="Garden" chatId="demo" />
        </QueryClientProvider>,
      ),
    );
    expect(mocks.history).toHaveBeenCalledTimes(6);
    const more = box.querySelector<HTMLButtonElement>(".reading-more button");
    expect(more?.textContent).toBe("Keep looking");
    await act(async () => more?.click());
    expect(
      box.querySelector(".new-messages")?.nextElementSibling?.textContent,
    ).toContain("Answer 1");
    expect(loadPlace(key)).toEqual({ through: 0 });
  } finally {
    await act(async () => root.unmount());
    box.remove();
  }
});

it("opens at the first unread reply, not the end of the channel", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const box = document.body.appendChild(document.createElement("div"));
  const root = createRoot(box);
  mocks.state = {
    ...EMPTY_CHANNEL,
    viewed: "phone",
    availability: "available",
    cursor: { storeId: "s", seq: 64 },
    seen: { storeId: "s", seq: 4 },
    messages: Array.from({ length: 64 }, (_, i) => ({
      seq: i + 1,
      id: String(i),
      from: "agent",
      text: `Reply ${i + 1}`,
      files: [],
      at: 0,
    })),
  };
  try {
    await act(async () =>
      root.render(
        <QueryClientProvider client={new QueryClient()}>
          <ChannelScreen id="phone" />
        </QueryClientProvider>,
      ),
    );
    const divider = box.querySelector(".new-messages");
    expect(divider?.textContent).toBe("New messages");
    expect(divider?.nextElementSibling?.textContent).toContain("Reply 5");
    expect(mocks.seen).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    box.remove();
  }
});

it("counts skipped replies as read only when the jump button is tapped", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const frames: (() => void)[] = [];
  vi.stubGlobal("requestAnimationFrame", (run: () => void) => frames.push(run));
  vi.stubGlobal("cancelAnimationFrame", () => {});
  const paint = () =>
    act(async () => {
      while (frames.length) frames.shift()!();
    });
  // Rows of 100 px in a 300 px window; jsdom has no layout of its own.
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(300);
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(6400);
  let top = 0;
  vi.spyOn(HTMLElement.prototype, "scrollTop", "get").mockImplementation(
    () => top,
  );
  vi.spyOn(HTMLElement.prototype, "scrollTop", "set").mockImplementation(
    (value) => {
      top = Math.max(0, Math.min(value, 6100));
    },
  );
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    function (this: HTMLElement) {
      const row = this.dataset.reading;
      return row === undefined
        ? new DOMRect(0, 0, 390, 300)
        : new DOMRect(0, (Number(row) - 1) * 100 - top, 390, 100);
    },
  );
  const box = document.body.appendChild(document.createElement("div"));
  const root = createRoot(box);
  mocks.seen.mockClear();
  mocks.state = {
    ...EMPTY_CHANNEL,
    viewed: "phone",
    availability: "available",
    cursor: { storeId: "s", seq: 64 },
    seen: { storeId: "s", seq: 4 },
    messages: Array.from({ length: 64 }, (_, i) => ({
      seq: i + 1,
      id: String(i),
      from: "agent",
      text: `Reply ${i + 1}`,
      files: [],
      at: 0,
    })),
  };
  try {
    await act(async () =>
      root.render(
        <QueryClientProvider client={new QueryClient()}>
          <ChannelScreen id="phone" />
        </QueryClientProvider>,
      ),
    );
    await paint();
    expect(mocks.seen).toHaveBeenCalled();
    expect(mocks.seen).not.toHaveBeenCalledWith(64, "phone", "s");
    await act(async () =>
      box.querySelector<HTMLButtonElement>(".jump-latest")!.click(),
    );
    await paint();
    expect(mocks.seen).toHaveBeenLastCalledWith(64, "phone", "s");
    // The divider still shows where the skipped replies begin.
    expect(box.querySelector(".new-messages")).not.toBeNull();
  } finally {
    await act(async () => root.unmount());
    box.remove();
  }
});

it("stays quiet when a reply arrives, also with the old switch still on", async () => {
  const stored = new Map([["speech-settings", '{"auto":true,"rate":1}']]);
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => stored.set(key, value),
    removeItem: (key: string) => stored.delete(key),
  });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  Object.defineProperty(document, "hidden", {
    configurable: true,
    get: () => false,
  });
  Element.prototype.scrollTo = vi.fn();
  Element.prototype.scrollIntoView = vi.fn();
  const box = document.body.appendChild(document.createElement("div"));
  const root = createRoot(box);
  const queries = new QueryClient({
    defaultOptions: { queries: { enabled: false } },
  });
  const connection = {
    client: mocks.client as never,
    signal: new AbortController().signal,
  };
  const show = (seq: number, texts: string[]) => {
    mocks.state = {
      ...EMPTY_CHANNEL,
      ...{ availability: "available", viewed: "phone", connection },
      cursor: { storeId: "s", seq },
      messages: texts.map((text, index) => ({
        ...{ seq: index + 1, id: `${index}`, from: "agent", text, files: [] },
        at: Date.now(),
      })),
    } as ChannelSnapshot;
    return act(async () =>
      root.render(
        <QueryClientProvider client={queries}>
          <ChannelScreen id="phone" />
        </QueryClientProvider>,
      ),
    );
  };
  const now = Date.now();
  await show(1, ["Old"]);
  // Later than the moment in which the app came to the screen.
  vi.spyOn(Date, "now").mockReturnValue(now + 60_000);
  await show(2, ["Old", "A new reply"]);
  expect(box.textContent).toContain("A new reply");
  expect(mocks.speak).not.toHaveBeenCalled();
  await act(async () => root.unmount());
  vi.restoreAllMocks();
});
