// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  HermesCostsChatResult,
  HermesCostsSummaryResult,
} from "@contexcgi/protocol";
import { ConversationCost } from "./components/Costs";
import { formatCost, formatDay, formatUsage } from "./lib/costs";
import { SpendingView } from "./screens/Spending";

const chatCosts = vi.hoisted(() => vi.fn());
vi.mock("./lib/store", () => {
  const state = { activeBridgeId: "b", client: { chatCosts } };
  return { useConnectionState: () => state, useNav: () => ({}) };
});

const costs: HermesCostsChatResult = {
  total: { usd: 165.4, tokens: 187_800_000 },
  own: { usd: 35.7, tokens: 53_400_000 },
  agents: { usd: 129.7, tokens: 134_400_000, count: 21 },
  models: [{ model: "claude-opus-5-6", usd: 165.4, tokens: 187_800_000 }],
};
const incomplete: HermesCostsChatResult = {
  ...costs,
  total: { ...costs.total, unpricedTokens: 1_200_000 },
  models: [
    ...costs.models,
    { model: "", tokens: 1_200_000, unpricedTokens: 1_200_000 },
  ],
};

let root: Root;
let box: HTMLElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  chatCosts.mockReset();
  box = document.createElement("div");
  document.body.append(box);
  root = createRoot(box);
});
afterEach(async () => {
  await act(async () => root.unmount());
  box.remove();
  vi.unstubAllGlobals();
});

const queries = () =>
  new QueryClient({ defaultOptions: { queries: { retry: false } } });
const show = async (client: QueryClient, running = false) => {
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <ConversationCost target={{ channel: "phone" }} running={running} />
      </QueryClientProvider>,
    ),
  );
  await act(async () => {
    await new Promise((done) => setTimeout(done, 10));
  });
};
const figure = () => box.querySelector<HTMLButtonElement>(".cost-figure");

describe("formats", () => {
  it("keeps figures short and never turns an unknown price into 0", () => {
    expect(
      [0.004, 0.5, 9.99, 9.996, 165.4, 10_641.6].map((usd) =>
        formatCost({ usd, tokens: 1 }),
      ),
    ).toEqual(["<$0.01", "$0.50", "$9.99", "$10", "$165", "$10,642"]);
    expect(formatCost({ tokens: 5, unpricedTokens: 5 })).toBe("no price");
    expect(formatCost({ usd: 3, tokens: 9, unpricedTokens: 5 })).toBe("$3.00+");
    expect(formatCost({ usd: 3, tokens: 9 }, true)).toBe("$3.00+");
    expect(formatUsage(22_690_000_000)).toBe("22.7B tokens");
    expect(formatDay("2026-12-24", new Date(2026, 11, 25))).toBe("Thu, Dec 24");
    expect(formatDay("2025-12-24", new Date(2026, 0, 1))).toContain("2025");
  });
});

describe("figure in a conversation", () => {
  it("opens the breakdown and does not call it a bill", async () => {
    chatCosts.mockResolvedValue(costs);
    await show(queries());
    expect(figure()?.textContent).toBe("≈$165");
    await act(async () => figure()!.click());
    const sheet = document.querySelector('[role="dialog"]')!.textContent;
    expect(sheet).toContain("Not a bill");
    expect(sheet).toMatch(/This channel.*\$36.*Hired agents \(21\).*\$130/);
    expect(sheet).toContain("claude-opus-5-6");
    expect(sheet).not.toContain("Incomplete");
  });

  it("says that a total without all prices is incomplete", async () => {
    chatCosts.mockResolvedValue(incomplete);
    await show(queries());
    expect(figure()?.textContent).toBe("≈$165+");
    expect(figure()?.ariaLabel ?? figure()?.getAttribute("aria-label")).toMatch(
      /incomplete/,
    );
    await act(async () => figure()!.click());
    const sheet = document.querySelector('[role="dialog"]')!.textContent;
    expect(sheet).toContain("Incomplete: 1.2M tokens have no known price");
    expect(sheet).toMatch(/Unknown model.*no price/);
  });

  it("is absent with an older bridge and in an empty conversation", async () => {
    chatCosts.mockRejectedValue(new Error("Tool hermes.costs.chat not found"));
    await show(queries());
    expect(box.textContent).toBe("");
    chatCosts.mockResolvedValue({ ...costs, total: { tokens: 0 } });
    await show(queries());
    expect(box.textContent).toBe("");
  });

  it("is read again when a turn ends", async () => {
    chatCosts.mockResolvedValue(costs);
    const client = queries();
    await show(client, true);
    chatCosts.mockResolvedValue({ ...costs, total: { usd: 170, tokens: 1 } });
    await show(client, false);
    expect(figure()?.textContent).toBe("≈$170");
  });
});

describe("spending page", () => {
  const summary: HermesCostsSummaryResult = {
    hermes: {
      total: { usd: 300, tokens: 9 },
      undated: { usd: 100, tokens: 3 },
      models: costs.models,
    },
    pi: {
      total: { usd: 40, tokens: 9 },
      models: [{ model: "pi-m", tokens: 9 }],
    },
    days: [
      { day: "2026-01-06", hermes: { usd: 20, tokens: 1 } },
      { day: "2026-01-05", hermes: { usd: 12, tokens: 1 } },
      { day: "2026-01-04", pi: { usd: 40, tokens: 1 } },
    ],
    recordedSince: "2026-01-05",
    timeZone: "UTC",
  };
  const rows = () =>
    [...box.querySelectorAll("tbody tr")].map((row) =>
      [...row.children].map((cell) => cell.textContent),
    );
  const render = (value: HermesCostsSummaryResult) =>
    act(async () => root.render(<SpendingView summary={value} />));

  it("keeps Pi apart and marks days that are not complete", async () => {
    await render(summary);
    expect(rows().map((cells) => cells.slice(1))).toEqual([
      ["$20", "–"],
      ["$12+", "–"],
      ["–", "$40"],
      ["$100", "–"],
    ]);
    expect(rows().at(-1)![0]).toBe("Day unknown");
    expect(box.textContent).not.toContain("$340");
    expect(box.textContent).toContain("Pi coding sessions");
  });

  it("has no Pi column without Pi, and says while it is still reading", async () => {
    await render({ ...summary, pi: { total: { tokens: 0 }, models: [] } });
    expect(box.textContent).not.toContain("Pi");
    expect(rows()[0]).toHaveLength(2);
    await render({ ...summary, pi: { ...summary.pi!, loading: true } });
    expect(box.textContent).toContain("Still reading");
    expect(rows()[2]![2]).toBe("$40+");
  });
});
