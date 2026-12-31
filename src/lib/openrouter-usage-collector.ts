import { fetchOpenRouterDay, fetchOpenRouterKeyId, openRouterDayRange, openRouterKeyHash } from "./openrouter-analytics.js";
import { resolveOpenRouterKeys, resolveOpenRouterUsageSelection, type KeyConfig } from "./openrouter.js";
import { OpenRouterUsageStore } from "./openrouter-usage-store.js";
import type { UsageRecord } from "./usage.js";

/** `completeSinceStart` ignores the dates before a key's first snapshot. They stay missing for long: the backfill of
 * the rolling window, over a year by default, goes back one date a day. */
export type OpenRouterUsageEntry = { label: string; records: UsageRecord[]; complete: boolean; completeSinceStart: boolean; lastDateComplete: boolean };
export type OpenRouterRefreshResult = { attempted: number; succeeded: number; failed: number; error: string | null };
export type OpenRouterReadResult = { entries: OpenRouterUsageEntry[]; error: string | null };

/** Analytics rows for a finished day can arrive late, so a day is final only after a fetch this long past its end. */
const DAY_SETTLE_MS = 15 * 60_000;

type Selection = { visible: KeyConfig[]; active: KeyConfig[]; incomplete: number; managed: boolean };

/** Sum records that share a date and model, as happens when several keys carry one label. */
function combine(records: UsageRecord[]): UsageRecord[] {
  const merged = new Map<string, UsageRecord>();
  for (const record of records) {
    const key = JSON.stringify([record.date, record.model]);
    const existing = merged.get(key);
    if (!existing) { merged.set(key, { ...record }); continue; }
    existing.inputTokens += record.inputTokens;
    existing.cachedInputTokens += record.cachedInputTokens;
    existing.cacheCreationTokens += record.cacheCreationTokens;
    existing.outputTokens += record.outputTokens;
    existing.reasoningTokens += record.reasoningTokens;
    existing.costUsd += record.costUsd;
  }
  return [...merged.values()];
}

/** All credentials, hashes and upstream error details remain server-side. */
export class OpenRouterUsageCollector {
  private pending = new Map<string, Promise<OpenRouterRefreshResult>>();
  // Cache the locally derived analytics identifier by storage hash.
  private keyIds = new Map<string, string>();
  // Track refresh failures per `${timezone}:${date}`: Set of failed active key hashes, or null for a global failure.
  private refreshFailures = new Map<string, Set<string> | null>();

  constructor(private readonly store: OpenRouterUsageStore, private readonly env: NodeJS.ProcessEnv = process.env,
    private readonly fetchDay = fetchOpenRouterDay, private readonly fetchKeyId = fetchOpenRouterKeyId,
    private readonly now: () => number = Date.now) {}

  clearRefreshFailures(): void {
    this.refreshFailures.clear();
  }

  failedRefreshDates(timezone: string): string[] {
    const prefix = `${timezone}:`;
    const dates: string[] = [];
    for (const key of this.refreshFailures.keys()) {
      if (key.startsWith(prefix)) dates.push(key.slice(prefix.length));
    }
    return dates;
  }

  private async selection(): Promise<Selection> {
    const entries = await resolveOpenRouterKeys(this.env);
    return { ...resolveOpenRouterUsageSelection(entries, this.env.OPENROUTER_USAGE_KEYS, this.env.OPENROUTER_INACTIVE_KEYS),
      managed: Boolean(this.env.OPENROUTER_MANAGEMENT_API_KEY?.trim()) };
  }

  /** Whether any selected key is polled, i.e. whether refreshing can do anything. */
  async enabled(): Promise<boolean> {
    try { const selection = await this.selection(); return selection.managed && selection.active.length > 0; } catch { return false; }
  }

  /** Replace a day only after that key's entire query and snapshot write succeed. */
  async refresh(date: string, timezone: string): Promise<OpenRouterRefreshResult> {
    const id = `${timezone}:${date}`;
    const existing = this.pending.get(id);
    if (existing) return existing;
    const task = this.refreshDay(date, timezone);
    this.pending.set(id, task);
    try { return await task; } finally { if (this.pending.get(id) === task) this.pending.delete(id); }
  }

  private async keyId(secret: string, hash: string): Promise<string> {
    const known = this.keyIds.get(hash);
    if (known) return known;
    const id = await this.fetchKeyId(secret);
    this.keyIds.set(hash, id);
    return id;
  }

  private async refreshDay(date: string, timezone: string): Promise<OpenRouterRefreshResult> {
    const failureKey = `${timezone}:${date}`;
    let selection: Selection;
    try { selection = await this.selection(); }
    catch { this.refreshFailures.set(failureKey, null); return { attempted: 0, succeeded: 0, failed: 1, error: "Invalid OpenRouter usage key configuration" }; }
    const skipped = selection.incomplete ? "One or more OpenRouter usage keys are incomplete" : null;
    if (!selection.active.length) {
      if (selection.incomplete) this.refreshFailures.set(failureKey, null);
      else this.refreshFailures.delete(failureKey);
      return { attempted: 0, succeeded: 0, failed: 0, error: skipped };
    }
    const managementKey = this.env.OPENROUTER_MANAGEMENT_API_KEY?.trim();
    if (!managementKey) { this.refreshFailures.set(failureKey, null); return { attempted: 0, succeeded: 0, failed: selection.active.length, error: "OpenRouter management key is not configured" }; }
    const results = await Promise.allSettled(selection.active.map(async (entry) => {
      const hash = openRouterKeyHash(entry.key!);
      const records = await this.fetchDay(managementKey, await this.keyId(entry.key!, hash), date, timezone);
      await this.store.write(hash, date, timezone, records, new Date(this.now()).toISOString());
    }));
    const failedHashes = new Set<string>();
    results.forEach((result, index) => {
      if (result.status === "rejected") failedHashes.add(openRouterKeyHash(selection.active[index].key!));
    });
    if (failedHashes.size > 0) this.refreshFailures.set(failureKey, failedHashes);
    else this.refreshFailures.delete(failureKey);
    const succeeded = results.length - failedHashes.size;
    const failed = failedHashes.size;
    return { attempted: results.length, succeeded, failed,
      error: failed ? "One or more OpenRouter usage keys could not be refreshed" : skipped };
  }

  /**
   * Relabel stored per-key records at read time and group them by exact current label,
   * including selected inactive keys. A corrupt snapshot is skipped and reported.
   */
  async read(dates: string[], timezone: string): Promise<OpenRouterReadResult> {
    let selection: Selection;
    try { selection = await this.selection(); }
    catch (error) {
      if (this.env.OPENROUTER_MANAGEMENT_API_KEY?.trim()) throw error;
      const keys = await resolveOpenRouterKeys(this.env);
      const history = await Promise.all(keys.filter((entry) => entry.key).map((entry) => this.store.has(openRouterKeyHash(entry.key!), timezone).catch(() => false)));
      if (history.some(Boolean)) throw error;
      return { entries: [], error: null };
    }
    let error: string | null = selection.managed && selection.incomplete ? "One or more OpenRouter usage keys are incomplete" : null;
    const groups = new Map<string, { records: UsageRecord[]; complete: boolean; completeSinceStart: boolean; lastDateComplete: boolean }>();
    await Promise.all(selection.visible.map(async (entry) => {
      const hash = openRouterKeyHash(entry.key!);
      const active = selection.active.includes(entry);
      const records: UsageRecord[] = [];
      let startKnown = true;
      let firstDate = await this.store.firstDate(hash, timezone).catch(() => {
        startKnown = false;
        return null;
      });
      const missing: string[] = [];
      let complete = true;
      let failedAny = false;
      let lastDateComplete = true;
      for (const date of dates) {
        let dateComplete = true;
        const failed = this.refreshFailures.get(`${timezone}:${date}`);
        if (failed === null || (active && failed?.has(hash))) dateComplete = false;
        try {
          const snapshot = await this.store.read(hash, date, timezone);
          failedAny ||= !dateComplete;
          if (snapshot) {
            records.push(...snapshot.records);
            // A backfill can write an earlier snapshot while this reads.
            if (firstDate === null || date < firstDate) firstDate = date;
          } else if (active) {
            missing.push(date);
            dateComplete = false;
          }
        } catch {
          dateComplete = false;
          failedAny = true;
          error = "OpenRouter usage data could not be fully read";
        }
        complete &&= dateComplete;
        lastDateComplete = dateComplete;
      }
      const start = firstDate;
      // The unknown start matters only when a day is missing.
      if (!startKnown && missing.length) error = "OpenRouter usage data could not be fully read";
      const completeSinceStart = !failedAny && missing.every((date) => startKnown && start !== null && date < start);
      const retained = records.length > 0 || (selection.managed && active) || firstDate !== null;
      if (retained) {
        const current = groups.get(entry.label);
        groups.set(entry.label, { records: [...(current?.records ?? []), ...records], complete: (current?.complete ?? true) && complete,
          completeSinceStart: (current?.completeSinceStart ?? true) && completeSinceStart,
          lastDateComplete: (current?.lastDateComplete ?? true) && lastDateComplete });
      }
    }));
    // Entry order is deterministic regardless of which reads finished first.
    const order = selection.visible.map((entry) => entry.label);
    const incompleteConfig = selection.incomplete > 0 && (selection.managed || groups.size > 0);
    const entries = [...groups].sort((a, b) => order.indexOf(a[0]) - order.indexOf(b[0])).map(([label, group]) => ({ label, records: combine(group.records), complete: group.complete && !incompleteConfig,
      completeSinceStart: group.completeSinceStart && !incompleteConfig,
      lastDateComplete: group.lastDateComplete && !incompleteConfig }));
    if (!error && selection.incomplete && entries.length) error = "One or more OpenRouter usage keys are incomplete";
    return { entries, error };
  }

  /** Only actively polled keys need cold backfill; unfinished, failed, or never-fetched days do. */
  async needsRefresh(date: string, timezone: string): Promise<boolean> {
    const selection = await this.selection();
    if (!selection.managed || !selection.active.length) return false;
    const settled = Date.parse(openRouterDayRange(date, timezone).end) + DAY_SETTLE_MS;
    // A day still in progress is the hot job's business.
    if (this.now() < settled) return false;
    const failed = this.refreshFailures.get(`${timezone}:${date}`);
    if (failed === null || (failed && selection.active.some((entry) => failed.has(openRouterKeyHash(entry.key!))))) return true;
    const snapshots = await Promise.all(selection.active.map((entry) => this.store.read(openRouterKeyHash(entry.key!), date, timezone).catch(() => null)));
    return snapshots.some((snapshot) => snapshot === null || Date.parse(snapshot.fetchedAt) < settled);
  }
}
