/** Test data only: a Hermes home with the parts of `state.db` that costs use. */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export type FakeSession = {
  id: string;
  source?: string;
  chatId?: string;
  parent?: string;
  sessionKey?: string;
  startedAt?: number;
  endedAt?: number;
  endReason?: string;
  config?: Record<string, unknown>;
};
export type FakeUsage = {
  session: string;
  model?: string;
  provider?: string;
  task?: string;
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  /** Epoch milliseconds. */
  first?: number;
  last?: number;
};

export class FakeHermes {
  constructor(readonly home: string) {
    mkdirSync(home, { recursive: true });
    this.write((db) =>
      db.exec(`
        CREATE TABLE IF NOT EXISTS sessions (
          id TEXT PRIMARY KEY, source TEXT, chat_id TEXT, session_key TEXT,
          parent_session_id TEXT, started_at REAL, ended_at REAL,
          end_reason TEXT, model_config TEXT
        );
        CREATE TABLE IF NOT EXISTS session_model_usage (
          session_id TEXT, model TEXT, billing_provider TEXT,
          billing_base_url TEXT DEFAULT '', billing_mode TEXT DEFAULT '',
          task TEXT, input_tokens INTEGER, output_tokens INTEGER,
          cache_read_tokens INTEGER, cache_write_tokens INTEGER,
          first_seen REAL, last_seen REAL,
          PRIMARY KEY (session_id, model, billing_provider, billing_base_url,
                       billing_mode, task)
        );
      `),
    );
  }

  private write(run: (db: DatabaseSync) => void): void {
    const db = new DatabaseSync(join(this.home, "state.db"));
    try {
      // One transaction: a commit per row takes seconds on a busy disk.
      db.exec("BEGIN");
      run(db);
      db.exec("COMMIT");
    } finally {
      db.close();
    }
  }

  prices(models: Record<string, Record<string, Record<string, number>>>) {
    const catalog = Object.entries(models).map(([provider, costs]) => [
      provider,
      {
        models: Object.fromEntries(
          Object.entries(costs).map(([model, cost]) => [model, { cost }]),
        ),
      },
    ]);
    writeFileSync(
      join(this.home, "models_dev_cache.json"),
      JSON.stringify(Object.fromEntries(catalog)),
    );
  }

  session(...sessions: FakeSession[]): void {
    this.write((db) => {
      for (const item of sessions)
        db.prepare(
          "INSERT OR REPLACE INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        ).run(
          item.id,
          item.source ?? "subagent",
          item.chatId ?? null,
          item.sessionKey ?? null,
          item.parent ?? null,
          item.startedAt ?? 0,
          item.endedAt ?? null,
          item.endReason ?? null,
          item.config ? JSON.stringify(item.config) : null,
        );
    });
  }

  /** Sets the running total of one counter, like Hermes after a call. */
  usage(...usages: FakeUsage[]): void {
    this.write((db) => {
      for (const item of usages)
        db.prepare(
          `INSERT OR REPLACE INTO session_model_usage
             (session_id, model, billing_provider, task, input_tokens,
              output_tokens, cache_read_tokens, cache_write_tokens,
              first_seen, last_seen)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          item.session,
          item.model ?? "gpt-test",
          item.provider ?? "openai-codex",
          item.task ?? "",
          item.input ?? 0,
          item.output ?? 0,
          item.cacheRead ?? 0,
          item.cacheWrite ?? 0,
          (item.first ?? 0) / 1000,
          (item.last ?? item.first ?? 0) / 1000,
        );
    });
  }
}
