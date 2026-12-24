import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  HERMES_COSTS_CHAT_TOOL_NAME,
  HERMES_COSTS_SUMMARY_TOOL_NAME,
  type HermesCostsChatInput,
  type HermesCostsChatResult,
  type HermesCostsDay,
  type HermesCostsSource,
  type HermesCostsSummaryResult,
} from "@contexcgi/protocol";
import { z } from "zod";
import { CostLedger, type CostSource, type DayUsage } from "./cost-ledger.js";
import { PriceList } from "./cost-prices.js";
import {
  readConversation,
  readCounters,
  type UsageCounter,
} from "./cost-sessions.js";
import { agentExists, listHermesAgents } from "./profiles.js";

const RECORD_EVERY_MS = 5 * 60_000;
/** Keeps the answer well within one encrypted Nostr message. */
const MAX_DAYS = 120;
/** How long the page waits for new lines in Pi's session files. */
const PI_WAIT_MS = 2_000;

export class Costs {
  private readonly prices: PriceList;
  private readonly ledger: CostLedger;
  private readonly timer: NodeJS.Timeout;
  private rough = false;

  constructor(
    private readonly hermesHome: string,
    dataRoot: string,
    piSessions?: string,
  ) {
    this.prices = new PriceList(join(hermesHome, "models_dev_cache.json"));
    this.ledger = new CostLedger(dataRoot, piSessions);
    this.update();
    this.timer = setInterval(() => this.update(), RECORD_EVERY_MS);
    this.timer.unref();
  }

  close(): void {
    clearInterval(this.timer);
    this.ledger.close();
  }

  /** Records Hermes' counters now and starts reading what is new from Pi. */
  private update(): Promise<void> {
    const counters: UsageCounter[] = [];
    for (const { id } of listHermesAgents(this.hermesHome)) {
      try {
        counters.push(...readCounters(this.homeOf(id)));
      } catch {
        // No conversations yet, or an older Hermes; busy ones are read later.
      }
    }
    this.rough = counters.some(({ rough }) => rough);
    try {
      this.ledger.record(counters);
    } catch (error) {
      console.warn("[bridge] could not record usage:", String(error));
    }
    return this.ledger.scanPi().catch((error: unknown) => {
      console.warn("[bridge] could not read Pi sessions:", String(error));
    });
  }

  private homeOf(agentId: string): string {
    return agentId === "default"
      ? this.hermesHome
      : join(this.hermesHome, "profiles", agentId);
  }

  chat(input: HermesCostsChatInput): HermesCostsChatResult {
    let home = this.hermesHome;
    if ("agentId" in input) {
      if (!agentExists(this.hermesHome, input.agentId))
        throw new Error(`unknown agent profile: ${input.agentId}`);
      home = this.homeOf(input.agentId);
    }
    const { own, agents, agentCount } = readConversation(home, input);
    const all = [...own, ...agents];
    return {
      ...this.prices.value(all),
      own: this.prices.value(own).total,
      agents: { ...this.prices.value(agents).total, count: agentCount },
      ...(all.some(({ rough }) => rough) ? { rough: true } : {}),
    };
  }

  async summary(): Promise<HermesCostsSummaryResult> {
    const wait = new AbortController();
    await Promise.race([
      this.update(),
      sleep(PI_WAIT_MS, undefined, { signal: wait.signal }).catch(() => {}),
    ]);
    wait.abort();
    const usage = this.ledger.read();
    const source = (name: CostSource): HermesCostsSource => {
      const rows = usage.filter((row) => row.source === name);
      const undated = this.prices.value(rows.filter(({ day }) => !day)).total;
      return {
        ...this.prices.value(rows),
        ...(undated.tokens ? { undated } : {}),
      };
    };
    const byDay = new Map<string, DayUsage[]>();
    for (const row of usage)
      if (row.day) byDay.set(row.day, [...(byDay.get(row.day) ?? []), row]);
    const days = [...byDay]
      .sort(([a], [b]) => b.localeCompare(a))
      .map(([day, rows]) => {
        const result: HermesCostsDay = { day };
        for (const name of ["hermes", "pi"] as const) {
          const { total } = this.prices.value(
            rows.filter((row) => row.source === name),
          );
          if (total.tokens) result[name] = total;
        }
        return result;
      });
    return {
      hermes: source("hermes"),
      ...(this.ledger.readsPi
        ? {
            pi: {
              ...source("pi"),
              ...(this.ledger.piComplete ? {} : { loading: true }),
            },
          }
        : {}),
      days: days.slice(0, MAX_DAYS),
      ...(days.length > MAX_DAYS ? { olderDays: true } : {}),
      recordedSince: this.ledger.since,
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      ...(this.rough ? { rough: true } : {}),
    };
  }
}

/** The transport's allowlist decides who may call these, as for every tool. */
export function registerCostTools(server: McpServer, costs: Costs): void {
  const requireClient = (extra: { _meta?: Record<string, unknown> }) => {
    if (typeof extra._meta?.clientPubkey !== "string")
      throw new Error("Client identity is required for costs");
  };
  server.registerTool(
    HERMES_COSTS_CHAT_TOOL_NAME,
    {
      title: "Estimate what a conversation is worth",
      description:
        "Value of one conversation (agentId and chatId) or channel at API list prices, including every agent it hired. An estimate, not a bill. Contains no message text.",
      inputSchema: {
        agentId: z.string().min(1).optional(),
        chatId: z.string().min(1).optional(),
        channel: z.string().min(1).optional(),
      },
    },
    async ({ agentId, chatId, channel }, extra) => {
      requireClient(extra);
      if (channel ? agentId || chatId : !agentId || !chatId)
        throw new Error("Give either a channel or an agentId and a chatId");
      const result = costs.chat(
        channel ? { channel } : { agentId: agentId!, chatId: chatId! },
      );
      return { content: [], structuredContent: result };
    },
  );
  server.registerTool(
    HERMES_COSTS_SUMMARY_TOOL_NAME,
    {
      title: "Estimate what everything is worth",
      description:
        "Value of all Hermes conversations and, separately, Pi coding sessions at API list prices, per day and per model. An estimate, not a bill.",
      inputSchema: {},
    },
    async (_, extra) => {
      requireClient(extra);
      return { content: [], structuredContent: await costs.summary() };
    },
  );
}
