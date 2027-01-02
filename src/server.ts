import { createServer } from "node:http";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { dirname, extname, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { type AppConfig, type ProviderId, DEFAULT_CONFIG, PROVIDER_IDS, isToolColorKey, isToolColorValue, localDateRange, normalizeConfig, normalizeProviderOrder, providerStatus } from "./lib/core.js";
import { isUsageSourceId } from "./lib/usage-source-id.js";
import type { ProviderResult } from "./lib/core.js";
import { processColdDays } from "./lib/cold-range.js";
import { fetchClaude, resolveClaudeCredentials, fetchGrok, resolveGrokCredentials, fetchOpenCodeGo, resolveOpenCodeGoCredentials, isProviderConfigured, PROVIDER_FETCHERS } from "./lib/providers.js";
import { createRenewingGrokResolver, renewGrokLogin } from "./lib/grok.js";
import { createQuotaCache } from "./lib/quota-cache.js";
import { apiCreditReadings, QuotaHistory, quotaReadings } from "./lib/quota-history.js";
import { createModelFamilyStore } from "./lib/model-families.js";
import { createMakerLogoStore } from "./lib/maker-logos.js";
import { createIconCache, isIconId, isIconSlug } from "./lib/provider-icons.js";
import { resolveOpenRouterKeys, resolveOpenRouterUsageSelection } from "./lib/openrouter.js";
import { filterUsageRecords, summarizeUsage } from "./lib/usage.js";
import { describeMergeDecisions } from "./lib/usage-merge.js";
import {
  DateBusyError,
  DEFAULT_SNAPSHOT_MANUAL_MAX_AGE_DAYS,
  DEFAULT_SNAPSHOT_MAX_MANUAL_RUNS,
  DEFAULT_SNAPSHOT_MAX_SCHEDULED_RUNS,
  DEFAULT_SNAPSHOT_TOMBSTONE_DAYS,
  FilesystemUsageStore,
  RevertAbandoningError,
  isStorableRunId,
  isUndoRunId,
} from "./lib/usage-store.js";
import { createHotRunLedger } from "./lib/hot-run-read.js";
import { createRemoteUsagePersistence, type RemoteStoreOutcome } from "./lib/remote-usage-persistence.js";
import { OpenRouterUsageStore } from "./lib/openrouter-usage-store.js";
import { OpenRouterUsageCollector } from "./lib/openrouter-usage-collector.js";
import { CURSOR_SOURCE_ID, UnifiedUsageCsvError, aggregateCursorEvents, applyCcusagePrices, localDate, parseUnifiedUsageCsv, priceWithCcusage, recordKey, type CcusagePrices, type HostCursorEvent } from "./lib/cursor-usage.js";
import { CursorUsageStore } from "./lib/cursor-usage-store.js";
import { aggregateUsageSeverity, offlineUsageWarning, type UsageSeverity } from "./lib/usage-health.js";
import { createDailyLogger, formatLocalTimestamp } from "./lib/daily-logger.js";
import { createHttpRequestLog } from "./lib/http-request-log.js";
import { ccusageErrorMessage, DEFAULT_CCUSAGE_MAX_BUFFER, DEFAULT_COLD_CCUSAGE_TIMEOUT_MS, DEFAULT_HOT_CCUSAGE_TIMEOUT_MS, DEFAULT_HOT_ONLINE_CCUSAGE_TIMEOUT_MS, DEFAULT_ROLLING_DAYS, rollingDateRange, runCcusage, runHotCcusage, sliceCcusageDocument, type HotCcusageResult } from "./remote/ccusage.js";
import { DEFAULT_COLD_INTERVAL_MS, DEFAULT_PUBLISH_INTERVAL_MS } from "./remote/publisher.js";
import { REMOTE_COMMANDS_PATH, REMOTE_INGEST_PATH, isValidHostId, isValidRequestId, parseIngestRequest, sanitizeHostId, usageSnapshots, type RemoteCommand, type UsageSnapshot } from "./remote/protocol.js";
import { holdAdminKeys } from "./lib/openai-costs.js";
import { createApiCreditReader, liveQuotas } from "./lib/claude-credit.js";
import { COMMAND_TTL_MS, CoveringRunUnreadError, RemoteHostStore, type EnqueueResult } from "./lib/remote-host-store.js";

function loadEnvironmentFile(path: string): void {
  try {
    const contents = readFileSync(path, "utf8");
    for (const line of contents.split(/\r?\n/)) {
      const match = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
      if (!match || process.env[match[1]] !== undefined) continue;
      const raw = match[2];
      const quoted = /^(['"])(.*?)\1\s*(?:#.*)?$/.exec(raw);
      const value = quoted ? quoted[2] : raw.replace(/\s+#.*$/, "");
      process.env[match[1]] = value;
    }
  } catch {
    // Environment files are optional; deployment environments may inject variables directly.
  }
}

loadEnvironmentFile(join(homedir(), ".config", "quota-dashboard", ".env"));
holdAdminKeys();

const root = dirname(fileURLToPath(import.meta.url));
const publicRoot = join(root, "public");
const port = Number(process.env.PORT || 4173);
const configPath = process.env.CONFIG_PATH || join(homedir(), ".config", "quota-dashboard", "config.json");
function validatedTimezone(value: string): string {
  try {
    new Intl.DateTimeFormat("en-CA", { timeZone: value }).format();
    return value;
  } catch {
    throw new Error(`Invalid USAGE_TIMEZONE: ${value}`);
  }
}

function positiveNumber(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function nonNegativeInteger(value: string | undefined, fallback: number): number {
  if (value === undefined || value.trim() === "") return fallback;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : fallback;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const snapshotManualMaxAgeDays = positiveNumber(process.env.SNAPSHOT_MAX_AGE_DAYS, DEFAULT_SNAPSHOT_MANUAL_MAX_AGE_DAYS);
const snapshotMaxManualRuns = nonNegativeInteger(process.env.SNAPSHOT_MAX_MANUAL_RUNS, DEFAULT_SNAPSHOT_MAX_MANUAL_RUNS);
const snapshotMaxScheduledRuns = nonNegativeInteger(process.env.SNAPSHOT_MAX_SCHEDULED_RUNS, DEFAULT_SNAPSHOT_MAX_SCHEDULED_RUNS);
const snapshotTombstoneDays = positiveNumber(process.env.SNAPSHOT_TOMBSTONE_DAYS, DEFAULT_SNAPSHOT_TOMBSTONE_DAYS);

const usageTimezone = validatedTimezone(process.env.USAGE_TIMEZONE?.trim() || Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC");
const usageDataRoot = resolve(process.env.USAGE_DATA_DIR?.trim() || join(homedir(), ".local", "share", "quota-dashboard", "usage"));
const usageStore: FilesystemUsageStore = new FilesystemUsageStore({
  dataRoot: usageDataRoot,
  log: (message) => dailyLogger.log(message),
  // A revert or prune runs only once the server has started and loaded remoteHosts.
  onRunStopped: (runId, hostIds) => remoteHosts.removeRunFrom(hostIds, runId),
  // Covers a revert replayed in the background, which no request waits for.
  onChange: () => dashboardCache.clear(),
  hasActiveCommand: (runId, hostId) => (hostId === localHostId && [...localColdJobIds.values()].includes(runId))
    || remoteHosts.hasActiveColdCommand(hostId, runId),
  withCommandAdmission: (hostId, run) => remoteHosts.withAdmission(hostId, run),
  holdWindowStart: (hostId, now) => {
    if (hostId === localHostId) return rollingDateRange(usageTimezone, now, localRollingDays).from;
    // Remote agents configure their own rolling window independently of the dashboard's CCUSAGE_DAYS, so keep remote
    // refill holds for at least DEFAULT_ROLLING_DAYS.
    const remoteDays = Math.max(localRollingDays, DEFAULT_ROLLING_DAYS);
    const tz = remoteHosts.get(hostId)?.timezone;
    if (tz) {
      try { return rollingDateRange(tz, now, remoteDays).from; } catch { /* Fall through to the westernmost offset. */ }
    }
    return rollingDateRange("Etc/GMT+12", now, remoteDays).from;
  },
  snapshotRetention: {
    finishedAgeMs: COMMAND_TTL_MS.cold,
    manualMaxAgeMs: snapshotManualMaxAgeDays * DAY_MS,
    maxManualRuns: snapshotMaxManualRuns,
    maxScheduledRuns: snapshotMaxScheduledRuns,
    tombstoneMaxAgeMs: snapshotTombstoneDays * DAY_MS,
  },
});
const openRouterUsageCollector = new OpenRouterUsageCollector(new OpenRouterUsageStore(join(dirname(usageDataRoot), "openrouter-usage")));
const cursorUsageStore = new CursorUsageStore(join(dirname(usageDataRoot), "cursor-usage"));
const quotaHistory = new QuotaHistory(join(dirname(usageDataRoot), "quota-history"), (message) => dailyLogger.log(message));
const MAX_IMPORT_BYTES = 10 * 1024 * 1024;
const CURSOR_PRICE_TTL_MS = 10 * 60 * 1000;
const cursorPriceCache = new Map<string, { expiresAt: number; prices: Promise<CcusagePrices> }>();

/**
 * ccusage prices for imported Cursor events, keyed by range and by the store revision the events
 * were read at, so prices of older data are never filed under a newer revision. Concurrent
 * requests share one ccusage run. Results are reused for ten minutes; failures are not kept.
 */
function cursorPrices(events: HostCursorEvent[], range: { from: string; to: string }, revision: number): Promise<CcusagePrices> {
  const key = `${revision}:${range.from}:${range.to}`;
  const cached = cursorPriceCache.get(key);
  if (cached && Date.now() < cached.expiresAt) return cached.prices;
  for (const [entryKey, entry] of cursorPriceCache) if (Date.now() >= entry.expiresAt || !entryKey.startsWith(`${cursorUsageStore.revision}:`)) cursorPriceCache.delete(entryKey);
  if (cursorPriceCache.size >= 20) cursorPriceCache.clear();
  const prices = priceWithCcusage(events, { binary: localCcusageBinary, timeZone: usageTimezone, timeoutMs: localHotTimeoutMs, maxBuffer: localCcusageMaxBuffer });
  cursorPriceCache.set(key, { expiresAt: Date.now() + CURSOR_PRICE_TTL_MS, prices });
  prices.catch(() => { if (cursorPriceCache.get(key)?.prices === prices) cursorPriceCache.delete(key); });
  return prices;
}
// A cold failure remains visible until all selected keys succeed for that same date.
const openRouterRefreshErrors: { hot: string | null; cold: Map<string, string> } = { hot: null, cold: new Map() };
let openRouterGlobalRefreshFailed = false;
const openRouterGlobalColdFailedDates = new Set<string>();
const OPENROUTER_STALE_MS = 10 * 60 * 1000;
let openRouterHotPromise: Promise<void> | null = null;
let openRouterHotStartedAt = 0;
let openRouterColdRunning = false;
const openRouterColdQueue: Array<{ from: string; to: string }> = [];
const openRouterColdAttempts = new Map<string, number>();

const localCcusageBinary = process.env.CCUSAGE_BIN?.trim() || "ccusage";
const localCcusageMaxBuffer = positiveNumber(process.env.CCUSAGE_MAX_BUFFER, DEFAULT_CCUSAGE_MAX_BUFFER);
const localHotTimeoutMs = positiveNumber(process.env.CCUSAGE_HOT_TIMEOUT_MS, positiveNumber(process.env.CCUSAGE_TIMEOUT_MS, DEFAULT_HOT_CCUSAGE_TIMEOUT_MS));
const localHotOnlineTimeoutMs = positiveNumber(process.env.CCUSAGE_HOT_ONLINE_TIMEOUT_MS, DEFAULT_HOT_ONLINE_CCUSAGE_TIMEOUT_MS);
const localColdTimeoutMs = positiveNumber(process.env.CCUSAGE_COLD_TIMEOUT_MS, DEFAULT_COLD_CCUSAGE_TIMEOUT_MS);
const localColdMode = process.env.CCUSAGE_COLD_MODE?.trim().toLowerCase() === "online" ? "online" : "offline";
const localRollingDays = Math.max(3, Math.trunc(positiveNumber(process.env.CCUSAGE_DAYS, DEFAULT_ROLLING_DAYS)));
const localHotIntervalMs = positiveNumber(process.env.CCUSAGE_HOT_INTERVAL_MS, DEFAULT_PUBLISH_INTERVAL_MS);
const localColdIntervalMs = positiveNumber(process.env.CCUSAGE_COLD_INTERVAL_MS, DEFAULT_COLD_INTERVAL_MS);
const dashboardCache = new Map<string, { expiresAt: number; fetchedAt: string; value: DashboardValue }>();
let quotaRevision = 0;
const configuredQuotaTtlMs = Number(process.env.QUOTA_CACHE_TTL_SECONDS || 120) * 1000;
// An expired Grok login gets one best-effort `grok models` run, which renews the token in auth.json, before it is reported.
const resolveGrokLogin = createRenewingGrokResolver({ resolve: () => resolveGrokCredentials(), renew: () => renewGrokLogin() });
const quotaCache = createQuotaCache({
  prepare: async (id) => {
    if (id === "claude") {
      const credentials = await resolveClaudeCredentials();
      return { configured: credentials.configured, identity: credentials.identity, fetch: () => fetchClaude(credentials) };
    }
    if (id === "grok") {
      const credentials = await resolveGrokLogin();
      return { configured: credentials.configured, identity: credentials.identity, fetch: () => fetchGrok(credentials) };
    }
    if (id === "opencode-go") {
      const credentials = await resolveOpenCodeGoCredentials();
      return { configured: credentials.configured, identity: credentials.identity, fetch: () => fetchOpenCodeGo(credentials) };
    }
    return { configured: await isProviderConfigured(id), fetch: PROVIDER_FETCHERS[id] };
  },
  // Confirms credentials without renewing the Grok login.
  identify: async (id) => id === "claude" ? (await resolveClaudeCredentials()).identity : id === "grok" ? (await resolveGrokCredentials()).identity
    : id === "opencode-go" ? (await resolveOpenCodeGoCredentials()).identity : undefined,
  ttl: (id) => id === "claude" || id === "antigravity" ? 300_000 : Number.isFinite(configuredQuotaTtlMs) ? Math.max(0, configuredQuotaTtlMs) : 120_000,
  onChange: () => { quotaRevision++; dashboardCache.clear(); },
  onResult: (id, value) => { void quotaHistory.record(quotaReadings(id, value)); },
});
const localHostId = sanitizeHostId(process.env.LOCAL_HOST_ID?.trim() || hostname());
const dailyLogger = createDailyLogger({ name: "server" });
const iconCache = createIconCache({
  directory: join(dirname(usageDataRoot), "icons"),
  bundledDirectory: join(publicRoot, "icons"),
  log: (message) => dailyLogger.log(message),
});
const modelFamilies = createModelFamilyStore({
  path: join(dirname(usageDataRoot), "model-families.json"),
  bundledPath: fileURLToPath(new URL("./model-families.json", import.meta.url)),
  log: (message) => dailyLogger.log(message),
  onChange: () => dashboardCache.clear(),
});
const makerLogos = createMakerLogoStore({
  path: join(dirname(usageDataRoot), "maker-logos.json"),
  bundledPath: fileURLToPath(new URL("./maker-logos.json", import.meta.url)),
  log: (message) => dailyLogger.log(message),
  onChange: () => dashboardCache.clear(),
});
const remoteUsagePersistence = createRemoteUsagePersistence<UsageSnapshot>({
  ingest: async (message, options) => {
    const result = await usageStore.ingest(message, options);
    // The run ID is the request's: a command's requestId, or the agent's own run.
    for (const line of describeMergeDecisions(result.decisions ?? [], message.category)) {
      dailyLogger.log(`remote ingest decision host=${message.hostId} date=${message.date} category=${message.category} runId=${message.runId} ${line}`);
    }
    return result;
  },
  onStored: (message, result) => {
    dashboardCache.clear();
    dailyLogger.log(`remote persistence success host=${message.hostId} date=${message.date} category=${message.category} runId=${message.runId}${result.hotRunRecorded ? " hotRun=recorded" : ""}`);
  },
  onFailed: (message) => {
    dailyLogger.log(`remote persistence failure host=${message.hostId} date=${message.date} category=${message.category} runId=${message.runId} error=persistence-failure`);
  },
});
let localHotPromise: Promise<void> | null = null;
let localHotJobId: string | null = null;
let localColdPromise: Promise<void> | null = null;
let localHotSchedulePromise: Promise<void> | null = null;
let localColdSchedulePromise: Promise<void> | null = null;
let localHotTimer: NodeJS.Timeout | null = null;
let localColdTimer: NodeJS.Timeout | null = null;
const localUsageHealth = { hotError: null as string | null, coldError: null as string | null };
const localColdQueue: LocalColdJob[] = [];
/** The request ID of each local cold job, queued or running, by localColdKey. */
const localColdJobIds = new Map<string, string>();
const localDateChains = new Map<string, Promise<void>>();
const MAX_LOCAL_COLD_QUEUE = 10;
// Remote agents push usage over HTTP. Without a token the remote endpoints do not exist.
const remoteApiToken = process.env.REMOTE_API_TOKEN?.trim() || null;
const remoteMaxBodyBytes = Math.min(positiveNumber(process.env.REMOTE_MAX_BODY_BYTES, 32 * 1024 * 1024), 32 * 1024 * 1024);
const remoteStaleAfterSeconds = positiveNumber(process.env.REMOTE_STALE_AFTER_SECONDS, 1500);
const remoteLocalTriggerPort = (() => {
  const port = Number(process.env.REMOTE_LOCAL_TRIGGER_PORT?.trim() || 4174);
  return Number.isInteger(port) && port >= 1 && port <= 65_535 ? port : 4174;
})();
const REMOTE_TRIGGER_TIMEOUT_MS = 3_000;
/**
 * When the last wake that could not reach each remote host was sent. Until the host is heard from after that it is
 * reported unreachable, so the browser stops waiting on a refresh it cannot run. A check-in while the wake was timing
 * out counts: the host fetched its command. In memory only: a restart forgets it, and the next wake retries.
 */
const remoteWakeFailures = new Map<string, number>();
/** The newest wake sent to each remote host. Only its outcome counts: an older one may answer or time out later. */
const remoteLatestWake = new Map<string, number>();
let remoteWakeCount = 0;
/** Bumped whenever remoteWakeFailures changes, so a dashboard built across the change is not cached. */
let remoteWakeRevision = 0;

function setRemoteWakeFailure(hostId: string, sentAt: number): void {
  remoteWakeFailures.set(hostId, sentAt);
  remoteWakeRevision++;
  dashboardCache.clear();
}

function clearRemoteWakeFailure(hostId: string): boolean {
  if (!remoteWakeFailures.delete(hostId)) return false;
  remoteWakeRevision++;
  dashboardCache.clear();
  return true;
}
// Under USAGE_DATA_DIR, so instances with different usage roots never share it. A host ID cannot start with a dot,
// so the usage store never takes this directory for a host.
const remoteHosts = new RemoteHostStore({ directory: join(usageDataRoot, ".remote-hosts"), log: (message) => dailyLogger.log(message), runState: (requestId, hostId) => usageStore.runState(requestId, hostId),
  timezone: usageTimezone,
  hasStoredUsage: (hostId) => usageStore.hasStoredRuns(hostId) });
await remoteHosts.load();
/**
 * Orders each hot run's commit (storing its dates, then setting its warning) with the usage API's read of the hot run
 * and warning, so a read never sees the new run without its warning.
 */
const hotRuns = createHotRunLedger({ localHostId, readHotRun: (hostId) => usageStore.readHotRun(hostId), remoteHosts });
const buildInfo = await loadBuildInfo();
startLocalHotScheduler();
startLocalColdScheduler();

type BuildInfo = { version: string; commit: string | null };

async function loadBuildInfo(): Promise<BuildInfo> {
  try {
    const value = JSON.parse(await readFile(join(root, "version.json"), "utf8")) as Partial<BuildInfo>;
    if (typeof value.version === "string") return { version: value.version, commit: typeof value.commit === "string" ? value.commit : null };
  } catch {
    // Development servers without a completed build still have a usable fallback.
  }
  return { version: "0.0.0-dev.0", commit: null };
}

type DashboardValue = {
  version: string;
  apiVersion: number;
  serverNow: string;
  timezone: string;
  providerOrder: ProviderId[];
  providers: Record<string, unknown>;
  quotas: Record<string, ProviderResult>;
  usage: Record<string, unknown>;
};

type RequestBody = { icons?: unknown; slug?: unknown; colors?: unknown; enabled?: unknown; order?: unknown; hostId?: unknown; from?: unknown; to?: unknown; mode?: unknown; requestId?: unknown; skipConflicts?: unknown; force?: unknown; abandon?: unknown };

async function loadConfig(): Promise<AppConfig> {
  let config: AppConfig;
  try {
    config = normalizeConfig(JSON.parse(await readFile(configPath, "utf8")));
  } catch {
    config = structuredClone(DEFAULT_CONFIG);
  }
  const toolIds = new Set(await usageStore.listToolIds());
  for (const id of toolIds) config.usageSources[id] ??= { enabled: true };
  if (await cursorUsageStore.hasEvents()) config.usageSources[CURSOR_SOURCE_ID] ??= { enabled: true };
  const labels = await openRouterUsageLabels();
  const configuredLabels = await configuredOpenRouterLabels();
  for (const id of Object.keys(config.labelIcons)) {
    if (configuredLabels.error === null && !Object.hasOwn(configuredLabels.labels, id)) delete config.labelIcons[id];
  }
  // Sources follow current labels: drop ones whose label no longer exists, unless the configuration is unreadable.
  if (labels.error === null) for (const id of Object.keys(config.usageSources)) if (/^openrouter-[a-f0-9]{24}$/.test(id) && !toolIds.has(id) && !Object.hasOwn(labels.labels, id)) delete config.usageSources[id];
  for (const id of Object.keys(labels.labels)) config.usageSources[id] ??= { enabled: true };
  return config;
}

/** Opaque, label-derived source ID. Labels are operator-supplied and never contain credentials; key hashes are never used. */
function openRouterSourceId(label: string): string {
  return `openrouter-${createHash("sha256").update(label).digest("hex").slice(0, 24)}`;
}

async function configuredOpenRouterLabels(): Promise<{ labels: Record<string, string>; error: string | null }> {
  try {
    const entries = await resolveOpenRouterKeys(process.env, true);
    // Invalid selectors or incomplete key pairs do not confirm that an old label was removed.
    resolveOpenRouterUsageSelection(entries, process.env.OPENROUTER_USAGE_KEYS, process.env.OPENROUTER_INACTIVE_KEYS);
    return { labels: Object.fromEntries(entries.filter((entry) => !entry.error).map((entry) => [openRouterSourceId(entry.label), entry.label])), error: entries.some((entry) => entry.error) ? "Incomplete key configuration" : null };
  } catch { return { labels: {}, error: "Invalid key configuration" }; }
}

async function openRouterUsageLabels(): Promise<{ labels: Record<string, string>; error: string | null }> {
  try {
    const { entries } = await openRouterUsageCollector.read([], usageTimezone);
    return { labels: Object.fromEntries(entries.map((entry) => [openRouterSourceId(entry.label), entry.label])), error: null };
  } catch {
    return { labels: {}, error: "Invalid OpenRouter usage key configuration" };
  }
}

async function saveConfig(config: AppConfig): Promise<void> {
  await mkdir(dirname(configPath), { recursive: true });
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
}

// Colors and icons commit together on Settings exit. Rebase each patch inside one queue
// so concurrent requests cannot overwrite the other Appearance preference.
let appearanceSaveQueue: Promise<void> = Promise.resolve();
function saveAppearanceChange(change: (config: AppConfig) => void): Promise<void> {
  const pending = appearanceSaveQueue.then(async () => {
    const current = await loadConfig();
    change(current);
    await saveConfig(current);
  });
  appearanceSaveQueue = pending.catch(() => {});
  return pending;
}

function syncIconAssignments(): Promise<{ config: AppConfig; revisions: Record<string, string> }> {
  const pending = appearanceSaveQueue.then(async () => {
    const current = await loadConfig();
    await iconCache.setAssigned(Object.values(current.labelIcons));
    return { config: current, revisions: await iconCache.manifest() };
  });
  appearanceSaveQueue = pending.then(() => {}, () => {});
  return pending;
}

const apiCreditReader = createApiCreditReader();
async function readApiCredit() {
  const credit = await apiCreditReader();
  void quotaHistory.record(apiCreditReadings(credit));
  return credit;
}

async function getQuota(id: ProviderId, force = false): Promise<ProviderResult> {
  // Started beside the quota, so the response does not wait for one after the other. The reader never rejects.
  if (id === "claude") void readApiCredit();
  return quotaCache.get(id, force);
}

async function configuredStatus(id: ProviderId, enabled: boolean): Promise<boolean> {
  if (id === "opencode-go") {
    const credentials = await resolveOpenCodeGoCredentials();
    // A disabled provider has no snapshot to protect, and observing it would drop the built dashboard.
    if (enabled) quotaCache.observe(id, credentials.identity);
    return credentials.configured;
  }
  if (id !== "claude" && id !== "grok") return isProviderConfigured(id);
  if (!enabled) return false;
  // Settings never renews the Grok login: only quota fetches run grok, so settings requests never wait for the CLI.
  // The quota cache defers this observation while a quota fetch (and its renewal) is in flight.
  const credentials = id === "claude" ? await resolveClaudeCredentials() : await resolveGrokCredentials();
  // A credential error fails locally without contacting the provider. An expired Grok login is not cached as a
  // failure, so the next quota fetch still renews it instead of serving the error until the cache expires.
  const expiredGrok = id === "grok" && credentials.errorKind === "authentication";
  const failure = credentials.error && !expiredGrok ? id === "claude" ? await fetchClaude(credentials) : await fetchGrok(credentials) : undefined;
  quotaCache.observe(id, credentials.identity, failure);
  // An expired Grok login is still a detected login; its card carries the renewal error.
  return id === "grok" ? credentials.configured : Boolean(credentials.accessToken);
}

function dateList(from: string, to: string): string[] {
  const dates: string[] = [];
  for (let cursor = from; cursor <= to;) {
    dates.push(cursor);
    const date = new Date(`${cursor}T12:00:00.000Z`);
    date.setUTCDate(date.getUTCDate() + 1);
    cursor = date.toISOString().slice(0, 10);
  }
  return dates;
}

function ccusageVersion(): string | undefined {
  const value = process.env.CCUSAGE_VERSION?.trim();
  return value || undefined;
}

function logColdLocal(requestId: string, message: string, error = false, quiet = false): void {
  const line = `[${formatLocalTimestamp(new Date())}] [cold] [local] [${requestId}] ${message}`;
  dailyLogger.log(`[cold] [local] [${requestId}] ${message}`);
  if (error) console.error(line);
  else if (!quiet) console.log(line);
}

function elapsedSeconds(startedAt: number): string {
  return `${((Date.now() - startedAt) / 1000).toFixed(3)}s`;
}

function safeCcusageLogSummary(error: unknown): string {
  const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
  if (code === "ENOENT") return "binary-not-found";
  if (code === "ETIMEDOUT" || code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return "command-timeout-or-output-limit";
  return "ccusage-failure";
}

function logHotLocal(jobId: string, message: string, scheduled = false, error = false): void {
  dailyLogger.log(`[hot] [local] [${jobId}] ${message}`);
  if (error || !scheduled) console[error ? "error" : "log"](`[${formatLocalTimestamp(new Date())}] [hot] [local] [${jobId}] ${message}`);
}

type LocalColdJob = { from: string; to: string; offline: boolean; requestId: string; scheduled: boolean };

/** Returns the pricing fallback warning when a hot run had to use cached pricing. */
async function runLocalUsageJob(range: { from: string; to: string }, category: "hot" | "cold", offline: boolean, timeoutMs: number, requestId?: string, scheduled = false): Promise<string | null> {
  const failures: string[] = [];
  let warning: string | null = null;
  const coldRequestId = requestId || randomUUID();
  const dates = dateList(range.from, range.to);
  let documents: Map<string, Record<string, unknown>>;
  const startedAt = Date.now();
  if (category === "cold") logColdLocal(coldRequestId, `job start range=${range.from}..${range.to} mode=${offline ? "offline" : "online"}`, false, scheduled);
  else logHotLocal(coldRequestId, `job start range=${range.from}..${range.to} mode=${offline ? "offline" : "online"}`, scheduled);
  try {
    const options = {
      binary: localCcusageBinary,
      range: { from: range.from, to: range.to, timezone: usageTimezone },
      offline,
      timeoutMs,
      maxBuffer: localCcusageMaxBuffer,
    };
    const result: HotCcusageResult = category === "hot"
      ? await runHotCcusage({ ...options, onlineTimeoutMs: localHotOnlineTimeoutMs, onFallback: (error) => logHotLocal(coldRequestId, `mode=online->offline reason=${safeCcusageLogSummary(error)}`, scheduled) })
      : await runCcusage(options);
    warning = result.fallback?.warning ?? null;
    documents = new Map(dates.map((date) => [date, sliceCcusageDocument(result.document, date)]));
  } catch (error) {
    if (category === "cold") {
      const message = safeCcusageLogSummary(error);
      logColdLocal(coldRequestId, `range failure elapsed=${elapsedSeconds(startedAt)} error=${message}`, true, scheduled);
      logColdLocal(coldRequestId, `summary succeeded=0 failed=${dates.length} elapsed=${elapsedSeconds(startedAt)}`, false, scheduled);
    } else logHotLocal(coldRequestId, `job failure elapsed=${elapsedSeconds(startedAt)} error=${safeCcusageLogSummary(error)}`, scheduled, true);
    throw error;
  }

  const runDate = async (date: string): Promise<void> => {
    const previous = localDateChains.get(date) || Promise.resolve();
    const current = previous.catch(() => undefined).then(async () => {
      const startedAt = Date.now();
      if (category === "cold") logColdLocal(coldRequestId, `day ${date} start`, false, scheduled);
      try {
        const stored = await usageStore.ingest({
          schemaVersion: 2,
          hostId: localHostId,
          date,
          timezone: usageTimezone,
          category,
          // Every date of a run shares its id, so the store can tell when the whole hot run is stored.
          runId: coldRequestId,
          generatedAt: new Date().toISOString(),
          ...(ccusageVersion() ? { ccusageVersion: ccusageVersion() } : {}),
          range,
          data: documents.get(date) ?? { daily: [] },
        }, { scheduled: category === "cold" && scheduled });
        for (const line of describeMergeDecisions(stored.decisions ?? [], category)) {
          if (category === "cold") logColdLocal(coldRequestId, `day ${date} decision ${line}`, false, scheduled);
          else logHotLocal(coldRequestId, `day ${date} decision ${line}`, scheduled);
        }
        if (category === "cold" && stored.skipped) logColdLocal(coldRequestId, `day ${date} skipped reason=${stored.skipped}`, false, scheduled);
        if (category === "cold") logColdLocal(coldRequestId, `day ${date} end elapsed=${elapsedSeconds(startedAt)}`, false, scheduled);
        else logHotLocal(coldRequestId, `day ${date} persisted elapsed=${elapsedSeconds(startedAt)}`, scheduled);
      } catch (error) {
        if (category === "cold") logColdLocal(coldRequestId, `day ${date} failure elapsed=${elapsedSeconds(startedAt)} error=persistence-failure`, true, scheduled);
        else logHotLocal(coldRequestId, `day ${date} failure elapsed=${elapsedSeconds(startedAt)} error=persistence-failure`, scheduled, true);
        throw error;
      }
    });
    localDateChains.set(date, current);
    try {
      await current;
    } finally {
      if (localDateChains.get(date) === current) localDateChains.delete(date);
    }
  };

  if (category === "cold") {
    const result = await processColdDays({ from: range.from, to: range.to, run: runDate, shouldStop: () => shuttingDown });
    dashboardCache.clear();
    logColdLocal(coldRequestId, `summary succeeded=${result.succeeded} failed=${result.failures.length} elapsed=${elapsedSeconds(startedAt)}`, false, scheduled);
    if (result.failures.length > 0) throw new Error(result.failures.map(({ date, error }) => `${date}: ${error instanceof Error ? error.message : String(error)}`).join("; "));
    return null;
  }
  // The run's warning takes effect in the same locked step that records it. A run with a failed date, or one the store
  // does not record, leaves the warning as it is.
  await hotRuns.commitLocal(warning, async () => {
    for (const date of dateList(range.from, range.to)) {
      try {
        await runDate(date);
      } catch (error) {
        failures.push(`${date}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (failures.length > 0) return false;
    // The store records a hot run only if it is newer than the one it holds (a clock set back keeps the old one), so the
    // warning takes effect only if this run is now the recorded one, as for a remote upload.
    return (await usageStore.readHotRun(localHostId))?.runId === coldRequestId;
  });
  dashboardCache.clear();
  logHotLocal(coldRequestId, `summary succeeded=${dates.length - failures.length} failed=${failures.length} elapsed=${elapsedSeconds(startedAt)}`, scheduled);
  if (failures.length > 0) throw new Error(failures.join("; "));
  return warning;
}

function queueLocalHot(scheduled = false, correlation: { httpId?: string; requestId?: string; checkId?: string } = {}): void {
  queueOpenRouterHot(scheduled || Boolean(correlation.httpId));
  const jobId = randomUUID();
  const requestId = correlation.requestId || randomUUID();
  const context = `${correlation.httpId ? ` httpId=${correlation.httpId}` : ""}${correlation.checkId ? ` checkId=${correlation.checkId}` : ""} requestId=${requestId}`;
  if (localHotPromise) { logHotLocal(jobId, `job skipped reason=already-running jobId=${localHotJobId}${context}`, scheduled); return; }
  const range = localDateRange(2, usageTimezone);
  const startedAt = Date.now();
  logHotLocal(jobId, `job accepted source=${scheduled ? "scheduled" : "on-demand"}${context} range=${range.from}..${range.to}`, scheduled);
  localHotJobId = jobId;
  localHotPromise = runLocalUsageJob(range, "hot", false, localHotTimeoutMs, jobId, scheduled)
    .then((warning) => {
      const recovered = localUsageHealth.hotError !== null;
      localUsageHealth.hotError = null;
      logHotLocal(jobId, `job complete status=${warning ? "degraded" : "success"} duration=${elapsedSeconds(startedAt)}${context}`, scheduled);
      if (recovered) logHotLocal(jobId, `health recovered${context}`, false);
    })
    .catch((error) => {
      localUsageHealth.hotError = ccusageErrorMessage(error, localCcusageBinary);
      dashboardCache.clear();
      logHotLocal(jobId, `job complete status=failure duration=${elapsedSeconds(startedAt)} error=${safeCcusageLogSummary(error)}${context}`, scheduled, true);
      console.error(`Local hot usage refresh failed: ${safeCcusageLogSummary(error)}`);
    })
    .finally(() => { localHotPromise = null; localHotJobId = null; });
}

/** Hot: today and yesterday, like ccusage. On-demand checks are throttled; scheduled and explicit refreshes are not. */
function queueOpenRouterHot(force: boolean): void {
  if (openRouterHotPromise || shuttingDown) return;
  if (!force && Date.now() - openRouterHotStartedAt < OPENROUTER_STALE_MS) return;
  openRouterHotStartedAt = Date.now();
  let invalidate = false;
  openRouterHotPromise = (async () => {
    if (!await openRouterUsageCollector.enabled()) {
      invalidate = openRouterRefreshErrors.hot !== null || openRouterRefreshErrors.cold.size > 0 || openRouterGlobalRefreshFailed || openRouterGlobalColdFailedDates.size > 0 || openRouterUsageCollector.failedRefreshDates(usageTimezone).length > 0;
      openRouterRefreshErrors.hot = null; openRouterRefreshErrors.cold.clear();
      openRouterGlobalRefreshFailed = false; openRouterGlobalColdFailedDates.clear();
      openRouterUsageCollector.clearRefreshFailures(); return;
    }
    invalidate = true;
    const range = localDateRange(2, usageTimezone);
    const results = await Promise.all(dateList(range.from, range.to).map(async (date) => {
      const result = await openRouterUsageCollector.refresh(date, usageTimezone);
      if (result.failed) openRouterRefreshErrors.cold.set(date, result.error ?? "OpenRouter usage refresh failed");
      else { openRouterRefreshErrors.cold.delete(date); openRouterGlobalColdFailedDates.delete(date); }
      return result;
    }));
    openRouterGlobalRefreshFailed = false;
    openRouterRefreshErrors.hot = results.find((result) => result.error)?.error ?? null;
  })().catch(() => { invalidate = true; openRouterGlobalRefreshFailed = true; openRouterRefreshErrors.hot = "OpenRouter usage refresh failed"; })
    .finally(() => { openRouterHotPromise = null; if (invalidate) dashboardCache.clear(); });
}

/** Cold: older days, newest first, one range at a time. Duplicate queued ranges are ignored. */
function queueOpenRouterCold(from: string, to: string): void {
  if (shuttingDown || openRouterColdQueue.length >= MAX_LOCAL_COLD_QUEUE || openRouterColdQueue.some((job) => job.from === from && job.to === to)) return;
  openRouterColdQueue.push({ from, to });
  void drainOpenRouterCold();
}

async function drainOpenRouterCold(): Promise<void> {
  if (openRouterColdRunning) return;
  openRouterColdRunning = true;
  try {
    if (!await openRouterUsageCollector.enabled()) { openRouterColdQueue.length = 0; if (openRouterRefreshErrors.cold.size || openRouterGlobalColdFailedDates.size || openRouterUsageCollector.failedRefreshDates(usageTimezone).length) { openRouterRefreshErrors.cold.clear(); openRouterGlobalColdFailedDates.clear(); openRouterUsageCollector.clearRefreshFailures(); dashboardCache.clear(); } return; }
    for (let job = openRouterColdQueue[0]; job && !shuttingDown; job = openRouterColdQueue[0]) {
      for (const date of dateList(job.from, job.to).reverse()) {
        if (shuttingDown) break;
        try {
          const result = await openRouterUsageCollector.refresh(date, usageTimezone);
          if (result.failed) openRouterRefreshErrors.cold.set(date, result.error ?? "OpenRouter usage refresh failed");
          else { openRouterRefreshErrors.cold.delete(date); openRouterGlobalColdFailedDates.delete(date); }
        } catch { openRouterGlobalColdFailedDates.add(date); openRouterRefreshErrors.cold.set(date, "OpenRouter usage refresh failed"); }
      }
      openRouterColdQueue.shift();
      dashboardCache.clear();
    }
  } finally { openRouterColdRunning = false; }
}

function startLocalHotScheduler(): void {
  if (localHotTimer) return;
  const trigger = () => {
    const checkId = randomUUID();
    if (localHotSchedulePromise) { logHotLocal(checkId, "scheduler check skipped reason=check-already-running", true); return; }
    localHotSchedulePromise = loadConfig()
      .then((config) => {
        if (!Object.values(config.usageSources).some((source) => source.enabled)) {
          logHotLocal(checkId, "scheduler check complete reason=disabled", true);
          return;
        }
        logHotLocal(checkId, "scheduler check complete reason=enabled", true);
        queueLocalHot(true, { checkId });
      })
      .catch(() => { logHotLocal(checkId, "scheduler check failure error=scheduler-failure", true, true); console.error("Local hot scheduler failed: scheduler-failure"); })
      .finally(() => { localHotSchedulePromise = null; });
  };
  localHotTimer = setInterval(trigger, localHotIntervalMs);
  trigger();
}

/** `runId` is the run the usage is written as: the request's own ID, or that of the job it joined. */
type LocalColdQueueResult = { result: "accepted" | "duplicate"; runId: string } | { result: "full" | "shutdown" };

/** Scheduled and manual jobs for one range are kept apart: a scheduled job may skip capture, a manual one never does. */
function localColdKey(job: Pick<LocalColdJob, "from" | "to" | "offline" | "scheduled">): string {
  return `${job.from}:${job.to}:${job.offline ? "offline" : "online"}:${job.scheduled ? "scheduled" : "manual"}`;
}

function queueLocalCold(from: string, to: string, offline: boolean, requestId: string = randomUUID(), scheduled = false): LocalColdQueueResult {
  if (shuttingDown) { logColdLocal(requestId, `local enqueue skipped reason=shutdown range=${from}..${to}`, false, scheduled); return { result: "shutdown" }; }
  const key = localColdKey({ from, to, offline, scheduled });
  const manualKey = localColdKey({ from, to, offline, scheduled: false });
  const scheduledKey = localColdKey({ from, to, offline, scheduled: true });
  // A scheduled request joins any job for its range. A manual one joins a manual job, or a queued scheduled job, which
  // becomes manual. A running scheduled job may already have skipped capturing a date, so a manual request queues its own.
  const upgrade = !scheduled && !localColdJobIds.has(manualKey) ? localColdQueue.find((job) => localColdKey(job) === scheduledKey) : undefined;
  const originalJobId = localColdJobIds.get(manualKey) ?? (scheduled || upgrade ? localColdJobIds.get(scheduledKey) : undefined);
  const duplicate = originalJobId !== undefined;
  const analyticsDuplicate = openRouterColdQueue.some((job) => job.from === from && job.to === to);
  if (!duplicate && localColdQueue.length >= MAX_LOCAL_COLD_QUEUE) { logColdLocal(requestId, `local enqueue skipped reason=full range=${from}..${to} mode=${offline ? "offline" : "online"}`, false, scheduled); return { result: "full" }; }
  if (!scheduled && !analyticsDuplicate && openRouterColdQueue.length >= MAX_LOCAL_COLD_QUEUE) { logColdLocal(requestId, `analytics enqueue skipped reason=full range=${from}..${to}`, false, scheduled); return { result: "full" }; }
  if (!scheduled && !analyticsDuplicate) queueOpenRouterCold(from, to);
  if (duplicate) {
    if (upgrade) {
      upgrade.scheduled = false;
      localColdJobIds.delete(scheduledKey);
      localColdJobIds.set(manualKey, originalJobId);
    }
    logColdLocal(requestId, `local enqueue deduplicated jobId=${originalJobId}${upgrade ? " upgraded=manual" : ""} range=${from}..${to} mode=${offline ? "offline" : "online"}`, false, scheduled);
    return { result: "duplicate", runId: originalJobId };
  }
  localColdJobIds.set(key, requestId);
  localColdQueue.push({ from, to, offline, requestId, scheduled });
  logColdLocal(requestId, `local enqueue range=${from}..${to} mode=${offline ? "offline" : "online"}`, false, scheduled);
  void drainLocalColdQueue();
  return { result: "accepted", runId: requestId };
}

async function drainLocalColdQueue(): Promise<void> {
  if (localColdPromise || shuttingDown) return;
  const job = localColdQueue.shift();
  if (!job) return;
  const key = localColdKey(job);
  logColdLocal(job.requestId, `local dequeue range=${job.from}..${job.to} mode=${job.offline ? "offline" : "online"}`, false, job.scheduled);
  localColdPromise = runLocalUsageJob({ from: job.from, to: job.to }, "cold", job.offline, localColdTimeoutMs, job.requestId, job.scheduled)
    .then(() => {
      const recovered = localUsageHealth.coldError !== null;
      localUsageHealth.coldError = null;
      if (recovered) logColdLocal(job.requestId, "health recovered", false);
    })
    .catch((error) => {
      dashboardCache.clear();
      localUsageHealth.coldError = ccusageErrorMessage(error, localCcusageBinary);
      logColdLocal(job.requestId, `job failed error=${safeCcusageLogSummary(error)}`, true, job.scheduled);
    })
    .finally(() => { localColdPromise = null; localColdJobIds.delete(key); });
  await localColdPromise;
  if (!shuttingDown) void drainLocalColdQueue();
}

function isCalendarDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

/** Today's snapshot prefers the latest hot run, so an idle day or a later cold run for today still counts as fresh. */
async function localHotNeedsRun(today: string): Promise<boolean> {
  const snapshot = await usageStore.readSnapshot(localHostId, today);
  return !snapshot || snapshot.category !== "hot" || !(Date.now() - Date.parse(snapshot.generatedAt) <= 10 * 60 * 1000);
}

function previousDate(value: string): string {
  const date = new Date(`${value}T12:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() - 1);
  return date.toISOString().slice(0, 10);
}

let preferHistoricalCold = false;
async function scheduleLocalColdDate(checkId: string): Promise<void> {
  const config = await loadConfig();
  if (!Object.values(config.usageSources).some((source) => source.enabled)) {
    logColdLocal(checkId, "scheduler check complete reason=disabled", false, true);
    return;
  }
  const rolling = rollingDateRange(usageTimezone, new Date(), localRollingDays);
  const newestColdDate = previousDate(localDateRange(2, usageTimezone).from);
  if (!openRouterColdRunning && !openRouterColdQueue.length) {
    let candidate: string | null = null;
    let oldestAttempt = Infinity;
    for (let date = newestColdDate; date >= rolling.from; date = previousDate(date)) {
      if (openRouterRefreshErrors.cold.has(date) || await openRouterUsageCollector.needsRefresh(date, usageTimezone).catch(() => false)) {
        const attempted = openRouterColdAttempts.get(date) ?? 0;
        if (attempted < oldestAttempt) { candidate = date; oldestAttempt = attempted; }
      }
    }
    const rollingCandidate = candidate;
    candidate = null;
    oldestAttempt = Infinity;
    // Keep historical failures eligible, but reserve alternating turns for the
    // rolling window so a large failed manual range cannot monopolize backfill.
    const failedHistoricalDates = new Set([...openRouterRefreshErrors.cold.keys(), ...openRouterUsageCollector.failedRefreshDates(usageTimezone)]);
    for (const date of failedHistoricalDates) {
      if (date >= rolling.from && date <= newestColdDate) continue;
      if (date > newestColdDate) continue; // Hot refresh owns today and yesterday.
      if (!openRouterRefreshErrors.cold.has(date) && !await openRouterUsageCollector.needsRefresh(date, usageTimezone).catch(() => false)) continue;
      const attempted = openRouterColdAttempts.get(date) ?? 0;
      if (attempted < oldestAttempt) { candidate = date; oldestAttempt = attempted; }
    }
    const historicalCandidate = candidate;
    candidate = rollingCandidate && historicalCandidate ? (preferHistoricalCold ? historicalCandidate : rollingCandidate) : rollingCandidate ?? historicalCandidate;
    if (rollingCandidate && historicalCandidate) preferHistoricalCold = !preferHistoricalCold;
    if (candidate) { openRouterColdAttempts.set(candidate, Date.now()); queueOpenRouterCold(candidate, candidate); }
    for (const date of openRouterColdAttempts.keys()) if ((date < rolling.from || date > newestColdDate) && !failedHistoricalDates.has(date)) openRouterColdAttempts.delete(date);
  }
  const coveredDates = await usageStore.readStoredDates(localHostId, rolling.from, newestColdDate);
  // A date a revert restored is held: refilling it would bring back the usage the revert removed.
  const heldDates = await usageStore.readRefillHold(localHostId);
  for (let date = newestColdDate; date >= rolling.from; date = previousDate(date)) {
    if (!coveredDates.has(date) && !heldDates.has(date)) {
      const requestId = randomUUID();
      const { result } = await remoteHosts.withAdmission(localHostId, async () => queueLocalCold(date, date, localColdMode === "offline", requestId, true));
      logColdLocal(checkId, `scheduler check complete reason=${result === "accepted" ? "queued" : result} jobId=${requestId}`, false, true);
      return;
    }
  }
  logColdLocal(checkId, "scheduler check complete reason=covered", false, true);
}

function startLocalColdScheduler(): void {
  if (localColdTimer) return;
  const trigger = () => {
    const checkId = randomUUID();
    if (localColdSchedulePromise) { logColdLocal(checkId, "scheduler check skipped reason=check-already-running", false, true); return; }
    localColdSchedulePromise = scheduleLocalColdDate(checkId)
      .catch(() => { logColdLocal(checkId, "scheduler check failure error=scheduler-failure", true); console.error("Local cold scheduler failed: scheduler-failure"); })
      .finally(() => { localColdSchedulePromise = null; });
  };
  localColdTimer = setInterval(trigger, localColdIntervalMs);
  trigger();
}

async function buildUsage(url: URL, config: AppConfig) {
  const range = localDateRange(Number(url.searchParams.get("days") || 30), usageTimezone, url.searchParams.get("range") || "relative");
  const usageSources = Object.keys(config.usageSources).filter((id) => config.usageSources[id].enabled);
  const today = localDateRange(1, usageTimezone).to;
  const persistedHostIds = usageSources.length ? await usageStore.listHostIds() : [];
  // Freshness comes from the newest hot run whose dates are all stored, including runs that found no usage. Read it
  // before the usage records: ingest records the run after its files, so records read afterwards are at least as new.
  const latestByHost = new Map<string, Awaited<ReturnType<typeof usageStore.readLatestSnapshot>>>();
  const hotRunByHost = new Map<string, Awaited<ReturnType<typeof usageStore.readHotRun>>>();
  // A host's pricing warning is read with its hot run, under the lock its hot run is committed under, so the two always
  // belong together: a refresh that sees the new run also sees its warning.
  const pricingWarningByHost = new Map<string, string | null>();
  await Promise.all(persistedHostIds.map(async (hostId) => {
    const [{ hotRun, warning }, latest] = await Promise.all([hotRuns.read(hostId), usageStore.readLatestSnapshot(hostId, today)]);
    pricingWarningByHost.set(hostId, warning);
    hotRunByHost.set(hostId, hotRun);
    latestByHost.set(hostId, latest);
  }));
  const normalizedFiles = usageSources.length ? await usageStore.readNormalizedAll(range.from, range.to) : [];
  if (usageSources.length && await localHotNeedsRun(today)) queueLocalHot();
  const remoteState = remoteHosts.snapshot();
  const staleAfterMs = remoteStaleAfterSeconds * 1000;
  const storedFiles = normalizedFiles.filter((file) => file.timezone === usageTimezone);
  if (usageSources.length) queueOpenRouterHot(false);
  let openRouterRecords: import("./lib/usage.js").UsageRecord[] = [];
  let sourceLabels: Record<string, string> = {};
  let openRouterCompleteBySource: Record<string, boolean> = {};
  let openRouterCompleteSinceStartBySource: Record<string, boolean> = {};
  let openRouterLastDateCompleteBySource: Record<string, boolean> = {};
  let openRouterReadFailed = false;
  let openRouterUsageError: string | null = openRouterRefreshErrors.hot ?? [...openRouterRefreshErrors.cold].find(([date]) => date >= range.from && date <= range.to)?.[1] ?? null;
  try {
    const { entries, error } = await openRouterUsageCollector.read(dateList(range.from, range.to), usageTimezone);
    sourceLabels = Object.fromEntries(entries.map((entry) => [openRouterSourceId(entry.label), entry.label]));
    openRouterUsageError ??= error;
    const openRouterGlobalFailure = openRouterGlobalRefreshFailed || [...openRouterGlobalColdFailedDates].some((date) => date >= range.from && date <= range.to);
    openRouterCompleteBySource = Object.fromEntries(entries.map((entry) => [openRouterSourceId(entry.label), Boolean(entry.complete) && !openRouterGlobalFailure]));
    openRouterCompleteSinceStartBySource = Object.fromEntries(entries.map((entry) => [openRouterSourceId(entry.label), entry.completeSinceStart && !openRouterGlobalFailure]));
    openRouterLastDateCompleteBySource = Object.fromEntries(entries.map((entry) => [openRouterSourceId(entry.label), entry.lastDateComplete && !openRouterGlobalRefreshFailed && !openRouterGlobalColdFailedDates.has(range.to)]));
    openRouterRecords = entries.flatMap((entry) => entry.records.map((record) => ({ ...record, provider: openRouterSourceId(entry.label), hostId: localHostId })));
  } catch { openRouterReadFailed = true; openRouterUsageError = "Invalid OpenRouter usage key configuration"; }
  const openRouterGlobalFailure = openRouterReadFailed || openRouterGlobalRefreshFailed || [...openRouterGlobalColdFailedDates].some((date) => date >= range.from && date <= range.to);
  let cursorRecords: import("./lib/usage.js").UsageRecord[] = [];
  let cursorUsageError: string | null = null;
  let cursorHostIds = new Set<string>();
  if (usageSources.includes(CURSOR_SOURCE_ID)) {
    try {
      // Read the revision before the events, so their prices are filed under the data they came from.
      const cursorRevision = cursorUsageStore.revision;
      cursorHostIds = await cursorUsageStore.hostIds();
      const events = (await cursorUsageStore.read(range.from, range.to)).filter((event) => { const date = localDate(event.time, usageTimezone); return date >= range.from && date <= range.to; });
      cursorRecords = aggregateCursorEvents(events, range, usageTimezone);
      try { cursorRecords = applyCcusagePrices(cursorRecords, await cursorPrices(events, range, cursorRevision)); }
      catch (error) { cursorUsageError = `Cursor costs unavailable: ${ccusageErrorMessage(error, localCcusageBinary)}`; dailyLogger.log(`[import] [cursor] pricing failure error=${safeCcusageLogSummary(error)}`); }
    } catch { cursorUsageError = "Imported Cursor usage could not be read"; }
  }
  const storedRecords = [...storedFiles.flatMap((file) => file.records.map((record) => ({ ...record, hostId: file.hostId }))), ...openRouterRecords, ...cursorRecords];
  const records = filterUsageRecords(usageSources, storedRecords);
  const summary = summarizeUsage(records);
  const hostIds = new Set<string>([localHostId, ...persistedHostIds, ...storedFiles.map((file) => file.hostId), ...Object.keys(remoteState)]);
  // Machines whose only usage is imported Cursor rows: listed for every range, so the import menu keeps them,
  // and healthy, since there is no collector whose freshness or coverage could be judged.
  const importOnlyHostIds = new Set([...cursorHostIds, ...cursorRecords.map((record) => record.hostId!)].filter((hostId) => !hostIds.has(hostId)));
  for (const hostId of importOnlyHostIds) hostIds.add(hostId);
  const activeHostIds = new Set<string>([localHostId, ...Object.keys(remoteState)]);
  const storageErrorsByHost = new Map<string, string | null>();
  const storedDatesByHost = new Map<string, Set<string>>();
  if (usageSources.length) await Promise.all([...hostIds].filter((hostId) => !importOnlyHostIds.has(hostId)).map(async (hostId) => storedDatesByHost.set(hostId, await usageStore.readStoredDates(hostId, range.from, range.to))));
  const hosts = [...hostIds].map((hostId) => {
    if (importOnlyHostIds.has(hostId)) {
      storageErrorsByHost.set(hostId, null);
      return { hostId, generatedAt: null, timezone: usageTimezone, category: null, range: { from: range.from, to: range.to }, status: "ok", severity: null as UsageSeverity, error: null, warning: null as string | null,
        active: false, stale: false, local: false, included: true, complete: true, missingDates: [] as string[], usable: true, disabledReason: null, unreachable: false };
    }
    const state = remoteState[hostId];
    const latest = latestByHost.get(hostId) || null;
    // Only a recorded hot run counts as fresh. Before a host's first one (a new host, or data from before the record
    // existed) generatedAt stays null: the newest stored date can belong to a run whose other date is still missing.
    const hotRun = hotRunByHost.get(hostId) || null;
    const generatedAt = hotRun?.generatedAt ?? null;
    // A host is stale by its newest run of any kind; generatedAt and category describe its latest hot run.
    const lastRunAt = [hotRun?.generatedAt, latest?.lastGeneratedAt]
      .reduce<string | null>((newest, value) => value && (!newest || Date.parse(value) > Date.parse(newest)) ? value : newest, null);
    const generatedTime = lastRunAt ? Date.parse(lastRunAt) : NaN;
    const hostRecords = records.filter((record) => record.hostId === hostId);
    const isLocal = hostId === localHostId;
    const ingestError = remoteUsagePersistence.error(hostId) || state?.ingestError || null;
    const storageError = ingestError || (isLocal ? localUsageHealth.hotError : null) || null;
    storageErrorsByHost.set(hostId, storageError);
    const error = storageError || state?.error || null;
    const coveredDates = storedDatesByHost.get(hostId) ?? new Set<string>();
    const missingDates = dateList(range.from, range.to).filter((date) => !coveredDates.has(date));
    const complete = missingDates.length === 0;
    const stale = !Number.isFinite(generatedTime) || generatedTime > Date.now() + 60_000 || Date.now() - generatedTime > (isLocal ? 10 * 60 * 1000 : staleAfterMs);
    // A host is offline once it said so on shutdown, or once it has not checked in within the stale window.
    const lastSeen = state?.lastSeen ? Date.parse(state.lastSeen) : NaN;
    const publisherStatus = state ? (state.status === "offline" || !Number.isFinite(lastSeen) || Date.now() - lastSeen > staleAfterMs ? "offline" : state.status ?? "online") : undefined;
    // The last wake could not connect, and the host has not checked in since.
    const wakeFailedAt = remoteWakeFailures.get(hostId);
    const unreachable = !isLocal && wakeFailedAt !== undefined && !(lastSeen >= wakeFailedAt);
    // A recorded local hot run is a known result even when it found no usage.
    const status = error ? "error" : publisherStatus || (hostRecords.length || (isLocal && hotRun) ? "ok" : "unknown");
    const included = !error && (latest?.timezone ?? state?.timezone ?? usageTimezone) === usageTimezone;
    const healthy = ["ok", "online"].includes(status) && !error && !stale && included && (isLocal || complete);
    const warning = offlineUsageWarning({ local: isLocal, publisherStatus, error, included, generatedAt: lastRunAt, missingDates, today });
    // Usage priced from the offline cache is a warning, not an error, and leaves the host's status and health as they are.
    const pricingWarning = (pricingWarningByHost.has(hostId) ? pricingWarningByHost.get(hostId) : isLocal ? hotRuns.localWarning() : state?.warning) || null;
    // A local host is healthy without full coverage, so its coverage gap must not be hidden behind the pricing warning.
    const severity: UsageSeverity = warning || (healthy && complete && pricingWarning) ? "warning" : healthy ? null : "error";
    return {
      hostId,
      generatedAt,
      timezone: latest?.timezone ?? state?.timezone ?? usageTimezone,
      category: hotRun ? "hot" : latest?.category ?? null,
      range: hotRun?.range ?? latest?.range ?? { from: range.from, to: range.to },
      status,
      severity,
      error,
      warning: pricingWarning,
      active: activeHostIds.has(hostId),
      stale,
      local: isLocal,
      included,
      complete,
      missingDates,
      usable: hostRecords.length > 0 || healthy,
      disabledReason: error || (hostRecords.length || healthy ? null : `No usable usage data reported by ${hostId}`),
      unreachable,
    };
  });
  const problemHosts = hosts.filter((host) => {
    const hasSelectedRecords = records.some((record) => record.hostId === host.hostId);
    if (!activeHostIds.has(host.hostId)) return hasSelectedRecords && Boolean(storageErrorsByHost.get(host.hostId));
    return Boolean(host.error) || host.stale || !host.included || (!host.local && !host.complete)
      || (!host.local && !["ok", "online"].includes(host.status));
  });
  const hostProblem = problemHosts.length > 0;
  const degradedHosts = hosts.filter((host) => activeHostIds.has(host.hostId) && Boolean(host.warning) && host.severity === "warning" && !problemHosts.includes(host));
  const severity = aggregateUsageSeverity([...problemHosts.map((host) => host.severity), ...degradedHosts.map(() => "warning" as const), ...(openRouterUsageError || cursorUsageError ? ["error" as const] : [])]);
  const usageStatus = usageSources.length === 0 ? "disabled" : hostProblem || openRouterUsageError || cursorUsageError ? (records.length ? "partial" : "error") : "ok";
  const usageResult = usageSources.length ? {
    status: usageStatus,
    severity,
    error: [hosts.find((host) => Boolean(host.error))?.error, openRouterUsageError, cursorUsageError].filter(Boolean).join("; ") || null,
    source: "filesystem",
    sources: usageSources.map((provider) => {
      const isOpenRouter = provider in sourceLabels || /^openrouter-[a-f0-9]{24}$/.test(provider);
      const isCursor = provider === CURSOR_SOURCE_ID;
      return {
        provider,
        status: usageStatus,
        severity,
        error: (isOpenRouter ? openRouterUsageError : isCursor ? cursorUsageError : null) ?? hosts.find((host) => Boolean(host.error))?.error ?? null,
        complete: isOpenRouter ? Boolean(openRouterCompleteBySource[provider]) && !openRouterGlobalFailure : isCursor ? !cursorUsageError : true,
        // Leaves out the dates before collection started, so a range reaching back past them still has an average.
        ...(isOpenRouter ? { completeSinceStart: Boolean(openRouterCompleteSinceStartBySource[provider]) && !openRouterGlobalFailure } : {}),
        // The range's last date alone, so a gap on an older date does not make today's usage look incomplete.
        lastDateComplete: isOpenRouter ? Boolean(openRouterLastDateCompleteBySource[provider]) : isCursor ? !cursorUsageError : true,
        snapshotCoverage: !isOpenRouter && !isCursor,
      };
    }),
    hosts,
    records,
    ...summary,
  } : { status: "disabled", daily: [], byModel: [], byProvider: [], totalCostUsd: 0, totalTokens: 0, error: null, source: null, sources: [], hosts: [], records: [] };
  const usage = {
    ...usageResult,
    sourceLabels,
    modelFamilies: await modelFamilies.families(),
    makerLogos: await makerLogos.revisions(),
    familyByModel: await modelFamilies.familyByModel(usageResult.records.map((record) => record.model)),
    analyticsRefreshing: Boolean(openRouterHotPromise),
    hosts: usageSources.length ? hosts : [],
  };
  return { range, usage: { ...usage, from: range.from, to: range.to, providers: usageSources } };
}

/** One result as `liveQuotas` serves it. */
async function liveQuota(id: string, quota: ProviderResult): Promise<ProviderResult> {
  return (await liveQuotas({ [id]: quota }, readApiCredit))[id];
}

/** `revisions` are the stores' from before `config` was loaded: which tools it lists comes from stored usage too. */
async function dashboard(url: URL, config: AppConfig, revisions: { usage: number; cursor: number }) {
  const range = localDateRange(Number(url.searchParams.get("days") || 30), usageTimezone, url.searchParams.get("range") || "relative");
  const cacheKey = `${range.from}:${range.to}:${range.timeZone}`;
  const forceRefresh = url.searchParams.get("refresh") === "1";
  const cached = dashboardCache.get(cacheKey);
  if (!forceRefresh && cached && Date.now() < cached.expiresAt) return { ...cached.value, quotas: await liveQuotas(cached.value.quotas, readApiCredit), serverNow: new Date().toISOString(), cache: { fetchedAt: cached.fetchedAt, expiresAt: new Date(cached.expiresAt).toISOString() } };
  // An import or stored usage during this build clears the cache; do not put the earlier result back.
  const wakeRevision = remoteWakeRevision;
  const { usage } = await buildUsage(url, config);
  const enabled = config.providerOrder.filter((id) => config.providers[id].enabled);
  const quotaEntries = await Promise.all(enabled.map(async (id) => [id, await getQuota(id, forceRefresh)] as const));
  const quotas = Object.fromEntries(quotaEntries);
  const revision = quotaRevision;
  const statuses = Object.fromEntries(await Promise.all(config.providerOrder.map(async (id) => [id, providerStatus({ id, config: config.providers[id], result: quotas[id] ?? { configured: await configuredStatus(id, config.providers[id].enabled) } })])));
  const value = { version: buildInfo.version, apiVersion: 1, serverNow: new Date().toISOString(), timezone: range.timeZone, providerOrder: config.providerOrder, providers: statuses, quotas, usage };
  // Do not extend a quota TTL or a cooldown by putting it into an aggregate cache.
  const expiresAt = Math.min(Date.now() + 300_000, ...enabled.map((id) => quotaCache.expiresAt(id)));
  if (revision === quotaRevision && revisions.cursor === cursorUsageStore.revision && revisions.usage === usageStore.revision && wakeRevision === remoteWakeRevision && quotaEntries.every(([id, quota]) => quotaCache.isCurrent(id, quota))) {
    dashboardCache.set(cacheKey, { expiresAt, fetchedAt: value.serverNow, value });
  }
  return { ...value, quotas: await liveQuotas(quotas, readApiCredit), serverNow: new Date().toISOString(), cache: { fetchedAt: value.serverNow, expiresAt: new Date(expiresAt).toISOString() } };
}

function json(response: import("node:http").ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
  response.end(JSON.stringify(body));
}

async function body(request: import("node:http").IncomingMessage): Promise<RequestBody> {
  // Decoded as a whole: a character may be split over two chunks.
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  const value = Buffer.concat(chunks).toString("utf8");
  if (value.length > 100_000) throw new Error("Request body is too large");
  return value ? JSON.parse(value) : {};
}

function sameOrigin(request: import("node:http").IncomingMessage): boolean {
  let allowedOrigin = true;
  if (request.headers.origin) {
    try { allowedOrigin = new URL(request.headers.origin).host === request.headers.host; } catch { allowedOrigin = false; }
  }
  return request.headers["sec-fetch-site"] !== "cross-site" && allowedOrigin;
}

class PayloadTooLargeError extends Error {}

/** Read a raw request body, stopping as soon as it passes the byte limit. */
async function rawBytes(request: import("node:http").IncomingMessage, limit: number): Promise<Buffer> {
  if (Number(request.headers["content-length"]) > limit) throw new PayloadTooLargeError();
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > limit) throw new PayloadTooLargeError();
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

async function rawBody(request: import("node:http").IncomingMessage, limit: number): Promise<string> {
  return (await rawBytes(request, limit)).toString("utf8");
}

/** Newest imported Cursor row, for the export link in Settings. An unreadable file must not break Settings. */
async function cursorLastEventTime(): Promise<string | null> {
  try { return await cursorUsageStore.latestEventTime(); }
  catch { dailyLogger.log("[import] [cursor] last imported date could not be read"); return null; }
}

async function knownHostIds(): Promise<Set<string>> {
  return new Set([localHostId, ...await usageStore.listHostIds(), ...remoteHosts.hostIds(), ...await cursorUsageStore.hostIds()]);
}

async function importCursorUsage(request: import("node:http").IncomingMessage, response: import("node:http").ServerResponse, url: URL, httpId: string): Promise<void> {
  if (!sameOrigin(request)) return json(response, 403, { error: "Forbidden" });
  const requestedHost = url.searchParams.get("hostId");
  const hostId = requestedHost || localHostId;
  if (sanitizeHostId(hostId) !== hostId || !(await knownHostIds()).has(hostId)) return json(response, 400, { error: "hostId must be a known machine" });
  let text: string;
  try { text = await rawBody(request, MAX_IMPORT_BYTES); } catch (error) {
    if (error instanceof PayloadTooLargeError) { response.setHeader("Connection", "close"); return json(response, 413, { error: "CSV must be 10 MB or smaller" }); }
    throw error;
  }
  let parsed: ReturnType<typeof parseUnifiedUsageCsv>;
  try { parsed = parseUnifiedUsageCsv(text); } catch (error) {
    if (error instanceof UnifiedUsageCsvError) return json(response, 400, { error: error.message });
    throw error;
  }
  let counts: Awaited<ReturnType<typeof cursorUsageStore.upsert>>;
  // Clear even when the import fails part way: some month files may already have changed.
  try { counts = await cursorUsageStore.upsert(parsed.events, hostId); }
  finally { dashboardCache.clear(); }
  const imported = parsed.events.map((event) => ({ ...event, hostId }));
  const unpriced = new Map<string, number>();
  let pricingError: string | null = null;
  try {
    const prices = await priceWithCcusage(imported, { binary: localCcusageBinary, timeZone: usageTimezone, timeoutMs: localHotTimeoutMs, maxBuffer: localCcusageMaxBuffer });
    for (const event of imported) {
      const price = prices.get(recordKey(localDate(event.time, usageTimezone), hostId, event.model));
      if (!price || price.missingPricing) unpriced.set(event.model, (unpriced.get(event.model) ?? 0) + 1);
    }
  } catch (error) { pricingError = ccusageErrorMessage(error, localCcusageBinary); }
  const dates = parsed.events.map((event) => localDate(event.time, usageTimezone)).sort();
  const skipped = Object.values(parsed.skipped).reduce((total, count) => total + count, 0);
  dailyLogger.log(`[import] [cursor] httpId=${httpId} host=${hostId} rows=${parsed.rows} cursor=${parsed.events.length} added=${counts.added} updated=${counts.updated} moved=${counts.moved} skipped=${skipped} invalid=${parsed.invalid}`);
  return json(response, 200, {
    hostId,
    rows: parsed.rows,
    cursorRows: parsed.events.length,
    ...counts,
    skipped,
    skippedByProduct: parsed.skipped,
    invalid: parsed.invalid,
    from: dates[0] ?? null,
    to: dates.at(-1) ?? null,
    unpricedModels: [...unpriced].map(([model, rows]) => ({ model, rows })).sort((a, b) => b.rows - a.rows || a.model.localeCompare(b.model)),
    pricingError,
  });
}

/** The remote hosts a command goes to: `hostId`, or every remote host that checked in lately. */
function remoteTargets(hostId?: string): string[] {
  if (hostId) return hostId === localHostId ? [] : [hostId];
  // With the remote endpoints off no agent can fetch a command, so saved queues take no part.
  if (!remoteApiToken) return [];
  // A broadcast skips hosts gone longer than a cold command would wait for them: a retired host gathers no queue.
  const now = Date.now();
  const recent = (target: string) => {
    const lastSeen = Date.parse(remoteHosts.get(target)?.lastSeen ?? "");
    return Number.isFinite(lastSeen) && now - lastSeen < COMMAND_TTL_MS.cold;
  };
  return remoteHosts.hostIds().filter((target) => target !== localHostId && recent(target));
}

/**
 * What became of a command on one host: as RemoteHostStore.enqueue reports it, or "failed" when that threw. A failed
 * one has a `runId` if it was saved as covered by that run, but may be lost (CoveringRunUnreadError).
 */
type DispatchResult = { target: string } & (EnqueueResult | { result: "failed"; runId?: string });

/**
 * Queue a command for these remote hosts. Resolves once each queue is on disk, so a trigger sent after the caller's 202
 * finds the command. Hosts that advertised a trigger URL are then woken.
 */
async function dispatchRemoteCommand(command: RemoteCommand, httpId: string | undefined, targets: string[]): Promise<DispatchResult[]> {
  const { requestId, category, from, to, mode } = command;
  if (!remoteApiToken) return targets.map((target) => ({ target, result: "unknown" }));
  return Promise.all(targets.map(async (target): Promise<DispatchResult> => {
    if (category === "cold") logColdLocal(requestId, `remote dispatch${httpId ? ` httpId=${httpId}` : ""} target=${target} range=${from}..${to} mode=${mode}`);
    const outcome = await remoteHosts.enqueue(target, command)
      .catch((error: unknown) => ({ result: "failed" as const, ...(error instanceof CoveringRunUnreadError ? { runId: error.runId } : {}) }));
    const { result } = outcome;
    const reason = result === "duplicate" ? " duplicate=true" : result === "coalesced" ? " coalesced=true" : result === "full" ? " reason=queue-full" : result === "unknown" ? " reason=unknown-host" : result === "stopped" ? " reason=run-stopped" : result === "stopping" ? " reason=run-stopping" : result === "failed" ? ("runId" in outcome ? ` reason=run-check-failure runId=${outcome.runId}` : " reason=write-failure") : "";
    dailyLogger.log(`[${category}] [remote] [${requestId}] command ${result === "queued" || result === "coalesced" || result === "duplicate" ? "queued" : "failed"}${reason}${httpId ? ` httpId=${httpId}` : ""} target=${target} range=${from}..${to} mode=${mode}`);
    // Undelivered work merged with this request is woken again too: the wake for it may have been missed.
    if (result === "queued" || result === "coalesced") void wakeRemoteHost(target, requestId, category);
    return { target, ...outcome };
  }));
}

/**
 * Why a command did not reach every host it was meant for, or null when it did. A write failure is the
 * dashboard's fault (500); a full queue means the host is behind (429). A run that a revert stopped on a host takes
 * nothing more there (409), which comes first: a retry under the same request ID can never succeed. One whose revert is not
 * finished takes nothing either, and a retry only succeeds if that revert is abandoned first. Whichever it is, the
 * caller does not get a 202.
 */
function dispatchFailure(results: DispatchResult[]): { status: 409 | 500 | 429; body: { error: string; failedHosts: string[]; fullHosts: string[]; stoppedHosts: string[]; stoppingHosts: string[] } } | null {
  const failed = results.filter(({ result }) => result === "failed");
  const failedHosts = failed.map(({ target }) => target);
  // Saved, but maybe lost (see DispatchResult).
  const uncheckedHosts = failed.filter((outcome) => "runId" in outcome).map(({ target }) => target);
  const unqueuedHosts = failedHosts.filter((target) => !uncheckedHosts.includes(target));
  const fullHosts = results.filter(({ result }) => result === "full").map(({ target }) => target);
  const stoppedHosts = results.filter(({ result }) => result === "stopped").map(({ target }) => target);
  const stoppingHosts = results.filter(({ result }) => result === "stopping").map(({ target }) => target);
  if (!failedHosts.length && !fullHosts.length && !stoppedHosts.length && !stoppingHosts.length) return null;
  const reasons = [
    ...(stoppedHosts.length ? [`belongs to a run reverted on ${stoppedHosts.join(", ")}`] : []),
    ...(stoppingHosts.length ? [`belongs to a run with an unfinished revert on ${stoppingHosts.join(", ")}`] : []),
    ...(unqueuedHosts.length ? [`could not be queued for ${unqueuedHosts.join(", ")}`] : []),
    ...(uncheckedHosts.length ? [`joined a run that could not be checked for a revert on ${uncheckedHosts.join(", ")}`] : []),
    ...(fullHosts.length ? [`found a full queue on ${fullHosts.join(", ")}`] : []),
  ];
  return { status: stoppedHosts.length || stoppingHosts.length ? 409 : failedHosts.length ? 500 : 429, body: { error: `Command ${reasons.join(" and ")}`, failedHosts, fullHosts, stoppedHosts, stoppingHosts } };
}

/** Those of these hosts on which a revert stopped the run `requestId` or is about to, or where that could not be read ("failed"). */
async function stoppedTargets(requestId: string, targets: string[]): Promise<DispatchResult[]> {
  const results = await Promise.all(targets.map(async (target): Promise<DispatchResult[]> => {
    try {
      const state = await usageStore.runState(requestId, target);
      return state === "live" ? [] : [{ target, result: state }];
    } catch {
      return [{ target, result: "failed" }];
    }
  }));
  return results.flat();
}

const runLocks = new Map<string, Promise<unknown>>();

/** Runs one at a time per run ID: a backfill's check and queueing, and a revert's check of the local queue and the revert. */
async function withRunLock<T>(runId: string, run: () => Promise<T>): Promise<T> {
  if (runLocks.has(runId)) dailyLogger.log(`[cold] [${runId}] waits for an earlier request for this run`);
  const current = (runLocks.get(runId) ?? Promise.resolve()).catch(() => undefined).then(run);
  runLocks.set(runId, current);
  try {
    return await current;
  } finally {
    if (runLocks.get(runId) === current) runLocks.delete(runId);
  }
}

/** GET /api/v1/usage/cold/snapshots: the runs that can be reverted, and the reverts not finished yet. */
async function listColdSnapshots(request: import("node:http").IncomingMessage, response: import("node:http").ServerResponse): Promise<void> {
  if (!sameOrigin(request)) return json(response, 403, { error: "Forbidden" });
  const { runs, reverts, unreadable } = await usageStore.listSnapshots();
  return json(response, 200, {
    runs: runs.map(({ runId, ...run }) => ({ requestId: runId, ...run })),
    reverts: reverts.map(({ runId, hostIds, skipConflicts, force, attempts, abandoning, stuck }) => ({ requestId: runId, hostIds, skipConflicts, force: force === true, attempts, abandoning: abandoning === true, stuck: stuck === true })),
    unreadable,
  });
}

/** POST /api/v1/usage/cold/revert: revert a cold run on one host or every host, or give up on a revert of it. */
async function revertColdRun(request: import("node:http").IncomingMessage, response: import("node:http").ServerResponse, httpId: string): Promise<void> {
  if (!sameOrigin(request)) return json(response, 403, { error: "Forbidden" });
  let bytes: Buffer;
  try { bytes = await rawBytes(request, 100_000); } catch (error) {
    if (error instanceof PayloadTooLargeError) { response.setHeader("Connection", "close"); return json(response, 413, { error: "The body must be 100 kB or smaller" }); }
    throw error;
  }
  let input: RequestBody;
  // Invalid UTF-8 is refused: replaced characters could make it the ID of another run.
  try { input = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); } catch { return json(response, 400, { error: "The body must be valid JSON in UTF-8" }); }
  if (!input || typeof input !== "object" || Array.isArray(input)) return json(response, 400, { error: "The body must be a JSON object" });
  const { requestId, hostId } = input;
  // Any ID a run can be stored under, so that every run in the list can be reverted: an agent may use one that a request to
  // the dashboard may not.
  if (typeof requestId !== "string" || !(isStorableRunId(requestId) || (isUndoRunId(requestId) && requestId.length <= 128))) return json(response, 400, { error: "requestId must be a non-blank string of at most 128 characters" });
  if (hostId !== undefined && (typeof hostId !== "string" || sanitizeHostId(hostId) !== hostId)) return json(response, 400, { error: "hostId is invalid" });
  for (const name of ["skipConflicts", "force", "abandon"] as const) {
    if (input[name] !== undefined && typeof input[name] !== "boolean") return json(response, 400, { error: `${name} must be true or false` });
  }
  const log = (message: string) => dailyLogger.log(`[cold] [revert] [${requestId}] ${message} httpId=${httpId}`);
  const failed = (error: unknown, what: string) => {
    log(`${what} failed error=${error instanceof Error ? error.message : String(error)}`);
    return json(response, 500, { error: `The ${what} did not finish. If it is listed under reverts in /api/v1/usage/cold/snapshots, it is tried again in the background`, requestId });
  };
  if (input.abandon === true) {
    if (hostId !== undefined || input.skipConflicts === true || input.force === true) return json(response, 400, { error: "abandon covers the whole run: send it without hostId, skipConflicts and force" });
    try {
      const result = await usageStore.abandonRevert(requestId);
      log(`abandoned dates=${result.abandoned.length} unreadable=${result.unreadable.length}`);
      return json(response, 200, { requestId, ...result });
    } catch (error) {
      return failed(error, "abandon");
    }
  }
  return withRunLock(requestId, async () => {
    // Under the lock: a backfill that was ahead may have been for a host not known before.
    const captured = await usageStore.snapshotHostIds(requestId);
    // Nothing is ever written under an undo run's ID, so it is only on the hosts it saved dates of. Any other run may still
    // be collecting, or have its command out, on a host it has written nothing on yet: it is stopped on every one.
    const known = new Set(isUndoRunId(requestId) ? captured : [...captured, ...await knownHostIds()]);
    if (hostId !== undefined ? !known.has(hostId) : known.size === 0) {
      const error = !isUndoRunId(requestId) ? `Host ${hostId} is not known to this dashboard` : captured.length ? `The undo run has nothing to undo on ${hostId}` : "There is no such undo run, or it has nothing to undo";
      return json(response, 404, { error, requestId });
    }
    const hostIds = hostId !== undefined ? [hostId] : [...known].sort();
    // Its remaining dates would all be dropped, and requests for the same range that join it would be lost with them.
    if (hostIds.includes(localHostId) && [...localColdJobIds.values()].includes(requestId)) {
      log("refused reason=local-job-active");
      return json(response, 409, { error: `The run is still queued or running on ${localHostId}; revert it once it is done`, requestId, activeHosts: [localHostId] });
    }
    try {
      const { refused, ...result } = await usageStore.revert(requestId, { hostIds, skipConflicts: input.skipConflicts === true, force: input.force === true });
      log(`${refused ? "refused reason=conflicts" : "done"} hosts=${hostIds.join(",")} restored=${result.restored.length} conflicts=${result.conflicts.length} skipped=${result.skipped.length} busy=${result.busy.length} missing=${result.missing.length}${result.undoRunIds.length ? ` undoRuns=${result.undoRunIds.join(",")}` : ""}`);
      return json(response, refused ? 409 : 200, { ...(refused ? { error: "Some dates were written again since the run. Nothing was restored; the run is stopped" } : {}), requestId, stoppedHosts: hostIds, ...result });
    } catch (error) {
      if (error instanceof RevertAbandoningError) {
        // The abandon may have come in after this revert stopped the run.
        const stopped = await Promise.all(hostIds.map((host) => usageStore.isRunStopped(requestId, host).catch(() => false)));
        const stoppedHosts = hostIds.filter((_, index) => stopped[index]);
        log(`refused reason=abandoning stopped=${stoppedHosts.join(",") || "none"}`);
        return json(response, 409, { error: "A revert of this run is being abandoned; try again once that is done", requestId, stoppedHosts });
      }
      return failed(error, "revert");
    }
  });
}

/** Ask an always-on agent to fetch its commands now. Best effort: the command waits in the queue either way. */
async function wakeRemoteHost(hostId: string, requestId: string, category: string): Promise<void> {
  const triggerUrl = remoteHosts.get(hostId)?.triggerUrl;
  if (!triggerUrl || !remoteApiToken) return;
  let target = "unknown";
  try { target = new URL(triggerUrl).host; } catch { /* Validated when stored. */ }
  const sentAt = Date.now();
  // Only a hot refresh's wake decides whether the host is reachable: that is what the browser waits on. A cold wake
  // that fails while the host is running a hot command it already fetched must not end that wait.
  const hot = category === "hot";
  const wake = ++remoteWakeCount;
  if (hot) remoteLatestWake.set(hostId, wake);
  const latest = () => hot && remoteLatestWake.get(hostId) === wake;
  try {
    const response = await fetch(triggerUrl, {
      method: "POST",
      headers: { Authorization: `Bearer ${remoteApiToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ hostId }),
      redirect: "manual",
      signal: AbortSignal.timeout(REMOTE_TRIGGER_TIMEOUT_MS),
    });
    await response.body?.cancel().catch(() => undefined);
    // An answer from the agent means it is up, even one that refused the wake: it still fetches commands on its own
    // schedule. The agent never answers 5xx, so one is a proxy or tunnel (502-504, Cloudflare's 52x and 530) answering
    // for an agent it could not reach.
    if (!latest()) { /* A newer wake decides. */ } else if (response.status >= 500) setRemoteWakeFailure(hostId, sentAt);
    else clearRemoteWakeFailure(hostId);
    dailyLogger.log(`[${category}] [remote] [${requestId}] trigger ${response.ok ? "sent" : "failed"} target=${hostId} url=${target} status=${response.status}`);
  } catch (error) {
    if (latest()) setRemoteWakeFailure(hostId, sentAt);
    dailyLogger.log(`[${category}] [remote] [${requestId}] trigger failed target=${hostId} url=${target} error=${error instanceof Error && error.name === "TimeoutError" ? "timeout" : "network"}`);
  }
}

function remoteTokenMatches(request: import("node:http").IncomingMessage): boolean {
  const match = /^Bearer\s+(.+)$/i.exec(request.headers.authorization?.trim() ?? "");
  if (!match || !remoteApiToken) return false;
  // Compare digests, so the time taken does not depend on where the tokens differ or on their lengths.
  return timingSafeEqual(createHash("sha256").update(match[1]).digest(), createHash("sha256").update(remoteApiToken).digest());
}

/**
 * Ask a new host for its full history, once its first hot run is stored. Agents only collect recent dates on their own,
 * so without this every older date would stay missing. The range ends just before yesterday, so it is asked for only
 * once yesterday and today are stored: an agent that stopped before then would leave a gap in between.
 * Never throws: a request that could not be made is made again after the host's next hot run.
 */
async function requestFirstBackfill(hostId: string, publisherId: string, httpId: string): Promise<void> {
  const requestId = randomUUID();
  const now = new Date();
  const from = rollingDateRange(usageTimezone, now, DEFAULT_ROLLING_DAYS).from;
  const recent = rollingDateRange(usageTimezone, now, 2);
  const to = previousDate(recent.from);
  try {
    if (!remoteHosts.get(hostId)?.historyPending || (await usageStore.readStoredDates(hostId, recent.from, recent.to)).size < 2) return;
    if (!await remoteHosts.queueFirstBackfill(hostId, { requestId, category: "cold", from, to, mode: "offline" }, publisherId)) return;
    logColdLocal(requestId, `first backfill queued httpId=${httpId} target=${hostId} range=${from}..${to} mode=offline`);
  } catch {
    logColdLocal(requestId, `first backfill not queued httpId=${httpId} target=${hostId} error=storage-failure`, true);
  }
}

/** The endpoints remote agents call. They exist only when REMOTE_API_TOKEN is set, and every call needs the token. */
async function handleRemoteApi(request: import("node:http").IncomingMessage, response: import("node:http").ServerResponse, url: URL, httpId: string): Promise<void> {
  if (!remoteApiToken) return json(response, 404, { error: "Not found" });
  if (!remoteTokenMatches(request)) {
    request.resume();
    dailyLogger.log(`remote request rejected httpId=${httpId} reason=token`);
    response.setHeader("WWW-Authenticate", "Bearer");
    return json(response, 401, { error: "Unauthorized" });
  }
  if (url.pathname === REMOTE_COMMANDS_PATH) {
    if (request.method !== "GET") return json(response, 405, { error: "Method not allowed" });
    const hostId = url.searchParams.get("hostId");
    if (!isValidHostId(hostId)) return json(response, 400, { error: "hostId is invalid" });
    if (hostId === localHostId) return json(response, 409, { error: "hostId is the dashboard's own host" });
    const publisherId = url.searchParams.get("publisherId");
    if (publisherId !== null && !isValidRequestId(publisherId)) return json(response, 400, { error: "publisherId is invalid" });
    const previous = remoteHosts.get(hostId);
    if (!await remoteHosts.touch(hostId)) return json(response, 429, { error: "Too many remote hosts" });
    // A poll changes what the dashboard shows only when it brings a host back from stale, unknown or unreachable.
    const lastSeen = Date.parse(previous?.lastSeen ?? "");
    if (clearRemoteWakeFailure(hostId) || !previous || !Number.isFinite(lastSeen) || Date.now() - lastSeen > remoteStaleAfterSeconds * 1000) dashboardCache.clear();
    // A poll from an agent process the host has since moved on from gets nothing, as on ingest.
    const commands = await remoteHosts.lease(hostId, publisherId ?? undefined);
    dailyLogger.log(`remote commands fetched httpId=${httpId} host=${hostId} count=${commands.length}`);
    if (!commands.length) { response.writeHead(204, { "Cache-Control": "no-store" }); return void response.end(); }
    return json(response, 200, { ok: true, commands });
  }
  if (request.method !== "POST") return json(response, 405, { error: "Method not allowed" });
  let value: unknown;
  try {
    value = JSON.parse(await rawBody(request, remoteMaxBodyBytes));
  } catch (error) {
    if (error instanceof PayloadTooLargeError) { response.setHeader("Connection", "close"); return json(response, 413, { error: `Request body must be ${remoteMaxBodyBytes} bytes or smaller` }); }
    return json(response, 400, { error: "Request body must be JSON" });
  }
  const parsed = parseIngestRequest(value);
  if (!parsed.ok) {
    dailyLogger.log(`remote ingest rejected httpId=${httpId} reason=validation`);
    return json(response, 400, { error: parsed.reason });
  }
  const ingest = parsed.request;
  const hostId = ingest.hostId;
  if (hostId === localHostId) return json(response, 409, { error: "hostId is the dashboard's own host" });
  if (!remoteHosts.has(hostId) && remoteHosts.full) return json(response, 429, { error: "Too many remote hosts" });
  const timezoneError = ingest.timezone === usageTimezone ? null : `Timezone ${ingest.timezone} does not match ${usageTimezone}`;
  // The limit is checked again inside the store: another new host may have taken the last place meanwhile.
  const contact = await remoteHosts.recordContact(ingest, timezoneError);
  if (contact === "full") return json(response, 429, { error: "Too many remote hosts" });
  // The host is reachable again; a dashboard built across this change must not be cached either.
  clearRemoteWakeFailure(hostId);
  dashboardCache.clear();
  dailyLogger.log(`remote ingest received httpId=${httpId} host=${hostId}${contact === "superseded" ? " contact=superseded" : ""}${ingest.status ? ` status=${ingest.status}` : ""}${ingest.run ? ` category=${ingest.run.category} runId=${ingest.run.runId} days=${ingest.run.days.length}` : ""}${ingest.completed?.length ? ` completed=${ingest.completed.length}` : ""}`);
  if (ingest.run && timezoneError) {
    dailyLogger.log(`remote ingest rejected httpId=${httpId} host=${hostId} reason=timezone`);
    return json(response, 422, { error: timezoneError });
  }
  if (ingest.run) {
    // One request holds a whole hot run, or one chunk of a cold run. Dates are stored in order, through the same
    // per-host queue as every other request from this host, and the agent hears about a failure. HTTP requests can
    // arrive out of order, so a date whose stored usage is newer than this run (of either category) is left alone.
    // Snapshots stamped ahead of the dashboard's clock are left out of that comparison, so they neither block this
    // run nor hide a corrected snapshot written after them. Callers hold the host's lock.
    // Resolves true when the host's recorded hot run is now exactly this upload: it covered every date of its range,
    // none was skipped for newer usage, and the recorded run has its runId, generatedAt and range. That holds for a new run and
    // for a retry of one already recorded. A partial upload, an older range, or one reusing a recorded run's id is not it.
    const storeRun = async (): Promise<boolean> => {
      const generatedAt = Date.parse(ingest.run!.generatedAt);
      const range = ingest.run!.range;
      let whole = Boolean(range) && dateList(range!.from, range!.to).every((date) => ingest.run!.days.some((day) => day.date === date));
      // A date a revert is restoring fails at once (DateBusyError) and the upload's other dates still land, so a stuck
      // revert holds back only its own dates. The upload then fails (500). The agent retries a cold chunk, writing its
      // stored dates again; it drops a failed hot upload, and the next scheduled run takes its place.
      // A cold chunk goes on past any failed date. A hot upload goes on only past a busy date, which fails before this
      // attempt writes anything; any other failure stops it, since it may come after the date's files landed. The dates
      // after a busy one are stored with recordHotRun: false, so none records the run as stored (which would clear the
      // host's error although the upload failed). Writing nothing now is not enough on its own: the busy date can
      // already hold this run's files from an earlier attempt.
      const continuesPast = (error: unknown) => ingest.run!.category !== "hot" || error instanceof DateBusyError;
      // The agent names its scheduled cold runs scheduled-<date> (RemoteHttpPublisher.scheduleColdHistory) and sends
      // only that date. Before callers were refused the prefix, a manual request could be named scheduled-<anything>,
      // and one queued then may still be running. So an upload counts as scheduled only when every date in it, and its
      // range if it gives one, is the one the ID names; when the run has no snapshot here for another date (the agent
      // sends a long run newest first, so the named date can come last, alone); and only while no command here carries
      // the ID: a scheduled run never comes from a command.
      const namedDate = /^scheduled-(\d{4}-\d{2}-\d{2})$/.exec(ingest.run!.runId)?.[1];
      // Only a cold run is ever scheduled, so a hot upload skips the snapshot lookup.
      const oneDate = ingest.run!.category === "cold" && namedDate !== undefined && ingest.run!.days.every((day) => day.date === namedDate)
        && (!range || (range.from === namedDate && range.to === namedDate));
      const scheduledDate = oneDate && !(await usageStore.hasSnapshotOtherThan(ingest.run!.runId, hostId, namedDate)) ? namedDate : undefined;
      const commanded = remoteHosts.get(hostId)?.commands.some((command) => command.requestId === ingest.run!.runId) ?? false;
      let failure: { error: unknown } | null = null;
      for (const snapshot of usageSnapshots(ingest)) {
        // The store checks under the date's lock, so nothing can land between the check and the write. A read error
        // fails the date the same way a write error does: it is logged and shown as the host's error, and nothing is
        // written over usage that could not be checked.
        let outcome: RemoteStoreOutcome;
        try {
          // After a failure, no later date records the run: the failed date may hold this run from an earlier attempt.
          outcome = await remoteUsagePersistence.store(snapshot, { skipIfStoredAfter: generatedAt, scheduled: snapshot.date === scheduledDate && !commanded, ...(failure ? { recordHotRun: false } : {}) });
        } catch (error) {
          if (!continuesPast(error)) throw error;
          failure ??= { error };
          continue;
        }
        if (outcome !== "stored") {
          whole = false;
          dailyLogger.log(`remote ingest skipped httpId=${httpId} host=${hostId} date=${snapshot.date} runId=${ingest.run!.runId} reason=${outcome}`);
        }
      }
      if (failure) throw failure.error;
      // Only a hot run's result is used, by storeHotRun; a cold chunk skips the read.
      if (ingest.run!.category !== "hot" || !whole) return false;
      const recorded = await usageStore.readHotRun(hostId);
      return recorded?.runId === ingest.run!.runId && Date.parse(recorded.generatedAt) === generatedAt
        && recorded.range.from === range!.from && recorded.range.to === range!.to;
    };
    try {
      if (ingest.run.category === "hot") {
        // A hot upload that timed out on the agent, or was sent just before it restarted, may land after a newer run.
        const outcome = await remoteHosts.storeHotRun(hostId, { publisherId: ingest.publisherId, sequence: ingest.sequence, generatedAt: ingest.run.generatedAt, warning: ingest.warning }, storeRun);
        if (outcome === "superseded") dailyLogger.log(`remote ingest skipped httpId=${httpId} host=${hostId} runId=${ingest.run.runId} reason=superseded sequence=${ingest.sequence}`);
        else await requestFirstBackfill(hostId, ingest.publisherId, httpId);
      } else {
        await remoteHosts.withHost(hostId, storeRun);
      }
    } catch {
      dashboardCache.clear();
      return json(response, 500, { error: "Usage could not be stored" });
    }
    dashboardCache.clear();
  }
  // A replaced agent process gets no commands: leasing them to it would hide them from the live one.
  // The agent is checked again when leasing: its replacement may have checked in while this request was being stored.
  const commands = ingest.status === "offline" || contact === "superseded" ? [] : await remoteHosts.lease(hostId, ingest.publisherId);
  if (commands.length) dailyLogger.log(`remote commands delivered httpId=${httpId} host=${hostId} count=${commands.length}`);
  return json(response, 200, { ok: true, commands });
}

async function handleApi(request: import("node:http").IncomingMessage, response: import("node:http").ServerResponse, url: URL, httpId: string): Promise<void> {
  if (url.pathname === REMOTE_INGEST_PATH || url.pathname === REMOTE_COMMANDS_PATH) return handleRemoteApi(request, response, url, httpId);
  if (request.method === "POST" && url.pathname === "/api/v1/icons/refresh") {
    if (!sameOrigin(request)) return json(response, 403, { error: "Forbidden" });
    await syncIconAssignments();
    // Snapshot before starting the refresh: background changes appear on a later opening.
    const icons = await iconCache.manifest();
    void iconCache.refresh();
    return json(response, 202, { icons });
  }
  if (request.method === "GET" && url.pathname === "/api/v1/usage/cold/snapshots") return listColdSnapshots(request, response);
  if (request.method === "POST" && url.pathname === "/api/v1/usage/cold/revert") return revertColdRun(request, response, httpId);
  if (request.method === "GET" && url.pathname === "/api/v1/quotas/history") {
    const today = new Date().toISOString().slice(0, 10);
    const to = url.searchParams.get("to") ?? today;
    if (!isCalendarDate(to)) return json(response, 400, { error: "from and to must be an ordered YYYY-MM-DD range" });
    const from = url.searchParams.get("from") ?? new Date(Date.parse(to) - 29 * DAY_MS).toISOString().slice(0, 10);
    if (!isCalendarDate(from) || from > to) return json(response, 400, { error: "from and to must be an ordered YYYY-MM-DD range" });
    if ((Date.parse(to) - Date.parse(from)) / DAY_MS >= 370) return json(response, 400, { error: "history range must not exceed 370 days" });
    const provider = url.searchParams.get("provider") ?? undefined;
    if (provider !== undefined && !PROVIDER_IDS.includes(provider as ProviderId)) return json(response, 404, { error: "Unknown provider" });
    try {
      const readings = await quotaHistory.read(from, to, provider as ProviderId | undefined);
      return json(response, 200, { version: buildInfo.version, apiVersion: 1, from, to, readings, serverNow: new Date().toISOString() });
    } catch (error) {
      // The error's own message names the file's path.
      dailyLogger.log(`Quota history could not be read: ${(error as NodeJS.ErrnoException)?.code ?? "unknown error"}`);
      return json(response, 500, { error: "Quota history could not be read" });
    }
  }
  const revisions = { usage: usageStore.revision, cursor: cursorUsageStore.revision };
  const config = await loadConfig();
  if (url.pathname === "/api/v1/appearance/icons") {
    if (request.method === "GET") {
      const current = await syncIconAssignments();
      const labels = await configuredOpenRouterLabels();
      return json(response, 200, { icons: current.config.labelIcons, labels: labels.labels, labelsConfirmed: labels.error === null, revisions: current.revisions });
    }
    if (request.method === "PUT") {
      const input = await body(request);
      if (!input.icons || typeof input.icons !== "object" || Array.isArray(input.icons)) return json(response, 400, { error: "icons must be an object" });
      const labels = await configuredOpenRouterLabels();
      const entries = Object.entries(input.icons);
      if (entries.some(([id, slug]) => !/^openrouter-[a-f0-9]{24}$/.test(id) || slug !== null && !isIconSlug(slug))) return json(response, 400, { error: "Invalid label or icon slug" });
      await saveAppearanceChange((current) => {
        for (const [id, slug] of entries) {
          if (labels.error === null && !Object.hasOwn(labels.labels, id)) continue;
          if (slug === null) delete current.labelIcons[id];
          else current.labelIcons[id] = slug as string;
        }
        config.labelIcons = current.labelIcons;
      });
      await syncIconAssignments();
      return json(response, 200, { icons: config.labelIcons });
    }
  }
  if (request.method === "POST" && url.pathname === "/api/v1/appearance/icons/preview") {
    if (!sameOrigin(request)) return json(response, 403, { error: "Forbidden" });
    const input = await body(request);
    if (!isIconSlug(input.slug)) return json(response, 400, { error: "Use a selfh.st slug with lowercase letters, numbers and hyphens" });
    const icon = await iconCache.preview(input.slug);
    return json(response, 200, { revision: icon.revision || null, error: icon.svg ? null : "Icon unavailable. Edit the slug to retry." });
  }
  if (request.method === "GET" && url.pathname === "/api/v1/providers") {
    const statuses = Object.fromEntries(await Promise.all(config.providerOrder.map(async (id) => [id, providerStatus({ id, config: config.providers[id], result: { configured: await configuredStatus(id, config.providers[id].enabled) } })])));
    return json(response, 200, { version: buildInfo.version, apiVersion: 1, providerOrder: config.providerOrder, providers: statuses, usageSources: config.usageSources, usageSourceLabels: (await openRouterUsageLabels()).labels, cursorLastEventTime: await cursorLastEventTime(), remoteTriggerPort: remoteLocalTriggerPort });
  }
  // Only the clock, for a page that slept: it must answer at once, unlike usage, which can wait on slow pricing.
  if (request.method === "GET" && url.pathname === "/api/v1/time") return json(response, 200, { version: buildInfo.version, apiVersion: 1, serverNow: new Date().toISOString() });
  if (request.method === "GET" && url.pathname === "/api/v1/usage") {
    const { range, usage } = await buildUsage(url, config);
    return json(response, 200, { version: buildInfo.version, apiVersion: 1, serverNow: new Date().toISOString(), timezone: usageTimezone, from: range.from, to: range.to, usage });
  }
  if (request.method === "GET" && url.pathname === "/api/v1/dashboard") return json(response, 200, await dashboard(url, config, revisions));
  if (request.method === "POST" && url.pathname === "/api/v1/usage/refresh") {
    const range = localDateRange(2, usageTimezone);
    const requestId = randomUUID();
    logHotLocal(requestId, `API receipt httpId=${httpId} requestId=${requestId} range=${range.from}..${range.to}`);
    queueLocalHot(false, { httpId, requestId });
    // A 202 means every remote host has the refresh in its queue on disk. The local refresh runs either way.
    const failure = dispatchFailure(await dispatchRemoteCommand({ requestId, category: "hot", from: range.from, to: range.to, mode: "online" }, httpId, remoteTargets()));
    if (failure) return json(response, failure.status, failure.body);
    return json(response, 202, { accepted: true, category: "hot", from: range.from, to: range.to });
  }
  if (request.method === "POST" && url.pathname === "/api/v1/usage/cold") {
    const maxColdRangeDays = 370;
    const input = await body(request);
    const defaultRange = rollingDateRange(usageTimezone);
    const from = input.from === undefined ? defaultRange.from : input.from;
    const to = input.to === undefined ? defaultRange.to : input.to;
    if (!isCalendarDate(from) || !isCalendarDate(to) || from > to) return json(response, 400, { error: "from and to must be an ordered YYYY-MM-DD range" });
    const rangeDays = Math.floor((Date.parse(`${to}T12:00:00.000Z`) - Date.parse(`${from}T12:00:00.000Z`)) / 86_400_000) + 1;
    if (rangeDays > maxColdRangeDays) return json(response, 400, { error: `cold range must not exceed ${maxColdRangeDays} days` });
    const mode = input.mode === undefined ? "offline" : input.mode;
    if (mode !== "online" && mode !== "offline") return json(response, 400, { error: "mode must be online or offline" });
    if (input.hostId !== undefined && (typeof input.hostId !== "string" || sanitizeHostId(input.hostId) !== input.hostId)) return json(response, 400, { error: "hostId is invalid" });
    if (input.requestId !== undefined && (!isValidRequestId(input.requestId) || !input.requestId.trim())) return json(response, 400, { error: "requestId must be a non-blank string of at most 128 characters without control characters" });
    // Remote agents name their scheduled runs scheduled-<date>, and the store treats such a run as scheduled.
    if (typeof input.requestId === "string" && input.requestId.startsWith("scheduled-")) return json(response, 400, { error: "requestId must not start with scheduled-" });
    if (isUndoRunId(input.requestId)) return json(response, 400, { error: "requestId must not start with undo:" });
    const requestId = typeof input.requestId === "string" ? input.requestId : randomUUID();
    const hostId = input.hostId as string | undefined;
    const target = hostId || "all";
    const local = !hostId || hostId === localHostId;
    // Read once: a host that comes back while the request is checked was not checked, so it is not part of it.
    const remote = remoteTargets(hostId);
    logColdLocal(requestId, `API receipt httpId=${httpId} target=${target} range=${from}..${to} mode=${mode}`);
    // A revert of this run waits until it is queued, and then finds the local job; or it goes first, and the check sees it.
    return withRunLock(requestId, async () => {
      // Checked before anything is queued, so a refused request leaves no host with part of it. A revert may still stop
      // the run after this; enqueue checks again. Only the caller's own ID can be of an earlier run. A host that never
      // checked in gets a 404 below, whatever marker is there.
      if (input.requestId !== undefined) {
        const known = remoteApiToken ? remote.filter((host) => remoteHosts.get(host)) : [];
        const failure = dispatchFailure(await stoppedTargets(requestId, [...(local ? [localHostId] : []), ...known]));
        if (failure) {
          logColdLocal(requestId, `API rejected httpId=${httpId} target=${target} error=${failure.body.error}`);
          return json(response, failure.status, { ...failure.body, requestId, runIds: {} });
        }
      }
      // The run each host writes this request's usage as: what a revert of it must name.
      const runIds = new Map<string, string>();
      let localAccepted: boolean | undefined;
      if (local) {
        const queued = await remoteHosts.withAdmission(localHostId, async () => queueLocalCold(from, to, mode === "offline", requestId));
        const queueResult = queued.result;
        if ("runId" in queued) runIds.set(localHostId, queued.runId);
        if (queueResult === "shutdown") return json(response, 503, { error: "Server is shutting down" });
        if (queueResult === "full") {
          logColdLocal(requestId, `local enqueue rejected reason=full range=${from}..${to} mode=${mode}`);
          if (hostId === localHostId) return json(response, 429, { error: "Local cold backfill queue is full" });
          localAccepted = false;
        }
        if (!hostId && (queueResult === "accepted" || queueResult === "duplicate")) localAccepted = true;
      }
      const localResult = localAccepted === undefined ? {} : { localAccepted };
      if (remote.length) {
        const results = await dispatchRemoteCommand({ requestId, category: "cold", from, to, mode }, httpId, remote);
        // A backfill is accepted only once it is in the queue of the host asked for, or of every host for an all-host request.
        const result = results[0]?.result;
        if (hostId && result === "unknown") return json(response, 404, { error: `Host ${hostId} has not checked in with this dashboard` });
        for (const outcome of results) if ("runId" in outcome && outcome.runId !== undefined) runIds.set(outcome.target, outcome.runId);
        const failure = dispatchFailure(results);
        if (failure) return json(response, failure.status, { ...failure.body, requestId, ...localResult, runIds: Object.fromEntries(runIds) });
      }
      return json(response, 202, { accepted: true, requestId, ...localResult, category: "cold", from, to, mode, hostId: target, runIds: Object.fromEntries(runIds) });
    });
  }
  if (request.method === "POST" && url.pathname === "/api/v1/usage/import") return importCursorUsage(request, response, url, httpId);
  if (request.method === "GET" && url.pathname === "/api/v1/quotas") {
    const enabled = config.providerOrder.filter((id) => config.providers[id].enabled);
    const entries = await Promise.all(enabled.map(async (id) => [id, await getQuota(id, url.searchParams.get("refresh") === "1")]));
    return json(response, 200, { version: buildInfo.version, apiVersion: 1, quotas: await liveQuotas(Object.fromEntries(entries), readApiCredit), serverNow: new Date().toISOString() });
  }
  if (request.method === "GET" && url.pathname === "/api/v1/widget-summary") {
    const enabled = config.providerOrder.filter((id) => config.providers[id].enabled);
    const entries = await Promise.all(enabled.map(async (id) => [id, await getQuota(id)]));
    return json(response, 200, { version: buildInfo.version, apiVersion: 1, providers: await liveQuotas(Object.fromEntries(entries), readApiCredit), serverNow: new Date().toISOString() });
  }
  const quotaRefreshMatch = url.pathname.match(/^\/api\/v1\/quotas\/([^/]+)\/refresh$/);
  if (request.method === "POST" && quotaRefreshMatch) {
    const id = quotaRefreshMatch[1] as ProviderId;
    if (!PROVIDER_IDS.includes(id)) return json(response, 404, { error: "Unknown provider" });
    if (!config.providers[id].enabled) return json(response, 409, { error: "Provider is disabled" });
    // Force only this provider. Cooldowns still apply, and the quota cache clears the dashboard cache on change.
    const quota = await liveQuota(id, await getQuota(id, true));
    return json(response, 200, { version: buildInfo.version, apiVersion: 1, serverNow: new Date().toISOString(), provider: providerStatus({ id, config: config.providers[id], result: quota }), quota });
  }
  const providerMatch = url.pathname.match(/^\/api\/v1\/providers\/([^/]+)\/(enabled|test)$/);
  if (providerMatch && PROVIDER_IDS.includes(providerMatch[1] as ProviderId)) {
    const id = providerMatch[1] as ProviderId;
    if (request.method === "PUT" && providerMatch[2] === "enabled") {
      const input = await body(request);
      if (typeof input.enabled !== "boolean") return json(response, 400, { error: "enabled must be boolean" });
      await saveAppearanceChange((current) => { current.providers[id].enabled = input.enabled as boolean; config.providers[id] = current.providers[id]; });
      if (!input.enabled) quotaCache.invalidate(id);
      dashboardCache.clear();
      return json(response, 200, { provider: providerStatus({ id, config: config.providers[id] }) });
    }
    if (request.method === "POST" && providerMatch[2] === "test") {
      if (!config.providers[id].enabled) return json(response, 409, { error: "Provider is disabled" });
      const quota = await liveQuota(id, await getQuota(id, true));
      return json(response, 200, { provider: providerStatus({ id, config: config.providers[id], result: quota }), quota, verified: quota.status === "ok" && !quota.cached && !quota.stale });
    }
  }
  if (request.method === "PUT" && url.pathname === "/api/v1/providers/order") {
    const input = await body(request);
    if (!Array.isArray(input.order) || input.order.length !== PROVIDER_IDS.length || new Set(input.order).size !== PROVIDER_IDS.length || input.order.some((id) => typeof id !== "string" || !PROVIDER_IDS.includes(id as ProviderId))) {
      return json(response, 400, { error: "order must contain each provider exactly once" });
    }
    await saveAppearanceChange((current) => { current.providerOrder = normalizeProviderOrder(input.order); config.providerOrder = current.providerOrder; });
    dashboardCache.clear();
    return json(response, 200, { providerOrder: config.providerOrder });
  }
  if (url.pathname === "/api/v1/appearance/colors") {
    if (request.method === "GET") return json(response, 200, { colors: config.toolColors });
    if (request.method === "PUT") {
      const input = await body(request);
      const colors = input.colors;
      if (!colors || typeof colors !== "object" || Array.isArray(colors)) return json(response, 400, { error: "colors must be an object" });
      const entries = Object.entries(colors as Record<string, unknown>);
      for (const [key, value] of entries) {
        if (!isToolColorKey(key)) return json(response, 400, { error: `Invalid tool ID: ${key.slice(0, 64)}` });
        if (value !== null && !isToolColorValue(value)) return json(response, 400, { error: `Color for ${key} must be #rrggbb or null` });
      }
      await saveAppearanceChange((current) => {
        for (const [key, value] of entries) {
          if (value === null) delete current.toolColors[key];
          else current.toolColors[key] = (value as string).toLowerCase();
        }
        config.toolColors = current.toolColors;
      });
      dashboardCache.clear();
      return json(response, 200, { colors: config.toolColors });
    }
  }
  const usageMatch = url.pathname.match(/^\/api\/v1\/usage-sources\/([^/]+)\/enabled$/);
  if (usageMatch && request.method === "PUT") {
    let id: string;
    try { id = decodeURIComponent(usageMatch[1]); } catch { return json(response, 400, { error: "Invalid usage source ID" }); }
    if (!isUsageSourceId(id)) return json(response, 400, { error: "Invalid usage source ID" });
    const input = await body(request);
    if (typeof input.enabled !== "boolean") return json(response, 400, { error: "enabled must be boolean" });
    await saveAppearanceChange((current) => { current.usageSources[id] = { enabled: input.enabled as boolean }; });
    dashboardCache.clear();
    return json(response, 200, { source: id, enabled: input.enabled });
  }
  return json(response, 404, { error: "Not found" });
}

const MIME: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png", ".webmanifest": "application/manifest+json" };

/** Whether to answer 304 Not Modified, which only GET and HEAD may get. `*` on its own matches any version. */
function notModified(request: import("node:http").IncomingMessage, etag: string): boolean {
  if (request.method !== "GET" && request.method !== "HEAD") return false;
  const header = request.headers["if-none-match"]?.trim();
  return header === "*" || Boolean(header?.split(",").map((value) => value.trim().replace(/^W\//, "")).includes(etag));
}

/** Files whose names stay the same between releases. Browsers check these on every load, so an update never mixes a new page with an old script. */
const REVALIDATED = new Set([".html", ".js", ".css", ".webmanifest"]);

async function serveStatic(request: import("node:http").IncomingMessage, response: import("node:http").ServerResponse, pathname: string): Promise<void> {
  const requested = pathname === "/" ? "/index.html" : pathname;
  const file = resolve(publicRoot, `.${normalize(requested)}`);
  if (!file.startsWith(`${publicRoot}/`)) return json(response, 403, { error: "Forbidden" });
  try {
    const content = await readFile(file);
    const headers: Record<string, string> = { "Content-Type": MIME[extname(file)] || "application/octet-stream", "Cache-Control": "public, max-age=3600" };
    if (REVALIDATED.has(extname(file))) {
      headers["Cache-Control"] = "no-cache";
      headers.ETag = `"${createHash("sha256").update(content).digest("hex")}"`;
      if (notModified(request, headers.ETag)) { response.writeHead(304, headers); return void response.end(); }
    }
    response.writeHead(200, headers);
    response.end(content);
  } catch {
    if (pathname !== "/") return serveStatic(request, response, "/index.html");
    json(response, 404, { error: "Not found" });
  }
}

const server = createServer(async (request, response) => {
  const httpId = randomUUID();
  const startedAt = Date.now();
  let pathname = "/";
  try { pathname = new URL(request.url || "/", `http://${request.headers.host || "localhost"}`).pathname; } catch { /* malformed request URL */ }
  const requestLog = createHttpRequestLog({ id: httpId, method: request.method || "UNKNOWN", pathname, startedAt });
  dailyLogger.log(requestLog.arrival);
  let completed = false;
  const complete = (aborted: boolean) => {
    if (completed) return;
    completed = true;
    const line = requestLog.completion(response.statusCode, Date.now() - startedAt, aborted);
    dailyLogger.log(line);
    console.log(`[${formatLocalTimestamp(new Date())}] ${line}`);
  };
  response.once("finish", () => complete(false));
  response.once("close", () => { if (!response.writableFinished) complete(true); });
  try {
    const url = new URL(request.url || "/", `http://${request.headers.host || "localhost"}`);
    if (url.pathname.startsWith("/icons/")) {
      const match = url.pathname.match(/^\/icons\/([a-z0-9._-]+)\.svg$/);
      const maker = match?.[1].startsWith("maker-") ? match[1].slice(6) : undefined;
      if (!match || maker === undefined && !isIconId(match[1]) && !(match[1].startsWith("selfhst-") && isIconSlug(match[1].slice(8)))) return json(response, 404, { error: "Unknown icon" });
      if (request.method !== "GET" && request.method !== "HEAD") return json(response, 405, { error: "Method not allowed" });
      if (maker === undefined && !iconCache.has(match[1])) return json(response, 404, { error: "Unknown icon" });
      const icon = maker === undefined ? await iconCache.get(match[1]) : await makerLogos.get(maker);
      if (!icon?.svg) return json(response, 404, { error: "Icon unavailable" });
      const etag = `"${icon.revision}"`;
      response.setHeader("Content-Type", "image/svg+xml");
      response.setHeader("Cache-Control", "no-cache");
      response.setHeader("ETag", etag);
      response.setHeader("X-Content-Type-Options", "nosniff");
      response.setHeader("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; sandbox");
      if (notModified(request, etag)) {
        response.writeHead(304);
        return response.end();
      }
      response.writeHead(200);
      response.end(request.method === "HEAD" ? undefined : icon.svg);
    }
    else if (url.pathname.startsWith("/api/")) await handleApi(request, response, url, httpId);
    else await serveStatic(request, response, url.pathname);
  } catch (error) {
    const message = error && typeof error === "object" && "message" in error && typeof error.message === "string" ? error.message : "Internal server error";
    json(response, 500, { error: message });
  }
});

server.listen(port, process.env.HOST || "127.0.0.1", () => {
  console.log(`Quota dashboard listening on http://${process.env.HOST || "127.0.0.1"}:${port}`);
});
// Finish any revert a stop of the process cut off. Its failures are logged and retried by the store.
void usageStore.replayReverts();

// The page shows the saved families at once, so the check for newer ones can wait until startup's own work is done.
// The stores decide whether one is due. The logos follow each check of the catalog.
async function refreshModelFamilies(): Promise<void> {
  await makerLogos.refresh(await modelFamilies.refresh(), async () => Object.values(await modelFamilies.families()).map((family) => family.maker));
}
const modelFamiliesStartTimer = setTimeout(() => void refreshModelFamilies(), 60_000);
const modelFamiliesTimer = setInterval(() => void refreshModelFamilies(), 15 * 60 * 1000);

let shuttingDown = false;
async function shutdown(): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  if (localHotTimer) clearInterval(localHotTimer);
  if (localColdTimer) clearInterval(localColdTimer);
  clearTimeout(modelFamiliesStartTimer);
  clearInterval(modelFamiliesTimer);
  localHotTimer = null;
  localColdTimer = null;
  usageStore.close();
  await localHotSchedulePromise?.catch(() => undefined);
  await localColdSchedulePromise?.catch(() => undefined);
  await Promise.all([localHotPromise, localColdPromise].map((job) => job?.catch(() => undefined)));
  // A request still open can store a reading, so the history is flushed after the last one ends.
  server.close(() => { void quotaHistory.flush().then(() => dailyLogger.close(2000)).finally(() => process.exit(0)); });
}

process.once("SIGINT", () => void shutdown());
process.once("SIGTERM", () => void shutdown());
