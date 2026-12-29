import { withLiveResetCredits, type ApiCredit, type ProviderResult } from "./core.js";
import { environmentWithAdminKeys } from "./openai-costs.js";

const COST_ENDPOINT = "https://api.anthropic.com/v1/organizations/analytics/cost";
const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;
// Anthropic's cost data is hours behind, so reading it more often than hourly shows nothing new.
const READ_INTERVAL_MS = HOUR_MS;
const RETRY_INTERVAL_MS = 300_000;
// After a reset the first data takes hours, so waiting for it is slower than retrying a failure.
const WAITING_INTERVAL_MS = 900_000;
export const DEFAULT_API_CREDIT_USD = 100;
const RESET_ERROR = "CLAUDE_API_CREDIT_RESETS_AT must be the credit's expiry from the Claude Console with its timezone, such as 2027-01-01T03:07:00Z";
const CREDIT_ERROR = "CLAUDE_API_MONTHLY_CREDIT_USD must be an amount above 0";

/** The Console organization's admin key and its plan's monthly credit. This type stays server-side: never put it in a
 * response or log it. The credit and the reset are null when their settings are invalid. */
export type ApiCreditConfig = { adminKey: string; creditUsd: number | null; resetsAt: number | null };

/** An ISO time with a timezone. A time without one would depend on the server's own, and an impossible date would roll over. */
function resetTime(value: string | undefined): number | null {
  const match = /^(\d{4}-\d{2}-\d{2})T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/.exec(value ?? "");
  const day = match ? Date.parse(`${match[1]}T00:00:00Z`) : NaN;
  if (!match || !Number.isFinite(day) || new Date(day).toISOString().slice(0, 10) !== match[1]) return null;
  const time = Date.parse(value!);
  return Number.isFinite(time) ? time : null;
}

export function resolveApiCredit(env: NodeJS.ProcessEnv): ApiCreditConfig | null {
  const adminKey = env.CLAUDE_API_ADMIN_KEY?.trim();
  if (!adminKey) return null;
  const value = env.CLAUDE_API_MONTHLY_CREDIT_USD?.trim();
  const credit = value ? /^\d+(?:\.\d+)?$/.test(value) ? Number(value) : NaN : DEFAULT_API_CREDIT_USD;
  return { adminKey, creditUsd: Number.isFinite(credit) && credit > 0 ? credit : null, resetsAt: resetTime(env.CLAUDE_API_CREDIT_RESETS_AT?.trim()) };
}

/** `anchor` moved by whole months, in UTC. A day the month does not have becomes its last one, as in monthly billing. */
function addMonths(anchor: number, months: number): number {
  const date = new Date(anchor);
  const year = date.getUTCFullYear();
  const month = date.getUTCMonth() + months;
  const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  return Date.UTC(year, month, Math.min(date.getUTCDate(), lastDay)) + (anchor - Date.UTC(year, date.getUTCMonth(), date.getUTCDate()));
}

/** The monthly period around `now` that one known reset implies. Each reset is counted from the known one, so a short
 * month does not move the later ones. */
export function creditPeriod(resetsAt: number, now: number): { start: number; end: number } {
  const from = new Date(resetsAt);
  const to = new Date(now);
  let months = (to.getUTCFullYear() - from.getUTCFullYear()) * 12 + to.getUTCMonth() - from.getUTCMonth();
  if (addMonths(resetsAt, months) <= now) months++;
  return { start: addMonths(resetsAt, months - 1), end: addMonths(resetsAt, months) };
}

// Only these messages reach the browser. Other exceptions can quote the request's key.
class CostError extends Error {}

type JsonObject = Record<string, unknown>;
const object = (value: unknown): JsonObject => value && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : {};

/** What the credit does not cover: Claude Code and the Claude apps. Anything else counts, so that a product added
 * later cannot hide spend. So does a row without a product: that is code execution, or recent use whose product may come
 * with a later refresh, and each read adds up the whole period again. */
const NOT_COVERED = new Set<unknown>(["claude_code", "cc_security_autopatch", "chat", "chat_cowork_unified", "cowork", "claude_design", "claude_in_chrome", "claude_meetings", "claude_tag", "office_agent", "science"]);

/** One page of costs by product, which arrive as decimal strings in cents. Products the credit does not cover are left
 * out. A cost that cannot be read fails the page, since skipping it would understate the spend. */
export function parseCreditCostPage(payload: unknown): { cents: number; refreshedAt: number | null; nextPage: string | null } | null {
  const page = object(payload);
  if (!Array.isArray(page.data)) return null;
  let cents = 0;
  for (const raw of page.data) {
    const row = object(raw);
    const { amount, currency } = object(row.cost);
    const cost = typeof amount === "string" && amount.trim() ? Number(amount) : NaN;
    if (!Number.isFinite(cost) || currency !== "USD") return null;
    if (!NOT_COVERED.has(object(row.group).product)) cents += cost;
  }
  const refreshedAt = page.data_refreshed_at === null ? null : typeof page.data_refreshed_at === "string" ? Date.parse(page.data_refreshed_at) : NaN;
  if (Number.isNaN(refreshedAt)) return null;
  if (page.has_more === false) return { cents, refreshedAt, nextPage: null };
  return page.has_more === true && typeof page.next_page === "string" && page.next_page ? { cents, refreshedAt, nextPage: page.next_page } : null;
}

type CostRange = { from: number; to: number; byMinute: boolean };

/** The ranges that cover the period so far. The API rounds a plain range down to the hour, which would count spend from
 * before a reset at 03:07 in the new period, so the reset's own hour is asked for by the minute. That is the finest
 * step, so a start with seconds rounds up. Only the query is rounded: a rounded reset could fall on the next day. */
export function creditCostRanges(start: number, now: number): CostRange[] {
  const from = Math.ceil(start / MINUTE_MS) * MINUTE_MS;
  const firstHour = Math.ceil(from / HOUR_MS) * HOUR_MS;
  return [{ from, to: Math.min(firstHour, Math.floor(now / MINUTE_MS) * MINUTE_MS), byMinute: true },
    { from: firstHour, to: Math.floor(now / HOUR_MS) * HOUR_MS, byMinute: false }].filter((range) => range.to > range.from);
}

/** A range's costs and where their data ends, which is null when none of it has arrived. */
async function fetchCosts(adminKey: string, range: CostRange, signal: AbortSignal): Promise<{ cents: number; dataEnd: number | null }> {
  let cents = 0;
  // The earliest of its pages, since a newer export can arrive between them.
  let refreshedAt = Infinity;
  let page: string | null = null;
  const seen = new Set<string>();
  do {
    const query = new URLSearchParams({ starting_at: new Date(range.from).toISOString(), ending_at: new Date(range.to).toISOString(), "group_by[]": "product", limit: "1000",
      ...(range.byMinute ? { time_bucket_width: "1m" } : {}), ...(page ? { page } : {}) });
    const response = await fetch(`${COST_ENDPOINT}?${query}`, {
      headers: { "x-api-key": adminKey, "anthropic-version": "2023-06-01", "anthropic-beta": "analytics-usage-cost-2026-08-24", Accept: "application/json" },
      redirect: "error", signal,
    });
    if (response.status === 401 || response.status === 403) throw new CostError(`Anthropic refused the admin key (HTTP ${response.status}); it may have expired`);
    if (!response.ok) throw new CostError(`Anthropic costs returned HTTP ${response.status}`);
    // Only a body that is not JSON is an invalid response; one that stops arriving is a failed request.
    const parsed = parseCreditCostPage(await response.json().catch((error: unknown) => { if (error instanceof SyntaxError) return null; throw error; }));
    if (!parsed || (parsed.nextPage && seen.has(parsed.nextPage))) throw new CostError("Anthropic costs response was not valid");
    cents += parsed.cents;
    refreshedAt = Math.min(refreshedAt, parsed.refreshedAt ?? -Infinity);
    page = parsed.nextPage;
    if (page) seen.add(page);
  } while (page);
  return { cents, dataEnd: refreshedAt <= range.from ? null : Math.min(refreshedAt, range.to) };
}

/** What the key's organization spent since the credit's last reset on what it covers. Anthropic reports neither the
 * credit nor its balance, so both the amount and the reset come from the settings. The error is about reading the costs
 * or the reset setting; an invalid credit amount is the reader's to report. */
export async function fetchApiCredit(config: ApiCreditConfig, now = Date.now()): Promise<ApiCredit> {
  const base: ApiCredit = { creditUsd: config.creditUsd, spentUsd: null, periodStart: null, resetsAt: null, dataAt: null, fetchedAt: new Date(now).toISOString(), error: null };
  if (config.resetsAt === null) return { ...base, error: RESET_ERROR };
  const { start, end } = creditPeriod(config.resetsAt, now);
  const period = { ...base, periodStart: new Date(start).toISOString(), resetsAt: new Date(end).toISOString() };
  try {
    const signal = AbortSignal.timeout(15_000);
    const ranges = creditCostRanges(start, now);
    const costs = await Promise.all(ranges.map((range) => fetchCosts(config.adminKey, range, signal)));
    // Until data from after the reset arrives, an empty answer does not mean that nothing was spent.
    if (!costs.length || costs[0].dataEnd === null) return period;
    // Each range can be served from its own export, so the total stops at the first range whose data does not fill it.
    let { cents, dataEnd } = costs[0];
    for (let index = 1; index < costs.length && dataEnd === ranges[index - 1].to; index++) {
      const next = costs[index];
      if (next.dataEnd === null) break;
      cents += next.cents;
      dataEnd = next.dataEnd;
    }
    // 12 significant digits, so a float error does not read as just under the credit.
    return { ...period, spentUsd: Number((cents / 100).toPrecision(12)), dataAt: new Date(dataEnd).toISOString() };
  } catch (error) {
    return { ...period, error: error instanceof CostError ? error.message : "Anthropic costs request failed or timed out" };
  }
}

/** Reads the credit at most once an hour, or every 15 minutes while a new period has no data yet, or five after a
 * failure, which keeps the period's last amount beside its error. A reset ends the wait early. */
export function createApiCreditReader(resolve: () => ApiCreditConfig | null = () => resolveApiCredit(environmentWithAdminKeys()), now: () => number = Date.now) {
  let last: { value: ApiCredit; until: number } | undefined;
  let pending: Promise<ApiCredit> | undefined;
  return async (): Promise<ApiCredit | undefined> => {
    const config = resolve();
    if (!config) return undefined;
    if (last && now() < last.until) return last.value;
    return pending ??= fetchApiCredit(config, now()).then((read) => {
      const kept = last?.value;
      const value = read.error && kept && kept.periodStart === read.periodStart ? { ...read, spentUsd: kept.spentUsd, dataAt: kept.dataAt, fetchedAt: kept.fetchedAt } : read;
      const next = now() + (read.error ? RETRY_INTERVAL_MS : read.spentUsd === null ? WAITING_INTERVAL_MS : READ_INTERVAL_MS);
      const until = read.resetsAt ? Math.min(next, Date.parse(read.resetsAt)) : next;
      last = { value: { ...value, nextReadAt: new Date(until).toISOString(), error: [value.error, config.creditUsd === null ? CREDIT_ERROR : null].filter(Boolean).join(" · ") || null }, until };
      return last.value;
    }).finally(() => { pending = undefined; });
  };
}

/** Quota results as served. The Claude API credit is added here, outside the quota cache, so that a quota cooldown or a
 * sign-in problem does not hold it back. Reset grants are filtered every time, since a cached or saved result can outlive
 * one. That comes after the wait for the credit, during which a grant can expire or a period can end, so a response takes
 * its `serverNow` after this too. */
export async function liveQuotas<T extends Record<string, ProviderResult>>(quotas: T, readCredit: () => Promise<ApiCredit | undefined>, now: () => number = Date.now): Promise<T> {
  const apiCredit = quotas.claude ? await readCredit() : undefined;
  const at = now();
  return Object.fromEntries(Object.entries(quotas).map(([id, quota]) => [id, { ...withLiveResetCredits(quota, at), ...(id === "claude" && apiCredit ? { apiCredit } : {}) }])) as T;
}
