/** End-to-end channel smoke. Owns an isolated loopback nak relay and restarts it. */
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import {
  generateSecretKey,
  getPublicKey,
  nip44,
  verifyEvent,
  type NostrEvent,
} from "nostr-tools";
import { HermesChatClient } from "../packages/client/src/hermes.js";
import type { HermesDirectPort } from "../packages/client/src/direct.js";
import type {
  HermesDirectTicket,
  HermesChannelDoorbell,
  HermesChannelFile,
  HermesChannelMessage,
} from "../packages/protocol/src/index.js";

const run = promisify(execFile);
const dist = fileURLToPath(
  new URL("../apps/hermes-bridge/dist/", import.meta.url),
);

async function until<T>(
  label: string,
  attempt: () => T | undefined | Promise<T | undefined>,
  timeout = 30_000,
): Promise<T> {
  const deadline = Date.now() + timeout;
  let failure: unknown;
  while (Date.now() < deadline) {
    try {
      const result = await attempt();
      if (result !== undefined) return result;
    } catch (error) {
      failure = error;
    }
    await sleep(250);
  }
  throw new Error(`Timed out: ${label}`, { cause: failure });
}

async function within<T>(
  label: string,
  result: Promise<T>,
  timeout = 30_000,
): Promise<T> {
  const timer = new AbortController();
  try {
    return await Promise.race([
      result,
      sleep(timeout, undefined, { signal: timer.signal }).then(() => {
        throw new Error(`Timed out: ${label}`);
      }),
    ]);
  } finally {
    timer.abort();
  }
}

async function freePort(): Promise<number> {
  const server = createServer();
  return await new Promise((resolve, reject) => {
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      assert(address && typeof address !== "string");
      server.close(() => resolve(address.port));
    });
  });
}

function start(command: string, args: string[], env: NodeJS.ProcessEnv) {
  const child = spawn(command, args, {
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  let stdout = "";
  child.stdout.on("data", (data: Buffer) => {
    stdout = (stdout + data.toString()).slice(-32_000);
    output = (output + data.toString()).slice(-32_000);
  });
  child.stderr.on("data", (data: Buffer) => {
    output = (output + data.toString()).slice(-32_000);
  });
  let exited = false;
  const done = new Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
  }>((resolve) => {
    child.on("error", (error) => {
      output += error.message;
    });
    child.on("close", (code, signal) => {
      exited = true;
      resolve({ code, signal });
    });
  });
  return {
    child,
    done,
    stdout: () => stdout,
    output: () => output,
    exited: () => exited,
  };
}

type Running = ReturnType<typeof start>;

async function stop(
  process: Running | undefined,
  signal: NodeJS.Signals,
): Promise<void> {
  if (!process || process.exited()) return;
  process.child.kill(signal);
  try {
    await within(`child ${process.child.pid} exit`, process.done, 10_000);
  } catch (error) {
    process.child.kill("SIGKILL");
    throw error;
  }
}

async function checksum(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

/** What the app's native code does, but on loopback: there is no mesh here. */
async function direct(
  { ticket, secret }: HermesDirectTicket,
  port: number,
  method: string,
  path: string,
  body?: Uint8Array,
): Promise<Buffer> {
  const nonce = randomBytes(16).toString("hex");
  const sign = (text: string) =>
    createHmac("sha256", Buffer.from(secret, "hex")).update(text).digest("hex");
  const mac = sign(`${method}\n${path}\n${nonce}`);
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    body: body && Buffer.from(body),
    headers: { authorization: `Hermex ${ticket}:${nonce}:${mac}` },
  });
  assert(response.ok, `direct ${method} ${response.status}`);
  assert.equal(
    response.headers.get("x-hermex-proof"),
    sign(`answer\n${nonce}`),
  );
  return Buffer.from(await response.arrayBuffer());
}

async function main(): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "hermex-smoke-channel-"));
  const port = await freePort();
  const url = `ws://127.0.0.1:${port}`;
  const privateKey = generateSecretKey();
  const bridgePubkey = getPublicKey(privateKey);
  const phoneKey = generateSecretKey();
  const phonePubkey = getPublicKey(phoneKey);
  const hermex = join(dist, "cli.js");
  const env = {
    PATH: process.env.PATH,
    HOME: root,
    RELAY_URL: url,
    HERMES_BRIDGE_RELAYS: url,
    HERMES_BRIDGE_DATA_ROOT: join(root, "data"),
  };
  const directPort = await freePort();
  const path: HermesDirectPort = {
    mode: () => "contextvm",
    address: () => null,
    announced: () => {},
    network: async () => "loopback",
    probe: async (ticket) =>
      void (await direct(ticket, directPort, "GET", "/v1/hello")),
    send: async (ticket, first, bytes) =>
      void (await direct(
        ticket,
        directPort,
        "PUT",
        `/v1/chunks?from=${first}`,
        bytes,
      )),
  };
  const client = new HermesChatClient({
    privateKey: Buffer.from(phoneKey).toString("hex"),
    serverPubkey: bridgePubkey,
    relays: [url],
    direct: path,
  });
  let connected = false;
  let relay: Running | undefined;
  let bridge: Running | undefined;
  let listener: Running | undefined;
  let activity:
    Awaited<ReturnType<HermesChatClient["streamActivity"]>> | undefined;
  const cli = async (...args: string[]) =>
    (await run(hermex, args, { env, timeout: 15_000 })).stdout;
  const send = async (text: string, ...args: string[]) =>
    JSON.parse(await cli("send", text, ...args)) as { id: string; seq: number };
  const status = async () =>
    JSON.parse(await cli("status")) as {
      storeId: string;
      latestSeq: number;
      clients: { pubkey: string; syncedSeq: number; rungSeq: number }[];
    };
  const relayRequest = (args: string[]) => {
    const request = run("nak", ["req", ...args, url], { env, timeout: 3_000 });
    request.child.stdin?.end();
    return request;
  };
  const startRelay = async () => {
    relay = start(
      "nak",
      ["serve", "--hostname", "127.0.0.1", "--port", String(port)],
      env,
    );
    // Use a real REQ rather than a TCP listener: nak must already serve EOSE.
    await until("local nak ready", async () => {
      assert(!relay?.exited(), relay?.output());
      await relayRequest(["--kind", "21059"]);
      return true;
    });
  };
  const startBridge = async () => {
    bridge = start(process.execPath, [join(dist, "index.js")], {
      ...env,
      HERMES_HOME: join(root, "home"),
      HERMES_AGENT_ROOT: root,
      HERMES_BRIDGE_FILE_TRANSFER_ROOT: join(root, "uploads"),
      HERMES_BRIDGE_PRIVATE_KEY: Buffer.from(privateKey).toString("hex"),
      CONTEXCGI_ALLOWED_NPUBS: phonePubkey,
      HERMES_BRIDGE_DIRECT_ADDRESS: `[fd00::1]:${directPort}`,
      HERMES_BRIDGE_DIRECT_LISTEN: `127.0.0.1:${directPort}`,
    });
    await until("bridge online", () =>
      bridge?.stdout().includes("Hermes bridge ONLINE") ? true : undefined,
    );
  };
  try {
    await mkdir(join(root, "tui_gateway"));
    await mkdir(join(root, "home"));
    await startRelay();
    await startBridge();
    for (let seq = 1; seq <= 50; seq++) {
      assert.deepEqual(await send(`offline ${seq}`, "--id", `offline-${seq}`), {
        id: `offline-${seq}`,
        seq,
      });
    }
    assert.deepEqual((await status()).clients, []);
    await within("client connect", client.connect());
    connected = true;
    const offline = await within("offline sync", client.syncChannel(0, 0, 100));
    assert.equal(offline.latestSeq, 50);
    assert.deepEqual(
      offline.messages.map(({ seq, text }) => [seq, text]),
      Array.from({ length: 50 }, (_, index) => [
        index + 1,
        `offline ${index + 1}`,
      ]),
    );
    console.log("✓ 50 offline CLI sends synced in order");

    await stop(relay, "SIGKILL");
    const outageStarted = Date.now();
    const disconnected = await send("while the relay is gone");
    await sleep(Math.max(0, 15_000 - (Date.now() - outageStarted)));
    await startRelay();
    await until(
      "same client recovers after 15s relay outage",
      async () => {
        await client.ping();
        return true;
      },
      60_000,
    );
    const afterRelay = await within("post-outage sync", client.syncChannel(50));
    assert.equal(afterRelay.messages[0]?.id, disconnected.id);
    assert.equal(afterRelay.storeId, offline.storeId);
    console.log(
      "✓ same client recovered after local relay was killed for 15 seconds",
    );

    await stop(bridge, "SIGTERM");
    assert.equal((await bridge?.done)?.code, 0, bridge?.output());
    const directories = [join(root, "left"), join(root, "right")];
    const name = "artifact.odd_extension";
    const paths = directories.map((dir) => join(dir, name));
    await Promise.all(directories.map((dir) => mkdir(dir)));
    await writeFile(paths[0]!, randomBytes(12 * 1024 * 1024));
    await writeFile(paths[1]!, "different contents with the same basename");
    const hashed = await Promise.all(paths.map(checksum));
    const downtime = await send(
      "while the bridge is down",
      "--file",
      paths[0]!,
      "--file",
      paths[1]!,
    );
    await startBridge();
    await until("same client after bridge restart", async () => {
      await client.ping();
      return true;
    });
    const restored = await within(
      "sync after bridge restart",
      client.syncChannel(disconnected.seq),
    );
    assert.equal(restored.storeId, offline.storeId);
    assert.equal(restored.latestSeq, downtime.seq);
    const [attachmentMessage] = restored.messages;
    assert(attachmentMessage);
    assert.equal(attachmentMessage.id, downtime.id);
    assert.deepEqual(
      attachmentMessage.files.map(({ name, sha256 }) => ({ name, sha256 })),
      hashed.map((sha256) => ({ name, sha256 })),
    );
    for (const [index, attachment] of attachmentMessage.files.entries()) {
      const hash = createHash("sha256");
      let offset = 0;
      while (offset < attachment.sizeBytes) {
        const range = await within(
          "read channel file slice",
          client.readChannelFile({
            messageId: attachmentMessage.id,
            index,
            offsetBytes: offset,
            lengthBytes: 64 * 1024,
          }),
        );
        assert.equal(range.offsetBytes, offset);
        assert.equal(range.sizeBytes, attachment.sizeBytes);
        const chunk = Buffer.from(range.contentBase64, "base64");
        assert(chunk.length > 0 && chunk.length <= 36 * 1024);
        offset += chunk.length;
        hash.update(chunk);
      }
      assert.equal(offset, attachment.sizeBytes);
      assert.equal(hash.digest("hex"), hashed[index]);
    }
    console.log(
      "✓ bridge-down send survived restart; streamed and checked 12 MiB and a different same-named attachment",
    );

    path.mode = () => "fips";
    const tested = await within("connection test", client.testDirect());
    assert(tested.ok);
    const ticket = await within(
      "direct ticket",
      client
        .directRoute({
          kind: "channel",
          messageId: attachmentMessage.id,
          index: 0,
        })!
        .next(1),
    );
    assert.equal(ticket?.host, "fd00::1");
    const received = await direct(ticket, directPort, "GET", "/v1/file?from=9");
    assert(received.equals((await readFile(paths[0]!)).subarray(9)));
    const large = randomBytes(3 * 1024 * 1024);
    const routes = new Set<string | undefined>();
    const stored = await within(
      "direct upload",
      client.uploadFile({ filename: "large.bin", data: large }, (state) => {
        if (state.phase === "uploading") routes.add(state.route);
      }),
    );
    assert.equal(
      stored.sha256,
      createHash("sha256").update(large).digest("hex"),
    );
    assert.deepEqual([...routes], ["fips"]);
    await client.deleteFile(stored.id);
    path.mode = () => "contextvm";
    console.log("✓ 12 MiB down and 3 MiB up over the direct path");

    activity = await within("activity stream", client.streamActivity());
    const events = activity.events[Symbol.asyncIterator]();
    assert.equal(
      (await within("activity snapshot", events.next())).value?.type,
      "activity.snapshot",
    );
    const largeText = "🦦".repeat(15_000);
    const newest = await send(largeText, "--from", "smoke builder");
    assert.deepEqual((await within("channel.updated", events.next())).value, {
      type: "channel.updated",
      seq: newest.seq,
    });
    const largePage = await within(
      "CEP-22 oversized row",
      client.syncChannel(downtime.seq),
    );
    assert.equal(largePage.messages.length, 1);
    assert.equal(largePage.messages[0]?.text, largeText);
    console.log(
      "✓ channel.updated on the real activity stream and a 60 KB row over CEP-22",
    );

    listener = start(hermex, ["listen", "--after", String(newest.seq)], env);
    const uploadData = Buffer.from("phone attachment bytes");
    const upload = await within(
      "phone attachment upload",
      client.uploadFile({ filename: "phone.odd_extension", data: uploadData }),
    );
    const reply = await within(
      "client channel reply",
      client.sendChannelMessage({
        id: "smoke-reply",
        text: "reply from the client",
        fileIds: [upload.id],
      }),
    );
    assert(await client.deleteFile(upload.id));
    const repeat = await within(
      "idempotent reply after upload deletion",
      client.sendChannelMessage({
        id: "smoke-reply",
        text: "ignore",
        fileIds: [upload.id],
      }),
    );
    assert.deepEqual(repeat, reply);
    const line = await until(
      "reply seen by real hermex listen",
      () => listener?.stdout().split("\n")[0] || undefined,
    );
    const listened = JSON.parse(line) as Omit<HermesChannelMessage, "files"> & {
      files: (HermesChannelFile & { path: string })[];
    };
    assert.equal(listened.files.length, 1);
    const { path: replyPath, ...fileMeta } = listened.files[0]!;
    assert(replyPath.startsWith(root));
    assert.deepEqual(await readFile(replyPath), uploadData);
    assert.deepEqual({ ...listened, files: [fileMeta] }, reply.message);
    console.log(
      "✓ client reply and uploaded file reached hermex listen; replay worked after upload deletion",
    );

    const doorbell = await until(
      "newest signed doorbell stored on local relay",
      async () => {
        const { stdout } = await relayRequest([
          "-k",
          "1059",
          "-a",
          bridgePubkey,
          "-p",
          phonePubkey,
          "-l",
          "1",
        ]);
        if (!stdout.trim()) return undefined;
        const event = JSON.parse(stdout.trim()) as NostrEvent;
        assert(verifyEvent(event));
        const key = nip44.v2.utils.getConversationKey(phoneKey, bridgePubkey);
        const body = JSON.parse(
          nip44.v2.decrypt(event.content, key),
        ) as HermesChannelDoorbell;
        return body.seq === newest.seq ? body : undefined;
      },
    );
    assert.deepEqual(doorbell, {
      type: "hermex.channel",
      storeId: offline.storeId,
      seq: newest.seq,
      channel: "phone",
      title: "smoke builder",
      body: "🦦".repeat(200),
    });
    const current = await status();
    assert.equal(current.latestSeq, reply.message.seq);
    assert.deepEqual(current.clients, [
      { pubkey: phonePubkey, syncedSeq: downtime.seq, rungSeq: newest.seq },
    ]);
    await client.ping(); // The transport ignored the non-ContextVM kind-1059 event.
    console.log(
      "✓ newest signed doorbell stored and decrypted; ContextVM still responds",
    );

    // A second channel, made in the app and used from both sides.
    const before = await client.syncChannel(reply.message.seq);
    assert.deepEqual(
      before.channels?.map(({ id, name }) => [id, name]),
      [["phone", "Main"]],
    );
    const { channel: garden } = await client.saveChannel({
      id: "garden",
      name: "Garden",
      purpose: "Plan the garden.",
    });
    const answer = await send("water it", "--channel", "garden");
    await client.sendChannelMessage({
      id: "smoke-garden",
      channel: "garden",
      text: "thanks",
    });
    const second = await until(
      "second channel seen by hermex listen",
      () => listener?.stdout().split("\n")[1] || undefined,
    );
    assert.partialDeepStrictEqual(JSON.parse(second), {
      channel: "garden",
      channelName: "Garden",
      channelPurpose: "Plan the garden.",
      text: "thanks",
    });
    const after = await client.syncChannel(
      reply.message.seq,
      before.channelsSeq,
    );
    assert.deepEqual(after.channels, [garden]);
    assert.deepEqual(
      after.messages.map(({ channel, text }) => [channel, text]),
      [
        ["garden", "water it"],
        ["garden", "thanks"],
      ],
    );
    await until("doorbell of the second channel", async () =>
      (await status()).clients[0]?.rungSeq === answer.seq ? true : undefined,
    );
    await cli("channel", "archive", "garden");
    await assert.rejects(
      client.sendChannelMessage({ id: "late", channel: "garden", text: "x" }),
      /archived/,
    );
    await send("late answer", "--channel", "garden");
    const revived = await client.syncChannel(answer.seq);
    assert.equal(revived.messages.at(-1)?.text, "late answer");
    assert.equal(
      revived.channels?.find(({ id }) => id === "garden")?.archivedAt,
      undefined,
    );
    console.log(
      "✓ second channel created, used from both sides, rung, archived and restored by a late answer",
    );

    // An approval as a card: opened by the CLI, answered by the app, passed on by id.
    const pipe = async (args: string[], input: object) => {
      const child = run(hermex, args, { env, timeout: 15_000 });
      child.child.stdin?.end(JSON.stringify(input));
      return JSON.parse((await child).stdout) as Record<string, unknown>;
    };
    for (const id of ["ask-1", "ask-2"])
      await pipe(["request", "open", "--id", `card-${id}`], {
        text: `Run ${id}? Reply /approve or /deny`,
        request: {
          ...{ id, owner: "smoke", kind: "approval", body: `rm ${id}` },
          choices: ["once", "deny"].map((id) => ({ id, label: id })),
          timeoutMs: 60_000,
        },
      });
    const asked = await client.syncChannel(0, 0, 1, 0);
    assert.deepEqual(
      asked.requests?.map(({ id, state }) => [id, state]),
      [
        ["ask-1", "open"],
        ["ask-2", "open"],
      ],
    );
    assert.equal((await client.syncChannel(0, 0, 1)).requests, undefined);
    const tapped = { id: "ask-2", choices: ["once"] };
    assert((await client.answerChannelRequest(tapped)).accepted);
    assert(!(await client.answerChannelRequest(tapped)).accepted);
    await stop(listener, "SIGTERM");
    listener = start(hermex, ["listen", "--requests", "smoke"], env);
    const answered = await until(
      "tap seen by hermex listen",
      () => listener?.stdout().split("\n")[0] || undefined,
    );
    assert.deepEqual(JSON.parse(answered), {
      choices: ["once"],
      request: "ask-2",
    });
    await pipe(["request", "settle"], {
      ...{ id: "ask-2", state: "answered", answer: { choices: ["once"] } },
    });
    const outcome = await client.syncChannel(0, 0, 1, asked.requestsSeq);
    assert.deepEqual(
      outcome.requests?.map(({ id, state }) => [id, state]),
      [["ask-2", "answered"]],
    );
    console.log("✓ one of two open approvals answered by its id, once");
    console.log("SMOKE CHANNEL OK");
  } catch (error) {
    if (bridge)
      console.error("Bridge log tail:\n", bridge.output().slice(-8_000));
    if (relay) console.error("Relay log tail:\n", relay.output().slice(-2_000));
    throw error;
  } finally {
    const results = await Promise.allSettled([
      stop(listener, "SIGTERM"),
      within(
        "activity close",
        activity?.abort() ?? Promise.resolve(),
        3_000,
      ).catch(() => undefined),
    ]);
    try {
      if (connected) await within("client close", client.close(), 5_000);
    } finally {
      await Promise.all([stop(bridge, "SIGTERM"), stop(relay, "SIGTERM")]);
      await rm(root, { recursive: true, force: true });
    }
    for (const result of results)
      if (result.status === "rejected") throw result.reason;
  }
}

void main().then(
  () => process.exit(0),
  (error: unknown) => {
    console.error(error);
    process.exit(1);
  },
);
