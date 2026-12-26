import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { setImmediate as nextTurn } from "node:timers/promises";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { FileTransferRegistry } from "@contexcgi/file-transfer";
import {
  findArtifactRefs,
  HERMES_ARTIFACT_KINDS,
  HERMES_ARTIFACT_MARKERS,
  HERMES_ARTIFACTS_LIST_TOOL_NAME,
  isHermesAutoContinueNote,
  matchesArtifactFilter,
  type HermesArtifact,
  type HermesArtifactRef,
  type HermesArtifactsInput,
  type HermesArtifactsResult,
} from "@contexcgi/protocol";
import { z } from "zod";
import { requireClientPubkey } from "./channel-tools.js";
import {
  openHermesState,
  relation,
  SESSION,
  type Session,
} from "./cost-sessions.js";
import { handoffMessageDigest } from "./handoff.js";
import { agentExists } from "./profiles.js";

const PAGE_ITEMS = 30;
const PAGE_BYTES = 20 * 1024;
/** Between two slices the bridge serves other requests. */
const SLICE_ROWS = 2_000;
/** A page may end early; the app then asks for the next one. */
const PAGE_MS = 1_000;
const FIND_CHARS = 500;
/** hermes_state_sessions.INTERNAL_LISTING_SOURCES: never listed as a chat. */
const INTERNAL_SOURCES = ["kanban", "tool", "oneshot"];
/** The conversations behind the channels, whose files the app has already. */
const CHANNEL_SOURCE = "hermex";
/** hermes_state_messages._CONTENT_JSON_PREFIX: content made of several parts. */
const PARTS_PREFIX = "\u0000json:";

type Files = Pick<FileTransferRegistry, "covers" | "locate" | "generated">;
type Row = {
  id: number;
  sessionId: string;
  role: "user" | "assistant";
  content: Uint8Array;
  at: number;
};
type SessionRow = Session & {
  title: string | null;
  source: string | null;
  hidden: number;
  archived: number;
};
type Conversation = {
  /** Stays the same when Hermes compresses the conversation. */
  root: string;
  chat: Omit<NonNullable<HermesArtifact["chat"]>, "agentId">;
};

function plainText(bytes: Uint8Array): string {
  const content = Buffer.from(bytes).toString("utf8");
  if (!content.startsWith(PARTS_PREFIX)) return content;
  try {
    const parts: unknown = JSON.parse(content.slice(PARTS_PREFIX.length));
    if (typeof parts === "string") return parts;
    if (!Array.isArray(parts)) return "";
    return parts
      .map((part: { type?: unknown; text?: unknown } | string) =>
        typeof part === "string"
          ? part
          : typeof part?.text === "string"
            ? part.text
            : "",
      )
      .join("");
  } catch {
    return "";
  }
}

/** Older Hermes versions lack some columns; their rows then have the default. */
function columnReader(db: DatabaseSync, table: "messages" | "sessions") {
  const known = new Set(
    db
      .prepare("SELECT name FROM pragma_table_info(?)")
      .all(table)
      .map(({ name }) => String(name)),
  );
  return (name: string, fallback: string) =>
    known.has(name) ? name : fallback;
}

/** Which conversation a session belongs to, as Hermes' own list shows them. */
class Conversations {
  private readonly found = new Map<string, Conversation | null>();
  private readonly byId;
  private readonly children;

  constructor(db: DatabaseSync) {
    const column = columnReader(db, "sessions");
    const select = `
      SELECT shown.*, s.title, s.source,
             ${column("hidden", "0")} AS hidden, ${column("archived", "0")} AS archived
      FROM (${SESSION}) shown JOIN sessions s ON s.id = shown.id`;
    this.byId = db.prepare(`${select} WHERE shown.id = ?`);
    this.children = db.prepare(
      `${select} WHERE shown.parent = ? ORDER BY shown.startedAt DESC`,
    );
  }

  private get(id: string | null): SessionRow | undefined {
    return id ? (this.byId.get(id) as SessionRow | undefined) : undefined;
  }

  private continuations(session: SessionRow): SessionRow[] {
    return (this.children.all(session.id) as SessionRow[]).filter(
      (child) => relation(child, session) === "continuation",
    );
  }

  private root(id: string): SessionRow | undefined {
    let session = this.get(id);
    for (
      const passed = new Set<string>();
      session && !passed.has(session.id);
    ) {
      passed.add(session.id);
      const parent = this.get(session.parent);
      if (!parent) return session;
      const kind = relation(session, parent);
      // What a hired agent did is not part of a conversation with the user.
      if (kind === "agent") return undefined;
      if (kind === "separate") return session;
      session = parent;
    }
    return undefined;
  }

  /** Null for sessions that are not a conversation of their own in the app. */
  of(id: string): Conversation | null {
    const known = this.found.get(id);
    if (known !== undefined) return known;
    let conversation: Conversation | null = null;
    const root = this.root(id);
    if (
      root &&
      !root.hidden &&
      root.source !== CHANNEL_SOURCE &&
      !INTERNAL_SOURCES.includes(root.source ?? "")
    ) {
      let tip = root;
      for (const passed = new Set<string>(); !passed.has(tip.id);) {
        passed.add(tip.id);
        tip = this.continuations(tip)[0] ?? tip;
      }
      conversation = {
        root: root.id,
        chat: {
          chatId: tip.id,
          title: (tip.title ?? root.title ?? "").slice(0, 200),
          source: root.source ?? "",
          ...(root.archived || tip.archived ? { archived: true } : {}),
        },
      };
    }
    this.found.set(id, conversation);
    return conversation;
  }

  /** Every session of the conversation that `id` is a part of. */
  parts(id: string): string[] {
    const parts = new Set<string>();
    const root = this.of(id) && this.root(id);
    for (const queue = root ? [root] : []; queue.length;) {
      const session = queue.shift()!;
      if (parts.has(session.id)) continue;
      parts.add(session.id);
      queue.push(...this.continuations(session));
    }
    return [...parts];
  }
}

export class Artifacts {
  constructor(
    private readonly hermesHome: string,
    private readonly files?: Files,
  ) {}

  async list(input: HermesArtifactsInput): Promise<HermesArtifactsResult> {
    const { agentId } = input;
    if (!agentId) return this.generated(input);
    if (!agentExists(this.hermesHome, agentId))
      throw new Error(`unknown agent profile: ${agentId}`);
    const home =
      agentId === "default"
        ? this.hermesHome
        : join(this.hermesHome, "profiles", agentId);
    // A profile without conversations has no database yet.
    if (!existsSync(join(home, "state.db"))) return { items: [], latest: 0 };
    const db = openHermesState(home);
    try {
      return await this.search(db, agentId, input);
    } finally {
      db.close();
    }
  }

  private async search(
    db: DatabaseSync,
    agentId: string,
    input: HermesArtifactsInput,
  ): Promise<HermesArtifactsResult> {
    const { chatId, after = 0, limit = PAGE_ITEMS } = input;
    const conversations = new Conversations(db);
    const { latest } = db
      .prepare("SELECT coalesce(max(id), 0) AS latest FROM messages")
      .get() as { latest: number };
    const parts = chatId ? conversations.parts(chatId) : null;
    if (parts && !parts.length) return { items: [], latest };

    const column = columnReader(db, "messages");
    // As in Hermes' own transcript: with what a compression put aside, but
    // without what was undone, hidden or written as a summary. As a string,
    // content of several parts would end at the zero byte it starts with.
    const rows = db.prepare(`
      SELECT id, session_id AS sessionId, role, timestamp * 1000 AS at,
             CAST(content AS BLOB) AS content
      FROM messages
      WHERE id >= ? AND id < ? AND role IN ('user', 'assistant')
        AND (${column("active", "1")} = 1 OR ${column("compacted", "0")} = 1)
        AND coalesce(${column("display_kind", "''")}, '') <> 'hidden'
        AND ${column("_compressed_summary", "0")} = 0
        ${parts ? "AND session_id IN (SELECT value FROM json_each(?))" : ""}
        AND (${HERMES_ARTIFACT_MARKERS.map(() => "instr(content, ?)").join(" OR ")})
      ORDER BY id DESC`);
    const values = [
      ...(parts ? [JSON.stringify(parts)] : []),
      ...HERMES_ARTIFACT_MARKERS,
    ];
    const timeAt = db.prepare(
      "SELECT timestamp * 1000 AS at FROM messages WHERE id >= ? ORDER BY id LIMIT 1",
    );

    const items = new Map<string, HermesArtifact>();
    let bytes = 0;
    let end = Math.min(input.before ?? Infinity, latest + 1);
    const deadline = Date.now() + PAGE_MS;
    search: while (end > after + 1) {
      // The index finds the messages of one conversation, so it needs no slices.
      const start = parts ? after + 1 : Math.max(after + 1, end - SLICE_ROWS);
      for (const row of rows.all(start, end, ...values) as Row[]) {
        if (items.size >= limit || bytes >= PAGE_BYTES) {
          end = row.id + 1;
          break search;
        }
        for (const item of await this.read(row, agentId, conversations)) {
          if (items.has(item.key) || !matchesArtifactFilter(item, input))
            continue;
          items.set(item.key, item);
          bytes += Buffer.byteLength(JSON.stringify(item));
        }
      }
      end = start;
      if (Date.now() >= deadline) break;
      await nextTurn();
    }
    const more = end > after + 1;
    const reached = more
      ? (timeAt.get(end) as { at: number } | undefined)
      : undefined;
    return {
      items: [...items.values()],
      latest,
      ...(more ? { nextBefore: end } : {}),
      ...(reached ? { searchedTo: Math.floor(reached.at) } : {}),
    };
  }

  private async read(
    row: Row,
    agentId: string,
    conversations: Conversations,
  ): Promise<HermesArtifact[]> {
    const text = plainText(row.content);
    if (
      row.role === "user" &&
      (text.trimStart().startsWith("[System:") ||
        isHermesAutoContinueNote(text))
    )
      return [];
    const from = row.role === "user" ? "client" : "agent";
    const refs = findArtifactRefs(from, text);
    const conversation = refs.length ? conversations.of(row.sessionId) : null;
    if (!conversation) return [];
    const at = Math.floor(row.at);
    const digest = handoffMessageDigest(row.role, text);
    return Promise.all(
      refs.map(async (ref) => ({
        // Hermes copies messages when it compresses; a copy keeps time and text.
        key: createHash("sha256")
          .update(
            JSON.stringify([agentId, conversation.root, at, digest, ref.text]),
          )
          .digest("hex")
          .slice(0, 32),
        from,
        at,
        ...(await this.resolve(ref)),
        chat: { agentId, ...conversation.chat },
        find: { digest, text: ref.text.slice(0, FIND_CHARS) },
      })),
    );
  }

  /** Never tells whether a file outside the shared folder exists. */
  private async resolve(ref: HermesArtifactRef) {
    const known = {
      name: ref.name,
      ...(ref.sizeBytes === undefined ? {} : { sizeBytes: ref.sizeBytes }),
    };
    if (ref.url) return { ...known, state: "link" as const, url: ref.url };
    // The app writes an upload's id if the bridge did not name its path.
    const target = ref.fileId ?? ref.path!;
    if (
      !ref.fileId &&
      (isAbsolute(target)
        ? !this.files?.covers(target)
        : /^~|[\\:]/.test(target))
    )
      return { ...known, state: "host" as const };
    const file = await this.files?.locate(target).catch(() => undefined);
    if (!file) return { ...known, state: "missing" as const };
    return {
      ...known,
      state: "available" as const,
      fileId: file.id,
      sizeBytes: file.sizeBytes,
      mimeType: file.mimeType,
    };
  }

  /** The media generator's files: no conversation mentions them. */
  private async generated(
    input: HermesArtifactsInput,
  ): Promise<HermesArtifactsResult> {
    const { before = Infinity, after = 0, limit = PAGE_ITEMS } = input;
    const files = ((await this.files?.generated()) ?? []).sort(
      (a, b) => b.changedAt - a.changedAt,
    );
    const items: HermesArtifact[] = [];
    let nextBefore: number | undefined;
    for (const file of files) {
      const { id, filename, sizeBytes, mimeType, changedAt: at } = file;
      if (at >= before || at <= after) continue;
      // Files of the same moment stay on one page, as the cursor is a time.
      if (items.length >= limit && at !== items.at(-1)!.at) {
        nextBefore = items.at(-1)!.at;
        break;
      }
      const item: HermesArtifact = {
        ...{ key: `generated:${id}`, name: filename, from: "agent", at },
        ...{ sizeBytes, mimeType, state: "available", fileId: id },
      };
      if (matchesArtifactFilter(item, input)) items.push(item);
    }
    return {
      items,
      latest: files[0]?.changedAt ?? 0,
      ...(nextBefore === undefined
        ? {}
        : { nextBefore, searchedTo: nextBefore }),
    };
  }
}

/** The transport's allowlist decides who may call this, as for every tool. */
export function registerArtifactTools(
  server: McpServer,
  artifacts: Artifacts,
): void {
  server.registerTool(
    HERMES_ARTIFACTS_LIST_TOOL_NAME,
    {
      title: "List the files of all conversations",
      description:
        "Lists files that were sent or received in one profile's conversations, newest first, archived ones included; without a profile, media generated in the app. Returns names and states, never contents.",
      inputSchema: {
        agentId: z.string().min(1).optional(),
        chatId: z.string().min(1).optional(),
        query: z.string().max(200).optional(),
        kind: z.enum(HERMES_ARTIFACT_KINDS).optional(),
        before: z.number().int().nonnegative().optional(),
        after: z.number().int().nonnegative().optional(),
        limit: z.number().int().min(1).max(50).optional(),
      },
    },
    async (args, extra) => {
      requireClientPubkey(extra);
      if (args.chatId && !args.agentId)
        throw new Error("A chatId needs an agentId");
      return { content: [], structuredContent: await artifacts.list(args) };
    },
  );
}
