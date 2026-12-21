import test from "node:test";
import assert from "node:assert/strict";
import { aggregateByModel, costsEqual, diffDayUsage } from "./usage-merge.js";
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
