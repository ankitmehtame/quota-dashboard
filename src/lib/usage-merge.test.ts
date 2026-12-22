import test from "node:test";
import assert from "node:assert/strict";
import { aggregateByModel, costsEqual, describeMergeDecisions, diffDayUsage, mergeDayUsage, type UsageMergeOptions } from "./usage-merge.js";
import { normalizeUsageToolId } from "./usage-source-id.js";
import type { UsageRecord } from "./usage.js";

const row = (overrides: Partial<UsageRecord> = {}): UsageRecord => ({
  date: "2026-09-18", provider: "claude", model: "model-a",
  inputTokens: 100, cachedInputTokens: 50, cacheCreationTokens: 20, outputTokens: 10, reasoningTokens: 5,
  costUsd: 1, missingPricing: false, ...overrides,
});
const label = (stored: Partial<UsageRecord>, incoming: Partial<UsageRecord>) => {
  const entries = diffDayUsage([row(stored)], [row(incoming)]);
  assert.equal(entries.length, 1);
  return entries[0].label;
};
const labels = (stored: UsageRecord[], incoming: UsageRecord[]) =>
  diffDayUsage(stored, incoming).map((entry) => [entry.toolId, entry.model, entry.label]);
const tokenFields = ["inputTokens", "cachedInputTokens", "cacheCreationTokens", "outputTokens", "reasoningTokens"] as const;

test("combines duplicate rows, sums every amount and sorts by tool and model", () => {
  const input = [row({ provider: "opencode" }), row({ model: "model-b" }), row(), row({ costUsd: 2, reasoningTokens: 7 })];
  const before = structuredClone(input);
  assert.deepEqual(aggregateByModel(input), [
    row({ inputTokens: 200, cachedInputTokens: 100, cacheCreationTokens: 40, outputTokens: 20, reasoningTokens: 12, costUsd: 3 }),
    row({ model: "model-b" }),
    row({ provider: "opencode" }),
  ]);
  assert.deepEqual(input, before, "the input rows are not changed");
  assert.deepEqual(aggregateByModel([]), []);
});

test("a combined row misses pricing when any of its rows does, in either order", () => {
  for (const flags of [[true, false], [false, true]]) {
    const [combined] = aggregateByModel(flags.map((missingPricing) => row({ missingPricing })));
    assert.equal(combined.missingPricing, true);
    assert.equal(combined.costUsd, 2);
  }
});

test("matches models by exact name", () => {
  assert.deepEqual(labels([row()], [row({ model: "Model-A" })]), [["claude", "Model-A", "model-added"], ["claude", "model-a", "model-missing"]]);
});

test("keeps the store's tool ID, also when it was cut at the length limit", () => {
  const short = "x".repeat(127);
  for (const separator of ["-", "."]) {
    const cut = normalizeUsageToolId(`${short}${separator}suffix`);
    assert.equal(cut, `${short}${separator}`);
    assert.deepEqual(labels([row({ provider: cut })], [row({ provider: cut })]), [[cut, "model-a", "identical"]]);
    // The store keeps these two tools in separate files.
    assert.deepEqual(aggregateByModel([row({ provider: short }), row({ provider: cut })]).map((record) => record.provider), [short, cut]);
  }
});

test("rejects a tool name that is not normalized", () => {
  for (const provider of ["Claude", "claude code", " claude", "-claude", "../claude", "", "x".repeat(129), "claude-", "claude.", "a..b", "raw", "raw.archive", "constructor", "prototype", "__proto__"]) {
    assert.throws(() => aggregateByModel([row({ provider })]), /not a normalized tool ID/, provider);
  }
  // The last names are cut to a reserved word and dashes, which the store accepts.
  const reserved = ["raw", "constructor", "prototype", "__proto__"].map((word) => `${word}${"-".repeat(200)}x`);
  for (const name of ["Claude Code", "_my.tool~1", "x".repeat(300), ...reserved]) {
    assert.equal(aggregateByModel([row({ provider: normalizeUsageToolId(name) })]).length, 1);
  }
});

test("drops fields that are not part of a usage record", () => {
  assert.deepEqual(aggregateByModel([{ ...row(), runId: "run-1" } as UsageRecord]), [row()]);
});

test("identical: equal tokens, cost and pricing", () => {
  assert.equal(label({}, {}), "identical");
  assert.equal(label({ missingPricing: true, costUsd: 0 }, { missingPricing: true, costUsd: 0 }), "identical");
});

test("price-only: equal tokens and another cost, also when both sides miss pricing", () => {
  assert.equal(label({}, { costUsd: 0.5 }), "price-only");
  assert.equal(label({}, { costUsd: 2 }), "price-only");
  assert.equal(label({ missingPricing: true }, { missingPricing: true, costUsd: 0 }), "price-only");
});

test("costs within the epsilon are equal", () => {
  assert.equal(label({ costUsd: 0.1 + 0.2 }, { costUsd: 0.3 }), "identical");
  assert.equal(label({ costUsd: 0 }, { costUsd: 5e-10 }), "identical");
  assert.equal(label({ costUsd: 0 }, { costUsd: 2e-9 }), "price-only");
  assert.equal(costsEqual(0, 1e-9), true);
});

test("priced-to-unpriced: equal or increased tokens, whatever the cost", () => {
  assert.equal(label({}, { missingPricing: true, costUsd: 0 }), "priced-to-unpriced");
  assert.equal(label({}, { missingPricing: true, costUsd: 0, outputTokens: 11 }), "priced-to-unpriced");
  assert.equal(label({ costUsd: 0 }, { missingPricing: true, costUsd: 0 }), "priced-to-unpriced");
});

test("unpriced-to-priced: equal tokens, also when the cost stays $0", () => {
  assert.equal(label({ missingPricing: true, costUsd: 0 }, {}), "unpriced-to-priced");
  assert.equal(label({ missingPricing: true, costUsd: 0 }, { costUsd: 0 }), "unpriced-to-priced");
});

test("tokens-increased, tokens-decreased: any one token kind changes", () => {
  for (const field of tokenFields) {
    assert.equal(label({}, { [field]: row()[field] + 1 }), "tokens-increased", field);
    assert.equal(label({}, { [field]: row()[field] - 1 }), "tokens-decreased", field);
  }
});

test("tokens-mixed: one kind goes up and another down, even with an equal total", () => {
  assert.equal(label({}, { inputTokens: 90, cachedInputTokens: 60 }), "tokens-mixed");
});

test("a token change takes the token label when pricing changes too, except priced to unpriced with more tokens", () => {
  const unpriced = { missingPricing: true, costUsd: 0 };
  assert.equal(label(unpriced, { inputTokens: 101 }), "tokens-increased");
  assert.equal(label(unpriced, { inputTokens: 99 }), "tokens-decreased");
  assert.equal(label(unpriced, { inputTokens: 99, outputTokens: 11 }), "tokens-mixed");
  assert.equal(label({}, { ...unpriced, inputTokens: 99 }), "tokens-decreased");
  assert.equal(label({}, { ...unpriced, inputTokens: 99, outputTokens: 11 }), "tokens-mixed");
});

test("model-missing and model-added: the tool is on both sides", () => {
  const stored = row({ model: "old" });
  const incoming = row({ model: "new" });
  assert.deepEqual(diffDayUsage([row(), stored], [incoming, row()]), [
    { toolId: "claude", model: "model-a", label: "identical", stored: row(), incoming: row() },
    { toolId: "claude", model: "new", label: "model-added", stored: null, incoming },
    { toolId: "claude", model: "old", label: "model-missing", stored, incoming: null },
  ]);
});

test("tool-missing and tool-added: one entry per model of a tool on one side only", () => {
  const both = [row(), row({ model: "model-b" })];
  assert.deepEqual(labels(both, []), [["claude", "model-a", "tool-missing"], ["claude", "model-b", "tool-missing"]]);
  assert.deepEqual(labels([], both), [["claude", "model-a", "tool-added"], ["claude", "model-b", "tool-added"]]);
  assert.deepEqual(labels([row()], [row({ provider: "opencode" })]), [["claude", "model-a", "tool-missing"], ["opencode", "model-a", "tool-added"]]);
  assert.deepEqual(diffDayUsage([], []), []);
});

test("combines duplicates on both sides before comparing", () => {
  const half = row({ inputTokens: 50, cachedInputTokens: 25, cacheCreationTokens: 10, outputTokens: 5, reasoningTokens: 2.5, costUsd: 0.5 });
  assert.deepEqual(diffDayUsage([half, half], [row()]), [{ toolId: "claude", model: "model-a", label: "identical", stored: row(), incoming: row() }]);
  assert.deepEqual(labels([row()], [half, half]), [["claude", "model-a", "identical"]]);
});

test("a stored row written before missingPricing existed counts as priced", () => {
  const { missingPricing: _missingPricing, ...legacy } = row();
  assert.deepEqual(labels([legacy as UsageRecord], [row()]), [["claude", "model-a", "identical"]]);
});

test("rejects rows from two dates or two hosts, within a side or across both", () => {
  const otherDate = row({ date: "2026-09-19" });
  assert.throws(() => aggregateByModel([row(), otherDate]), /one date/);
  assert.throws(() => diffDayUsage([row()], [otherDate]), /one date/);
  assert.throws(() => aggregateByModel([row({ hostId: "one" }), row({ hostId: "two" })]), /one host/);
  assert.throws(() => diffDayUsage([row({ hostId: "one" })], [row({ hostId: "two" })]), /one host/);
  assert.deepEqual(labels([row({ hostId: "one" })], [row()]), [["claude", "model-a", "identical"]]);
});

test("rejects amounts that are not finite and non-negative", () => {
  for (const field of [...tokenFields, "costUsd"] as const) {
    for (const value of [Number.NaN, Number.POSITIVE_INFINITY, -1, undefined]) {
      assert.throws(() => aggregateByModel([row({ [field]: value })]), new RegExp(`Invalid ${field}`));
    }
  }
});

test("rejects duplicate rows whose sum is too large to be finite", () => {
  for (const field of [...tokenFields, "costUsd"] as const) {
    const huge = row({ [field]: Number.MAX_VALUE });
    assert.throws(() => aggregateByModel([huge, huge]), new RegExp(`Invalid ${field}`));
  }
});

const cold: UsageMergeOptions = { category: "cold" };
const hot: UsageMergeOptions = { category: "hot" };
const merged = (stored: UsageRecord[], incoming: UsageRecord[], options: UsageMergeOptions) => {
  const result = mergeDayUsage(stored, incoming, options);
  return {
    changed: result.changed,
    decisions: result.decisions.map((decision) => [decision.toolId, decision.model, decision.label, decision.action, decision.flag ?? null]),
    rows: [...result.tools].flatMap(([, tool]) => tool.rows.map((item) => ({ ...item.record, source: item.source }))) as Array<UsageRecord & { source: string }>,
  };
};
const decide = (stored: Partial<UsageRecord>, incoming: Partial<UsageRecord>, options: UsageMergeOptions = cold) => {
  const { decisions, rows } = merged([row(stored)], [row(incoming)], options);
  assert.equal(decisions.length, 1);
  return { action: decisions[0][3], flag: decisions[0][4], rows };
};

test("cold merge keeps stored rows the run would make worse", () => {
  assert.deepEqual(decide({}, {}), { action: "kept", flag: null, rows: [{ ...row(), source: "stored" }] });
  assert.equal(decide({}, { inputTokens: 1 }).action, "kept", "tokens-decreased");
  assert.deepEqual(decide({}, { inputTokens: 90, cachedInputTokens: 60 }).flag, "tokens-mixed");
  assert.equal(decide({}, { inputTokens: 90, cachedInputTokens: 60 }).action, "kept");
  assert.deepEqual(merged([row(), row({ model: "model-b" })], [row()], cold).decisions[1], ["claude", "model-b", "model-missing", "kept", null]);
  assert.deepEqual(merged([row()], [], cold), { changed: false, decisions: [["claude", "model-a", "tool-missing", "kept", null]], rows: [{ ...row(), source: "stored" }] });
});

test("cold merge keeps a stored price unless re-pricing is asked for", () => {
  assert.equal(decide({}, { costUsd: 0.5 }).action, "kept");
  assert.equal(decide({}, { costUsd: 2 }).action, "kept");
  assert.deepEqual(decide({}, { costUsd: 0.5 }, { ...cold, repriceHistorical: true }), { action: "adopted", flag: null, rows: [{ ...row({ costUsd: 0.5 }), source: "incoming" }] });
});

test("cold merge adopts new prices, more tokens and new tools and models", () => {
  assert.equal(decide({ missingPricing: true, costUsd: 0 }, {}).action, "adopted");
  assert.deepEqual(decide({}, { outputTokens: 20, costUsd: 2 }), { action: "adopted", flag: null, rows: [{ ...row({ outputTokens: 20, costUsd: 2 }), source: "incoming" }] });
  assert.deepEqual(decide({}, { outputTokens: 20, costUsd: 0.5 }).flag, "cost-decreased");
  assert.deepEqual(merged([row()], [row(), row({ model: "model-b" }), row({ provider: "opencode" })], cold).decisions, [
    ["claude", "model-a", "identical", "kept", null],
    ["claude", "model-b", "model-added", "adopted", null],
    ["opencode", "model-a", "tool-added", "adopted", null],
  ]);
});

test("priced to unpriced keeps the stored cost, hot or cold, and takes more tokens", () => {
  for (const options of [cold, hot]) {
    assert.deepEqual(decide({}, { missingPricing: true, costUsd: 0 }, options), { action: "kept", flag: "lost-pricing", rows: [{ ...row(), source: "stored" }] });
    const more = decide({}, { missingPricing: true, costUsd: 0, outputTokens: 20 }, options);
    assert.equal(more.action, "kept-cost");
    assert.equal(more.flag, "lost-pricing");
    // Unpriced, so a run that prices the extra tokens later adopts its cost.
    assert.deepEqual(more.rows, [{ ...row({ outputTokens: 20, costUsd: 1, missingPricing: true }), source: "kept-cost" }]);
    // A partly priced incoming row that costs more than the stored one is the run's own row.
    const higher = decide({}, { missingPricing: true, costUsd: 3, outputTokens: 20 }, options);
    assert.deepEqual([higher.action, higher.flag, higher.rows[0].costUsd, higher.rows[0].source], ["adopted", "lost-pricing", 3, "incoming"]);
    // Kept whole, and still flagged.
    const same = mergeDayUsage([row()], [row({ missingPricing: true, costUsd: 0 })], options);
    assert.deepEqual(describeMergeDecisions(same.decisions, options.category), ['tool=claude model="model-a" label=priced-to-unpriced action=kept flag=lost-pricing']);
  }
  const stored = { ...row(), runId: "old" } as UsageRecord;
  const [kept] = mergeDayUsage([stored], [row({ missingPricing: true, costUsd: 0, outputTokens: 20 })], cold).tools.get("claude")!.rows;
  assert.equal(kept.source === "kept-cost" && kept.costFrom, stored, "the cost's stored row comes along for its provenance");
});

test("a lost price keeps the stored cost whatever the label", () => {
  // Hot: pricing lost and some tokens dropped, labelled tokens-decreased.
  const dropped = decide({}, { missingPricing: true, costUsd: 0, inputTokens: 90 }, hot);
  assert.deepEqual([dropped.action, dropped.flag], ["kept-cost", "lost-pricing"]);
  assert.deepEqual(dropped.rows, [{ ...row({ inputTokens: 90, costUsd: 1, missingPricing: true }), source: "kept-cost" }]);
  // A partly priced row that drops from $1 to $0 while its tokens rise, labelled tokens-increased.
  for (const options of [cold, hot]) {
    const partly = decide({ missingPricing: true }, { missingPricing: true, costUsd: 0, outputTokens: 20 }, options);
    assert.deepEqual([partly.action, partly.flag], ["kept-cost", "lost-pricing"]);
    assert.equal(partly.rows[0].costUsd, 1);
  }
  assert.deepEqual(decide({}, { missingPricing: true, costUsd: 0, inputTokens: 90 }).flag, "lost-pricing", "a kept row on a cold run");
  // A cost below the comparison tolerance is still a cost.
  for (const options of [cold, hot]) {
    const tiny = decide({ missingPricing: true, costUsd: 5e-10 }, { missingPricing: true, costUsd: 0, outputTokens: 20 }, options);
    assert.deepEqual([tiny.action, tiny.flag, tiny.rows[0].costUsd], ["kept-cost", "lost-pricing", 5e-10]);
  }
  // A cheaper row that is still priced is the run's to set on a hot ingest.
  assert.equal(decide({}, { costUsd: 0.5, inputTokens: 90 }, hot).action, "adopted");
});

test("an old $0 row without missingPricing takes a new price; an explicit false does not", () => {
  const { missingPricing: _missingPricing, ...legacy } = row({ costUsd: 0 });
  const result = merged([legacy as UsageRecord], [row()], cold);
  assert.deepEqual(result.decisions, [["claude", "model-a", "unpriced-to-priced", "adopted", null]]);
  assert.deepEqual(decide({ costUsd: 0, missingPricing: false }, {}).action, "kept");
  // Kept as it is, field still absent.
  const kept = mergeDayUsage([legacy as UsageRecord], [{ ...row(), missingPricing: true, costUsd: 0 }], cold);
  assert.equal(kept.changed, false);
  assert.equal(Object.hasOwn(kept.tools.get("claude")!.rows[0].record, "missingPricing"), false);
  // No tokens: nothing to price.
  const { missingPricing: _flag, ...empty } = row({ costUsd: 0, inputTokens: 0, cachedInputTokens: 0, cacheCreationTokens: 0, outputTokens: 0, reasoningTokens: 0 });
  assert.equal(merged([empty as UsageRecord], [row({ costUsd: 0, inputTokens: 0, cachedInputTokens: 0, cacheCreationTokens: 0, outputTokens: 0, reasoningTokens: 0 })], cold).decisions[0][2], "identical");
});

test("hot merge takes the run for every tool it reports and keeps the others", () => {
  const result = merged([row(), row({ model: "model-b" }), row({ provider: "opencode" })], [row({ inputTokens: 1, costUsd: 0.1 })], hot);
  assert.deepEqual(result.decisions, [
    ["claude", "model-a", "tokens-decreased", "adopted", null],
    ["claude", "model-b", "model-missing", "dropped", null],
    ["opencode", "model-a", "tool-missing", "kept", null],
  ]);
  assert.equal(result.changed, true);
  // A tool reported with an empty breakdown is replaced on a hot run and kept on a cold one.
  const reportedTools = new Set(["claude"]);
  assert.deepEqual(merged([row()], [], { ...hot, reportedTools }).decisions, [["claude", "model-a", "tool-missing", "dropped", null]]);
  assert.deepEqual(merged([row()], [], { ...cold, reportedTools }).decisions, [["claude", "model-a", "tool-missing", "kept", null]]);
});

test("forceReplace takes the run as it is and drops what it does not have", () => {
  const result = merged([row(), row({ provider: "opencode" })], [row({ missingPricing: true, costUsd: 0, inputTokens: 1 })], { ...cold, forceReplace: true });
  assert.deepEqual(result.decisions, [
    ["claude", "model-a", "tokens-decreased", "adopted", null],
    ["opencode", "model-a", "tool-missing", "dropped", null],
  ]);
  assert.deepEqual(result.rows, [{ ...row({ missingPricing: true, costUsd: 0, inputTokens: 1 }), source: "incoming" }]);
  assert.deepEqual(mergeDayUsage([row({ provider: "opencode" })], [], { ...cold, forceReplace: true }).tools.get("opencode"), { rows: [], changed: true });
});

test("kept and adopted rows are written as they came, duplicates and extra fields included", () => {
  const withProvenance = { ...row({ costUsd: 0.5, inputTokens: 50 }), rawFile: "raw.2026-01-01T00-00-00-000Z.json", runId: "old" } as UsageRecord;
  const result = mergeDayUsage([withProvenance, withProvenance], [row({ inputTokens: 1 })], cold);
  assert.equal(result.changed, false);
  assert.deepEqual(result.tools.get("claude")!.rows.map((item) => item.record), [withProvenance, withProvenance]);
  const half = row({ inputTokens: 101 });
  assert.deepEqual(mergeDayUsage([row()], [half, half], cold).tools.get("claude")!.rows.map((item) => item.record), [half, half]);
});

test("a merge that keeps everything is unchanged", () => {
  assert.equal(mergeDayUsage([], [], cold).changed, false);
  assert.equal(mergeDayUsage([row()], [row({ costUsd: 0.5 })], cold).changed, false);
  assert.equal(mergeDayUsage([row()], [row({ costUsd: 0.5 })], { ...cold, repriceHistorical: true }).changed, true);
  const tools = mergeDayUsage([row(), row({ provider: "opencode" })], [row(), row({ provider: "opencode", outputTokens: 11 })], cold).tools;
  assert.equal(tools.get("claude")!.changed, false);
  assert.equal(tools.get("opencode")!.changed, true);
});

test("describes the changes of a cold run, and only the flagged decisions of a hot one", () => {
  const { decisions } = mergeDayUsage([row(), row({ model: "model b" })], [row(), row({ model: "model b", outputTokens: 20, costUsd: 0.5 })], cold);
  assert.deepEqual(describeMergeDecisions(decisions, "cold"), ['tool=claude model="model b" label=tokens-increased action=adopted flag=cost-decreased']);
  const hotRun = mergeDayUsage([row()], [row({ outputTokens: 20, costUsd: 2 }), row({ provider: "codex", missingPricing: true, costUsd: 0 })], hot);
  assert.deepEqual(describeMergeDecisions(hotRun.decisions, "hot"), []);
  const lost = mergeDayUsage([row()], [row({ outputTokens: 20, missingPricing: true, costUsd: 0 })], hot);
  assert.deepEqual(describeMergeDecisions(lost.decisions, "hot"), ["tool=claude model=\"model-a\" label=priced-to-unpriced action=kept-cost flag=lost-pricing"]);
});
