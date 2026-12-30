import { isUsageSourceId } from "./usage-source-id.js";

export const PROVIDER_IDS = ["codex", "openrouter", "opencode-go", "ollama", "claude", "grok", "antigravity"] as const;
export type ProviderId = typeof PROVIDER_IDS[number];
export const USAGE_SOURCE_IDS = ["codex", "opencode", "hermes", "antigravity"] as const;
export type UsageSourceId = string;

export type QuotaWindow = {
  name: string;
  usedPercent: number | null;
  usedValue: number | null;
  limitValue: number | null;
  windowStart: string | null;
  windowEnd: string | null;
  resetAt: string | null;
  windowSeconds: number | null;
  valueLabel: string | null;
  balanceLabel: string | null;
  spentLabel: string | null;
  requestCount: number | null;
  unit: string | null;
  source: string;
  /** A provider's own grouping of windows, such as an Antigravity model group. Absent when the provider has none. */
  group?: string;
};

export type RateLimitResetCredit = {
  id: string;
  title: string;
  description: string | null;
  expiresAt: string | null;
};

/** What a Codex account's OpenAI API organization spent, apart from the account's ChatGPT plan. Amounts are null when they
 * could not be read, and the budget is null when its setting is invalid. */
export type ApiSpend = { budgetUsd: number | null; monthUsd: number | null; pastYearUsd: number | null; fetchedAt: string; error: string | null };

/** The monthly Claude API credit of a Max, Ultra or Team plan, and what its Console organization spent on what it covers since the last reset. The
 * spend is null when it could not be read or no data has arrived since the reset, and the credit and period are null when
 * their settings are invalid. `dataAt` is where Anthropic's cost data stops being complete; some later costs may be in it.
 * `nextReadAt` is when the costs can be read again: the first request from then on does it, as there is no timer. */
export type ApiCredit = { creditUsd: number | null; spentUsd: number | null; periodStart: string | null; resetsAt: string | null; dataAt: string | null; fetchedAt: string; nextReadAt?: string; error: string | null };

export type ProviderResult = {
  configured: boolean;
  status: string;
  error: string | null;
  fetchedAt: string;
  windows: QuotaWindow[];
  openrouterKeys?: OpenRouterKeyResult[];
  /** Every Codex account, set only when there is more than one. The windows, plan, renewal and reset credits of the result itself are
   * the default account's; its configured and status cover them all, and its error is set when any fails. */
  codexAccounts?: CodexAccountResult[];
  /** Set when OpenCode uses a ChatGPT account that is none of codexAccounts. */
  openCodeAccountUnlisted?: true;
  creditBalance?: { includedUsd: number; purchasedUsd: number | null };
  planType?: string | null;
  subscriptionActiveUntil?: string | null;
  resetCredits?: RateLimitResetCredit[];
  /** Set on a Codex account with an OpenAI admin key. Its error is its own and does not affect the status. */
  apiSpend?: ApiSpend;
  /** Set on Claude with a Console admin key. Its error is its own and does not affect the status. */
  apiCredit?: ApiCredit;
  errorKind?: "configuration" | "authentication" | "network" | "server" | "rate_limit" | "response" | "internal";
  cooldownUntil?: number;
  stale?: boolean;
  cached?: boolean;
};

export type CodexAccountResult = Pick<ProviderResult, "configured" | "status" | "error" | "fetchedAt" | "windows" | "planType" | "subscriptionActiveUntil" | "resetCredits" | "apiSpend"> & {
  id: string;
  label: string;
  /** Set on the account OpenCode is using. */
  inUseByOpenCode?: true;
};

export type OpenRouterKeyResult = Pick<ProviderResult, "configured" | "status" | "error" | "fetchedAt" | "windows"> & {
  id: string;
  label: string;
  byokWindows?: QuotaWindow[];
  spendingLimit?: { limitUsd: number; remainingUsd: number | null; reset: "daily" | "weekly" | "monthly" | "unknown" | null; includesByok: boolean | null };
  effectiveBudget?: { scope: string; limitUsd: number; remainingUsd: number | null };
  accountBalanceUsd?: number;
  /** Set on a key in OPENROUTER_CREDIT_KEYS while the balance is fetched, even when this key's own reading failed, so the
   * browser can say which keys the balance covers. */
  creditAccount?: true;
  /** The id of an earlier entry holding the same key, so the browser does not count its spend twice. */
  duplicateOf?: string;
};

/** The result without reset credits that have expired, since a cached or saved result can outlive them. */
export function withLiveResetCredits(quota: ProviderResult, now: number): ProviderResult {
  const live = <T extends Pick<ProviderResult, "resetCredits">>(value: T): T => value.resetCredits
    ? { ...value, resetCredits: value.resetCredits.filter((credit) => !credit.expiresAt || !(Date.parse(credit.expiresAt) <= now)) } : value;
  const result = live(quota);
  return result.codexAccounts ? { ...result, codexAccounts: result.codexAccounts.map(live) } : result;
}

export type ProviderConfig = { enabled: boolean };
export type UsageSourceConfig = { enabled: boolean };
export type AppConfig = {
  providers: Record<ProviderId, ProviderConfig>;
  providerOrder: ProviderId[];
  usageSources: Record<UsageSourceId, UsageSourceConfig>;
  toolColors: Record<string, string>;
  labelIcons: Record<string, string>;
};

export type DateRange = { from: string; to: string; timeZone: string };

type ConfigInput = {
  providers?: Partial<Record<ProviderId, Partial<ProviderConfig>>>;
  providerOrder?: unknown;
  usageSources?: Partial<Record<UsageSourceId, Partial<UsageSourceConfig>>>;
  toolColors?: unknown;
  labelIcons?: unknown;
};

export const PROVIDER_DEFINITIONS: Record<ProviderId, {
  name: string;
  shortName: string;
  accent: string;
  description: string;
  capabilities: Record<string, boolean>;
}> = {
  claude: {
    name: "Claude", shortName: "Claude", accent: "claude",
    description: "Claude subscription quota windows",
    capabilities: { quota: true, usage: false, usedPercent: true, remainingValue: false, resetAt: true, historicalUsage: false, cost: false, tokenCounts: false },
  },
  grok: {
    name: "Grok (X Subscription)", shortName: "Grok", accent: "grok",
    description: "Weekly usage pool shared by Grok and Cursor",
    capabilities: { quota: true, usage: false, usedPercent: true, remainingValue: false, resetAt: true, historicalUsage: false, cost: false, tokenCounts: false },
  },
  antigravity: {
    name: "Antigravity", shortName: "Antigravity", accent: "antigravity",
    description: "Weekly and 5-hour limits per model group",
    capabilities: { quota: true, usage: false, usedPercent: true, remainingValue: false, resetAt: true, historicalUsage: false, cost: false, tokenCounts: false },
  },
  codex: {
    name: "Codex / ChatGPT",
    shortName: "Codex",
    accent: "mint",
    description: "5-hour and weekly ChatGPT quota windows",
    capabilities: {
      quota: true,
      usage: true,
      usedPercent: true,
      remainingValue: false,
      resetAt: true,
      historicalUsage: true,
      cost: true,
      tokenCounts: true,
    },
  },
  openrouter: {
    name: "OpenRouter",
    shortName: "OpenRouter",
    accent: "teal",
    description: "Per-key credit usage and spending limits in USD",
    capabilities: {
      quota: true,
      usage: true,
      usedPercent: false,
      remainingValue: true,
      resetAt: false,
      historicalUsage: false,
      cost: true,
      tokenCounts: false,
    },
  },
  "opencode-go": {
    name: "OpenCode Go",
    shortName: "Go",
    accent: "violet",
    description: "Rolling, weekly, and monthly dashboard windows",
    capabilities: {
      quota: true,
      usage: false,
      usedPercent: true,
      remainingValue: false,
      resetAt: true,
      historicalUsage: false,
      cost: false,
      tokenCounts: false,
    },
  },
  ollama: {
    name: "Ollama Cloud",
    shortName: "Ollama",
    accent: "neutral",
    description: "Monthly cloud credits and balance",
    capabilities: {
      quota: true,
      usage: false,
      usedPercent: true,
      remainingValue: true,
      resetAt: true,
      historicalUsage: false,
      cost: true,
      tokenCounts: false,
    },
  },
};

export const DEFAULT_CONFIG: AppConfig = {
  providers: {
    codex: { enabled: true },
    openrouter: { enabled: true },
    "opencode-go": { enabled: false },
    ollama: { enabled: true },
    claude: { enabled: false },
    grok: { enabled: false },
    antigravity: { enabled: false },
  },
  providerOrder: [...PROVIDER_IDS],
  usageSources: {
    codex: { enabled: true },
    opencode: { enabled: true },
    hermes: { enabled: true },
    antigravity: { enabled: true },
  },
  toolColors: {},
  labelIcons: {},
};

const TOOL_COLOR_KEY = /^[a-z0-9][a-z0-9._~-]{0,63}$/i;
// A model family's color. No tool ID can hold a colon, so the Claude family and the Claude tool never share a key.
const FAMILY_COLOR_KEY = /^family:[a-z]{1,32}$/;
const TOOL_COLOR_VALUE = /^#[0-9a-f]{6}$/i;

export function isToolColorKey(key: unknown): boolean {
  // Accept every ID a usage source can have, plus provider IDs and model families.
  return typeof key === "string" && (TOOL_COLOR_KEY.test(key) || FAMILY_COLOR_KEY.test(key) || isUsageSourceId(key));
}

export function isToolColorValue(value: unknown): boolean {
  return typeof value === "string" && TOOL_COLOR_VALUE.test(value);
}

export function normalizeToolColors(raw: unknown): Record<string, string> {
  const colors: Record<string, string> = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return colors;
  for (const [key, value] of Object.entries(raw)) {
    if (isToolColorKey(key) && typeof value === "string" && isToolColorValue(value)) colors[key] = value.toLowerCase();
  }
  return colors;
}

export function clampPercent(value: number): number | null {
  return Number.isFinite(value) ? Math.min(100, Math.max(0, value)) : null;
}

export function numberOrNull(value: unknown): number | null {
  const number = typeof value === "number" ? value : Number(value);
  return Number.isFinite(number) ? number : null;
}

export function formatMoney(value: number): string | null {
  if (!Number.isFinite(value)) return null;
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    maximumFractionDigits: 2,
  }).format(value);
}

export function usageWindow(input: Partial<QuotaWindow> & { name: string }): QuotaWindow {
  return {
    name: input.name,
    usedPercent: clampPercent(input.usedPercent ?? NaN),
    usedValue: input.usedValue == null ? null : numberOrNull(input.usedValue),
    limitValue: input.limitValue == null ? null : numberOrNull(input.limitValue),
    windowStart: input.windowStart ?? null,
    windowEnd: input.windowEnd ?? null,
    resetAt: input.resetAt ?? null,
    windowSeconds: numberOrNull(input.windowSeconds),
    valueLabel: input.valueLabel ?? null,
    balanceLabel: input.balanceLabel ?? null,
    spentLabel: input.spentLabel ?? null,
    requestCount: input.requestCount == null ? null : numberOrNull(input.requestCount),
    unit: input.unit ?? null,
    source: input.source ?? "provider",
    ...(input.group ? { group: input.group } : {}),
  };
}

export function providerStatus({ id, config, result = null }: { id: ProviderId; config?: ProviderConfig; result?: Partial<ProviderResult> | null }) {
  const definition = PROVIDER_DEFINITIONS[id];
  return {
    id,
    name: definition.name,
    shortName: definition.shortName,
    accent: definition.accent,
    description: definition.description,
    enabled: Boolean(config?.enabled),
    configured: Boolean(result?.configured),
    capabilities: definition.capabilities,
    status: result?.status ?? (config?.enabled ? "pending" : "disabled"),
    error: result?.error ?? null,
    fetchedAt: result?.fetchedAt ?? null,
  };
}

export function normalizeProviderOrder(raw: unknown): ProviderId[] {
  const requested = Array.isArray(raw)
    ? raw.filter((id): id is ProviderId => typeof id === "string" && PROVIDER_IDS.includes(id as ProviderId))
    : [];
  return [...new Set(requested), ...PROVIDER_IDS.filter((id) => !requested.includes(id))];
}

export function normalizeConfig(raw: unknown): AppConfig {
  const config = structuredClone(DEFAULT_CONFIG);
  const input = raw && typeof raw === "object" ? raw as ConfigInput : {};
  config.providerOrder = normalizeProviderOrder(input.providerOrder);
  for (const id of PROVIDER_IDS) {
    if (input.providers?.[id] && typeof input.providers[id].enabled === "boolean") {
      config.providers[id].enabled = input.providers[id].enabled;
    }
  }
  for (const [id, source] of Object.entries(input.usageSources ?? {})) {
    if (isUsageSourceId(id) && source && typeof source.enabled === "boolean") {
      config.usageSources[id] = { enabled: source.enabled };
    }
  }
  config.toolColors = normalizeToolColors(input.toolColors);
  if (input.labelIcons && typeof input.labelIcons === "object" && !Array.isArray(input.labelIcons)) {
    for (const [id, slug] of Object.entries(input.labelIcons)) {
      if (/^openrouter-[a-f0-9]{24}$/.test(id) && typeof slug === "string" && slug.length <= 100 && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) config.labelIcons[id] = slug;
    }
  }
  return config;
}

export function localDateRange(days = 30, timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone, rangeType = "relative"): DateRange {
  const safeDays = Math.min(365, Math.max(1, Math.trunc(Number(days)) || 30));
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date());
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  const today = `${values.year}-${values.month}-${values.day}`;
  const start = new Date(`${today}T12:00:00Z`);
  if (rangeType === "calendar-week") {
    const weekday = new Date(`${today}T12:00:00Z`).getUTCDay();
    start.setUTCDate(start.getUTCDate() - (weekday === 0 ? 6 : weekday - 1));
  } else if (rangeType === "calendar-month") {
    start.setUTCDate(1);
  } else if (rangeType === "calendar-year") {
    start.setUTCMonth(0, 1);
  } else {
    start.setUTCDate(start.getUTCDate() - safeDays + 1);
  }
  return {
    from: start.toISOString().slice(0, 10),
    to: today,
    timeZone,
  };
}
