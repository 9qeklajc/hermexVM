import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { ModelUsage } from "./cost-prices.js";

export type Session = {
  id: string;
  parent: string | null;
  sessionKey: string | null;
  startedAt: number;
  endedAt: number | null;
  endReason: string | null;
  delegateFrom: unknown;
  branchedFrom: unknown;
  resetFrom: unknown;
};

/** One of Hermes' running counters; it only ever grows. */
export type UsageCounter = ModelUsage & {
  /** Session, model, provider, endpoint, mode and task. */
  key: string;
  /** Epoch milliseconds. */
  firstSeen: number;
  lastSeen: number;
  rough: boolean;
};

/** Never creates, changes or locks Hermes' own data. */
export function openHermesState(home: string): DatabaseSync {
  return new DatabaseSync(join(home, "state.db"), {
    readOnly: true,
    timeout: 2_000,
  });
}

const COUNTERS = `
  SELECT session_id, model, billing_provider, billing_base_url, billing_mode,
         task, input_tokens AS input, output_tokens AS output,
         cache_read_tokens AS cacheRead, cache_write_tokens AS cacheWrite,
         first_seen AS firstSeen, last_seen AS lastSeen
  FROM session_model_usage`;

function toCounter(row: Record<string, unknown>): UsageCounter {
  const count = (name: string) => Math.max(0, Number(row[name]) || 0);
  const provider = String(row.billing_provider);
  // The Claude bridge used to report new and cache-written input as one sum.
  // Claude Code caches practically all of its new input, so that sum is priced
  // as cache writes. What is reported separately since then is a few tokens.
  const claudeBridge = /(^|:)claude-bridge$/.test(provider);
  const input = count("input");
  const cacheWrite = count("cacheWrite");
  return {
    key: JSON.stringify([
      row.session_id,
      row.model,
      provider,
      row.billing_base_url,
      row.billing_mode,
      row.task,
    ]),
    model: String(row.model),
    input: claudeBridge ? 0 : input,
    output: count("output"),
    cacheRead: count("cacheRead"),
    cacheWrite: claudeBridge ? input + cacheWrite : cacheWrite,
    firstSeen: count("firstSeen") * 1000,
    lastSeen: count("lastSeen") * 1000,
    rough: claudeBridge && input > cacheWrite,
  };
}

/** Every counter of a profile, including those of helper tasks. */
export function readCounters(home: string): UsageCounter[] {
  const db = openHermesState(home);
  try {
    return db.prepare(COUNTERS).all().map(toCounter);
  } finally {
    db.close();
  }
}

export const SESSION = `
  SELECT id, parent_session_id AS parent, session_key AS sessionKey,
         started_at AS startedAt, ended_at AS endedAt, end_reason AS endReason,
         CASE WHEN json_valid(model_config) THEN json_extract(model_config, '$._delegate_from') END AS delegateFrom,
         CASE WHEN json_valid(model_config) THEN json_extract(model_config, '$._branched_from') END AS branchedFrom,
         CASE WHEN json_valid(model_config) THEN json_extract(model_config, '$._reset_from') END AS resetFrom
  FROM sessions`;

/** hermes_state_common._RESET_END_REASONS */
const RESETS = new Set([
  "session_reset",
  "session_switch",
  "idle",
  "daily",
  "suspended",
  "resume_pending_expired",
]);

/**
 * Why a session has a parent, as in Hermes' hermes_state_common: it was hired,
 * goes on after a compression, or is a conversation of its own (branch, reset).
 * A marker that names another session was only copied along.
 */
export function relation(
  child: Session,
  parent: Session,
): "agent" | "continuation" | "separate" {
  if (child.delegateFrom === parent.id) return "agent";
  if (child.branchedFrom === parent.id || child.resetFrom === parent.id)
    return "separate";
  if (parent.endReason === "compression") return "continuation";
  if (
    parent.endReason === "branched" &&
    child.startedAt >= (parent.endedAt ?? Infinity)
  )
    return "separate";
  if (
    RESETS.has(parent.endReason ?? "") &&
    child.sessionKey &&
    child.sessionKey === parent.sessionKey
  )
    return "separate";
  return "agent";
}

export type Conversation = {
  own: UsageCounter[];
  agents: UsageCounter[];
  agentCount: number;
};

/**
 * The usage of one conversation, or of all conversations a channel has had,
 * together with the agents hired in it at any depth. Each session counts once.
 */
export function readConversation(
  home: string,
  target: { chatId: string } | { channel: string },
): Conversation {
  const db = openHermesState(home);
  try {
    // One consistent state, although an agent may be hired meanwhile.
    db.exec("BEGIN");
    const byId = db.prepare(`${SESSION} WHERE id = ?`);
    const children = db.prepare(`${SESSION} WHERE parent_session_id = ?`);
    const counters = db.prepare(`${COUNTERS} WHERE session_id = ?`);
    const get = (id: string | null) =>
      id ? (byId.get(id) as Session | undefined) : undefined;

    let starts: Session[];
    if ("channel" in target) {
      starts = (
        db
          .prepare(`${SESSION} WHERE source = 'hermex' AND chat_id = ?`)
          .all(target.channel) as Session[]
      ).filter((session) => {
        const parent = get(session.parent);
        return !parent || relation(session, parent) !== "agent";
      });
    } else {
      let start = get(target.chatId);
      // The app may hold the id from before or after a compression.
      for (const passed = new Set<string>(); start && !passed.has(start.id);) {
        passed.add(start.id);
        const parent = get(start.parent);
        if (!parent || relation(start, parent) !== "continuation") break;
        start = parent;
      }
      starts = start ? [start] : [];
    }

    const result: Conversation = { own: [], agents: [], agentCount: 0 };
    const seen = new Set<string>();
    const queue = starts.map((session) => ({ session, hired: false }));
    for (let next = queue.shift(); next; next = queue.shift()) {
      const { session, hired } = next;
      if (seen.has(session.id)) continue;
      seen.add(session.id);
      result[hired ? "agents" : "own"].push(
        ...counters.all(session.id).map(toCounter),
      );
      for (const child of children.all(session.id) as Session[]) {
        const kind = relation(child, session);
        if (kind === "separate" || seen.has(child.id)) continue;
        if (kind === "agent") result.agentCount++;
        queue.push({ session: child, hired: hired || kind === "agent" });
      }
    }
    return result;
  } finally {
    db.close();
  }
}
