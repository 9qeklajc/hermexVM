import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it } from "vitest";
import { readChannelAgents } from "./channel-agent.js";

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
