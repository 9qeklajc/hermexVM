// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { EMPTY_CHANNEL, type ChannelSnapshot } from "./lib/channel";
import { ChannelScreen } from "./screens/Channel";

const mocks = vi.hoisted(() => ({
  state: {} as unknown,
  // A bridge that never answers; the test hands over the messages itself.
  client: new Proxy({}, { get: () => () => new Promise(() => {}) }),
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
    isClientCurrent: () => true,
    transportReplacing: false,
  });
  return {
    useConnection: connection,
    useConnectionState: connection,
    useNav: () => ({ stack: [], push: vi.fn(), pop: vi.fn() }),
  };
});
vi.mock("./lib/channel-context", () => {
  // Every action of the engine succeeds and does nothing.
  const engine = new Proxy({} as Record<string, unknown>, {
    get: (_, name) =>
      name === "snapshot"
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

afterEach(() => vi.unstubAllGlobals());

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
