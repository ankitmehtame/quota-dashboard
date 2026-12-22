import type { ApiSpend } from "./core.js";

const COSTS_ENDPOINT = "https://api.openai.com/v1/organization/costs";
const DAY_SECONDS = 86_400;
export const DEFAULT_API_BUDGET_USD = 50;

/** An account's admin key and monthly budget. This type stays server-side: never put it in a response or log it. */
export type ApiSpendConfig = { adminKey: string; budgetUsd: number | null; budgetName: string };

/** The settings under a prefix such as `CODEX_` or `CODEX_ACCOUNT_1_`, or null without an admin key. A budget that is
 * not a positive amount is null rather than the default, so a typo never shows as a budget nobody set. */
export function resolveApiSpend(env: NodeJS.ProcessEnv, prefix: string): ApiSpendConfig | null {
  const adminKey = env[`${prefix}API_ADMIN_KEY`]?.trim();
  if (!adminKey) return null;
  const budgetName = `${prefix}API_MONTHLY_BUDGET_USD`;
  const value = env[budgetName]?.trim();
  const budget = value ? /^\d+(?:\.\d+)?$/.test(value) ? Number(value) : NaN : DEFAULT_API_BUDGET_USD;
  return { adminKey, budgetUsd: Number.isFinite(budget) && budget > 0 ? budget : null, budgetName };
}

// Only these messages reach the browser. Other exceptions can quote the request's key.
class CostsError extends Error {}

type JsonObject = Record<string, unknown>;
const object = (value: unknown): JsonObject => value && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : {};

/** One page of daily costs. A cost that cannot be read fails the page, since skipping it would understate the spend. */
export function parseCostsPage(payload: unknown): { days: Array<{ start: number; usd: number }>; nextPage: string | null } | null {
  const page = object(payload);
  if (!Array.isArray(page.data)) return null;
  const days: Array<{ start: number; usd: number }> = [];
  for (const raw of page.data) {
    const { start_time: start, results } = object(raw);
    if (typeof start !== "number" || !Number.isFinite(start) || !Array.isArray(results)) return null;
    let usd = 0;
    for (const entry of results) {
      const { value, currency } = object(object(entry).amount);
      // Amounts can arrive as decimal strings.
      const cost = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN;
      if (!Number.isFinite(cost) || String(currency).toLowerCase() !== "usd") return null;
      usd += cost;
    }
    days.push({ start, usd });
  }
  if (page.has_more !== true) return { days, nextPage: null };
  return typeof page.next_page === "string" && page.next_page ? { days, nextPage: page.next_page } : null;
}

/** What the key's whole organization spent this UTC month and in the past year, which is as far back as OpenAI reports. */
export async function fetchApiSpend(config: ApiSpendConfig, now = Date.now()): Promise<ApiSpend> {
  const base = { budgetUsd: config.budgetUsd, monthUsd: null, pastYearUsd: null, fetchedAt: new Date(now).toISOString() };
  const date = new Date(now);
  const monthStart = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1) / 1000;
  // OpenAI refuses a start over a year ago, so this begins a day later in case its date has already moved on.
  const yearStart = Date.UTC(date.getUTCFullYear() - 1, date.getUTCMonth(), date.getUTCDate()) / 1000 + DAY_SECONDS;
  try {
    // One time limit covers every page, so a slow answer holds up the account's quota no longer than its own requests do.
    const signal = AbortSignal.timeout(15_000);
    let monthUsd = 0;
    let pastYearUsd = 0;
    let page: string | null = null;
    const seen = new Set<string>();
    do {
      const query = new URLSearchParams({ start_time: String(yearStart), bucket_width: "1d", limit: "180", ...(page ? { page } : {}) });
      const response = await fetch(`${COSTS_ENDPOINT}?${query}`, {
        headers: { Authorization: `Bearer ${config.adminKey}`, Accept: "application/json" }, redirect: "error", signal,
      });
      if (response.status === 401 || response.status === 403) throw new CostsError(`OpenAI refused the admin key (HTTP ${response.status}); it needs permission to read usage`);
      if (!response.ok) throw new CostsError(`OpenAI costs returned HTTP ${response.status}`);
      const parsed = parseCostsPage(await response.json().catch(() => null));
      if (!parsed || (parsed.nextPage && seen.has(parsed.nextPage))) throw new CostsError("OpenAI costs response was not valid");
      for (const day of parsed.days) {
        pastYearUsd += day.usd;
        if (day.start >= monthStart) monthUsd += day.usd;
      }
      page = parsed.nextPage;
      if (page) seen.add(page);
    } while (page);
    return { ...base, monthUsd, pastYearUsd, error: config.budgetUsd === null ? `${config.budgetName} must be an amount above 0` : null };
  } catch (error) {
    return { ...base, error: error instanceof CostsError ? error.message : "OpenAI costs request failed or timed out" };
  }
}
