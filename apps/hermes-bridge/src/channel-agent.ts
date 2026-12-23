import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { HermesChannelAgent } from "@contexcgi/protocol";
import { parse as parseYaml } from "yaml";

/** The conversations the hermex plugin (integrations/hermes-channel) opens. */
const SESSION_PREFIX = "agent:main:hermex:dm:";

type Rec = Record<string, unknown>;
const rec = (value: unknown): Rec =>
  typeof value === "object" && value !== null ? (value as Rec) : {};
const text = (value: unknown): string | undefined =>
  (typeof value === "string" && value.trim()) || undefined;

/**
 * What the Hermes gateway has on record for each channel's conversation, by
 * channel id, read only. A model that cannot be determined is left out; a
 * channel without a conversation is missing.
 */
export function readChannelAgents(
  hermesHome: string,
): Record<string, HermesChannelAgent> {
  try {
    const db = new DatabaseSync(join(hermesHome, "state.db"), {
      readOnly: true,
    });
    let rows: Rec[];
    try {
      rows = db
        .prepare(
          `SELECT substr(session_key, ${SESSION_PREFIX.length + 1}) AS channel,
                  json_extract(entry_json, '$.model_override.model') AS model,
                  json_extract(entry_json, '$.model_override.provider') AS provider,
                  json_extract(entry_json, '$.active_turn_token') AS turn
           FROM gateway_routing WHERE scope = ? AND session_key GLOB '${SESSION_PREFIX}*'`,
        )
        .all(join(hermesHome, "sessions"));
    } finally {
      db.close();
    }
    let configured: ReturnType<typeof configuredModel> | undefined;
    return Object.fromEntries(
      rows.map((row) => [
        row.channel,
        {
          busy: Boolean(row.turn),
          ...(text(row.model)
            ? { model: text(row.model), provider: text(row.provider) }
            : (configured ??= configuredModel(hermesHome))),
        },
      ]),
    );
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
