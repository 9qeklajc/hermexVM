import { createHash } from "node:crypto";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type {
  HermesCostsChatInput,
  HermesCostsSummaryResult,
} from "@contexcgi/protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FakeHermes } from "./cost-fixture.js";
import { CostLedger, dayOf, piUsage } from "./cost-ledger.js";
import { PriceList } from "./cost-prices.js";
import { readCounters } from "./cost-sessions.js";
import { Costs, registerCostTools } from "./cost-tools.js";

const M = 1_000_000;
/** Noon of a local day in January 2026, plus minutes. */
const at = (day: number, minutes = 0) =>
  new Date(2026, 0, day, 12, minutes).getTime();

let root: string;
let hermes: FakeHermes;
const closing: { close(): void }[] = [];
const track = <T extends { close(): void }>(item: T): T => {
  closing.push(item);
  return item;
};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "hermex-costs-"));
  hermes = new FakeHermes(join(root, "home"));
  hermes.prices({
    openai: {
      "gpt-test": { input: 1, output: 10, cache_read: 0.1 },
      "gpt-small": { input: 0.5, output: 1 },
    },
    anthropic: {
      "claude-opus-5-6": {
        input: 4,
        output: 20,
        cache_read: 0.2,
        cache_write: 5,
      },
    },
    openrouter: {
      "openai/gpt-test": { input: 99, output: 99 },
      "maker/other-1.5": { input: 2, output: 2 },
      "openai/gpt-silent": {},
    },
  });
});
afterEach(() => {
  for (const item of closing.splice(0)) item.close();
  rmSync(root, { recursive: true, force: true });
});

const costs = (pi?: string) =>
  track(new Costs(hermes.home, join(root, "data"), pi));
const chat = (input: HermesCostsChatInput) => costs().chat(input);

describe("what belongs to a conversation", () => {
  it("adds up a channel's conversations and the agents of its agents", () => {
    const delegate = (id: string, parent: string) => ({
      id,
      parent,
      config: { _delegate_from: parent },
    });
    hermes.session(
      {
        id: "a",
        source: "hermex",
        chatId: "phone",
        endReason: "session_reset",
      },
      {
        ...{ id: "b", source: "hermex", chatId: "phone", parent: "a" },
        config: { _reset_from: "a" },
      },
      delegate("a1", "a"),
      delegate("b1", "b"),
      delegate("b11", "b1"),
      { id: "x", source: "hermex", chatId: "other" },
      { id: "t", source: "telegram", chatId: "phone" },
      delegate("x1", "x"),
    );
    for (const session of ["a", "b", "a1", "b1", "b11", "x", "t", "x1"])
      hermes.usage({ session, input: M });
    expect(chat({ channel: "phone" })).toEqual({
      total: { tokens: 5 * M, usd: 5 },
      own: { tokens: 2 * M, usd: 2 },
      agents: { tokens: 3 * M, usd: 3, count: 3 },
      models: [{ model: "gpt-test", tokens: 5 * M, usd: 5 }],
    });
    expect(chat({ channel: "new" }).total).toEqual({ tokens: 0 });
  });

  it("keeps a chat whole through compressions, from either id", () => {
    hermes.session(
      { id: "old", source: "contextvm", endReason: "compression" },
      { id: "helper", parent: "old", config: { _delegate_from: "old" } },
      { id: "new", source: "contextvm", parent: "old" },
      { id: "late", parent: "new", config: { _delegate_from: "new" } },
    );
    for (const session of ["old", "helper", "new", "late"])
      hermes.usage({ session, input: M });
    for (const chatId of ["old", "new"])
      expect(chat({ agentId: "default", chatId })).toMatchObject({
        own: { usd: 2 },
        agents: { usd: 2, count: 2 },
      });
  });

  it("counts a compressed agent once and as an agent", () => {
    // The continuation carries its predecessor's marker along.
    const config = { _delegate_from: "main" };
    hermes.session(
      { id: "main", source: "contextvm" },
      { id: "w1", parent: "main", config, endReason: "compression" },
      { id: "w2", parent: "w1", config },
    );
    for (const session of ["main", "w1", "w2"])
      hermes.usage({ session, input: M });
    expect(chat({ agentId: "default", chatId: "main" })).toMatchObject({
      own: { usd: 1 },
      agents: { usd: 2, count: 1 },
    });
  });

  it("leaves out branches and resets, which are chats of their own", () => {
    hermes.session(
      {
        ...{ id: "main", source: "cli", sessionKey: "k" },
        ...{ endReason: "session_reset", endedAt: 5 },
      },
      { id: "branch", parent: "main", config: { _branched_from: "main" } },
      { id: "reset", parent: "main", sessionKey: "k", startedAt: 6 },
      { id: "hired", parent: "main", startedAt: 6 },
    );
    for (const session of ["main", "branch", "reset", "hired"])
      hermes.usage({ session, input: M });
    expect(chat({ agentId: "default", chatId: "main" })).toMatchObject({
      total: { usd: 2 },
      agents: { count: 1 },
    });
    expect(chat({ agentId: "default", chatId: "branch" }).total.usd).toBe(1);
  });

  it("splits a model switch and includes helper tasks", () => {
    hermes.session({ id: "c", source: "contextvm" });
    hermes.usage(
      { session: "c", output: M },
      { session: "c", output: M, task: "vision", model: "openai/gpt-test" },
      { session: "c", input: M, model: "gpt-small" },
    );
    expect(chat({ agentId: "default", chatId: "c" }).models).toEqual([
      { model: "gpt-test", tokens: 2 * M, usd: 20 },
      { model: "gpt-small", tokens: M, usd: 0.5 },
    ]);
  });

  it("reads other profiles from their own home", () => {
    const coder = new FakeHermes(join(hermes.home, "profiles", "coder"));
    coder.session({ id: "c", source: "contextvm" });
    coder.usage({ session: "c", input: M });
    expect(chat({ agentId: "coder", chatId: "c" }).total.usd).toBe(1);
    expect(chat({ agentId: "default", chatId: "c" }).total.tokens).toBe(0);
    expect(() => chat({ agentId: "../x", chatId: "c" })).toThrow("unknown");
  });

  it("never writes to Hermes' database", async () => {
    hermes.session({ id: "c", source: "hermex", chatId: "phone" });
    hermes.usage({ session: "c", input: M });
    const digest = () =>
      createHash("sha256")
        .update(readFileSync(join(hermes.home, "state.db")))
        .digest("hex");
    const before = digest();
    const all = costs();
    all.chat({ channel: "phone" });
    await all.summary();
    expect(digest()).toBe(before);
  });
});

describe("prices", () => {
  const value = (model: string, usage = {}) =>
    new PriceList(join(hermes.home, "models_dev_cache.json")).value([
      ...[
        { model, input: M, output: 0, cacheRead: 0, cacheWrite: 0, ...usage },
      ],
    ]);

  it("prefers the maker's list and knows the spellings of a model", () => {
    for (const name of ["gpt-test", "openai/gpt-test", "@GPT-Test"])
      expect(value(name).total.usd).toBe(1);
    for (const name of ["claude-opus-5.6", "anthropic/claude-opus-5-6"])
      expect(value(name).models).toEqual([
        { model: "claude-opus-5-6", tokens: M, usd: 4 },
      ]);
    expect(value("other-1_5").total.usd).toBe(2);
  });

  it("charges cached text as input if it has no price of its own", () => {
    expect(value("gpt-small", { cacheRead: M, cacheWrite: M }).total.usd).toBe(
      1.5,
    );
  });

  it("shows an unknown price as missing, never as 0", () => {
    hermes.session({ id: "c", source: "hermex", chatId: "phone" });
    hermes.usage(
      { session: "c", input: M },
      { session: "c", input: 2 * M, model: "home-made:latest" },
      { session: "c", input: M, model: "gpt-silent" },
    );
    const { total, models } = chat({ channel: "phone" });
    expect(total).toEqual({ tokens: 4 * M, usd: 1, unpricedTokens: 3 * M });
    expect(models.slice(1)).toEqual([
      { model: "home-made:latest", tokens: 2 * M, unpricedTokens: 2 * M },
      { model: "gpt-silent", tokens: M, unpricedTokens: M },
    ]);
    rmSync(join(hermes.home, "models_dev_cache.json"));
    expect(chat({ channel: "phone" }).total.usd).toBeUndefined();
  });

  it("prices the Claude bridge's input as cache writes, before and after it tells them apart", () => {
    hermes.session({ id: "c", source: "hermex", chatId: "phone" });
    const row = {
      ...{ session: "c", model: "claude-opus-5-6" },
      provider: "custom:claude-bridge",
    };
    hermes.usage({ ...row, input: M });
    const before = chat({ channel: "phone" });
    expect(before).toMatchObject({ total: { usd: 8 }, rough: true });
    hermes.usage({ ...row, input: M, cacheWrite: 2 * M });
    const after = chat({ channel: "phone" });
    expect(after.total.usd).toBe(24);
    expect(after.rough).toBeUndefined();
  });
});

describe("daily record", () => {
  const ledger = () => track(new CostLedger(join(root, "data")));
  const byDay = (from: CostLedger) =>
    Object.fromEntries(from.read().map(({ day, input }) => [day, input]));
  const record = (to: CostLedger, now: number) =>
    to.record(readCounters(hermes.home), now);

  it("books growth on the day it happened, and nothing twice", () => {
    const daily = ledger();
    hermes.usage({ session: "c", input: 10, first: at(5), last: at(5, 1) });
    record(daily, at(5, 2));
    record(daily, at(5, 7));
    hermes.usage({ session: "c", input: 25, first: at(5), last: at(5, 8) });
    record(daily, at(5, 12));
    record(daily, at(6));
    hermes.usage({ session: "c", input: 100, first: at(5), last: at(6, 3) });
    record(daily, at(6, 5));
    expect(byDay(daily)).toEqual({ "2026-01-05": 25, "2026-01-06": 75 });
    expect(daily.since).toBe("2026-01-05");
  });

  it("dates older usage only if it fits into one day", () => {
    const daily = ledger();
    hermes.usage(
      { session: "short", input: 1, first: at(2), last: at(2, 30) },
      { session: "long", input: 20, first: at(2), last: at(4) },
    );
    record(daily, at(5));
    expect(byDay(daily)).toEqual({ "2026-01-02": 1, "": 20 });
  });

  it("does not guess after a pause over several days", () => {
    const daily = ledger();
    hermes.usage({ session: "c", input: 10, first: at(5), last: at(5) });
    record(daily, at(5, 1));
    hermes.usage({ session: "c", input: 30, first: at(5), last: at(8) });
    hermes.usage({ session: "new", input: 5, first: at(7), last: at(7, 1) });
    record(daily, at(9));
    expect(byDay(daily)).toEqual({
      ...{ "2026-01-05": 10, "2026-01-07": 5 },
      "": 20,
    });
  });

  it("allows for a reading interval across midnight", () => {
    const daily = ledger();
    const midnight = new Date(2026, 0, 6).getTime();
    hermes.usage({ session: "c", input: 10, first: at(5), last: at(5) });
    record(daily, midnight - 60_000);
    hermes.usage({ session: "c", input: 15, first: at(5), last: midnight + 1 });
    record(daily, midnight + 240_000);
    expect(byDay(daily)).toEqual({ "2026-01-05": 10, "2026-01-06": 5 });
  });

  it("survives a restart, a deleted session and a restored backup", () => {
    const usage = { session: "c", first: at(5) };
    hermes.usage({ ...usage, input: 100, last: at(5) });
    const first = new CostLedger(join(root, "data"));
    record(first, at(5));
    first.close();
    const daily = ledger();
    daily.record([], at(5, 1));
    hermes.usage({ ...usage, input: 40, last: at(5, 1) });
    record(daily, at(5, 2));
    hermes.usage({ ...usage, input: 110, last: at(5, 3) });
    record(daily, at(5, 4));
    expect(byDay(daily)).toEqual({ "2026-01-05": 110 });
  });

  it("counts a session once that is in two profiles", () => {
    const coder = new FakeHermes(join(hermes.home, "profiles", "coder"));
    const usage = { session: "c", first: at(5) };
    hermes.usage({ ...usage, input: 10 });
    coder.usage({ ...usage, input: 12 });
    const daily = ledger();
    daily.record(
      [...readCounters(hermes.home), ...readCounters(coder.home)],
      at(5),
    );
    expect(byDay(daily)).toEqual({ "2026-01-05": 12 });
  });
});

describe("Pi sessions", () => {
  let pi: string;
  beforeEach(() => {
    pi = join(root, "pi");
  });
  const line = (time: number, output: number, change: object = {}) =>
    `${JSON.stringify({
      ...{ type: "message", id: String(time) },
      message: {
        role: "assistant",
        model: "claude-opus-5-6",
        timestamp: time,
        content: [{ type: "text", text: "secret words" }],
        usage: { input: 1, output, cacheRead: 2, cacheWrite: 3, cost: {} },
      },
      ...change,
    })}\n`;
  const write = (name: string, text: string) => {
    mkdirSync(dirname(join(pi, name)), { recursive: true });
    writeFileSync(join(pi, name), text);
  };
  const ledger = () => track(new CostLedger(join(root, "data"), pi));
  const outputs = (from: CostLedger) =>
    Object.fromEntries(from.read().map(({ day, output }) => [day, output]));

  it("reads only what was added, also after a restart", async () => {
    write("p/s.jsonl", line(at(5), 10) + line(at(6), 5));
    const first = new CostLedger(join(root, "data"), pi);
    expect(first.piComplete).toBe(false);
    await first.scanPi();
    expect(first.piComplete).toBe(true);
    first.close();
    const next = line(at(6, 1), 7);
    // Half a line first: Pi is still writing it.
    appendFileSync(join(pi, "p/s.jsonl"), next.slice(0, 60));
    const daily = ledger();
    await daily.scanPi();
    expect(outputs(daily)).toEqual({ "2026-01-05": 10, "2026-01-06": 5 });
    appendFileSync(join(pi, "p/s.jsonl"), next.slice(60));
    await Promise.all([daily.scanPi(), daily.scanPi()]);
    await daily.scanPi();
    expect(outputs(daily)).toEqual({ "2026-01-05": 10, "2026-01-06": 12 });
  });

  it("counts copies in forks, subagent files and rewritten files once", async () => {
    const call = line(at(5), 10);
    write("p/s.jsonl", call);
    write("p/fork.jsonl", call + line(at(5, 1), 1));
    // A subagent's transcript wraps the same message in other fields.
    write(
      "p/subagent-artifacts/r_transcript.jsonl",
      line(at(5), 10, { id: undefined, recordType: "message" }),
    );
    const daily = ledger();
    await daily.scanPi();
    write("p/s.jsonl", line(at(5, 2), 1));
    await daily.scanPi();
    expect(outputs(daily)).toEqual({ "2026-01-05": 12 });
  });

  it("reads lines longer than one block", async () => {
    const image = "x".repeat(2.5 * 1024 * 1024);
    write("p/s.jsonl", line(at(5), 1, { image }) + line(at(5, 1), 2));
    const daily = ledger();
    await daily.scanPi();
    expect(outputs(daily)).toEqual({ "2026-01-05": 3 });
  });

  it("skips sums of other calls, failures and damaged lines", () => {
    const usage = { input: 1, output: 1 };
    const other = (entry: object) => piUsage(JSON.stringify(entry));
    expect(other({ type: "usage", kind: "subagent", usage })).toBeNull();
    expect(
      other({ type: "message", message: { role: "toolResult", usage } }),
    ).toBeNull();
    expect(
      other({ message: { role: "assistant", usage: { output: 0 } } }),
    ).toBeNull();
    for (const text of ['{"usage"', "null", "1"])
      expect(piUsage(text)).toBeNull();
    // Real usage, but of a model that Pi does not name.
    expect(
      other({ type: "compaction", timestamp: "2026-01-05T12:00:00Z", usage }),
    ).toMatchObject({ model: "", output: 1, at: Date.UTC(2026, 0, 5, 12) });
  });

  it("has a line of its own on the page, without any message text", async () => {
    write("p/s.jsonl", line(at(5), M));
    hermes.session({ id: "c", source: "hermex", chatId: "phone" });
    hermes.usage({ session: "c", input: M, first: at(5) });
    const summary = await costs(pi).summary();
    expect(summary).toMatchObject({
      hermes: { total: { usd: 1 }, models: [{ model: "gpt-test" }] },
      pi: { total: { usd: 20 }, models: [{ model: "claude-opus-5-6" }] },
      days: [{ day: "2026-01-05", hermes: { usd: 1 }, pi: { usd: 20 } }],
      recordedSince: dayOf(Date.now()),
    });
    expect(summary.pi?.loading).toBeUndefined();
    expect(JSON.stringify(summary)).not.toContain("secret");
    expect(summary.hermes.undated).toBeUndefined();
  });

  it("is left out when not configured", async () => {
    expect((await costs().summary()).pi).toBeUndefined();
  });
});

it("answers only identified clients, and with a bounded page", async () => {
  type Handler = (
    args: object,
    extra: object,
  ) => Promise<{ structuredContent: object }>;
  const tools = new Map<string, Handler>();
  hermes.usage(
    ...Array.from({ length: 200 }, (_, day) => ({
      ...{ session: `s${day}`, input: 1, output: 123_457 },
      first: at(1 + day),
    })),
  );
  registerCostTools(
    {
      registerTool: (name: string, _: unknown, handler: Handler) =>
        tools.set(name, handler),
    } as unknown as McpServer,
    costs(),
  );
  const chatTool = tools.get("hermes.costs.chat")!;
  const summaryTool = tools.get("hermes.costs.summary")!;
  await expect(chatTool({ channel: "phone" }, {})).rejects.toThrow("identity");
  await expect(summaryTool({}, {})).rejects.toThrow("identity");
  const extra = { _meta: { clientPubkey: "k" } };
  for (const args of [{}, { chatId: "c" }, { channel: "c", agentId: "a" }])
    await expect(chatTool(args, extra)).rejects.toThrow("Give either");
  const summary = (await summaryTool({}, extra))
    .structuredContent as HermesCostsSummaryResult;
  expect(summary.days).toHaveLength(120);
  expect(summary.olderDays).toBe(true);
  expect(summary.hermes.total.tokens).toBe(200 * 123_458);
  expect(JSON.stringify(summary).length).toBeLessThan(20_000);
});
