import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdirSync } from "node:fs";
import {
  mkdtemp,
  readdir,
  readlink,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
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
  await store?.close();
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
        (await reopened.sync("phone", 0, 50)).messages
          .map(({ id }) => id)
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
      await reopened.close();
    }
  }, 15_000);

  it("commits only one of two same-id writers already staging attachments", async () => {
    store = new ChannelStore(root);
    const other = new ChannelStore(root);
    try {
      // Neither writer may copy before both have passed the initial id check.
      let waiting = 2;
      let release!: () => void;
      const bothAdmitted = new Promise<void>((resolve) => {
        release = resolve;
      });
      const results = await Promise.all(
        [store, other].map(async (writer, index) => {
          const path = join(root, String(index));
          await writeFile(path, "x".repeat(index + 1));
          return writer.send(
            { id: "same", from: "agent", text: String(index) },
            async () => {
              if (--waiting === 0) release();
              await bothAdmitted;
              return [{ path }];
            },
          );
        }),
      );
      expect(results[0]).toEqual(results[1]);
      expect(results[0]?.seq).toBe(1);
      expect(store.latestSeq()).toBe(1);
      expect(await readdir(join(root, "channel/files"))).toHaveLength(1);
      const file = await store.readFile("same", 0, 0, 36 * 1024);
      expect(Buffer.from(file.contentBase64, "base64").toString()).toBe(
        "x".repeat(Number(results[0]?.text) + 1),
      );
    } finally {
      await other.close();
    }
  });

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
    // The second path is read once the first file is copied: another opener must
    // not reap the live copy, and then the writer crashes.
    const script = `
      const { ChannelStore } = await import(process.env.STORE_MODULE);
      const root = process.env.STORE_ROOT;
      await new ChannelStore(root).send(
        { id: "crash", from: "agent", text: "" },
        () => [{ path: process.env.SOURCE }, { get path() {
          new ChannelStore(root);
          process.kill(process.pid, "SIGKILL");
        } }],
      );
    `;
    const crashed = spawn(
      process.execPath,
      ["--import", "tsx", "--input-type=module", "-e", script],
      {
        env: {
          ...process.env,
          STORE_MODULE: new URL("./channel-store.ts", import.meta.url).href,
          STORE_ROOT: root,
          SOURCE: source,
        },
      },
    );
    expect((await once(crashed, "close"))[1]).toBe("SIGKILL");
    const [abandoned] = await readdir(files);
    expect(await readdir(join(files, abandoned!))).toEqual(["0"]);
    expect(store.latestSeq()).toBe(0);
    const reopened = new ChannelStore(root);
    await reopened.close();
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
        (await store.sync("phone", after, 50)).messages.map(({ seq }) => seq),
      ).toEqual([after + 1]);
    expect((await store.sync("phone", 4, 500)).messages).toHaveLength(50);
    expect(
      (await store.sync("phone", 54, 50)).messages.map(({ seq }) => seq),
    ).toEqual([55]);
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
      requests: true,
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
        channel: "phone",
        text: "new",
        at: reply.at,
        files: [{ ...reply.files[0], path: alreadyPrinted?.files[0]?.path }],
      });
      expect(alreadyPrinted?.files[0]?.path).toMatch(/^\//);
    }
    await store.sync("phone", 3, 50);
    await store.markRung("phone", 4);
    expect(JSON.parse((await runCli("status").done).stdout)).toEqual({
      storeId: store.storeId,
      latestSeq: 4,
      clients: [{ pubkey: "phone", syncedSeq: 3, rungSeq: 4 }],
      requests: true,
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

describe("channel review regressions", () => {
  it("rejects foreign ids even through the CLI shortcut and post-copy race", async () => {
    store = new ChannelStore(root);
    const reply = {
      id: "owned",
      from: "client" as const,
      clientPubkey: "phone-a",
      text: "private response",
    };
    await store.send(reply);
    const cliResult = await runCli("send", "other", "--id", reply.id).done;
    const collision = { ...reply, clientPubkey: "phone-b" };
    const outcomes = await Promise.allSettled([
      store.send(collision),
      store.send({ ...collision, id: "racing" }, async () => {
        await store!.send({ ...reply, id: "racing" });
        throw new Error("upload expired");
      }),
      store.send({ ...collision, id: "commit-race" }, async () => {
        await store!.send({ ...reply, id: "commit-race" });
        return [];
      }),
    ]);
    expect(cliResult).toMatchObject({
      code: 1,
      stdout: "",
      stderr: expect.stringMatching(/different sender/i),
    });
    for (const outcome of outcomes) {
      expect(outcome).toEqual({
        status: "rejected",
        reason: expect.objectContaining({
          message: expect.stringMatching(/different sender/i),
        }),
      });
    }
    expect(await store.send({ ...reply, text: "ignore" })).toMatchObject({
      id: reply.id,
      text: reply.text,
    });
  });

  it("rejects a FIFO without blocking and follows a symlink to a regular file", async () => {
    const fifo = join(root, "blocked");
    execFileSync("mkfifo", [fifo]);
    const cli = runCli("send", "no", "--file", fifo);
    const timer = setTimeout(() => cli.child.kill("SIGKILL"), 2_500);
    try {
      expect(await cli.done).toMatchObject({
        code: 1,
        stdout: "",
        stderr: expect.stringMatching(/regular file/i),
      });
    } finally {
      clearTimeout(timer);
    }
    const original = join(root, "regular");
    const link = join(root, "link.txt");
    await writeFile(original, "contents");
    await symlink(original, link);
    expect((await runCli("send", "yes", "--file", link).done).code).toBe(0);
  });

  it("bounds ids, sender labels, display names, and number of attachments", async () => {
    store = new ChannelStore(root);
    const path = join(root, "attachment");
    await writeFile(path, "contents");
    const input = { id: "bounded", from: "agent" as const, text: "x" };
    const outcomes = await Promise.allSettled([
      store.send({ ...input, id: "i".repeat(129) }),
      store.send({ ...input, id: "sender", sender: "s".repeat(65) }),
      store.send({ ...input, id: "count" }, () =>
        Array.from({ length: 21 }, () => ({ path })),
      ),
      store.send({ ...input, id: "name" }, () => [
        { path, name: "🦦".repeat(64) },
      ]),
      store.send({ ...input, id: "mime" }, () => [
        { path, mimeType: "x".repeat(4096) },
      ]),
    ]);
    expect(outcomes.map(({ status }) => status)).toEqual(
      Array(5).fill("rejected"),
    );
    expect(
      await store.send({ ...input, from: "client", clientPubkey: "phone" }),
    ).toMatchObject({ seq: 1 });
    expect(Buffer.byteLength(JSON.stringify(store.replies(0)[0]))).toBeLessThan(
      4 * 1024 * 1024,
    );
  });

  it("listens normally when --store matches", async () => {
    store = new ChannelStore(root);
    await store.send({ id: "reply", from: "client", text: "hello" });
    const listener = runCli("listen", "--after", "0", "--store", store.storeId);
    await waitFor(() => listener.stdout().includes("\n"));
    expect(JSON.parse(listener.stdout())).toMatchObject({ id: "reply" });
    expect(await runCli("listen", "--stroe", "x").done).toMatchObject({
      code: 2,
      stdout: "",
    });
  });

  it("fails fast if listen opens the wrong store", async () => {
    const wrong = runCli("listen", "--after", "100", "--store", "old-store");
    const timer = setTimeout(() => wrong.child.kill("SIGKILL"), 2_500);
    try {
      expect(await wrong.done).toMatchObject({
        code: 1,
        stdout: "",
        stderr: expect.stringMatching(/^[^\n]*store.*mismatch[^\n]*\n$/i),
      });
    } finally {
      clearTimeout(timer);
    }
  });

  it("infers MIME types from attachments sent through hermex", async () => {
    const types = {
      "img.HeIC": "image/heic",
      "img.webp": "image/webp",
      "img.svg": "image/svg+xml",
      "clip.mp4": "video/mp4",
      "audio.m4a": "audio/mp4",
      "audio.opus": "audio/opus",
      "audio.ogg": "audio/ogg",
      "book.pdf": "application/pdf",
      "app.apk": "application/vnd.android.package-archive",
      "file.zip": "application/zip",
      "file.txt": "text/plain",
      "file.md": "text/markdown",
      "file.json": "application/json",
      "file.csv": "text/csv",
      "file.docx":
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      "file.unknown-ext": "application/octet-stream",
    };
    const paths = Object.keys(types).map((name) => join(root, name));
    await Promise.all(paths.map((path) => writeFile(path, "contents")));
    expect(
      (
        await runCli(
          "send",
          "formats",
          "--id",
          "formats",
          ...paths.flatMap((path) => ["--file", path]),
        ).done
      ).code,
    ).toBe(0);
    store = new ChannelStore(root);
    expect(
      Object.fromEntries(
        store
          .get("formats")!
          .files.map(({ name, mimeType }) => [name, mimeType]),
      ),
    ).toEqual(types);
  });

  it("lets the bridge skip unchanged cursors and asynchronously retry busy writes", async () => {
    store = new ChannelStore(root, "bridge");
    await store.sync("phone", 0, 50);
    const locker = new DatabaseSync(join(root, "channel/channel.db"));
    locker.exec("BEGIN IMMEDIATE");
    const unblock = setTimeout(() => locker.exec("ROLLBACK"), 400);
    try {
      const started = Date.now();
      await store.sync("phone", 0, 50);
      expect(Date.now() - started).toBeLessThan(180);
      let timerFired = false;
      const checkTimer = setTimeout(() => {
        timerFired = true;
      }, 25);
      try {
        expect(
          await store.send({ id: "waits", from: "agent", text: "x" }),
        ).toMatchObject({ seq: 1 });
        expect(timerFired).toBe(true);
        expect(Date.now() - started).toBeLessThan(2_000);
      } finally {
        clearTimeout(checkTimer);
      }
    } finally {
      clearTimeout(unblock);
      locker.close();
    }
  }, 8_000);

  it("rejects new sends and drains a write admitted before shutdown", async () => {
    store = new ChannelStore(root, "bridge");
    const path = join(root, "attachment");
    await writeFile(path, "contents");
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => {
      release = resolve;
    });
    const write = store.send(
      { id: "admitted", from: "agent", text: "x" },
      async () => {
        await waiting;
        return [{ path }];
      },
    );
    const outcome = Promise.allSettled([write]);
    const closing = store.close();
    let rejected: unknown;
    try {
      await store.send({ id: "too-late", from: "agent", text: "x" });
    } catch (error) {
      rejected = error;
    }
    release();
    const [result] = await outcome;
    await closing;
    store = undefined;
    expect(rejected).toMatchObject({
      message: expect.stringMatching(/closing/i),
    });
    expect(result).toMatchObject({
      status: "fulfilled",
      value: { id: "admitted" },
    });
    store = new ChannelStore(root);
    expect(store.get("admitted")?.files).toHaveLength(1);
    expect(store.get("too-late")).toBeUndefined();
  });
});

/** The schema and statements of the version before channels (6a36748). */
const oldSchema = `
  CREATE TABLE channel_meta (storeId TEXT NOT NULL, singleton INTEGER PRIMARY KEY CHECK (singleton = 1));
  CREATE TABLE channel_message (
    seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE,
    "from" TEXT NOT NULL, sender TEXT, text TEXT NOT NULL,
    files TEXT NOT NULL, fileDir TEXT, at INTEGER NOT NULL,
    clientPubkey TEXT
  );
  CREATE INDEX channel_message_from_seq ON channel_message("from", seq);
  CREATE TABLE channel_staging (dir TEXT PRIMARY KEY, pid INTEGER NOT NULL);
  CREATE TABLE channel_client (
    pubkey TEXT PRIMARY KEY, syncedSeq INTEGER NOT NULL,
    rungSeq INTEGER NOT NULL DEFAULT 0, lastCreatedAt INTEGER NOT NULL DEFAULT 0
  );
  INSERT INTO channel_meta VALUES ('old-store', 1);
  INSERT INTO channel_client VALUES ('phone-key', 2, 2, 5);
  INSERT INTO channel_staging VALUES ('active', ${process.pid});
`;
const oldInsert = `INSERT INTO channel_message (id, "from", sender, text, files, fileDir, at, clientPubkey)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?)`;

function openOldStore() {
  mkdirSync(join(root, "channel"));
  const old = new DatabaseSync(join(root, "channel", "channel.db"));
  old.exec("PRAGMA journal_mode = WAL");
  old.exec(oldSchema);
  return old;
}

describe("channels", () => {
  it("migrates an old store that an old process still uses", async () => {
    const old = openOldStore();
    try {
      const insert = old.prepare(oldInsert);
      insert.run("a", "agent", "hermes", "hi", "[]", null, 1, null);
      insert.run("b", "client", null, "yes", "[]", null, 2, "phone-key");
      const select = old.prepare(
        "SELECT * FROM channel_message WHERE seq > ? ORDER BY seq",
      );
      expect(select.all(0)).toHaveLength(2);

      // Several first starts at once: one migrates, none fails.
      const lists = await Promise.all(
        [1, 2, 3].map(() => runCli("channel", "list").done),
      );
      for (const { code, stderr, stdout } of lists) {
        expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
        expect(JSON.parse(stdout)).toMatchObject({ id: "phone", name: "Main" });
      }
      store = new ChannelStore(root);
      expect(store.storeId).toBe("old-store");
      expect(store.clients()).toEqual([
        { pubkey: "phone-key", syncedSeq: 2, rungSeq: 2 },
      ]);
      const page = await store.sync("phone-key", 0, 50);
      expect(page.messages.map(({ id, channel }) => [id, channel])).toEqual([
        ["a", "phone"],
        ["b", "phone"],
      ]);
      expect(store.get("a")).toEqual({
        ...{ seq: 1, id: "a", from: "agent", channel: "phone" },
        ...{ sender: "hermes", text: "hi", files: [], at: 1 },
      });

      // The old process keeps writing and reading through its open handle.
      insert.run("c", "agent", null, "from old", "[]", null, 3, null);
      await store.createChannel({ id: "garden", name: "Garden", purpose: "" });
      await store.send({
        ...{ id: "d", from: "client", channel: "garden", text: "water?" },
        clientPubkey: "phone-key",
      });
      expect(store.get("c")?.channel).toBe("phone");
      expect(select.all(2).map(({ id }) => id)).toEqual(["c", "d"]);
    } finally {
      old.close();
    }
    // Reopening changes nothing.
    await store.close();
    store = new ChannelStore(root);
    expect(store.channels().map(({ id }) => id)).toEqual(["phone", "garden"]);
  }, 20_000);

  it("creates a channel once, however many processes ask", async () => {
    const results = await Promise.all(
      ["A", "B"].map(
        (purpose) =>
          runCli("channel", "create", "Home Öffice!", "--purpose", purpose)
            .done,
      ),
    );
    expect(results.map(({ code }) => code)).toEqual([0, 0]);
    const [first, second] = results.map(({ stdout }) => JSON.parse(stdout));
    expect(first).toEqual(second);
    expect(first).toMatchObject({ id: "home-office", createdBy: "agent" });

    const send = await runCli("send", "hi", "--channel", "home-office").done;
    expect(send.code).toBe(0);
    store = new ChannelStore(root);
    expect(store.nextToRing(0)?.channel).toBe("home-office");

    const archive = await runCli("channel", "archive", "home-office").done;
    expect(JSON.parse(archive.stdout).archivedAt).toEqual(expect.any(Number));
    for (const [args, message] of [
      [["send", "x", "--channel", "nowhere"], "Unknown channel: nowhere"],
      [["channel", "archive", "nowhere"], "Unknown channel: nowhere"],
      [["channel", "archive", "phone"], "main channel cannot be"],
      [["channel", "create", "Phone", "--purpose", ""], "built-in main"],
      [["channel", "create", "Дом", "--purpose", ""], "add --id"],
      [
        ["channel", "create", "x", "--purpose", "", "--id", "A:b"],
        "lower-case",
      ],
      [["channel", "create", "Home Office", "--purpose", ""], "is archived"],
    ] as const) {
      const result = await runCli(...args).done;
      expect(result.code).toBe(1);
      expect(result.stderr).toContain(message);
    }
    expect((await runCli("channel", "create", "x").done).code).toBe(2);
    expect(store.latestSeq()).toBe(1);

    // An agent's late answer is kept and brings the channel back.
    const seq = store.channelsSeq();
    expect(
      (await runCli("send", "late", "--channel", "home-office").done).code,
    ).toBe(0);
    expect(
      store.channels().find(({ id }) => id === "home-office"),
    ).not.toHaveProperty("archivedAt");
    expect(store.channelsSeq()).toBe(seq + 1);
  }, 30_000);

  it("syncs only changed channels and rejects changes to the main one", async () => {
    store = new ChannelStore(root);
    const first = await store.sync("phone-key", 0, 50);
    expect(first).toMatchObject({
      channelsSeq: 1,
      channels: [{ id: "phone" }],
    });
    const garden = await store.saveChannel({
      ...{ id: "garden", name: " Garden ", purpose: "Plants" },
    });
    expect(garden).toMatchObject({ name: "Garden", createdBy: "user" });
    // A repeated request changes nothing.
    await store.saveChannel({
      id: "garden",
      name: "Garden",
      purpose: "Plants",
    });
    const second = await store.sync("phone-key", 0, 50, 1);
    expect(second).toMatchObject({ channelsSeq: 2, channels: [garden] });
    const idle = await store.sync("phone-key", 0, 50, 2);
    expect(idle.channelsSeq).toBe(2);
    expect(idle.channels).toBeUndefined();

    await store.saveChannel({ id: "garden", archived: true });
    await expect(
      store.send({ id: "x", from: "client", channel: "garden", text: "x" }),
    ).rejects.toThrow("Channel is archived");
    expect(await store.saveChannel({ id: "garden", archived: false })).toEqual(
      garden,
    );
    await expect(
      store.saveChannel({ id: "phone", archived: true }),
    ).rejects.toThrow("main channel cannot be");
    await expect(store.saveChannel({ id: "new" })).rejects.toThrow(
      "name is required",
    );
  });

  it("gives the listener the channel with its name and purpose", async () => {
    store = new ChannelStore(root);
    await store.saveChannel({
      id: "garden",
      name: "Garden",
      purpose: "Plants",
    });
    await store.send({ id: "1", from: "client", text: "main" });
    await store.send({ id: "2", from: "client", channel: "garden", text: "g" });
    expect(store.replies(0)).toMatchObject([
      { seq: 1, channel: "phone" },
      { channel: "garden", channelName: "Garden", channelPurpose: "Plants" },
    ]);
    expect(store.replies(0)[0]).not.toHaveProperty("channelName");
  });
});
