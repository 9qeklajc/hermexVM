import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { HermesChannelAgent } from "@contexcgi/protocol";
import { parse as parseYaml } from "yaml";

/** The one conversation the hermex plugin (integrations/hermes-channel) opens. */
const SESSION_KEY = "agent:main:hermex:dm:phone";

type Rec = Record<string, unknown>;
const rec = (value: unknown): Rec =>
  typeof value === "object" && value !== null ? (value as Rec) : {};
const text = (value: unknown): string | undefined =>
  (typeof value === "string" && value.trim()) || undefined;

/**
 * What the Hermes gateway has on record for the channel conversation, read
 * only. A model that cannot be determined is left out; undefined means the
 * conversation itself is unknown.
 */
export function readChannelAgent(
  hermesHome: string,
): HermesChannelAgent | undefined {
  try {
    const db = new DatabaseSync(join(hermesHome, "state.db"), {
      readOnly: true,
    });
    let row: Rec | undefined;
    try {
      row = db
        .prepare(
          `SELECT json_extract(entry_json, '$.model_override.model') AS model,
                  json_extract(entry_json, '$.model_override.provider') AS provider,
                  json_extract(entry_json, '$.active_turn_token') AS turn
           FROM gateway_routing WHERE scope = ? AND session_key = ?`,
        )
        .get(join(hermesHome, "sessions"), SESSION_KEY);
    } finally {
      db.close();
    }
    if (!row) return undefined;
    return {
      busy: Boolean(row.turn),
      ...(text(row.model)
        ? { model: text(row.model), provider: text(row.provider) }
        : configuredModel(hermesHome)),
    };
  } catch {
    // No Hermes gateway here, or one with a different layout.
    return undefined;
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
