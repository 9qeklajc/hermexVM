import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { isIP, isIPv6 } from "node:net";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { FileTransferRegistry } from "@contexcgi/file-transfer";
import {
  HERMES_DIRECT_OPEN_TOOL_NAME,
  type HermesDirectTarget,
  type HermesDirectTicket,
} from "@contexcgi/protocol";
import { z } from "zod";
import type { ChannelStore } from "./channel-store.js";
import { requireClientPubkey } from "./channel-tools.js";

/**
 * A direct path for file bytes over a private mesh, beside ContextVM. A client
 * asks over ContextVM for a ticket to one file or upload. The ticket's secret
 * is never sent over HTTP: it signs every request, and the bridge signs every
 * answer, so neither side can mistake another host for its peer.
 */
export type DirectConfig = {
  /** What clients connect to: this device's address in the mesh, fd00::/8. */
  host: string;
  port: number;
  /** Where the bridge listens: there, or on loopback behind a mesh forwarder. */
  listenHost: string;
  listenPort: number;
};

const TICKET_MS = 10 * 60_000;
/** Finished ones count until they expire. */
const MAX_TICKETS_PER_CLIENT = 128;
const MAX_CONNECTIONS = 32;
const MAX_REQUESTS_PER_TICKET = 5_000;
const MAX_UPLOAD_BYTES = 2 * 1024 * 1024;
const RECEIVE_TIMEOUT_MS = 2 * 60_000;
const SEND_TIMEOUT_MS = 60 * 60_000;
const IDLE_TIMEOUT_MS = 30_000;
const RELISTEN_MS = 15_000;
const READ_BYTES = 256 * 1024;
const AUTHORIZATION = /^Hermex ([\da-f]{32}):([\da-f]{32}):([\da-f]{64})$/;

type Upload = { uploadId: string; pubkey: string };
type Ticket = {
  pubkey: string;
  secret: Buffer;
  expiresAt: number;
  nonces: Set<string>;
  /** The transfer that runs on this ticket; a new one replaces it. */
  active?: ServerResponse;
} & (
  | { file: { sizeBytes: number; read(start: number): Promise<Readable> } }
  | { upload: Upload }
);

class HttpError extends Error {
  constructor(readonly status: number) {
    super(`HTTP ${status}`);
  }
}

function endpoint(raw: string, name: string): { host: string; port: number } {
  const [, host, port] = /^\[?([^\]]+?)\]?:(\d{1,5})$/.exec(raw.trim()) ?? [];
  if (!host || !isIP(host) || !Number(port) || Number(port) > 65_535)
    throw new Error(`${name} must be an IP address with a port`);
  return { host, port: Number(port) };
}

/** Null when no mesh address is configured, which is the default. */
export function parseDirectConfig(
  address: string | undefined,
  listen: string | undefined,
): DirectConfig | undefined {
  if (!address?.trim()) {
    if (listen?.trim())
      throw new Error(
        "HERMES_BRIDGE_DIRECT_LISTEN requires HERMES_BRIDGE_DIRECT_ADDRESS",
      );
    return undefined;
  }
  const mesh = endpoint(address, "HERMES_BRIDGE_DIRECT_ADDRESS");
  if (!isIPv6(mesh.host) || !/^fd[\da-f]{2}:/i.test(mesh.host))
    throw new Error(
      "HERMES_BRIDGE_DIRECT_ADDRESS must be an IPv6 address in fd00::/8",
    );
  const local = listen?.trim()
    ? endpoint(listen, "HERMES_BRIDGE_DIRECT_LISTEN")
    : mesh;
  if (![mesh.host, "127.0.0.1", "::1"].includes(local.host))
    throw new Error(
      "HERMES_BRIDGE_DIRECT_LISTEN must be 127.0.0.1, ::1 or the mesh address",
    );
  return { ...mesh, listenHost: local.host, listenPort: local.port };
}

export class DirectServer {
  private readonly tickets = new Map<string, Ticket>();
  private readonly server = createServer(
    {
      headersTimeout: 5_000,
      requestTimeout: RECEIVE_TIMEOUT_MS,
      keepAliveTimeout: IDLE_TIMEOUT_MS,
      connectionsCheckingInterval: 5_000,
      maxHeaderSize: 4 * 1024,
    },
    (request, response) => void this.handle(request, response),
  );
  private relisten?: NodeJS.Timeout;
  private closed = false;
  private reported = "";

  constructor(
    private readonly config: DirectConfig,
    private readonly channels: ChannelStore,
    private readonly files?: FileTransferRegistry,
  ) {
    this.server.maxConnections = MAX_CONNECTIONS;
    // A dead peer must not hold a connection; reads and writes reset this.
    this.server.setTimeout(IDLE_TIMEOUT_MS);
    this.server.on("clientError", (_error, socket) => socket.destroy());
    // The mesh may start after the bridge or go away; the bridge runs on.
    this.server.on("error", (error: NodeJS.ErrnoException) => {
      this.report(`waiting for the listen address (${error.code})`);
      this.relisten = setTimeout(() => this.listen(), RELISTEN_MS).unref();
    });
    this.server.on("listening", () => this.report("ready"));
  }

  listen(): void {
    if (this.closed || this.server.listening) return;
    const { listenHost: host, listenPort: port } = this.config;
    this.server.listen({ host, port, exclusive: true });
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.relisten);
    this.server.close();
    this.server.closeAllConnections();
  }

  /** The caller has authenticated `pubkey`. Null while nothing is listening. */
  async open(
    target: HermesDirectTarget,
    pubkey: string,
  ): Promise<HermesDirectTicket | null> {
    if (!this.server.listening) return null;
    const access = await this.access(target, pubkey);
    const now = Date.now();
    for (const [id, { expiresAt }] of this.tickets)
      if (expiresAt <= now) this.tickets.delete(id);
    const own = [...this.tickets].filter(([, item]) => item.pubkey === pubkey);
    for (const [id] of own.slice(0, 1 - MAX_TICKETS_PER_CLIENT))
      this.tickets.delete(id);
    const ticket = randomBytes(16).toString("hex");
    const secret = randomBytes(32);
    this.tickets.set(ticket, {
      pubkey,
      secret,
      expiresAt: now + TICKET_MS,
      nonces: new Set(),
      ...access,
    });
    return {
      host: this.config.host,
      port: this.config.port,
      ticket,
      secret: secret.toString("hex"),
      expiresInMs: TICKET_MS,
    };
  }

  /** The same checks as the ContextVM tools for the same target. */
  private async access(target: HermesDirectTarget, pubkey: string) {
    if (target.kind === "channel") {
      const { path, sizeBytes } = this.channels.attachment(
        target.messageId,
        target.index,
      );
      const read = async (start: number) =>
        createReadStream(path, { start, highWaterMark: READ_BYTES });
      return { file: { sizeBytes, read } };
    }
    const files = this.files;
    if (!files) throw new Error("File transfer is not configured");
    if (target.kind === "upload") {
      await files.uploadStatus(target.uploadId, pubkey);
      return { upload: { uploadId: target.uploadId, pubkey } };
    }
    const file = await files.get(target.id);
    if (!file) throw new Error("File not found");
    const read = async (start: number) => {
      const current = await files.get(file.id);
      if (current?.sha256 !== file.sha256) throw new HttpError(409);
      return files.createReadStream(file.id, READ_BYTES, start);
    };
    return { file: { sizeBytes: file.sizeBytes, read } };
  }

  private async handle(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    const started = Date.now();
    let ticket: Ticket | undefined;
    try {
      ticket = this.authorize(request, response);
      const url = new URL(request.url ?? "", "http://direct");
      const route = `${request.method} ${url.pathname}`;
      if (route === "GET /v1/hello") {
        response.writeHead(204).end();
        return;
      }
      // On the same connection the client already has all of the last answer,
      // even if this side has not noticed yet; destroying it would cut this one.
      if (ticket.active?.req.socket !== request.socket)
        ticket.active?.destroy();
      ticket.active = response;
      const position = Number(url.searchParams.get("from") ?? NaN);
      if (!Number.isSafeInteger(position) || position < 0)
        throw new HttpError(400);
      let bytes: number;
      if (route === "GET /v1/file" && "file" in ticket)
        bytes = await this.send(ticket.file, position, response);
      else if (route === "PUT /v1/chunks" && "upload" in ticket)
        bytes = await this.receive(ticket.upload, position, request, response);
      else throw new HttpError(404);
      console.log(
        `[direct] ${request.method} ${bytes} bytes in ${Date.now() - started} ms`,
      );
    } catch (error) {
      if (response.headersSent) return void response.destroy();
      // Unread request bytes would be taken for the next request.
      response.setHeader("connection", "close");
      response
        .writeHead(error instanceof HttpError ? error.status : 409)
        .end(() => request.destroy());
    } finally {
      if (ticket?.active === response) ticket.active = undefined;
    }
  }

  /** Also signs the answer, which proves to the client who sent it. */
  private authorize(
    request: IncomingMessage,
    response: ServerResponse,
  ): Ticket {
    // Only the native app connects; no web page has any business here.
    if (request.headers.origin !== undefined) throw new HttpError(403);
    const [, id = "", nonce = "", mac = ""] =
      AUTHORIZATION.exec(request.headers.authorization ?? "") ?? [];
    const ticket = this.tickets.get(id);
    if (!ticket || ticket.expiresAt <= Date.now()) throw new HttpError(401);
    const sign = (text: string) =>
      createHmac("sha256", ticket.secret).update(text).digest();
    const expected = sign(`${request.method}\n${request.url}\n${nonce}`);
    if (!timingSafeEqual(expected, Buffer.from(mac, "hex")))
      throw new HttpError(401);
    if (
      ticket.nonces.has(nonce) ||
      ticket.nonces.size >= MAX_REQUESTS_PER_TICKET
    )
      throw new HttpError(401);
    ticket.nonces.add(nonce);
    response.setHeader(
      "x-hermex-proof",
      sign(`answer\n${nonce}`).toString("hex"),
    );
    return ticket;
  }

  private async send(
    file: { sizeBytes: number; read(start: number): Promise<Readable> },
    start: number,
    response: ServerResponse,
  ): Promise<number> {
    const bytes = file.sizeBytes - start;
    if (bytes <= 0) throw new HttpError(416);
    const body = await file.read(start);
    response.writeHead(200, {
      "content-type": "application/octet-stream",
      "content-length": bytes,
    });
    await pipeline(body, response, {
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
    return bytes;
  }

  /** Stores whole chunks as they arrive, so that a broken request counts too. */
  private async receive(
    { uploadId, pubkey }: Upload,
    first: number,
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<number> {
    const files = this.files!;
    const { chunkSizeBytes, sizeBytes, totalChunks } = await files.uploadStatus(
      uploadId,
      pubkey,
    );
    const start = first * chunkSizeBytes;
    const length = Number(request.headers["content-length"]);
    if (!(length > 0)) throw new HttpError(411);
    if (length > MAX_UPLOAD_BYTES) throw new HttpError(413);
    const end = start + length;
    if (end > sizeBytes || (end < sizeBytes && length % chunkSizeBytes))
      throw new HttpError(400);
    let index = first;
    let rest: Buffer = Buffer.alloc(0);
    for await (const data of request as AsyncIterable<Buffer>) {
      rest = rest.length ? Buffer.concat([rest, data]) : data;
      while (index < totalChunks) {
        const size = Math.min(
          chunkSizeBytes,
          sizeBytes - index * chunkSizeBytes,
        );
        if (rest.length < size) break;
        const content = rest.subarray(0, size);
        await files.storeChunk(
          { uploadId, index, totalChunks, content },
          pubkey,
        );
        rest = rest.subarray(size);
        index++;
      }
    }
    response.writeHead(204).end();
    return length;
  }

  private report(state: string): void {
    if (state !== this.reported) console.log(`[direct] ${state}`);
    this.reported = state;
  }
}

export function registerDirectTools(
  server: McpServer,
  direct: DirectServer,
): void {
  server.registerTool(
    HERMES_DIRECT_OPEN_TOOL_NAME,
    {
      description:
        "Open a short-lived direct HTTP path over the private mesh to one file or upload.",
      inputSchema: {
        target: z.discriminatedUnion("kind", [
          z.object({
            kind: z.literal("channel"),
            messageId: z.string().min(1),
            index: z.number().int().nonnegative(),
          }),
          z.object({ kind: z.literal("file"), id: z.string().min(1) }),
          z.object({ kind: z.literal("upload"), uploadId: z.string().min(1) }),
        ]),
      },
    },
    async ({ target }, extra) => {
      const ticket = await direct.open(target, requireClientPubkey(extra));
      return { content: [], structuredContent: { ticket } };
    },
  );
}
