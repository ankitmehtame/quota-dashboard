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

/**
 * What a merge did with one tool and model: `kept` the stored rows, `adopted` the incoming ones, took the incoming
 * tokens and the stored cost (`kept-cost`), or `dropped` the stored rows with nothing in their place.
 */
export type UsageMergeAction = "kept" | "adopted" | "kept-cost" | "dropped";

/**
 * Why a decision needs a second look: token kinds moved both ways (`tokens-mixed`), the adopted cost is lower although
 * tokens went up (`cost-decreased`), or the incoming row lost its pricing (`lost-pricing`): the stored cost is kept,
 * unless the incoming partial cost is at least as high, or the row is for other hours with other tokens (see
 * `replaceTools`), and then the incoming row is adopted.
 */
export type UsageMergeFlag = "tokens-mixed" | "cost-decreased" | "lost-pricing";

export type UsageMergeDecision = UsageDiffKey & { label: UsageDiffLabel; action: UsageMergeAction; flag?: UsageMergeFlag };

export type UsageMergeOptions = {
  /** Only "cold" merges; any other category (hot, and the legacy "daily") takes the incoming rows as before. */
  category: string;
  /** Take the incoming rows as they are and drop stored tools and models the run does not have. */
  forceReplace?: boolean;
  /** Adopt a new cost for unchanged tokens (`price-only`). */
  repriceHistorical?: boolean;
  /**
   * Tools the run reports, also with no rows (an explicit empty breakdown). A hot run replaces these; a tool with rows
   * counts whether or not it is listed.
   */
  reportedTools?: ReadonlySet<string>;
  /**
   * Tools whose stored rows cover other hours than the run's, because they are for the same date in another timezone.
   * The run's rows replace them as with `forceReplace`: keeping any would count usage that moved to another date twice.
   * A row that loses its pricing keeps its stored cost only when its tokens are the same, so that it is the same usage.
   * With other tokens the cost can belong to usage that is now on another date, and would count twice.
   */
  replaceTools?: ReadonlySet<string>;
};

/**
 * A row to write: a stored row kept as it was (with any fields beyond `UsageRecord`), an incoming row, or a `kept-cost`
 * row built from both, whose cost comes from `costFrom`, the first stored row of its tool and model.
 */
export type MergedUsageRow =
  | { record: UsageRecord; source: "stored" | "incoming" }
  | { record: UsageRecord; source: "kept-cost"; costFrom: UsageRecord };

export type MergedToolUsage = {
  /** The tool's rows after the merge, in the run's order. Empty when every stored row was dropped. */
  rows: MergedUsageRow[];
  /** False when every row is a stored row kept as it was. */
  changed: boolean;
};

export type UsageMergeResult = {
  tools: Map<string, MergedToolUsage>;
  decisions: UsageMergeDecision[];
  /** False when the merge keeps everything stored: writing it would change nothing. */
  changed: boolean;
};

/**
 * A stored row written before `missingPricing` existed, at $0 with tokens, was most likely unpriced: ccusage had no
 * price for it. Read as priced, a new price for it would count as `price-only` and be refused.
 */
function isLegacyUnpriced(record: UsageRecord): boolean {
  return !Object.hasOwn(record, "missingPricing") && record.costUsd === 0 && TOKEN_FIELDS.some((field) => record[field] > 0);
}

function groupByKey(records: UsageRecord[]): Map<string, UsageRecord[]> {
  const groups = new Map<string, UsageRecord[]>();
  for (const record of records) {
    const key = recordKey(record);
    const group = groups.get(key);
    if (group) group.push(record);
    else groups.set(key, [record]);
  }
  return groups;
}

type MergeRule = { action: Exclude<UsageMergeAction, "dropped">; flag?: UsageMergeFlag } | { action: "dropped" };

function tokensIncreased(stored: UsageRecord, incoming: UsageRecord): boolean {
  return TOKEN_FIELDS.some((field) => incoming[field] > stored[field]);
}

function costDecreased(stored: UsageRecord, incoming: UsageRecord): boolean {
  return incoming.costUsd < stored.costUsd && !costsEqual(incoming.costUsd, stored.costUsd);
}

/** Any positive cost counts when the incoming one is $0: the tolerance is for rounding, not for losing a small cost. */
function losesCost(stored: UsageRecord, incoming: UsageRecord): boolean {
  return costDecreased(stored, incoming) || (incoming.costUsd === 0 && stored.costUsd > 0);
}

export function sameTokens(a: UsageRecord, b: UsageRecord): boolean {
  return TOKEN_FIELDS.every((field) => a[field] === b[field]);
}

function sameUsage(a: UsageRecord, b: UsageRecord): boolean {
  return sameTokens(a, b) && a.costUsd === b.costUsd && a.missingPricing === b.missingPricing;
}

function coldRule(entry: UsageDiffEntry, options: UsageMergeOptions): MergeRule {
  switch (entry.label) {
    case "identical":
    case "tokens-decreased":
    case "model-missing":
    case "tool-missing":
      return { action: "kept" };
    case "tokens-mixed":
      return { action: "kept", flag: "tokens-mixed" };
    case "priced-to-unpriced":
      return tokensIncreased(entry.stored, entry.incoming) ? { action: "adopted", flag: "lost-pricing" } : { action: "kept" };
    case "unpriced-to-priced":
    case "model-added":
    case "tool-added":
      return { action: "adopted" };
    case "price-only":
      return options.repriceHistorical ? { action: "adopted" } : { action: "kept" };
    case "tokens-increased":
      return costDecreased(entry.stored, entry.incoming)
        ? { action: "adopted", flag: "cost-decreased" }
        : { action: "adopted" };
  }
}

/** A hot run replaces each tool it reports, as before, and leaves the tools it does not report alone. */
function hotRule(entry: UsageDiffEntry, options: UsageMergeOptions): MergeRule {
  switch (entry.label) {
    case "tool-missing":
      return options.reportedTools?.has(entry.toolId) ? { action: "dropped" } : { action: "kept" };
    case "model-missing":
      return { action: "dropped" };
    case "priced-to-unpriced":
      return tokensIncreased(entry.stored, entry.incoming) ? { action: "adopted", flag: "lost-pricing" } : { action: "kept" };
    default:
      return { action: "adopted" };
  }
}

/**
 * Merge one host's date: the stored rows (from the tool files, as written, so fields beyond `UsageRecord` and an absent
 * `missingPricing` survive a kept row) with an incoming run's rows. Cold runs keep stored data that the run would make
 * worse; see #138 for the rules. Any run keeps a stored cost that the incoming row loses with its pricing.
 */
export function mergeDayUsage(stored: UsageRecord[], incoming: UsageRecord[], options: UsageMergeOptions): UsageMergeResult {
  const storedByKey = groupByKey(stored);
  const incomingByKey = groupByKey(incoming);
  // Only the classifier sees the legacy $0 rows as unpriced. A kept row is written back as it was.
  const classified = stored.map((record) => isLegacyUnpriced(record) ? { ...record, missingPricing: true } : record);
  const tools = new Map<string, MergedToolUsage>();
  const decisions: UsageMergeDecision[] = [];
  for (const entry of diffDayUsage(classified, incoming)) {
    const { toolId, model, label } = entry;
    const replace = options.forceReplace || options.replaceTools?.has(toolId);
    let rule: MergeRule = replace
      ? (entry.incoming ? { action: "adopted" } : { action: "dropped" })
      : options.category === "cold" ? coldRule(entry, options) : hotRule(entry, options);
    // The label alone misses some lost prices: token decreases are labelled first, and a partly priced row can drop
    // to $0 while its tokens rise. Flagged also when the rule keeps the whole stored row. A forced replace takes the run
    // as it is.
    if (!options.forceReplace && entry.stored && entry.incoming?.missingPricing && losesCost(entry.stored, entry.incoming)) {
      const otherUsage = replace && !sameTokens(entry.stored, entry.incoming);
      rule = { action: otherUsage ? "adopted" : rule.action === "adopted" ? "kept-cost" : "kept", flag: "lost-pricing" };
    }
    let keptCost: UsageRecord | undefined;
    if (rule.action === "kept-cost") {
      // The incoming tokens with the stored cost. It is a lower bound: the incoming row misses pricing, so the row does
      // too, and a later run that prices it can still replace the cost (`unpriced-to-priced`).
      const { stored: before, incoming: after } = entry as Extract<UsageDiffEntry, { stored: UsageRecord; incoming: UsageRecord }>;
      keptCost = { ...after, costUsd: before.costUsd, missingPricing: true };
      // With equal tokens that can be the stored row again, and then nothing changed.
      if (sameUsage(before, keptCost)) rule = { ...rule, action: "kept" };
    }
    const key = JSON.stringify([toolId, model]);
    let rows: MergedUsageRow[];
    if (rule.action === "kept") rows = storedByKey.get(key)!.map((record) => ({ record, source: "stored" }));
    else if (rule.action === "adopted") rows = incomingByKey.get(key)!.map((record) => ({ record, source: "incoming" }));
    else if (rule.action === "dropped") rows = [];
    else rows = [{ record: keptCost!, source: "kept-cost", costFrom: storedByKey.get(key)![0] }];
    const tool = tools.get(toolId) ?? { rows: [], changed: false };
    tool.rows.push(...rows);
    tool.changed ||= rule.action !== "kept";
    tools.set(toolId, tool);
    decisions.push({ toolId, model, label, action: rule.action, ...("flag" in rule && rule.flag ? { flag: rule.flag } : {}) });
  }
  // Each tool's rows in the order the run gave them, then the stored ones it does not have, as a run's file had them.
  const order = new Map<string, number>();
  for (const key of [...incomingByKey.keys(), ...storedByKey.keys()]) if (!order.has(key)) order.set(key, order.size);
  for (const tool of tools.values()) tool.rows.sort((a, b) => order.get(recordKey(a.record))! - order.get(recordKey(b.record))!);
  return { tools, decisions, changed: [...tools.values()].some((tool) => tool.changed) };
}

/**
 * The decisions worth a log line, each as `key=value` text. A cold run logs every change from what was stored; a hot
 * run, which adopts new tokens on every refresh, only the flagged ones.
 */
export function describeMergeDecisions(decisions: readonly UsageMergeDecision[], category: string): string[] {
  return decisions
    .filter((decision) => decision.flag !== undefined || (category === "cold" && decision.label !== "identical"))
    .map((decision) => `tool=${decision.toolId} model=${JSON.stringify(decision.model)} label=${decision.label} action=${decision.action}${decision.flag ? ` flag=${decision.flag}` : ""}`);
}
