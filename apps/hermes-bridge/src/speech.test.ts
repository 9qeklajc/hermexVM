import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadBridgeRuntimeConfig } from "./config.js";
import { SpeechService } from "./speech.js";
import { registerSpeechTools } from "./speech-tools.js";

const matilde = { id: "matilde", name: "Matilde", languages: ["de", "en"] };
const request = {
  requestId: "r1",
  text: "Geheimer Satz.",
  lang: "de",
  voice: "matilde",
};
const respond = (body: BodyInit, status = 200, headers = {}) =>
  new SpeechService({
    serviceUrl: "http://speech.test/",
    fetch: async () => new Response(body, { status, headers }),
  });

let http: Server | undefined;
afterEach(() => {
  vi.restoreAllMocks();
  http?.closeAllConnections();
  http?.close();
});

describe("speech capabilities", () => {
  it("offers the voices of the service", async () => {
    const speech = respond(JSON.stringify({ voices: [matilde, { id: 1 }] }));
    expect(await speech.capabilities()).toEqual({
      available: true,
      voices: [matilde],
      maxChars: 400,
    });
  });

  it.each([
    ["disabled", new SpeechService()],
    ["service-unavailable", respond("", 500)],
    ["service-unavailable", respond("no json")],
    ["no-voices", respond("{}")],
  ])("is not available: %s", async (reason, speech) => {
    expect(await speech.capabilities()).toMatchObject({
      available: false,
      voices: [],
      reason,
    });
  });

  it("notices a service that starts after the bridge", async () => {
    let up = false;
    const speech = new SpeechService({
      serviceUrl: "http://speech.test",
      fetch: async () => {
        if (!up) throw new TypeError("fetch failed");
        return new Response(JSON.stringify({ voices: [matilde] }));
      },
    });
    expect((await speech.capabilities()).available).toBe(false);
    up = true;
    expect((await speech.capabilities()).available).toBe(true);
  });
});

describe("speech synthesis", () => {
  it("returns the audio of one sentence", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(
      async () =>
        new Response("OggS-audio", { headers: { "x-audio-seconds": "1.50" } }),
    );
    const speech = new SpeechService({ serviceUrl: "http://s.test/", fetch });
    expect(await speech.synthesize(request)).toEqual({
      status: "ok",
      requestId: "r1",
      mimeType: "audio/ogg",
      contentBase64: Buffer.from("OggS-audio").toString("base64"),
      durationSeconds: 1.5,
    });
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe("http://s.test/speak");
    expect(JSON.parse(String(init?.body))).toEqual({
      text: "Geheimer Satz.",
      lang: "de",
      voice: "matilde",
    });
  });

  it.each([
    [503, '{"code":"BUSY"}', "BUSY", true],
    [504, "{}", "TIMEOUT", true],
    [413, "{}", "INVALID_TEXT", false],
    [400, '{"code":"UNSUPPORTED"}', "UNSUPPORTED", false],
    [500, "boom", "SYNTHESIS_FAILED", true],
    [200, "<html>", "SYNTHESIS_FAILED", true],
    [200, "OggS" + "x".repeat(37_000), "SYNTHESIS_FAILED", true],
  ])("maps %i %s", async (status, body, code, retryable) => {
    expect(await respond(body, status).synthesize(request)).toMatchObject({
      status: "error",
      requestId: "r1",
      code,
      retryable,
    });
  });

  it("reports a missing service and a text that is too long", async () => {
    const down = new SpeechService({
      serviceUrl: "http://speech.test",
      fetch: async () => {
        throw new TypeError("fetch failed");
      },
    });
    const code = async (speech: SpeechService, text = "Hallo") =>
      speech.synthesize({ ...request, text });
    expect(await code(down)).toMatchObject({ code: "UNSUPPORTED" });
    expect(await code(new SpeechService())).toMatchObject({
      code: "UNSUPPORTED",
    });
    expect(await code(down, "a".repeat(401))).toMatchObject({
      code: "INVALID_TEXT",
    });
  });

  it("closes the connection on cancel and on timeout", async () => {
    let closed = 0;
    let arrived = () => {};
    http = createServer((req) => {
      req.resume();
      req.socket.on("close", () => closed++);
      arrived();
    });
    await new Promise<void>((done) => http!.listen(0, "127.0.0.1", done));
    const { port } = http.address() as AddressInfo;
    const serviceUrl = `http://127.0.0.1:${port}`;

    const cancel = new AbortController();
    arrived = () => cancel.abort();
    expect(
      await new SpeechService({ serviceUrl }).synthesize(request, {
        signal: cancel.signal,
      }),
    ).toMatchObject({ code: "CANCELLED" });
    await vi.waitFor(() => expect(closed).toBe(1));

    arrived = () => {};
    expect(
      await new SpeechService({ serviceUrl, timeoutMs: 50 }).synthesize(
        request,
      ),
    ).toMatchObject({ code: "TIMEOUT", retryable: true });
    await vi.waitFor(() => expect(closed).toBe(2));
  });

  it("never logs the text", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    await respond("OggS").synthesize(request);
    await respond(request.text, 500).synthesize(request);
    const lines = JSON.stringify([log.mock.calls, error.mock.calls]);
    expect(lines).toContain("chars=14");
    expect(lines).not.toContain("Geheim");
  });
});

describe("speech tools", () => {
  type Handler = (args: unknown, extra: unknown) => Promise<unknown>;
  const register = (speech: Pick<SpeechService, "synthesize">) => {
    const tools = new Map<string, Handler>();
    registerSpeechTools(
      {
        registerTool: (name: string, _config: unknown, handler: Handler) =>
          tools.set(name, handler),
      } as unknown as McpServer,
      { capabilities: vi.fn(), ...speech },
    );
    return (name: string, args: unknown, clientPubkey: string) =>
      tools.get(name)!(args, {
        signal: new AbortController().signal,
        _meta: { clientPubkey },
      });
  };
  const failed = (code: "BUSY" | "CANCELLED") => ({
    status: "error" as const,
    ...{ requestId: "r1", code, message: "", retryable: false },
  });

  it("returns a failure as a result, because the client needs the code", async () => {
    const call = register({ synthesize: async () => failed("BUSY") });
    const result = await call("hermes.speech.synthesize", request, "a");
    expect(result).toMatchObject({ structuredContent: { code: "BUSY" } });
    expect(result).not.toHaveProperty("isError");
  });

  it("lets only the same client cancel a request", async () => {
    let aborted = false;
    const call = register({
      synthesize: (_request, { signal } = {}) =>
        new Promise((resolve) =>
          signal!.addEventListener("abort", () => {
            aborted = true;
            resolve(failed("CANCELLED"));
          }),
        ),
    });
    const speaking = call("hermes.speech.synthesize", request, "a");
    await call("hermes.speech.cancel", { requestId: "r1" }, "b");
    await call("hermes.speech.cancel", { requestId: "other" }, "a");
    expect(aborted).toBe(false);
    await call("hermes.speech.cancel", { requestId: "r1" }, "a");
    expect(await speaking).toMatchObject({
      structuredContent: { code: "CANCELLED" },
    });
    await call("hermes.speech.cancel", { requestId: "r1" }, "a");
  });
});

it("reads the service URL from the environment", () => {
  const env = {
    HERMES_BRIDGE_PRIVATE_KEY: "1".repeat(64),
    HERMES_BRIDGE_RELAYS: "wss://relay.example",
    CONTEXCGI_ALLOWED_NPUBS: "2".repeat(64),
  };
  expect(loadBridgeRuntimeConfig(env).speech.serviceUrl).toBeUndefined();
  const url = "http://127.0.0.1:8021";
  expect(
    loadBridgeRuntimeConfig({ ...env, HERMES_SPEECH_SERVICE_URL: `${url}/` })
      .speech.serviceUrl,
  ).toBe(url);
  expect(() =>
    loadBridgeRuntimeConfig({ ...env, HERMES_SPEECH_SERVICE_URL: "nope" }),
  ).toThrow("HERMES_SPEECH_SERVICE_URL");
});
