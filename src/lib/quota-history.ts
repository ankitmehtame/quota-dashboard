import { appendFile, chmod, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { ApiCredit, OpenRouterKeyResult, ProviderId, ProviderResult, QuotaWindow } from "./core.js";

/** One measurement. Fields the provider did not report are left out, so an absent field is unknown, never zero. */
export type QuotaReading = {
  /** When the provider was read, in UTC. */
  at: string;
  provider: ProviderId;
  type: "quota" | "api-spend" | "api-credit";
  /** Set when the provider lists several accounts or keys. */
  accountId?: string;
  accountLabel?: string;
  [measurement: string]: unknown;
};

const DAY_MS = 86_400_000;

function withoutEmpty(value: object): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== null && entry !== undefined && !(Array.isArray(entry) && !entry.length)));
}

function windowReading({ name, group, usedPercent, usedValue, limitValue, unit, windowStart, windowEnd, resetAt, windowSeconds, valueLabel, balanceLabel, spentLabel, requestCount }: QuotaWindow): Record<string, unknown> {
  return withoutEmpty({ name, group, usedPercent, usedValue, limitValue, unit, windowStart, windowEnd, resetAt, windowSeconds, valueLabel, balanceLabel, spentLabel, requestCount });
}

/** The measurements in a quota result: one per account or key that was read, and one per OpenAI API spend. Failed and
 * stale entries hold no new measurement. Only listed fields are copied, so a field added to a result is not stored by accident. */
export function quotaReadings(provider: ProviderId, result: ProviderResult): QuotaReading[] {
  if (result.cached) return [];
  const entries: Array<Partial<ProviderResult & OpenRouterKeyResult>> = result.codexAccounts ?? result.openrouterKeys ?? [result];
  return entries.flatMap((entry) => {
    const account = { ...(entry.id !== undefined ? { accountId: entry.id } : {}), ...(entry.label !== undefined ? { accountLabel: entry.label } : {}) };
    const readings: QuotaReading[] = [];
    if (entry.status === "ok" && !result.stale && entry.fetchedAt) {
      const { creditBalance, spendingLimit, effectiveBudget } = entry;
      readings.push({ at: entry.fetchedAt, provider, type: "quota", ...account, ...withoutEmpty({
        planType: entry.planType,
        subscriptionActiveUntil: entry.subscriptionActiveUntil,
        windows: entry.windows?.map(windowReading),
        byokWindows: entry.byokWindows?.map(windowReading),
        creditBalance: creditBalance && withoutEmpty({ includedUsd: creditBalance.includedUsd, purchasedUsd: creditBalance.purchasedUsd }),
        accountBalanceUsd: entry.accountBalanceUsd,
        spendingLimit: spendingLimit && withoutEmpty({ limitUsd: spendingLimit.limitUsd, remainingUsd: spendingLimit.remainingUsd, reset: spendingLimit.reset ?? "never", includesByok: spendingLimit.includesByok }),
        effectiveBudget: effectiveBudget && withoutEmpty({ scope: effectiveBudget.scope, limitUsd: effectiveBudget.limitUsd, remainingUsd: effectiveBudget.remainingUsd }),
        duplicateOf: entry.duplicateOf,
        resetCredits: entry.resetCredits?.map(({ title, expiresAt }) => withoutEmpty({ title, expiresAt })),
      }) });
    }
    if (entry.apiSpend && entry.apiSpend.monthUsd !== null) {
      const { budgetUsd, monthUsd, pastYearUsd, fetchedAt } = entry.apiSpend;
      readings.push({ at: fetchedAt, provider, type: "api-spend", ...account, ...withoutEmpty({ budgetUsd, monthUsd, pastYearUsd }) });
    }
    return readings;
  });
}

export function apiCreditReadings(credit: ApiCredit | undefined): QuotaReading[] {
  if (!credit || credit.spentUsd === null) return [];
  const { creditUsd, spentUsd, periodStart, resetsAt, dataAt, fetchedAt } = credit;
  return [{ at: fetchedAt, provider: "claude", type: "api-credit", ...withoutEmpty({ creditUsd, spentUsd, periodStart, resetsAt, dataAt }) }];
}

/**
 * Every quota measurement the dashboard has read, one JSON object per line and one file per UTC month.
 * Files are only appended to. Writes run one at a time, and a failed write is logged and never fails a quota request.
 */
export class QuotaHistory {
  private queue: Promise<void> = Promise.resolve();
  private readonly latest = new Map<string, string>();

  constructor(private readonly root: string, private readonly log: (message: string) => void = () => {}) {}

  /** Stores the readings that are new. One already stored is served again from a reader's own cache with the same time;
   * one whose write failed is tried again then. */
  record(readings: QuotaReading[]): Promise<void> {
    if (!readings.length) return this.queue;
    return this.queue = this.queue.then(async () => {
      const months = new Map<string, Map<string, QuotaReading>>();
      for (const reading of readings) {
        const key = JSON.stringify([reading.provider, reading.type, reading.accountId]);
        if (this.latest.get(key) === reading.at) continue;
        const month = reading.at.slice(0, 7);
        months.set(month, (months.get(month) ?? new Map()).set(key, reading));
      }
      if (!months.size) return;
      await mkdir(this.root, { recursive: true, mode: 0o700 });
      await chmod(this.root, 0o700);
      for (const [month, entries] of months) {
        await appendFile(this.path(month), [...entries.values()].map((reading) => `${JSON.stringify(reading)}\n`).join(""), { encoding: "utf8", mode: 0o600 });
        for (const [key, reading] of entries) this.latest.set(key, reading.at);
      }
    }).catch((error: unknown) => this.log(`Quota history could not be saved: ${(error as NodeJS.ErrnoException)?.code ?? "unknown error"}`));
  }

  /** Resolves once every reading recorded so far is written or has failed. */
  flush(): Promise<void> {
    return this.queue;
  }

  /** Readings from `from` to `to`, inclusive UTC dates, oldest first. */
  async read(from: string, to: string, provider?: ProviderId): Promise<QuotaReading[]> {
    await this.queue;
    const readings: QuotaReading[] = [];
    const months = new Set<string>();
    for (let day = Date.parse(from); day <= Date.parse(to); day += DAY_MS) months.add(new Date(day).toISOString().slice(0, 7));
    for (const month of months) {
      let text: string;
      try { text = await readFile(this.path(month), "utf8"); } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw error;
      }
      for (const line of text.split("\n")) {
        let reading: QuotaReading;
        // A stop during a write can leave part of a line, which must not hide the others.
        try { reading = JSON.parse(line) as QuotaReading; } catch { continue; }
        if (typeof reading?.at !== "string") continue;
        const date = reading.at.slice(0, 10);
        if (date >= from && date <= to && (!provider || reading.provider === provider)) readings.push(reading);
      }
    }
    return readings.sort((a, b) => a.at.localeCompare(b.at));
  }

  private path(month: string): string {
    return join(this.root, `${month}.jsonl`);
  }
}
