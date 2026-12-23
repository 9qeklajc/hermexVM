import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type {
  HermesChatCompressResult,
  HermesChatContextResult,
} from "@contexcgi/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chatContext, registerContextTools } from "./context-tools.js";
import { ContextWindows } from "./context-window.js";
import { GatewayRpcError, type HermesGateway } from "./gateway.js";

const breakdown = {
  model: "opus",
  context_max: 1_000_000,
  context_used: 90_000,
  context_source: "provider_usage",
  estimated_total: 22_000,
  categories: [
    { id: "system_prompt", tokens: 4_000 },
    { id: "skills", tokens: 1_000 },
    { id: "tool_definitions", tokens: 7_000 },
    { id: "mcp", tokens: 2_000 },
    { id: "conversation", tokens: 8_000 },
  ],
};

describe("chat context", () => {
  const parts = {
    conversation: 8_000,
    tools: 9_000,
    instructions: 5_000,
    memory: 0,
  };

  it("passes on the provider's figure for the model that answered last", () => {
    expect(chatContext(breakdown, "opus")).toEqual({
      used: 90_000,
      size: 1_000_000,
      model: "opus",
      parts,
    });
  });

  it("falls back to Hermes' own estimate, and says so", () => {
    const estimate = { used: 22_000, estimated: true };
    expect(chatContext(breakdown, "sol")).toMatchObject(estimate);
    expect(
      chatContext({ ...breakdown, context_source: "local_estimate" }, "opus"),
    ).toMatchObject(estimate);
  });

  it("knows nothing until Hermes has loaded the conversation", () => {
    expect(
      chatContext({ categories: [], context_max: 0, context_used: 0 }),
    ).toEqual({});
  });
});

describe("compressing a chat", () => {
  let home: string;
  let running = false;
  const request = vi.fn<HermesGateway["request"]>();
  const tools = new Map<
    string,
    (args: object) => Promise<{ structuredContent: object }>
  >();
  const compress = async (stop?: boolean) =>
    (
      await tools.get("hermes.chat.compress")!({
        agentId: "default",
        chatId: "c",
        stop,
      })
    ).structuredContent as HermesChatCompressResult;
  const busy = () =>
    Promise.reject(new GatewayRpcError(4009, "session busy — still replying"));
  const calls = () => request.mock.calls.map(([method]) => method);

  beforeEach(() => {
    vi.useFakeTimers();
    request.mockReset();
    running = false;
    home = mkdtempSync(join(tmpdir(), "hermex-context-tools-"));
    registerContextTools(
      {
        registerTool: (name: string, _: unknown, handler: never) =>
          tools.set(name, handler),
      } as unknown as McpServer,
      {
        gateway: { request } as unknown as HermesGateway,
        hermesHome: home,
        windows: new ContextWindows(),
        attach: () => Promise.resolve({ sid: "live1" }),
        isRunning: () => running,
      },
    );
  });
  afterEach(() => {
    vi.useRealTimers();
    rmSync(home, { recursive: true, force: true });
  });

  it("keeps the recent exchanges and returns Hermes' words", async () => {
    request.mockResolvedValue({
      summary: {
        headline: "Compressed: 24 → 18 messages",
        token_line: "~22 → ~21",
        note: null,
      },
    });
    expect(await compress()).toEqual({
      message: "Compressed: 24 → 18 messages\n~22 → ~21",
    });
    expect(request).toHaveBeenCalledExactlyOnceWith(
      "session.compress",
      { session_id: "live1", focus_topic: "here 3" },
      expect.anything(),
    );
  });

  it("never stops a running turn unasked", async () => {
    running = true;
    request.mockImplementation(busy);
    await expect(compress()).rejects.toThrow("session busy");
    expect(calls()).toEqual(["session.compress"]);
  });

  it("stops the turn once when asked to, then waits for its end", async () => {
    running = true;
    request
      .mockImplementationOnce(busy)
      .mockResolvedValueOnce({})
      .mockImplementationOnce(busy)
      .mockResolvedValue({ message: "done" });
    const result = compress(true);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await result).toEqual({ message: "done" });
    expect(calls()).toEqual([
      "session.compress",
      "session.interrupt",
      "session.compress",
      "session.compress",
    ]);
  });

  it("gives up on a turn that does not end", async () => {
    request.mockImplementation((method) =>
      method === "session.compress" ? busy() : Promise.resolve({} as never),
    );
    const failure = expect(compress(true)).rejects.toThrow("session busy");
    await vi.advanceTimersByTimeAsync(31_000);
    await failure;
  });

  it("is busy meanwhile and refuses a second run", async () => {
    let finish: (answer: object) => void = () => {};
    request.mockImplementation((method) =>
      method === "session.compress"
        ? new Promise((resolve) => (finish = resolve as never))
        : Promise.resolve(breakdown as never),
    );
    const first = compress();
    await vi.advanceTimersByTimeAsync(0);
    const context = async () =>
      (
        await tools.get("hermes.chat.context")!({
          agentId: "default",
          chatId: "c",
        })
      ).structuredContent as HermesChatContextResult;
    expect((await context()).busy).toBe(true);
    await expect(compress()).rejects.toThrow("already running");
    finish({ message: "done" });
    await first;
    expect((await context()).busy).toBe(false);
  });
});
