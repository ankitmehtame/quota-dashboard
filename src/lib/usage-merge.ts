import { normalizeUsageToolId } from "./usage-source-id.js";
import type { UsageRecord } from "./usage.js";

/** Costs this close are equal. Summing the same rows in another order can change the last digits. */
export const COST_EPSILON = 1e-9;

const TOKEN_FIELDS = ["inputTokens", "cachedInputTokens", "cacheCreationTokens", "outputTokens", "reasoningTokens"] as const;

export type UsageDiffLabel =
  | "identical"
  | "price-only"
  | "priced-to-unpriced"
  | "unpriced-to-priced"
  | "tokens-increased"
  | "tokens-decreased"
  | "tokens-mixed"
  | "model-missing"
  | "model-added"
  | "tool-missing"
  | "tool-added";

type UsageDiffKey = { toolId: string; model: string };

/** One tool and model, with its combined row on each side, or null on a side that has none. */
export type UsageDiffEntry = UsageDiffKey & (
  | { label: "model-missing" | "tool-missing"; stored: UsageRecord; incoming: null }
  | { label: "model-added" | "tool-added"; stored: null; incoming: UsageRecord }
  | { label: Exclude<UsageDiffLabel, "model-missing" | "tool-missing" | "model-added" | "tool-added">; stored: UsageRecord; incoming: UsageRecord }
);

export function costsEqual(a: number, b: number): boolean {
  return Math.abs(a - b) <= COST_EPSILON;
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

const MAX_TOOL_ID_LENGTH = 128;

/**
 * Whether `normalizeUsageToolId` can return this ID. At the length limit the ID may have been cut from a longer name, and
 * then it can end in "-" or ".", so check it as the start of one.
 */
function isStoreToolId(value: string): boolean {
  try {
    return normalizeUsageToolId(value.length === MAX_TOOL_ID_LENGTH ? `${value}x` : value) === value;
  } catch {
    return false;
  }
}

/**
 * Normalizing here instead would be wrong: a second pass can change an ID that was cut at the length limit, so it would
 * no longer be the name of the tool's file, and could become the ID of another tool.
 */
function assertToolId(record: UsageRecord): void {
  if (!isStoreToolId(record.provider)) throw new Error(`Usage record provider is not a normalized tool ID: ${record.provider}`);
}

function recordKey(record: UsageRecord): string {
  return JSON.stringify([record.provider, record.model]);
}

/** Adding up two dates or two hosts would give wrong totals without any error, so refuse them. */
function assertOneHostAndDate(records: UsageRecord[]): void {
  if (new Set(records.map((record) => record.date)).size > 1) throw new Error("Usage records must all use one date");
  const hosts = new Set(records.flatMap((record) => record.hostId === undefined ? [] : [record.hostId]));
  if (hosts.size > 1) throw new Error("Usage records must all use one host");
}

/** Stored files are not checked field by field, and a NaN would compare as unchanged tokens. */
function assertAmounts(record: UsageRecord): void {
  for (const field of [...TOKEN_FIELDS, "costUsd"] as const) {
    if (!Number.isFinite(record[field]) || record[field] < 0) throw new Error(`Invalid ${field} in the usage record for ${record.provider} ${record.model}`);
  }
}

/**
 * Combine one date's rows into one per tool and model, sorted by both. `provider` must already be the store's
 * tool ID, as it is in a stored usage file and after `toolRecords`.
 * The rows are new objects with only `UsageRecord` fields; any other field on the input is dropped.
 */
export function aggregateByModel(records: UsageRecord[]): UsageRecord[] {
  assertOneHostAndDate(records);
  const combined = new Map<string, UsageRecord>();
  for (const record of records) {
    assertToolId(record);
    assertAmounts(record);
    const row: UsageRecord = {
      ...(record.hostId === undefined ? {} : { hostId: record.hostId }),
      date: record.date,
      provider: record.provider,
      model: record.model,
      inputTokens: record.inputTokens,
      cachedInputTokens: record.cachedInputTokens,
      cacheCreationTokens: record.cacheCreationTokens,
      outputTokens: record.outputTokens,
      reasoningTokens: record.reasoningTokens,
      costUsd: record.costUsd,
      // Files written before this field existed do not have it.
      missingPricing: Boolean(record.missingPricing),
    };
    const key = recordKey(row);
    const total = combined.get(key);
    if (!total) {
      combined.set(key, row);
      continue;
    }
    for (const field of TOKEN_FIELDS) total[field] += row[field];
    total.costUsd += row.costUsd;
    total.missingPricing ||= row.missingPricing;
    // Two finite amounts can still add up to Infinity.
    assertAmounts(total);
    if (row.hostId !== undefined) total.hostId = row.hostId;
  }
  return [...combined.values()].sort((a, b) => compareText(a.provider, b.provider) || compareText(a.model, b.model));
}

function changeLabel(stored: UsageRecord, incoming: UsageRecord) {
  const increased = TOKEN_FIELDS.some((field) => incoming[field] > stored[field]);
  const decreased = TOKEN_FIELDS.some((field) => incoming[field] < stored[field]);
  if (decreased) return increased ? "tokens-mixed" : "tokens-decreased";
  if (!stored.missingPricing && incoming.missingPricing) return "priced-to-unpriced";
  if (increased) return "tokens-increased";
  // Before the cost check: a $0 row can gain or lose its price while its cost stays the same.
  if (stored.missingPricing && !incoming.missingPricing) return "unpriced-to-priced";
  return costsEqual(stored.costUsd, incoming.costUsd) ? "identical" : "price-only";
}

/**
 * Label how each tool and model of one host's date changed, sorted by tool and model. This only describes the change;
 * the caller decides which side to keep. A tool with no rows counts as absent.
 *
 * Take the stored rows from the tool files. `readNormalized` and `readRecords` shorten an ID that was cut at the length
 * limit, so that tool would come out as both missing and added.
 */
export function diffDayUsage(stored: UsageRecord[], incoming: UsageRecord[]): UsageDiffEntry[] {
  assertOneHostAndDate([...stored, ...incoming]);
  const storedRows = new Map(aggregateByModel(stored).map((record) => [recordKey(record), record]));
  const incomingRows = new Map(aggregateByModel(incoming).map((record) => [recordKey(record), record]));
  const storedTools = new Set([...storedRows.values()].map((record) => record.provider));
  const incomingTools = new Set([...incomingRows.values()].map((record) => record.provider));
  const entries: UsageDiffEntry[] = [];
  for (const [key, before] of storedRows) {
    const { provider: toolId, model } = before;
    const after = incomingRows.get(key);
    if (after) entries.push({ toolId, model, label: changeLabel(before, after), stored: before, incoming: after });
    else entries.push({ toolId, model, label: incomingTools.has(toolId) ? "model-missing" : "tool-missing", stored: before, incoming: null });
  }
  for (const [key, after] of incomingRows) {
    if (storedRows.has(key)) continue;
    const { provider: toolId, model } = after;
    entries.push({ toolId, model, label: storedTools.has(toolId) ? "model-added" : "tool-added", stored: null, incoming: after });
  }
  return entries.sort((a, b) => compareText(a.toolId, b.toolId) || compareText(a.model, b.model));
}
