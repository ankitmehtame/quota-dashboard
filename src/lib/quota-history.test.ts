import test from "node:test";
import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { usageWindow, type ProviderResult } from "./core.js";
import { apiCreditReadings, QuotaHistory, quotaReadings } from "./quota-history.js";

const quota = (at: string, extra: Partial<ProviderResult> = {}): ProviderResult => ({ configured: true, status: "ok", error: null, fetchedAt: at,
  windows: [usageWindow({ name: "weekly", usedPercent: 40, resetAt: "2026-12-30T00:00:00.000Z" })], ...extra });

test("only new measurements become readings, without unreported fields", () => {
  const [reading] = quotaReadings("claude", quota("2026-12-26T10:00:00.000Z", { planType: null, resetCredits: [{ id: "private-id", title: "Full reset", description: null, expiresAt: null }] }));
  assert.equal(reading.at, "2026-12-26T10:00:00.000Z");
  assert.equal("planType" in reading, false);
  assert.deepEqual(reading.resetCredits, [{ title: "Full reset" }]);
  const [window] = reading.windows as Array<Record<string, unknown>>;
  assert.equal(window.usedPercent, 40);
  assert.equal(window.resetAt, "2026-12-30T00:00:00.000Z");
  assert.equal("limitValue" in window, false);
  for (const extra of [{ cached: true }, { stale: true }, { status: "error" }]) assert.deepEqual(quotaReadings("claude", quota("2026-12-26T10:00:00.000Z", extra)), []);
});

test("each account is stored apart, and a failed one does not hide the others or its own API spend", () => {
  const at = "2026-12-26T10:00:00.000Z";
  const apiSpend = { budgetUsd: 50, monthUsd: 0, pastYearUsd: 9, fetchedAt: at, error: null };
  const readings = quotaReadings("codex", quota(at, { status: "partial", codexAccounts: [
    { ...quota(at), id: "default", label: "Personal" },
    { ...quota(at, { status: "error", windows: [], apiSpend }), id: "account-1", label: "Work" },
  ] }));
  assert.deepEqual(readings.map(({ accountId, accountLabel, type }) => [accountId, accountLabel, type]), [["default", "Personal", "quota"], ["account-1", "Work", "api-spend"]]);
  assert.equal(readings[1].monthUsd, 0);
  const keys = quotaReadings("openrouter", quota(at, { status: "partial", openrouterKeys: [
    { ...quota(at), id: "one", label: "One", accountBalanceUsd: 3 }, { ...quota(at, { status: "error" }), id: "two", label: "Two" },
  ] }));
  assert.deepEqual(keys.map((key) => [key.accountId, key.accountBalanceUsd]), [["one", 3]]);
});

test("nested measurements keep only known fields that were reported", () => {
  const at = "2026-12-26T10:00:00.000Z";
  const [ollama] = quotaReadings("ollama", quota(at, { creditBalance: { includedUsd: 15, purchasedUsd: null }, windows: [{ ...usageWindow({ name: "monthly" }), internal: "x" } as never] }));
  assert.deepEqual(ollama.creditBalance, { includedUsd: 15 });
  assert.deepEqual(ollama.windows, [{ name: "monthly" }]);
  const [key] = quotaReadings("openrouter", quota(at, { openrouterKeys: [{ ...quota(at), id: "one", label: "One",
    spendingLimit: { limitUsd: 5, remainingUsd: null, reset: "monthly", includesByok: false }, effectiveBudget: { scope: "workspace", limitUsd: 9, remainingUsd: null } }] }));
  assert.deepEqual(key.spendingLimit, { limitUsd: 5, reset: "monthly", includesByok: false });
  const [fixed] = quotaReadings("openrouter", quota(at, { openrouterKeys: [{ ...quota(at), id: "one", label: "One", spendingLimit: { limitUsd: 5, remainingUsd: 1, reset: null, includesByok: null } }] }));
  assert.deepEqual(fixed.spendingLimit, { limitUsd: 5, remainingUsd: 1, reset: "never" });
  assert.deepEqual(key.effectiveBudget, { scope: "workspace", limitUsd: 9 });
});

test("no usable reset grants is told apart from grants that were not reported", () => {
  const at = "2026-12-26T10:00:00.000Z";
  assert.deepEqual(quotaReadings("claude", quota(at, { resetCredits: [] }))[0].resetCredits, []);
  assert.equal("resetCredits" in quotaReadings("claude", quota(at))[0], false);
  const grant = (title: string, expiresAt: string) => ({ id: title, title, description: null, expiresAt });
  assert.deepEqual(quotaReadings("codex", quota(at, { resetCredits: [grant("expired", "2026-12-26T09:59:30.000Z"), grant("live", "2026-12-27T00:00:00.000Z")] }))[0].resetCredits,
    [{ title: "live", expiresAt: "2026-12-27T00:00:00.000Z" }]);
});

test("two readings with the same time are both stored, but one served again is not, even with other reset grants", async () => {
  const parent = await mkdtemp(join(tmpdir(), "quota-history-"));
  try {
    const history = new QuotaHistory(join(parent, "quota-history"));
    const at = "2026-12-26T10:00:00.000Z";
    const first = quota(at, { resetCredits: [{ id: "a", title: "Full reset", description: null, expiresAt: null }] });
    await history.record(quotaReadings("claude", first));
    await history.record(quotaReadings("claude", { ...first, resetCredits: [] }));
    await history.record(quotaReadings("claude", { ...first, resetCredits: undefined }));
    await history.record(quotaReadings("claude", quota(at, { windows: [usageWindow({ name: "weekly", usedPercent: 41 })] })));
    const stored = await history.read("2026-12-26", "2026-12-26");
    assert.deepEqual(stored.map((reading) => (reading.windows as Array<{ usedPercent: number }>)[0].usedPercent), [40, 41]);
  } finally { await rm(parent, { recursive: true, force: true }); }
});

test("the Claude API credit is stored only when its spend is known", () => {
  const credit = { creditUsd: 100, spentUsd: 5, periodStart: null, resetsAt: null, dataAt: null, fetchedAt: "2026-12-26T10:00:00.000Z", error: null };
  assert.deepEqual(apiCreditReadings(credit), [{ at: credit.fetchedAt, provider: "claude", type: "api-credit", creditUsd: 100, spentUsd: 5 }]);
  assert.deepEqual(apiCreditReadings({ ...credit, spentUsd: null }), []);
  assert.deepEqual(apiCreditReadings(undefined), []);
});

test("history is appended by month, skips repeats, survives a restart and a torn line, and filters reads", async () => {
  const parent = await mkdtemp(join(tmpdir(), "quota-history-"));
  try {
    const root = join(parent, "quota-history");
    const history = new QuotaHistory(root);
    assert.deepEqual(await history.read("2026-11-01", "2026-12-31"), []);
    const november = quotaReadings("claude", quota("2026-11-30T23:59:00.000Z"));
    void history.record(november);
    void history.record(november);
    await history.record(quotaReadings("grok", quota("2026-12-01T00:00:00.000Z")));
    assert.equal((await readFile(join(root, "2026-11.jsonl"), "utf8")).trim().split("\n").length, 1);
    assert.equal((await stat(root)).mode & 0o777, 0o700);
    assert.equal((await stat(join(root, "2026-11.jsonl"))).mode & 0o777, 0o600);
    await appendFile(join(root, "2026-12.jsonl"), '{"at":"2026-12-0');
    const restarted = new QuotaHistory(root);
    await restarted.record(quotaReadings("claude", quota("2026-12-02T00:00:00.000Z")));
    assert.deepEqual((await restarted.read("2026-11-30", "2026-12-02")).map((entry) => entry.at), ["2026-11-30T23:59:00.000Z", "2026-12-01T00:00:00.000Z", "2026-12-02T00:00:00.000Z"]);
    assert.deepEqual((await restarted.read("2026-12-01", "2026-12-01")).map((entry) => entry.provider), ["grok"]);
    assert.deepEqual((await restarted.read("2026-11-01", "2026-12-31", "claude")).length, 2);
  } finally { await rm(parent, { recursive: true, force: true }); }
});

test("a failed write is logged, does not reject, and is tried again when the reading is served again", async () => {
  const parent = await mkdtemp(join(tmpdir(), "quota-history-"));
  try {
    const root = join(parent, "quota-history");
    await writeFile(root, "");
    const messages: string[] = [];
    const history = new QuotaHistory(root, (message) => messages.push(message));
    const readings = quotaReadings("claude", quota("2026-12-02T00:00:00.000Z"));
    await history.record(readings);
    assert.equal(messages.length, 1);
    assert.doesNotMatch(messages[0], /quota-history-/);
    await rm(root);
    await history.record(readings);
    assert.equal((await history.read("2026-12-02", "2026-12-02")).length, 1);
    assert.equal(messages.length, 1);
    await mkdir(join(root, "2026-11.jsonl"));
    await assert.rejects(history.read("2026-11-01", "2026-11-01"));
  } finally { await rm(parent, { recursive: true, force: true }); }
});
