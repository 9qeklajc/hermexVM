import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HermesDirectTicket } from "@contexcgi/protocol";
import type { HermesDirectPort, HermesTransferMode } from "./direct.js";
import { HermesChatClient } from "./hermes.js";

const CHUNK = 1024;
const TOTAL = 200;
const TICKET: HermesDirectTicket = {
  host: "fd00::1",
  port: 9000,
  ticket: "t",
  secret: "s",
  expiresInMs: 600_000,
};

/** A bridge that keeps chunks, reached over both routes. */
function setup({
  open = TICKET,
}: { open?: HermesDirectTicket | string | null } = {}) {
  const chunks = new Map<number, number>();
  const calls: string[] = [];
  let mode: HermesTransferMode = "auto";
  const store = (index: number) =>
    chunks.set(index, (chunks.get(index) ?? 0) + 1);
  const port = {
    mode: () => mode,
    address: vi.fn<HermesDirectPort["address"]>(() => null),
    announced: vi.fn(),
    network: vi.fn(async (): Promise<string | null> => "vpn-1"),
    probe: vi.fn<HermesDirectPort["probe"]>(async () => {}),
    send: vi.fn<HermesDirectPort["send"]>(async (_ticket, first, bytes) => {
      for (let i = 0; i < bytes.length / CHUNK; i++) store(first + i);
    }),
  };
  const client = new HermesChatClient({
    privateKey: "1".repeat(64),
    serverPubkey: "2".repeat(64),
    relays: ["ws://127.0.0.1:1"],
    direct: port,
  });
  const callTool = async ({
    name,
    arguments: args,
  }: {
    name: string;
    arguments: Record<string, unknown>;
  }) => {
    const tool = name.split(".").at(-1)!;
    calls.push(tool);
    const reply = (structuredContent: object) => ({ structuredContent });
    if (tool === "open") {
      if (typeof open === "string") {
        const text = open === "unknown" ? `Tool ${name} not found` : open;
        return { isError: true, content: [{ type: "text", text }] };
      }
      return reply({ ticket: open });
    }
    if (tool === "init")
      return reply({
        uploadId: "u",
        chunkSizeBytes: CHUNK,
        totalChunks: TOTAL,
        expiresAt: Date.now() + 1e6,
      });
    if (tool === "chunk") store(args.index as number);
    if (tool === "status")
      return reply({ receivedChunkIndices: [...chunks.keys()] });
    if (tool === "finalize") {
      expect(chunks.size).toBe(TOTAL);
      return reply({ file: { id: "voice.webm" } });
    }
    if (tool === "transcribe_file")
      return reply({ status: "ok", transcript: "hi", durationSeconds: 1 });
    return reply({});
  };
  Object.assign(client, { mcpClient: { callTool, close: async () => {} } });
  const routes: (string | undefined)[] = [];
  const upload = (options = {}) =>
    client.uploadFile(
      { filename: "voice.webm", data: new Uint8Array(CHUNK * TOTAL) },
      (state) => state.phase === "uploading" && routes.push(state.route),
      options,
    );
  return {
    ...{ client, port, calls, chunks, upload, routes },
    setMode: (next: HermesTransferMode) => (mode = next),
    count: (tool: string) => calls.filter((name) => name === tool).length,
    once: () => expect([...chunks.values()].every((n) => n === 1)).toBe(true),
  };
}

beforeEach(() => void vi.useFakeTimers({ toFake: ["Date"] }));
afterEach(() => void vi.useRealTimers());

/** How errors arrive from the app's native code. */
const native = (code: string) => Object.assign(new Error("stopped"), { code });

describe("an address set by the user", () => {
  const at = (host: string, port: number) => ({ ...TICKET, host, port });

  it("changes where the app connects, and nothing else", async () => {
    const test = setup();
    test.port.address.mockReturnValue({ host: "fd00::2", port: 13010 });
    await test.upload();
    expect(test.port.probe).toHaveBeenCalledWith(at("fd00::2", 13010));
    expect(test.port.send.mock.calls[0]![0]).toEqual(at("fd00::2", 13010));
    expect(test.port.announced).toHaveBeenCalledWith({
      host: TICKET.host,
      port: TICKET.port,
    });
    // Downloads take their ticket from the same place.
    const route = test.client.directRoute({ kind: "file", id: "a" })!;
    expect(await route.next(1e6)).toEqual(at("fd00::2", 13010));
  });

  it("uses the port of the bridge when none is given", async () => {
    const test = setup();
    test.port.address.mockReturnValue({ host: "fd00::2" });
    await test.upload();
    expect(test.port.probe).toHaveBeenCalledWith(at("fd00::2", TICKET.port));
  });

  it("may be a name, for the test, uploads and downloads", async () => {
    const test = setup();
    test.port.address.mockReturnValue({ host: "my-server.fips" });
    const named = at("my-server.fips", TICKET.port);
    expect(await test.client.testDirect()).toMatchObject({ ok: true });
    await test.upload();
    const route = test.client.directRoute({ kind: "file", id: "a" })!;
    expect(await route.next(1e6)).toEqual(named);
    for (const [ticket] of test.port.probe.mock.calls)
      expect(ticket).toEqual(named);
    expect(test.port.send.mock.calls[0]![0]).toEqual(named);
  });

  it.each(["my-server.fips", "example.com", "192.0.2.1", "fd00.fips", ""])(
    "cannot come from the bridge as a name: %s",
    async (host) => {
      const test = setup({ open: { ...TICKET, host } });
      expect(await test.client.testDirect()).toEqual({
        ok: false,
        reason: "not-offered",
      });
      await test.upload();
      expect(new Set(test.routes)).toEqual(new Set(["contextvm"]));
      expect(test.port.probe).not.toHaveBeenCalled();
      expect(test.port.announced).not.toHaveBeenCalled();
    },
  );

  it("is tried at once after a failure at another address", async () => {
    const test = setup();
    test.port.probe.mockRejectedValueOnce(native("no-answer"));
    await test.upload();
    expect(test.client.directProblem).toBe("no-answer");
    test.port.address.mockReturnValue({ host: "fd00::2" });
    expect(test.client.directProblem).toBeNull();
    test.chunks.clear();
    await test.upload();
    expect(test.routes.at(-1)).toBe("fips");
    // Removing it is a change too, also in the middle of a transfer.
    test.port.address.mockReturnValue(null);
    const route = test.client.directRoute({ kind: "file", id: "a" })!;
    expect(await route.next(1e6)).toEqual(TICKET);
    test.port.address.mockReturnValue({ host: "fd00::3" });
    expect(await route.next(1e6)).toEqual(at("fd00::3", TICKET.port));
  });
});

describe("the connection test", () => {
  it("measures the round trip and leaves nothing on the bridge", async () => {
    const test = setup();
    expect(await test.client.testDirect()).toEqual({
      ok: true,
      ms: expect.any(Number),
    });
    expect(test.port.probe).toHaveBeenCalledTimes(2);
    expect(test.calls).toEqual(["init", "open", "cancel"]);
  });

  it.each([
    "name-not-found",
    "no-route",
    "not-allowed",
    "no-answer",
    "refused",
    "wrong-host",
    "failed",
  ])("passes on what the device says: %s", async (reason) => {
    const test = setup();
    test.port.probe.mockRejectedValue(native(reason));
    expect(await test.client.testDirect()).toEqual({ ok: false, reason });
  });

  it("tells the steps before the connection apart", async () => {
    const reason = async (test: ReturnType<typeof setup>) => {
      const result = await test.client.testDirect();
      expect(test.port.probe).not.toHaveBeenCalled();
      return result.ok || result.reason;
    };
    const noVpn = setup();
    noVpn.port.network.mockResolvedValue(null);
    expect(await reason(noVpn)).toBe("no-vpn");
    expect(noVpn.calls).toEqual([]);
    const old = setup({ open: "unknown" });
    expect(await reason(old)).toBe("not-offered");
    expect(old.count("cancel")).toBe(1);
    expect(await reason(setup({ open: null }))).toBe("not-listening");
    expect(await reason(setup({ open: "Request timed out" }))).toBe(
      "no-ticket",
    );
  });

  it("does not take unknown errors for a known reason", async () => {
    const test = setup();
    test.port.probe.mockRejectedValue(native("ERR_SECRET"));
    expect(await test.client.testDirect()).toEqual({
      ok: false,
      reason: "failed",
    });
  });

  it("ignores an earlier failure, and ends its wait when it succeeds", async () => {
    const test = setup();
    test.port.probe.mockRejectedValueOnce(native("refused"));
    await test.upload();
    expect(test.client.directProblem).toBe("refused");
    expect(await test.client.testDirect()).toMatchObject({ ok: true });
    expect(test.client.directProblem).toBeNull();
    test.chunks.clear();
    test.routes.length = 0;
    await test.upload();
    expect(new Set(test.routes)).toEqual(new Set(["fips"]));
  });
});

describe("uploads over the direct path", () => {
  it("sends the bytes directly and only the control calls over ContextVM", async () => {
    const test = setup();
    await test.upload();
    expect(test.calls).toEqual(["init", "open", "finalize"]);
    expect(test.port.send).toHaveBeenCalledTimes(Math.ceil(TOTAL / 46));
    expect(new Set(test.routes)).toEqual(new Set(["fips"]));
    test.once();
  });

  it("goes on over ContextVM after what arrived when the path breaks off", async () => {
    const test = setup();
    const send = test.port.send.getMockImplementation()!;
    test.port.send
      .mockImplementationOnce(send)
      .mockImplementationOnce(async (ticket, first, bytes) => {
        await send(ticket, first, bytes.subarray(0, 10 * CHUNK));
        throw new Error("reset");
      });
    await test.upload();
    expect(test.count("chunk")).toBe(TOTAL - 46 - 10);
    expect(test.count("status")).toBe(1);
    expect(test.count("init")).toBe(1);
    expect(test.count("finalize")).toBe(1);
    expect(test.routes.at(-1)).toBe("contextvm");
    test.once();
  });

  it("comes back to the direct path during the same upload", async () => {
    const test = setup();
    test.port.probe.mockRejectedValueOnce(new Error("timeout"));
    const { calls } = test;
    const push = calls.push.bind(calls);
    calls.push = (name) => {
      if (name === "chunk") vi.setSystemTime(Date.now() + 1_000);
      return push(name);
    };
    await test.upload();
    expect(test.routes[0]).toBe("contextvm");
    expect(test.routes.at(-1)).toBe("fips");
    expect(test.count("chunk")).toBeLessThan(20);
    test.once();
  });

  it("submits a recording once, whatever happens on the way", async () => {
    const test = setup();
    test.port.send.mockRejectedValue(new Error("reset"));
    const contentBase64 = btoa("x".repeat(CHUNK * TOTAL));
    await expect(
      test.client.transcribeAudio({ contentBase64, mimeType: "audio/webm" }),
    ).resolves.toMatchObject({ transcript: "hi" });
    for (const tool of ["init", "finalize", "transcribe_file"])
      expect(test.count(tool)).toBe(1);
    test.once();
  });

  it("works with a bridge that does not know the direct path", async () => {
    const test = setup({ open: "unknown" });
    await test.upload();
    expect(test.count("chunk")).toBe(TOTAL);
    expect(test.count("open")).toBe(1);
    expect(test.port.probe).not.toHaveBeenCalled();
  });

  it("asks the bridge for nothing without a VPN, or when it is switched off", async () => {
    const off = setup();
    off.port.network.mockResolvedValue(null);
    await off.upload();
    const relay = setup();
    relay.setMode("contextvm");
    await relay.upload();
    expect(off.count("open") + relay.count("open")).toBe(0);
    expect(relay.port.network).not.toHaveBeenCalled();
  });

  it("remembers a missing path until the network changes", async () => {
    const test = setup();
    test.port.probe.mockRejectedValue(new Error("timeout"));
    await test.upload();
    test.chunks.clear();
    await test.upload();
    expect(test.count("open")).toBe(1);
    test.port.network.mockResolvedValue("vpn-2");
    test.port.probe.mockResolvedValue();
    test.chunks.clear();
    await test.upload();
    expect(test.count("open")).toBe(2);
    expect(test.routes.at(-1)).toBe("fips");
  });

  it("fails without the direct path when only that is allowed", async () => {
    const test = setup();
    test.setMode("fips");
    test.port.network.mockResolvedValue(null);
    await expect(test.upload()).rejects.toThrow("does not answer over FIPS");
    expect(test.count("chunk")).toBe(0);
    // Reachable, but every transfer breaks off: no endless loop.
    const broken = setup();
    broken.setMode("fips");
    broken.port.send.mockRejectedValue(new Error("reset"));
    await expect(broken.upload()).rejects.toThrow("does not answer over FIPS");
    expect(broken.port.send).toHaveBeenCalledTimes(3);
  });

  it("stops at once when it is cancelled", async () => {
    const test = setup();
    const controller = new AbortController();
    test.port.send.mockImplementationOnce(async () => {
      controller.abort();
      throw new Error("cancelled");
    });
    await expect(
      test.upload({ signal: controller.signal, preserveForResume: true }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(test.port.send).toHaveBeenCalledOnce();
    expect(test.calls).toEqual(["init", "open"]);
  });

  it("gets a new ticket before the old one expires", async () => {
    const test = setup();
    const send = test.port.send.getMockImplementation()!;
    test.port.send.mockImplementationOnce(async (...args) => {
      await send(...args);
      vi.setSystemTime(Date.now() + 9.6 * 60_000);
    });
    await test.upload();
    expect(test.count("open")).toBe(2);
    expect(test.count("chunk")).toBe(0);
  });

  it("does not bother with the direct path for a few bytes", async () => {
    const test = setup();
    await test.client
      .uploadFile({ filename: "a", data: new Uint8Array(CHUNK) })
      .catch(() => undefined);
    expect(test.count("open")).toBe(0);
  });
});
