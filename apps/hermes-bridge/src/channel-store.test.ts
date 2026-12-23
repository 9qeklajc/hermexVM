import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import {
  mkdtemp,
  readdir,
  readlink,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ChannelStore } from "./channel-store.js";

const cli = fileURLToPath(new URL("./cli.ts", import.meta.url));
let root: string;
let store: ChannelStore | undefined;
const children = new Set<ChildProcess>();

function runCli(...args: string[]) {
  const child = spawn(
    process.execPath,
    ["--disable-warning=ExperimentalWarning", "--import", "tsx", cli, ...args],
    {
      env: {
        ...process.env,
        HERMES_BRIDGE_DATA_ROOT: ` ${root} `,
        HERMES_BRIDGE_PRIVATE_KEY: "not-a-key",
      },
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  children.add(child);
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (data: Buffer) => {
    stdout += data.toString();
  });
  child.stderr.on("data", (data: Buffer) => {
    stderr += data.toString();
  });
  const done = once(child, "close").then(([code, signal]) => {
    children.delete(child);
    return { code: code as number | null, signal, stdout, stderr };
  });
  return { child, done, stdout: () => stdout };
}

async function waitFor(check: () => boolean | Promise<boolean>): Promise<void> {
  const end = Date.now() + 8_000;
  while (Date.now() < end) {
    if (await check()) return;
    await sleep(20);
  }
  throw new Error("Timed out waiting for channel test condition");
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "hermex-channel-test-"));
});
afterEach(async () => {
  await Promise.all(
    [...children].map(async (child) => {
      const closed = once(child, "close");
      child.kill("SIGKILL");
      await closed;
    }),
  );
  store?.close();
  store = undefined;
  await rm(root, { recursive: true, force: true });
});

describe("ChannelStore", () => {
  it("orders concurrent OS-process writers and keeps a stable private store", async () => {
    const a = runCli("send", "a", "--id", "a");
    const b = runCli("send", "b", "--id", "b");
    const results = await Promise.all([a.done, b.done]);
    expect(results.map(({ code, stderr }) => ({ code, stderr }))).toEqual([
      { code: 0, stderr: "" },
      { code: 0, stderr: "" },
    ]);
    expect(
      results.map(({ stdout }) => JSON.parse(stdout).seq as number).sort(),
    ).toEqual([1, 2]);
    store = new ChannelStore(root);
    const reopened = new ChannelStore(root);
    try {
      expect(reopened.storeId).toBe(store.storeId);
      expect(
        reopened
          .sync("phone", 0, 50)
          .messages.map(({ id }) => id)
          .sort(),
      ).toEqual(["a", "b"]);
      expect((await stat(join(root, "channel"))).mode & 0o777).toBe(0o700);
      expect((await stat(join(root, "channel/files"))).mode & 0o777).toBe(
        0o700,
      );
      expect((await stat(join(root, "channel/channel.db"))).mode & 0o777).toBe(
        0o600,
      );
    } finally {
      reopened.close();
    }
  }, 15_000);

  it("commits only one of two same-id writers already staging attachments", async () => {
    store = new ChannelStore(root);
    const files = join(root, "channel/files");
    const fifoA = join(root, "a");
    const fifoB = join(root, "b");
    execFileSync("mkfifo", [fifoA, fifoB]);
    const a = runCli("send", "one", "--file", fifoA, "--id", "same");
    const b = runCli("send", "two", "--file", fifoB, "--id", "same");
    await waitFor(async () => (await readdir(files)).length === 2);
    const reopened = new ChannelStore(root);
    reopened.close();
    expect(await readdir(files)).toHaveLength(2); // another process cannot reap a live copy
    await Promise.all([writeFile(fifoA, "a"), writeFile(fifoB, "bb")]);
    const results = await Promise.all([a.done, b.done]);
    expect(results.map(({ code }) => code)).toEqual([0, 0]);
    expect(results.map(({ stdout }) => JSON.parse(stdout))).toEqual([
      { id: "same", seq: 1 },
      { id: "same", seq: 1 },
    ]);
    expect(store.latestSeq()).toBe(1);
    expect(await readdir(files)).toHaveLength(1);
    const file = await store.readFile("same", 0, 0, 36 * 1024);
    expect(["a", "bb"]).toContain(
      Buffer.from(file.contentBase64, "base64").toString(),
    );
  }, 15_000);

  it("cleans failed and crash-abandoned copies without publishing a partial row", async () => {
    store = new ChannelStore(root);
    const files = join(root, "channel/files");
    const source = join(root, "complete");
    const missing = join(root, "missing");
    await writeFile(source, "complete");
    await expect(
      store.send({ id: "error", from: "agent", text: "" }, () => [
        { path: source },
        { path: missing },
      ]),
    ).rejects.toThrow("ENOENT");
    expect(await readdir(files)).toEqual([]);
    const fifo = join(root, "blocked");
    execFileSync("mkfifo", [fifo]);
    const { child, done } = runCli(
      "send",
      "crash",
      "--file",
      source,
      "--file",
      fifo,
    );
    await waitFor(async () => {
      const [dir] = await readdir(files);
      return Boolean(dir && (await readdir(join(files, dir))).includes("1"));
    });
    child.kill("SIGKILL");
    expect((await done).signal).toBe("SIGKILL");
    expect(store.latestSeq()).toBe(0);
    const reopened = new ChannelStore(root);
    reopened.close();
    expect(await readdir(files)).toEqual([]);
  }, 15_000);

  it("honors the UTF-8 byte limit and the count limit and returns a large row alone", async () => {
    store = new ChannelStore(root);
    for (const [i, size] of [
      6_000,
      6_000,
      13_000,
      6_000,
      ...Array<number>(51).fill(1),
    ].entries()) {
      await store.send({
        id: String(i),
        from: "agent",
        text: "🦦".repeat(size),
      });
    }
    await expect(
      store.send({ id: "too-big", from: "agent", text: "🦦".repeat(65_537) }),
    ).rejects.toThrow("256 KiB");
    for (const after of [0, 1, 2])
      expect(
        store.sync("phone", after, 50).messages.map(({ seq }) => seq),
      ).toEqual([after + 1]);
    expect(store.sync("phone", 4, 500).messages).toHaveLength(50);
    expect(store.sync("phone", 54, 50).messages.map(({ seq }) => seq)).toEqual([
      55,
    ]);
    expect(store.clients()).toEqual([
      { pubkey: "phone", syncedSeq: 54, rungSeq: 0 },
    ]);
  });

  it("clamps ranges, echoes offsets and never calls the source on an idempotent retry", async () => {
    store = new ChannelStore(root);
    const source = join(root, "source");
    await writeFile(source, Buffer.alloc(40 * 1024, 42));
    const input = { id: "test", from: "client" as const, text: "" };
    const original = await store.send(input, () => [
      { path: source, name: "folder/../../any.ext" },
    ]);
    expect(original.files[0]?.name).toBe("any.ext");
    expect(
      await store.send(input, () => {
        throw new Error("deleted upload");
      }),
    ).toEqual(original);
    const range = await store.readFile("test", 0, 1, 64 * 1024);
    expect(range).toMatchObject({ offsetBytes: 1, sizeBytes: 40 * 1024 });
    expect(Buffer.from(range.contentBase64, "base64")).toHaveLength(36 * 1024);
    expect(
      (await store.readFile("test", 0, 40 * 1024, 36 * 1024)).contentBase64,
    ).toBe("");
    await expect(
      store.readFile("test", 0, 40 * 1024 + 1, 36 * 1024),
    ).rejects.toThrow("past the end");
  });
});

describe("hermex CLI", () => {
  it("prints exact status and listen JSON; listen starts at the end by default", async () => {
    const status = await runCli("status").done;
    expect(status.code).toBe(0);
    expect(status.stdout.trim().split("\n")).toHaveLength(1);
    const parsed: unknown = JSON.parse(status.stdout);
    store = new ChannelStore(root);
    expect(parsed).toEqual({
      storeId: store.storeId,
      latestSeq: 0,
      clients: [],
    });
    await store.send({ id: "old", from: "client", text: "old" });
    const stdin = runCli("send", "-", "--from", "tester", "--id", "stdin");
    stdin.child.stdin?.end("text from stdin\n");
    expect(JSON.parse((await stdin.done).stdout)).toEqual({
      id: "stdin",
      seq: 2,
    });
    expect(store.get("stdin")).toMatchObject({
      sender: "tester",
      text: "text from stdin\n",
    });
    const listener = runCli("listen");
    // Observe the CLI's SQLite connection before adding a new reply.
    const childPid = listener.child.pid;
    await waitFor(async () => {
      if (!childPid) return false;
      try {
        const fdRoot = `/proc/${childPid}/fd`;
        for (const fd of await readdir(fdRoot)) {
          const path = await readlink(join(fdRoot, fd)).catch(() => undefined);
          if (path === join(root, "channel/channel.db")) return true;
        }
        return false;
      } catch {
        return false;
      }
    });
    await sleep(250);
    const source = join(root, "reply.txt");
    await writeFile(source, "abc");
    const reply = await store.send(
      { id: "reply", from: "client", text: "new" },
      () => [{ path: source, mimeType: "text/plain" }],
    );
    const replay = runCli("listen", "--after", "2");
    const agent = await runCli("send", "not a reply").done;
    expect(agent.code).toBe(0);
    await waitFor(
      () => listener.stdout().includes("\n") && replay.stdout().includes("\n"),
    );
    const [alreadyPrinted] = store.replies(2);
    for (const reader of [listener, replay]) {
      const lines = reader.stdout().trim().split("\n");
      expect(lines).toHaveLength(1);
      expect(JSON.parse(lines[0]!)).toEqual({
        seq: 3,
        id: "reply",
        from: "client",
        text: "new",
        at: reply.at,
        files: [{ ...reply.files[0], path: alreadyPrinted?.files[0]?.path }],
      });
      expect(alreadyPrinted?.files[0]?.path).toMatch(/^\//);
    }
    store.sync("phone", 3, 50);
    store.markRung("phone", 4);
    expect(JSON.parse((await runCli("status").done).stdout)).toEqual({
      storeId: store.storeId,
      latestSeq: 4,
      clients: [{ pubkey: "phone", syncedSeq: 3, rungSeq: 4 }],
    });
  }, 15_000);

  it("prints one error line and distinguishes usage from operational errors", async () => {
    const invalid = await runCli("listen", "--after", "-1").done;
    expect(invalid).toMatchObject({
      code: 2,
      stdout: "",
      stderr: expect.stringMatching(/^Usage:[^\n]+\n$/),
    });
    const missing = await runCli("send", "bad", "--file", join(root, "nope"))
      .done;
    expect(missing).toMatchObject({
      code: 1,
      stdout: "",
      stderr: expect.stringMatching(/^ENOENT:[^\n]+\n$/),
    });
  }, 15_000);
});
