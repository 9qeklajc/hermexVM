import { readFileSync, statSync } from "node:fs";
import type { HermesCost, HermesModelCost } from "@contexcgi/protocol";

/** Token counts that are billed separately; none includes another. */
export type Usage = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
};
export type ModelUsage = Usage & { model: string };

/** USD per million tokens. */
type Price = Usage;
type Entry = { name: string; price?: Price };
type Catalog = Record<
  string,
  { models?: Record<string, { cost?: Record<string, unknown> }> }
>;

export const tokensOf = (usage: Usage) =>
  usage.input + usage.output + usage.cacheRead + usage.cacheWrite;

/** Whose own list price counts, by the first word of the model name. */
const MAKERS: Record<string, string> = {
  claude: "anthropic",
  deepseek: "deepseek",
  gemini: "google",
  glm: "zai",
  gpt: "openai",
  grok: "xai",
  kimi: "moonshotai",
  mimo: "xiaomi",
  minimax: "minimax",
};
/** Lists models of every maker, also older snapshots. */
const FALLBACK = "openrouter";

/** The same model is written as x/claude-opus-5.5, claude-opus-5-5, … */
const plain = (model: string) =>
  model
    .trim()
    .toLowerCase()
    .replace(/^@/, "")
    .replace(/^.*\//, "")
    .replace(/[._]/g, "-");

function priceOf(
  model: string,
  cost?: Record<string, unknown>,
): Price | undefined {
  const rate = (name: string) => {
    const value = cost?.[name];
    return typeof value === "number" && value >= 0 ? value : undefined;
  };
  const input = rate("input");
  const output = rate("output");
  if (input === undefined || output === undefined) return undefined;
  return {
    input,
    output,
    // Without a price of its own, cached text costs as much as other input.
    cacheRead: rate("cache_read") ?? input,
    // The list only has Claude's five-minute rate. Claude Code, which both
    // bridges use, keeps text for an hour, at twice the price of input.
    cacheWrite: model.startsWith("claude-")
      ? 2 * input
      : (rate("cache_write") ?? input),
  };
}

/** List prices from the models.dev catalog that Hermes keeps up to date. */
export class PriceList {
  private changed = -1;
  private providers = new Map<string, Map<string, Entry>>();

  constructor(private readonly path: string) {}

  private load(): void {
    try {
      const { mtimeMs } = statSync(this.path);
      if (mtimeMs === this.changed) return;
      const catalog = JSON.parse(readFileSync(this.path, "utf8")) as Catalog;
      const providers = new Map<string, Map<string, Entry>>();
      for (const id of [...Object.values(MAKERS), FALLBACK]) {
        const entries = new Map<string, Entry>();
        for (const [name, model] of Object.entries(catalog[id]?.models ?? {}))
          entries.set(plain(name), {
            name: name.replace(/^.*\//, ""),
            price: priceOf(plain(name), model.cost),
          });
        providers.set(id, entries);
      }
      this.providers = providers;
      this.changed = mtimeMs;
    } catch {
      // Missing or just being rewritten: keep what is known.
    }
  }

  private find(model: string): Entry {
    const key = plain(model);
    const maker = this.providers.get(MAKERS[key.split("-")[0]!] ?? "");
    const listed = [maker, this.providers.get(FALLBACK)]
      .map((entries) => entries?.get(key))
      .filter((entry) => entry !== undefined);
    return (
      listed.find(({ price }) => price) ?? {
        name: listed[0]?.name ?? model.trim(),
      }
    );
  }

  /** Models without a known price are counted apart, never as 0 USD. */
  value(usages: Iterable<ModelUsage>): {
    total: HermesCost;
    models: HermesModelCost[];
  } {
    this.load();
    const models = new Map<string, HermesModelCost>();
    const total: HermesCost = { tokens: 0 };
    for (const usage of usages) {
      const tokens = tokensOf(usage);
      if (!tokens) continue;
      const { name, price } = this.find(usage.model);
      const key = plain(name);
      let model = models.get(key);
      if (!model) models.set(key, (model = { model: name, tokens: 0 }));
      const usd =
        price &&
        (usage.input * price.input +
          usage.output * price.output +
          usage.cacheRead * price.cacheRead +
          usage.cacheWrite * price.cacheWrite) /
          1_000_000;
      for (const cost of [model, total]) {
        cost.tokens += tokens;
        if (usd === undefined)
          cost.unpricedTokens = (cost.unpricedTokens ?? 0) + tokens;
        else cost.usd = (cost.usd ?? 0) + usd;
      }
    }
    for (const cost of [total, ...models.values()])
      if (cost.usd !== undefined) cost.usd = Number(cost.usd.toFixed(4));
    return {
      total,
      models: [...models.values()].sort(
        (a, b) => (b.usd ?? -1) - (a.usd ?? -1) || b.tokens - a.tokens,
      ),
    };
  }
}
