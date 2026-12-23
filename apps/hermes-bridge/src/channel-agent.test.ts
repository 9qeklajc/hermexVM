import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readChannelAgents } from "./channel-agent.js";
import { ContextWindows } from "./context-window.js";

let home: string;
const readChannelAgent = (path: string) => readChannelAgents(path).phone;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "hermex-channel-agent-"));
});
afterEach(() => rm(home, { recursive: true, force: true }));

const config = (text: string) => writeFile(join(home, "config.yaml"), text);
function route(entry: object, key = "agent:main:hermex:dm:phone") {
  const db = new DatabaseSync(join(home, "state.db"));
  db.exec(
    "CREATE TABLE IF NOT EXISTS gateway_routing (scope, session_key, entry_json, PRIMARY KEY (scope, session_key))",
  );
  db.prepare("INSERT OR REPLACE INTO gateway_routing VALUES (?, ?, ?)").run(
    join(home, "sessions"),
    key,
    JSON.stringify(entry),
  );
  db.close();
}

it("prefers the conversation's override over the profile default", async () => {
  await config("model:\n  default: gpt-6.2-sol\n  provider: openai-codex\n");
  route({ active_turn_token: null });
  expect(readChannelAgent(home)).toEqual({
    busy: false,
    model: "gpt-6.2-sol",
    provider: "openai-codex",
  });
  route({
    active_turn_token: "turn",
    model_override: {
      model: "claude-opus-5-6",
      provider: "custom:claude-bridge",
    },
  });
  expect(readChannelAgent(home)).toEqual({
    busy: true,
    model: "claude-opus-5-6",
    provider: "custom:claude-bridge",
  });
});

it("keeps the conversations of the channels apart", async () => {
  await config("model: default-model\n");
  route({ model_override: { model: "main-model", provider: "p" } });
  route({ active_turn_token: "turn" }, "agent:main:hermex:dm:home-office");
  route({}, "agent:main:telegram:dm:home-office");
  expect(readChannelAgents(home)).toEqual({
    phone: { busy: false, model: "main-model", provider: "p" },
    "home-office": { busy: true, model: "default-model" },
  });
});

it("reports no model rather than a guess", async () => {
  expect(readChannelAgent(home)).toBeUndefined();
  route({}, "agent:main:telegram:dm:1");
  await config("model:\n  default: gpt-6.2-sol\n");
  expect(readChannelAgent(home)).toBeUndefined();
  route({});
  await config(
    "model:\n  default: gpt-6.2-sol\nplatforms:\n  hermex:\n    channel_overrides:\n      phone: {model: other}\n",
  );
  expect(readChannelAgent(home)?.model).toBeUndefined();
});

describe("context", () => {
  const start = "2026-12-23T14:00:00.000001";
  const seconds = Date.parse(start) / 1000;
  function answered(
    model: string,
    provider: string,
    since: number,
    task = "",
    session = "s1",
  ) {
    const db = new DatabaseSync(join(home, "state.db"));
    db.exec(
      "CREATE TABLE IF NOT EXISTS session_model_usage (session_id, model, billing_provider, task, first_seen, last_seen)",
    );
    db.prepare("INSERT INTO session_model_usage VALUES (?, ?, ?, ?, ?, ?)").run(
      session,
      model,
      provider,
      task,
      since,
      since + 1,
    );
    db.close();
  }
  const conversation = (change: object = {}) =>
    route({
      session_id: "s1",
      last_prompt_tokens: 178_235,
      active_turn_token: null,
      model_override: { model: "opus", provider: "custom:bridge" },
      ...change,
    });
  const context = () => readChannelAgent(home)?.context;

  it("reports the last request of the current model", () => {
    conversation();
    answered("sol", "openai-codex", seconds - 90);
    answered("opus", "bridge", seconds - 60);
    answered("sol", "openai-codex", seconds - 30, "background_review");
    expect(context()).toEqual({ used: 178_235 });
    // A later turn of the same model does not make it stale.
    conversation({ active_turn_token: "t", active_turn_started_at: start });
    expect(context()).toEqual({ used: 178_235 });
  });

  it("reports no figure after compressing, a reset or a model switch", () => {
    answered("opus", "custom:bridge", seconds - 60);
    conversation({ last_prompt_tokens: 0 });
    expect(context()).toEqual({});
    conversation({ session_id: "s2" });
    expect(context()).toEqual({});
    conversation({ model_override: { model: "sol", provider: "p" } });
    expect(context()).toEqual({});
    conversation({ model_override: { model: "opus", provider: "openrouter" } });
    expect(context()).toEqual({});
    // The first turn of the new model has asked it, but not ended yet.
    conversation({
      active_turn_token: "turn",
      active_turn_started_at: start,
      model_override: { model: "sol", provider: "openai-codex" },
    });
    answered("sol", "openai-codex", seconds + 5);
    expect(context()).toEqual({});
  });

  it("has nothing to say about an older Hermes", () => {
    conversation();
    expect(context()).toEqual({}); // no session_model_usage
    conversation({ last_prompt_tokens: undefined });
    expect(readChannelAgent(home)).toEqual({
      busy: false,
      model: "opus",
      provider: "custom:bridge",
    });
  });

  it("adds window and threshold of each model on its provider", async () => {
    await config("model: {default: sol, provider: openai-codex}\n");
    conversation();
    answered("opus", "custom:bridge", seconds - 60);
    answered("sol", "openai-codex", seconds - 60, "", "s2");
    route(
      { session_id: "s2", last_prompt_tokens: 9_000 },
      "agent:main:hermex:dm:other",
    );
    const windows = new ContextWindows(({ model, provider }) =>
      Promise.resolve(
        `${provider}/${model}` === "openai-codex/sol"
          ? { size: 500_000, compressAt: 375_000 }
          : { size: 1_000_000 },
      ),
    );
    expect(readChannelAgents(home, windows).phone?.context).toEqual({
      used: 178_235,
    }); // Reading never waits for the lookup.
    await expect
      .poll(() => readChannelAgents(home, windows).other?.context)
      .toEqual({ used: 9_000, size: 500_000, compressAt: 375_000 });
    expect(readChannelAgents(home, windows).phone?.context).toEqual({
      used: 178_235,
      size: 1_000_000,
    });
  });
});
