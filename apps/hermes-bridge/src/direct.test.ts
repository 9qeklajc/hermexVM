import { createHash, createHmac, randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { connect, createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileTransferRegistry } from "@contexcgi/file-transfer";
import type {
  HermesDirectTarget,
  HermesDirectTicket,
} from "@contexcgi/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChannelStore } from "./channel-store.js";
import { DirectServer, parseDirectConfig } from "./direct.js";

const MESH = "fd00::1";
const PHONE = "a".repeat(64);
const OTHER = "b".repeat(64);
const sha = (data: Buffer) => createHash("sha256").update(data).digest("hex");

async function freePort() {
  const server = createServer();
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as AddressInfo;
  await new Promise((done) => server.close(done));
  return port;
}

type Reply = { status: number; body: Buffer; proof?: string };
type Signed = Pick<HermesDirectTicket, "ticket" | "secret">;

let root: string;
let store: ChannelStore;
let files: FileTransferRegistry;
let direct: DirectServer;
let port: number;

/** One request as the app signs it; `change` breaks parts of it. */
function call(
  method: string,
  path: string,
  { ticket, secret }: Signed,
  {
    body,
    nonce = randomBytes(16).toString("hex"),
    headers = {},
    signedPath = path,
    cutAfter,
  }: {
    body?: Buffer;
    nonce?: string;
    headers?: Record<string, string>;
    signedPath?: string;
    cutAfter?: number;
  } = {},
): Promise<Reply> {
  const mac = createHmac("sha256", Buffer.from(secret, "hex"))
    .update(`${method}\n${signedPath}\n${nonce}`)
    .digest("hex");
  return new Promise((resolve, reject) => {
    const request = httpRequest(
      {
        host: "127.0.0.1",
        port,
        method,
        path,
        headers: {
          authorization: `Hermex ${ticket}:${nonce}:${mac}`,
          ...(body ? { "content-length": body.length } : {}),
          ...headers,
        },
      },
      (response) => {
        const parts: Buffer[] = [];
        response.on("data", (part: Buffer) => parts.push(part));
        response.on("error", reject);
        response.on("end", () =>
          resolve({
            status: response.statusCode!,
            body: Buffer.concat(parts),
            proof: response.headers["x-hermex-proof"] as string | undefined,
          }),
        );
      },
    );
    request.on("error", reject);
    if (cutAfter === undefined) return void request.end(body);
    request.write(body!.subarray(0, cutAfter), () =>
      setTimeout(() => request.destroy(), 50),
    );
  });
}

async function open(target: HermesDirectTarget, pubkey = PHONE) {
  const ticket = await direct.open(target, pubkey);
  expect(ticket).not.toBeNull();
  return ticket!;
}

async function startUpload(data: Buffer, pubkey = PHONE) {
  const init = await files.initUpload(
    { filename: "voice.webm", sizeBytes: data.length, sha256: sha(data) },
    pubkey,
  );
  return {
    ...init,
    target: { kind: "upload", uploadId: init.uploadId } as const,
  };
}

beforeEach(async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  root = await mkdtemp(join(tmpdir(), "hermex-direct-"));
  store = new ChannelStore(join(root, "data"), "bridge");
  files = new FileTransferRegistry({ root: join(root, "files") });
  port = await freePort();
  direct = new DirectServer(
    { host: MESH, port: 7, listenHost: "127.0.0.1", listenPort: port },
    store,
    files,
  );
  direct.listen();
  await vi.waitFor(async () =>
    expect(
      (await call("GET", "/v1/hello", { ticket: "", secret: "" })).status,
    ).toBe(401),
  );
});

afterEach(async () => {
  direct.close();
  await store.close();
  await rm(root, { recursive: true, force: true });
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("direct path configuration", () => {
  it("is off by default and accepts mesh addresses only", () => {
    expect(parseDirectConfig(undefined, " ")).toBeUndefined();
    expect(parseDirectConfig("[fd12::3]:9000", undefined)).toEqual({
      host: "fd12::3",
      port: 9000,
      listenHost: "fd12::3",
      listenPort: 9000,
    });
    expect(parseDirectConfig("[fd12::3]:9000", "127.0.0.1:9001")).toMatchObject(
      { listenHost: "127.0.0.1", listenPort: 9001 },
    );
    for (const address of [
      "[2001:db8::1]:9000",
      "[fe80::1]:9000",
      "[fc00::1]:9000",
      "[::1]:9000",
      "192.168.1.2:9000",
      "[fd12::3]",
      "[fd12::3]:0",
      "mesh.example:9000",
    ])
      expect(() => parseDirectConfig(address, undefined)).toThrow();
  });

  it("never listens on every interface or on another address", () => {
    for (const listen of [
      "0.0.0.0:1",
      "[::]:1",
      "192.168.1.2:1",
      "[fd99::9]:1",
    ])
      expect(() => parseDirectConfig("[fd12::3]:9000", listen)).toThrow(
        "must be 127.0.0.1",
      );
    expect(() => parseDirectConfig(undefined, "127.0.0.1:1")).toThrow(
      "requires",
    );
  });
});

describe("direct downloads", () => {
  const content = randomBytes(700_001);

  async function channelFile() {
    const path = join(root, "artifact.bin");
    await writeFile(path, content);
    await store.send({ id: "m", text: "hi", from: "agent" }, async () => [
      { path },
    ]);
    return { kind: "channel", messageId: "m", index: 0 } as const;
  }

  it("serves a channel file and a transfer file from any offset", async () => {
    const channel = await open(await channelFile());
    const whole = await call("GET", "/v1/file?from=0", channel);
    expect(whole.status).toBe(200);
    expect(whole.body.equals(content)).toBe(true);
    const { id } = await files.storeBuffer({
      filename: "a.bin",
      bytes: content,
    });
    const file = await open({ kind: "file", id });
    const rest = await call("GET", "/v1/file?from=654321", file);
    expect(rest.body.equals(content.subarray(654_321))).toBe(true);
    expect((await call("GET", "/v1/file?from=700001", file)).status).toBe(416);
    expect((await call("GET", "/v1/file?from=-1", file)).status).toBe(400);
  });

  it("keeps a connection whose next request overtakes the end of the last", async () => {
    const { ticket, secret } = await open(await channelFile());
    const path = "/v1/file?from=0";
    const signed = () => {
      const nonce = randomBytes(16).toString("hex");
      const mac = createHmac("sha256", Buffer.from(secret, "hex"))
        .update(`GET\n${path}\n${nonce}`)
        .digest("hex");
      return `GET ${path} HTTP/1.1\r\nhost: x\r\nauthorization: Hermex ${ticket}:${nonce}:${mac}\r\n`;
    };
    // Both at once: the second surely arrives before the first has ended.
    const socket = connect(port, "127.0.0.1");
    socket.write(`${signed()}\r\n${signed()}connection: close\r\n\r\n`);
    const parts: Buffer[] = [];
    for await (const part of socket as AsyncIterable<Buffer>) parts.push(part);
    const received = Buffer.concat(parts);
    const first = received.indexOf(content);
    expect(first).toBeGreaterThan(0);
    expect(received.indexOf(content, first + 1)).toBeGreaterThan(first);
  });

  it("proves its identity to the client with the ticket's secret", async () => {
    const ticket = await open(await channelFile());
    const nonce = "0".repeat(32);
    const { status, proof } = await call("GET", "/v1/hello", ticket, { nonce });
    expect(status).toBe(204);
    expect(proof).toBe(
      createHmac("sha256", Buffer.from(ticket.secret, "hex"))
        .update(`answer\n${nonce}`)
        .digest("hex"),
    );
  });

  it("refuses wrong, foreign, changed, repeated and expired requests alike", async () => {
    const ticket = await open(await channelFile());
    const other = await open(await channelFile(), OTHER);
    const refused = async (reply: Promise<Reply>) =>
      expect(await reply).toMatchObject({
        status: 401,
        body: Buffer.alloc(0),
        proof: undefined,
      });
    const path = "/v1/file?from=0";
    await refused(call("GET", path, { ...ticket, secret: "00".repeat(32) }));
    await refused(call("GET", path, { ...ticket, secret: other.secret }));
    await refused(call("GET", path, { ...ticket, ticket: "0".repeat(32) }));
    await refused(call("GET", path, ticket, { signedPath: "/v1/file?from=1" }));
    await refused(
      call("GET", path, ticket, { headers: { authorization: "Bearer x" } }),
    );
    const nonce = "1".repeat(32);
    expect((await call("GET", path, ticket, { nonce })).status).toBe(200);
    await refused(call("GET", path, ticket, { nonce }));
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 11 * 60_000 });
    await refused(call("GET", path, ticket));
  });

  it("has no other paths, no listing and nothing for web pages", async () => {
    const ticket = await open(await channelFile());
    for (const path of ["/", "/v1", "/v1/file/../../etc/passwd?from=0"])
      expect((await call("GET", `${path}`, ticket)).status).toBeGreaterThan(
        399,
      );
    // A download ticket is not an upload ticket.
    expect(
      (await call("PUT", "/v1/chunks?from=0", ticket, { body: content }))
        .status,
    ).toBe(404);
    const headers = { origin: "http://localhost" };
    expect((await call("GET", "/v1/hello", ticket, { headers })).status).toBe(
      403,
    );
  });

  it("does not serve a file that changed after the ticket was made", async () => {
    const { id } = await files.storeBuffer({
      filename: "a.bin",
      bytes: content,
    });
    const ticket = await open({ kind: "file", id });
    await files.storeBuffer({ filename: "a.bin", bytes: randomBytes(9) });
    expect((await call("GET", "/v1/file?from=0", ticket)).status).toBe(409);
  });

  it("refuses unknown files, and limits the tickets of one client", async () => {
    await expect(
      direct.open({ kind: "file", id: "../secret.txt" }, PHONE),
    ).rejects.toThrow("escapes root");
    await expect(
      direct.open({ kind: "channel", messageId: "x", index: 0 }, PHONE),
    ).rejects.toThrow("not found");
    const target = await channelFile();
    const first = await open(target);
    const foreign = await open(target, OTHER);
    let last = first;
    for (let i = 0; i < 128; i++) last = await open(target);
    expect((await call("GET", "/v1/hello", first)).status).toBe(401);
    expect((await call("GET", "/v1/hello", foreign)).status).toBe(204);
    expect((await call("GET", "/v1/hello", last)).status).toBe(204);
  });

  it("logs neither names nor tickets", async () => {
    const ticket = await open(await channelFile());
    await call("GET", "/v1/file?from=0", ticket);
    const lines = () => JSON.stringify(vi.mocked(console.log).mock.calls);
    // Written just after the client has everything.
    await vi.waitFor(() => expect(lines()).toContain("GET 700001 bytes"));
    const log = lines();
    for (const secret of [
      ticket.ticket,
      ticket.secret,
      "artifact",
      root,
      PHONE,
    ])
      expect(log).not.toContain(secret);
  });
});

describe("direct uploads", () => {
  it("stores chunks in the pending upload that ContextVM can finish", async () => {
    const data = randomBytes(150_000);
    const { target, uploadId, chunkSizeBytes, totalChunks } =
      await startUpload(data);
    const ticket = await open(target);
    const body = data.subarray(0, 3 * chunkSizeBytes);
    expect(
      (await call("PUT", "/v1/chunks?from=0", ticket, { body })).status,
    ).toBe(204);
    // The rest goes over ContextVM, with one chunk sent twice.
    for (let index = 2; index < totalChunks; index++)
      await files.uploadChunk(
        {
          uploadId,
          index,
          totalChunks,
          contentBase64: data
            .subarray(index * chunkSizeBytes, (index + 1) * chunkSizeBytes)
            .toString("base64"),
        },
        PHONE,
      );
    const file = await files.finalizeUpload(uploadId, PHONE);
    expect(file.sha256).toBe(sha(data));
    // The upload is over, and with it what the ticket was good for.
    expect(
      (await call("PUT", "/v1/chunks?from=0", ticket, { body })).status,
    ).toBe(409);
  });

  it("keeps the whole chunks of a request that breaks off", async () => {
    const data = randomBytes(150_000);
    const { target, uploadId, chunkSizeBytes } = await startUpload(data);
    const ticket = await open(target);
    await expect(
      call("PUT", "/v1/chunks?from=0", ticket, {
        body: data,
        cutAfter: 2.5 * chunkSizeBytes,
      }),
    ).rejects.toThrow();
    await vi.waitFor(async () =>
      expect(
        (await files.uploadStatus(uploadId, PHONE)).receivedChunkIndices,
      ).toEqual([0, 1]),
    );
    const body = data.subarray(2 * chunkSizeBytes);
    expect(
      (await call("PUT", "/v1/chunks?from=2", ticket, { body })).status,
    ).toBe(204);
    expect((await files.finalizeUpload(uploadId, PHONE)).sha256).toBe(
      sha(data),
    );
  });

  it("refuses another client's upload and sizes that do not fit", async () => {
    const data = randomBytes(3 * 1024 * 1024);
    const { target, uploadId, chunkSizeBytes } = await startUpload(data);
    await expect(direct.open(target, OTHER)).rejects.toThrow("another client");
    const ticket = await open(target);
    const put = async (from: number, body: Buffer) =>
      (await call("PUT", `/v1/chunks?from=${from}`, ticket, { body })).status;
    expect(await put(0, data.subarray(0, 100))).toBe(400);
    expect(await put(200, data.subarray(0, chunkSizeBytes))).toBe(400);
    expect(await put(0, Buffer.alloc(0))).toBe(411);
    await put(0, data).then(
      (status) => expect(status).toBe(413),
      () => undefined, // The server may close before everything is written.
    );
    expect((await files.uploadStatus(uploadId, PHONE)).receivedChunks).toBe(0);
  });
});

describe("the listen address", () => {
  it("may be missing at first; the bridge waits without a ticket", async () => {
    direct.close();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const blocker = createServer();
    await new Promise<void>((done) => blocker.listen(port, "127.0.0.1", done));
    direct = new DirectServer(
      { host: MESH, port: 7, listenHost: "127.0.0.1", listenPort: port },
      store,
      files,
    );
    direct.listen();
    const target = { kind: "file", id: "x" } as const;
    await new Promise((done) => setImmediate(done));
    expect(await direct.open(target, PHONE)).toBeNull();
    await new Promise((done) => blocker.close(done));
    await vi.advanceTimersByTimeAsync(15_000);
    vi.useRealTimers();
    await vi.waitFor(() =>
      expect(direct.open(target, PHONE)).rejects.toThrow("File not found"),
    );
  });
});
