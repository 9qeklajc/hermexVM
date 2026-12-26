import { mkdtempSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { FileTransferRegistry } from "@contexcgi/file-transfer";
import type { HermesArtifact, HermesArtifactsInput } from "@contexcgi/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Artifacts, registerArtifactTools } from "./artifacts.js";
import { handoffMessageDigest } from "./handoff.js";

/** Test data only: the parts of Hermes' `state.db` that hold a transcript. */
class FakeState {
  private readonly db: DatabaseSync;
  constructor(home: string) {
    mkdirSync(home, { recursive: true });
    this.db = new DatabaseSync(join(home, "state.db"));
    this.db.exec(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY, source TEXT NOT NULL, session_key TEXT,
        parent_session_id TEXT, started_at REAL NOT NULL, ended_at REAL,
        end_reason TEXT, model_config TEXT, title TEXT,
        archived INTEGER NOT NULL DEFAULT 0, hidden INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL,
        role TEXT NOT NULL, content TEXT, timestamp REAL NOT NULL,
        _compressed_summary INTEGER NOT NULL DEFAULT 0,
        active INTEGER NOT NULL DEFAULT 1,
        compacted INTEGER NOT NULL DEFAULT 0, display_kind TEXT
      );
      CREATE INDEX idx_messages_session_id ON messages(session_id, id);`);
  }
  close() {
    this.db.close();
  }
  exec(sql: string) {
    this.db.exec(sql);
  }
  private insert(table: string, row: Record<string, string | number | null>) {
    const names = Object.keys(row);
    this.db
      .prepare(
        `INSERT INTO ${table} (${names.join()}) VALUES (${names.map(() => "?").join()})`,
      )
      .run(...Object.values(row));
  }
  session(id: string, row: Record<string, string | number | null> = {}) {
    this.insert("sessions", {
      ...{ id, source: "contextvm", started_at: 1, title: `Chat ${id}` },
      ...row,
    });
  }
  /** `at` in epoch seconds, as Hermes stores it. */
  message(
    session_id: string,
    role: string,
    content: string,
    timestamp: number,
    row: Record<string, string | number> = {},
  ) {
    this.insert("messages", { session_id, role, content, timestamp, ...row });
  }
}

let root: string;
let home: string;
let uploads: string;
let state: FakeState;
let registry: FileTransferRegistry;
let artifacts: Artifacts;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "hermex-artifacts-"));
  home = join(root, "home");
  uploads = join(root, "uploads");
  mkdirSync(uploads);
  state = new FakeState(home);
  registry = new FileTransferRegistry({ root: uploads });
  artifacts = new Artifacts(home, registry);
  await writeFile(join(uploads, "plan.pdf"), "a plan");
});
afterEach(() => {
  state.close();
  rmSync(root, { recursive: true, force: true });
});

const upload = (name: string, path = join(uploads, name)) =>
  `[file: ${name} (6 bytes) at ${path}]\nplease read`;
const list = (input: HermesArtifactsInput = {}) =>
  artifacts.list({ agentId: "default", ...input });
const names = (items: HermesArtifact[]) => items.map(({ name }) => name);
async function all(input: HermesArtifactsInput = {}) {
  const items: HermesArtifact[] = [];
  let pages = 0;
  for (let before = input.before; ;) {
    const page = await list({ ...input, before });
    items.push(...page.items);
    pages++;
    if (page.nextBefore === undefined) return { items, pages };
    expect(page.nextBefore).toBeLessThan(before ?? Infinity);
    before = page.nextBefore;
  }
}

describe("files in Hermes' conversations", () => {
  it("lists sent and received ones with their state and their message", async () => {
    state.session("s1", { title: "Garden" });
    const sent = upload("plan.pdf");
    state.message("s1", "user", sent, 100);
    state.message("s1", "assistant", "Here: MEDIA:/outside/secret.txt", 101);
    state.message("s1", "user", upload("gone.pdf"), 102);
    state.message("s1", "assistant", "![pic](https://e.org/p.png)", 103);
    state.message("s1", "tool", "MEDIA:/tool/output.png", 104);
    const { items, latest, nextBefore } = await list();
    expect(latest).toBe(5);
    expect(nextBefore).toBeUndefined();
    expect(
      items.map(({ name, from, state, at }) => [name, from, state, at]),
    ).toEqual([
      ["p.png", "agent", "link", 103_000],
      ["gone.pdf", "client", "missing", 102_000],
      ["secret.txt", "agent", "host", 101_000],
      ["plan.pdf", "client", "available", 100_000],
    ]);
    expect(items[3]).toMatchObject({
      fileId: "plan.pdf",
      sizeBytes: 6,
      mimeType: "application/pdf",
      chat: {
        agentId: "default",
        chatId: "s1",
        title: "Garden",
        source: "contextvm",
      },
      find: {
        digest: handoffMessageDigest("user", sent),
        text: sent.split("\n")[0],
      },
    });
    // Neither a path nor the existence of a file outside is given away.
    expect(items[2]).not.toHaveProperty("fileId");
    expect(items[2]).not.toHaveProperty("sizeBytes");
  });

  it("does not follow a path out of the shared folder", async () => {
    await writeFile(join(root, "private.txt"), "private");
    symlinkSync(join(root, "private.txt"), join(uploads, "link.txt"));
    state.session("s1");
    state.message(
      "s1",
      "user",
      upload("a", join(uploads, "../private.txt")),
      1,
    );
    state.message("s1", "user", upload("b", join(uploads, "link.txt")), 2);
    state.message("s1", "user", upload("c", "../private.txt"), 3);
    state.message("s1", "assistant", "MEDIA:~/x.txt", 4);
    const { items } = await list();
    expect(items.map(({ name, state }) => [name, state])).toEqual([
      ["x.txt", "host"],
      ["c", "missing"],
      ["b", "missing"],
      ["a", "host"],
    ]);
  });

  it("pages through old messages without a gap or a duplicate", async () => {
    state.session("s1");
    state.exec("BEGIN");
    for (let index = 0; index < 9_000; index++)
      state.message(
        "s1",
        "user",
        index % 100 ? "no file" : upload(`file-${index}.pdf`),
        index,
      );
    state.exec("COMMIT");
    const { items, pages } = await all({ limit: 25 });
    expect(pages).toBeGreaterThan(3);
    expect(names(items)).toEqual(
      Array.from(
        { length: 90 },
        (_, index) => `file-${8_900 - index * 100}.pdf`,
      ),
    );
    // Searching covers what was never listed, up to the oldest message.
    const old = await all({ query: "FILE-100.pdf" });
    expect(names(old.items)).toEqual(["file-100.pdf"]);
    expect(names((await all({ kind: "image" })).items)).toEqual([]);
  });

  it("ends a page in time and says how far it has searched", async () => {
    state.session("s1");
    state.exec("BEGIN");
    for (let index = 1; index <= 5_000; index++)
      state.message("s1", "user", "no file", index);
    state.exec("COMMIT");
    let now = 0;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => (now += 600));
    try {
      expect(await list()).toEqual({
        items: [],
        latest: 5_000,
        nextBefore: 1_001,
        searchedTo: 1_001_000,
      });
    } finally {
      clock.mockRestore();
    }
  });

  it("returns only newer messages after a cursor", async () => {
    state.session("s1");
    state.message("s1", "user", upload("old.pdf"), 1);
    const { latest } = await list();
    state.message("s1", "user", upload("new.pdf"), 2);
    expect(names((await list({ after: latest })).items)).toEqual(["new.pdf"]);
    expect((await list({ after: latest + 1 })).items).toEqual([]);
  });

  it("follows a compressed conversation and lists its copies once", async () => {
    state.session("old", {
      ...{ title: null, ended_at: 5, end_reason: "compression" },
    });
    state.session("now", { parent_session_id: "old", title: "Trip" });
    state.session("other");
    state.message("old", "user", upload("first.pdf"), 1);
    // The protected tail is copied, and in-place compaction keeps the original.
    state.message("old", "user", upload("tail.pdf"), 2);
    state.message("now", "user", upload("tail.pdf"), 2);
    state.message("now", "user", upload("put-aside.pdf"), 3, {
      ...{ active: 0, compacted: 1 },
    });
    state.message("now", "assistant", "Summary: MEDIA:/s.png", 4, {
      _compressed_summary: 1,
    });
    state.message("other", "user", upload("other.pdf"), 5);
    const { items } = await list();
    expect(names(items)).toEqual([
      "other.pdf",
      "put-aside.pdf",
      "tail.pdf",
      "first.pdf",
    ]);
    expect(items[3]?.chat).toMatchObject({ chatId: "now", title: "Trip" });
    // Either id of the conversation selects all of it and nothing else.
    for (const chatId of ["old", "now"])
      expect(names((await list({ chatId })).items)).toEqual(
        names(items).slice(1),
      );
  });

  it("includes archived chats but nothing undone, hidden or internal", async () => {
    const show = (id: string, row = {}, message = {}) => {
      state.session(id, row);
      state.message(id, "user", upload(`${id}.pdf`), 1, message);
    };
    show("archived", { archived: 1 });
    show("telegram", { source: "telegram" });
    show("reset", {
      parent_session_id: "telegram",
      model_config: '{"_reset_from":"telegram"}',
    });
    show("undone", {}, { active: 0 });
    show("scaffold", {}, { display_kind: "hidden" });
    show("hidden", { hidden: 1 });
    show("kanban", { source: "kanban" });
    show("channel", { source: "hermex" });
    show("helper", {
      parent_session_id: "telegram",
      model_config: '{"_delegate_from":"telegram"}',
    });
    const { items } = await list();
    expect(names(items)).toEqual(["reset.pdf", "telegram.pdf", "archived.pdf"]);
    expect(items[2]?.chat?.archived).toBe(true);
    for (const chatId of ["hidden", "kanban", "channel", "helper", "unknown"])
      expect((await list({ chatId })).items).toEqual([]);
  });

  it("forgets a deleted chat and a deleted file at once", async () => {
    state.session("s1");
    state.session("s2");
    state.message("s1", "user", upload("plan.pdf"), 1);
    state.message("s2", "user", upload("plan.pdf"), 2);
    state.exec("DELETE FROM messages WHERE session_id = 's1'");
    state.exec("DELETE FROM sessions WHERE id = 's1'");
    const [only, ...others] = (await list()).items;
    expect(others).toEqual([]);
    expect(only).toMatchObject({ state: "available", chat: { chatId: "s2" } });
    await registry.delete("plan.pdf");
    expect((await list()).items[0]?.state).toBe("missing");
  });

  it("reads messages of several parts, and older databases", async () => {
    state.session("s1");
    const text = upload("plan.pdf");
    state.message(
      "s1",
      "user",
      `\u0000json:${JSON.stringify([
        { type: "text", text },
        { type: "image_url", image_url: { url: "data:image/png;base64,AA" } },
      ])}`,
      1,
    );
    expect(names((await list()).items)).toEqual(["plan.pdf"]);
    for (const column of ["_compressed_summary", "compacted", "display_kind"])
      state.exec(`ALTER TABLE messages DROP COLUMN ${column}`);
    for (const column of ["archived", "hidden"])
      state.exec(`ALTER TABLE sessions DROP COLUMN ${column}`);
    expect(names((await list()).items)).toEqual(["plan.pdf"]);
  });

  it("keeps profiles apart", async () => {
    const coder = join(home, "profiles", "coder");
    const other = new FakeState(coder);
    other.session("s1");
    other.message("s1", "user", upload("code.pdf"), 1);
    other.close();
    mkdirSync(join(home, "profiles", "empty"), { recursive: true });
    await writeFile(join(home, "profiles", "empty", "SOUL.md"), "New.");
    expect((await list()).items).toEqual([]);
    expect(names((await list({ agentId: "coder" })).items)).toEqual([
      "code.pdf",
    ]);
    expect(await list({ agentId: "empty" })).toEqual({ items: [], latest: 0 });
    await expect(list({ agentId: "../home" })).rejects.toThrow("unknown agent");
  });
});

describe("media generated in the app", () => {
  it("is listed from the shared folder, page by page", async () => {
    for (const name of ["one.png", "two.png", "three.mp4"]) {
      await registry.storeBuffer({
        filename: name,
        bytes: Buffer.from(name),
        metadata: { generatedBy: "routstr" },
      });
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const first = await artifacts.list({ limit: 2 });
    expect(names(first.items)).toEqual(["three.mp4", "two.png"]);
    expect(first.items[0]).toMatchObject({ from: "agent", state: "available" });
    expect(first.items[0]).not.toHaveProperty("chat");
    const rest = await artifacts.list({ before: first.nextBefore });
    expect(names(rest.items)).toEqual(["one.png"]);
    expect((await artifacts.list({ after: first.latest })).items).toEqual([]);
    expect(names((await artifacts.list({ kind: "video" })).items)).toEqual([
      "three.mp4",
    ]);
    await rm(uploads, { recursive: true });
    expect((await artifacts.list({})).items).toEqual([]);
  });
});

it("serves identified clients only", async () => {
  type Handler = (
    args: HermesArtifactsInput,
    extra: { _meta?: Record<string, unknown> },
  ) => Promise<{ structuredContent: unknown }>;
  let handler: Handler | undefined;
  registerArtifactTools(
    {
      registerTool: (_name: string, _config: unknown, given: Handler) => {
        handler = given;
      },
    } as unknown as McpServer,
    artifacts,
  );
  const extra = { _meta: { clientPubkey: "phone" } };
  await expect(handler!({ agentId: "default" }, {})).rejects.toThrow(
    "Client identity",
  );
  await expect(handler!({ chatId: "s1" }, extra)).rejects.toThrow("agentId");
  expect(
    (await handler!({ agentId: "default" }, extra)).structuredContent,
  ).toEqual({ items: [], latest: 0 });
});
