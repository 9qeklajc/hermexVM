import type { HermesCost } from "@contexcgi/protocol";
import { formatTokens } from "./context-care";

const money = (usd: number) =>
  usd < 0.01
    ? "<$0.01"
    : `$${usd.toLocaleString("en-US", {
        minimumFractionDigits: usd < 9.995 ? 2 : 0,
        maximumFractionDigits: usd < 9.995 ? 2 : 0,
      })}`;

/** "$12", or "$12+" if part of the usage has no known price or day. */
export function formatCost(cost: HermesCost, partial = false): string {
  if (cost.usd === undefined) return cost.tokens ? "no price" : "$0";
  return `${money(cost.usd)}${partial || cost.unpricedTokens ? "+" : ""}`;
}

/** Billions occur here, unlike in a context window. */
export const formatUsage = (tokens: number) =>
  tokens < 999_500_000
    ? `${formatTokens(tokens)} tokens`
    : `${(tokens / 1_000_000_000).toFixed(1)}B tokens`;

/** "2026-12-24" → "Thu, Dec 24", with the year if it is not the current one. */
export function formatDay(day: string, now = new Date()): string {
  const date = new Date(`${day}T12:00:00`);
  return date.toLocaleDateString("en-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
    ...(date.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }),
  });
}
