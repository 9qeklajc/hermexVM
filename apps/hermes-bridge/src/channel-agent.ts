import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { HermesChannelAgent } from "@contexcgi/protocol";
import { parse as parseYaml } from "yaml";
import type { ContextWindows } from "./context-window.js";

/** The conversations the hermex plugin (integrations/hermes-channel) opens. */
const SESSION_PREFIX = "agent:main:hermex:dm:";

type Rec = Record<string, unknown>;
const rec = (value: unknown): Rec =>
  typeof value === "object" && value !== null ? (value as Rec) : {};
const text = (value: unknown): string | undefined =>
  (typeof value === "string" && value.trim()) || undefined;

/** Which model answered last in a conversation, and since when it is used. */
type LastModel = { model?: string; provider?: string; since: number };

/**
 * Hermes keeps the size of the last request through a model switch, although
 * another model counts differently. This tells whose figure it is.
 */
export function readLastModel(
  db: DatabaseSync,
  sessionId: string,
): LastModel | undefined {
  try {
    const row = db
      .prepare(
        `SELECT model, billing_provider AS provider, first_seen AS since
         FROM session_model_usage WHERE session_id = ? AND task = ''
         ORDER BY last_seen DESC LIMIT 1`,
      )
      .get(sessionId);
    return row
      ? {
          model: text(row.model),
          provider: text(row.provider),
          since: Number(row.since),
        }
      : undefined;
  } catch {
    // An older Hermes without this table.
    return undefined;
  }
}

/** Hermes writes the same custom endpoint with and without its prefix. */
const plainProvider = (slug: string) => slug.replace(/^custom:/, "");

/** The size of the last request, unless something has changed since. */
function measuredTokens(
  db: DatabaseSync,
  row: Rec,
  { model, provider }: Pick<HermesChannelAgent, "model" | "provider">,
): number | undefined {
  // Hermes sets 0 after compressing, and a new conversation starts with it.
  const used = Number(row.used);
  const last =
    used > 0 && text(row.session)
      ? readLastModel(db, String(row.session))
      : undefined;
  if (!last || last.model !== model) return undefined;
  if (
    provider &&
    last.provider &&
    last.provider !== "custom" &&
    plainProvider(provider) !== plainProvider(last.provider)
  )
    return undefined;
  // The running turn may be the first one of a new model; the figure is then
  // still the one from before.
  const started = Date.parse(String(row.started ?? "")) / 1000;
  return row.turn && last.since >= started ? undefined : used;
}

/**
 * What the Hermes gateway has on record for each channel's conversation, by
 * channel id, read only. A model that cannot be determined is left out; a
 * channel without a conversation is missing.
 */
export function readChannelAgents(
  hermesHome: string,
  windows?: ContextWindows,
): Record<string, HermesChannelAgent> {
  try {
    const db = new DatabaseSync(join(hermesHome, "state.db"), {
      readOnly: true,
    });
    try {
      const rows = db
        .prepare(
          `SELECT substr(session_key, ${SESSION_PREFIX.length + 1}) AS channel,
                  json_extract(entry_json, '$.model_override.model') AS model,
                  json_extract(entry_json, '$.model_override.provider') AS provider,
                  json_extract(entry_json, '$.active_turn_token') AS turn,
                  json_extract(entry_json, '$.active_turn_started_at') AS started,
                  json_extract(entry_json, '$.session_id') AS session,
                  json_extract(entry_json, '$.last_prompt_tokens') AS used
           FROM gateway_routing WHERE scope = ? AND session_key GLOB '${SESSION_PREFIX}*'`,
        )
        .all(join(hermesHome, "sessions"));
      let configured: ReturnType<typeof configuredModel> | undefined;
      return Object.fromEntries(
        rows.map((row) => {
          const route = text(row.model)
            ? { model: text(row.model), provider: text(row.provider) }
            : (configured ??= configuredModel(hermesHome));
          const agent: HermesChannelAgent = {
            busy: Boolean(row.turn),
            ...route,
          };
          if (row.used !== null) {
            const used = measuredTokens(db, row, route);
            // Without a figure the window would only cost a lookup.
            agent.context =
              used && route.model
                ? {
                    used,
                    ...windows?.get({
                      home: hermesHome,
                      model: route.model,
                      provider: route.provider,
                    }),
                  }
                : {};
          }
          return [String(row.channel), agent];
        }),
      );
    } finally {
      db.close();
    }
  } catch {
    // No Hermes gateway here, or one with a different layout.
    return {};
  }
}

/** The profile default, which Hermes uses while no override is set. */
function configuredModel(
  hermesHome: string,
): Pick<HermesChannelAgent, "model" | "provider"> {
  const config = rec(
    parseYaml(readFileSync(join(hermesHome, "config.yaml"), "utf8")),
  );
  // A per-chat override outranks the default; Hermes alone resolves those.
  const platforms = [
    config,
    rec(config.platforms),
    rec(rec(config.gateway).platforms),
  ];
  if (platforms.some((item) => rec(item.hermex).channel_overrides)) return {};
  const model = config.model;
  if (typeof model === "string") return { model: text(model) };
  const { default: name, model: legacyName, provider } = rec(model);
  return {
    model: text(name) ?? text(legacyName),
    provider: provider === "auto" ? undefined : text(provider),
  };
}
