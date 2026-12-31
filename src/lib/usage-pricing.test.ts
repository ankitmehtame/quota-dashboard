import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { parseCcusage, summarizeUsage } from "./usage.js";
import { sliceCcusageDocument } from "../remote/ccusage.js";

test("missing, invalid, flagged, and hinted prices stay distinct from reported zero", () => {
  const costs = [undefined, null, NaN, Infinity, -1, "invalid", "", false, {}, 0, 1.75];
  const records = parseCcusage({ daily: [{ date: "2026-10-09", modelBreakdowns: costs.map((cost, index) => ({ modelName: String(index), cost })) }] });
  assert.deepEqual(records.map((record) => record.missingPricing), costs.map((_, index) => index < 9));
  assert.deepEqual(records.map((record) => record.costUsd), costs.map((_, index) => index === 10 ? 1.75 : 0));
  assert.equal(summarizeUsage(records.slice(9)).missingPricing, false);
  assert.equal(summarizeUsage([]).missingPricing, false);
  const hinted = parseCcusage({ totals: { unpricedModels: ["hinted"] }, daily: [{ date: "2026-10-09", modelBreakdowns: [
    { modelName: "hinted", cost: 0 }, { modelName: "flagged", cost: 1.75, missingPricing: true }, { modelName: "free", cost: 0 },
  ] }] });
  assert.deepEqual(hinted.map((record) => record.missingPricing), [true, true, false]);
  assert.equal(summarizeUsage(hinted).totalCostUsd, 1.75);
  const fallback = parseCcusage({ daily: [{ date: "2026-10-09", totalCost: 1.75, missingPricing: true }] });
  assert.equal(fallback[0].missingPricing, true);
  assert.equal(fallback[0].costUsd, 1.75);
});

test(":free suffix overrides missing pricing hints and flags, regardless of case or whitespace", () => {
  const costs = [undefined, null, NaN, Infinity, -1, "invalid", "", false, {}, 0, 1.75];
  const modelName = "nvidia/nemotron-3-nano-30b-a3b:FrEe";
  const records = parseCcusage({ totals: { unpricedModels: [modelName] }, daily: [{ date: "2026-10-09", modelBreakdowns: costs.map((cost) => ({
    modelName: `  ${modelName}  `, cost, missingPricing: true,
  })) }] });
  assert.deepEqual(records.map((record) => record.model), costs.map(() => modelName));
  assert.deepEqual(records.map((record) => record.missingPricing), costs.map(() => false));
  assert.deepEqual(records.map((record) => record.costUsd), costs.map((_, index) => index === 10 ? 1.75 : 0));
  assert.equal(summarizeUsage(records).missingPricing, false);
});

test("free models stay distinct from genuinely unpriced models", () => {
  const modelNames = ["model:free", "model", "model:free-preview", "free"];
  const records = parseCcusage({ totals: { unpricedModels: modelNames }, daily: [{ date: "2026-10-09", modelBreakdowns: modelNames.map((modelName) => ({ modelName })) }] });
  assert.deepEqual(records.map((record) => record.missingPricing), [false, true, true, true]);
  const summary = summarizeUsage(records);
  assert.equal(summary.missingPricing, true);
  assert.equal(summary.byModel.find((model) => model.model === "model:free")?.missingPricing, false);
});

const collector = {
  totals: { totalCost: 999, totalTokens: 99999, unpricedModels: ["unknown-price"] },
  daily: [
    { date: "2026-10-08", agent: "codex", modelBreakdowns: [{ modelName: "known", cost: 1.75, inputTokens: 10 }] },
    { date: "2026-10-09", agent: "codex", modelBreakdowns: [{ modelName: "unknown-price", cost: 0, inputTokens: 20 }, { modelName: "free", cost: 0, inputTokens: 1 }] },
  ],
};

test("daily slicing keeps only pricing hints and does not contaminate daily amounts", () => {
  const slice = sliceCcusageDocument(collector, "2026-10-09");
  assert.deepEqual(slice, { daily: [collector.daily[1]], totals: { unpricedModels: ["unknown-price"] } });
  const summary = summarizeUsage(parseCcusage(slice));
  assert.equal(summary.totalCostUsd, 0);
  assert.equal(summary.totalTokens, 21);
  assert.equal(summary.missingPricing, true);
  assert.equal(summary.daily[0].missingPricing, true);
  assert.equal(summary.daily[0].byProvider.codex.missingPricing, true);
  assert.equal(summary.daily[0].byModel[0].models[0].missingPricing, true);
  assert.equal(summary.byProvider[0].missingPricing, true);
  assert.equal(summary.byModel[0].missingPricing, true);
  assert.equal(summary.byModel[1].missingPricing, false);
  assert.equal(summarizeUsage(parseCcusage(sliceCcusageDocument(collector, "2026-10-08"))).missingPricing, false);
  assert.deepEqual(parseCcusage(sliceCcusageDocument(collector, "2026-10-10")), []);
});

const app = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
const presentation = app.slice(app.indexOf("const usageSourceNames ="), app.indexOf("const HOT_USAGE_POLL_INTERVAL_MS"));
const formatting = app.slice(app.indexOf("function money("), app.indexOf("function relativeTime("));
const rendering = app.slice(app.indexOf("function recordTokens("), app.indexOf("function renderStatus("));
const dates = app.slice(app.indexOf("function shiftDate("), app.indexOf("function validDateInput("));

test("model formatting retains a reported subtotal without claiming pricing is complete", () => {
  assert.equal(runInNewContext(`${formatting}\nmodelSpend({ costUsd: 1.75, missingPricing: true });`), "$1.75+ · Pricing unavailable");
  assert.equal(runInNewContext(`${formatting}\nmodelSpend({ costUsd: 0, missingPricing: true });`), "Pricing unavailable");
  assert.equal(runInNewContext(`${formatting}\nmodelSpend({ costUsd: 0, missingPricing: false });`), "$0.00");
});

test("aggregation keeps missing pricing when the same model also has priced usage", () => {
  for (const missingFirst of [true, false]) {
    const records = parseCcusage({ daily: [true, false].map((first) => ({ date: first ? "2026-10-08" : "2026-10-09", agent: "codex", modelBreakdowns: [{ modelName: "mixed", cost: 1, missingPricing: first === missingFirst }] })) });
    const summary = summarizeUsage(records);
    assert.equal(summary.totalCostUsd, 2);
    assert.equal(summary.byModel[0].missingPricing, true);
    const bucket = runInNewContext(`${formatting}\n${dates}\n${rendering}\nusageBuckets(summarizeSelectedRecords(records), "week")[0];`, { records });
    assert.equal(bucket.costUsd, 2);
    assert.equal(bucket.missingPricing, true);
    assert.equal(bucket.byProvider.codex.missingPricing, true);
    assert.equal(bucket.byModel[0].models[0].missingPricing, true);
  }
});

for (const representation of ["day", "week", "month"]) {
  test(`${representation} rendering treats hinted free usage as complete pricing`, () => {
    const freeModel = "nvidia/nemotron-3-nano-30b-a3b:free";
    const records = parseCcusage({ totals: { unpricedModels: [freeModel] }, daily: [{ date: "2026-10-09", agent: "codex", modelBreakdowns: [
      { modelName: freeModel, inputTokens: 20, missingPricing: true },
      { modelName: "paid", cost: 1.75, inputTokens: 10 },
    ] }] }).map((record) => ({ ...record, hostId: "local" }));
    const usage = { records, from: "2026-10-09", to: "2026-10-09", providers: ["codex"], hosts: [{ hostId: "local", status: "ok", usable: true }] };
    const elements = new Map<string, { textContent: string; innerHTML: string; hidden: boolean }>();
    const get = (selector: string) => {
      if (!elements.has(selector)) elements.set(selector, { textContent: "", innerHTML: "", hidden: false });
      return elements.get(selector)!;
    };
    const context = {
      usage, state: { range: "relative-7", modelsRange: "selected", representation, days: 1, chartScrollLeft: 0, hostSelections: new Map(), sourceSelections: new Map() },
      document: { querySelector: () => null, querySelectorAll: () => [] },
      $: (selector: string) => Object.assign(get(selector), { querySelectorAll: () => [], setAttribute() {}, classList: { add() {} }, showModal() {} }),
      escapeHtml: String, closeHostStatusPopover() {}, bindChartTooltips() {}, activeChartTooltip: null, activeQuotaTooltip: null, activeModelDetails: null,
    };
    runInNewContext(`${presentation}\n${formatting}\n${dates}\n${rendering}\nrenderUsage(usage);`, context);
    assert.equal(get("#usage-total").textContent, "$1.75");
    assert.equal(get("#usage-average").hidden, true);
    assert.equal(get("#today-total").textContent, "$1.75");
    assert.equal(get("#pricing-status").hidden, true);
    assert.match(get("#models-list").innerHTML, /nemotron-3-nano-30b-a3b:free.*\$0\.00/);
    assert.doesNotMatch(get("#models-list").innerHTML, /Pricing unavailable/);
    assert.doesNotMatch(get("#usage-chart").innerHTML, /Pricing unavailable|\$[\d.]+\+|chart-average-line/);
    runInNewContext(`openUsageDetails(usageBuckets(summarizeSelectedRecords(usage.records), "${representation}")[0], "${representation}");`, context);
    assert.doesNotMatch(get("#day-details-content").innerHTML, /Pricing unavailable|\$[\d.]+\+/);
  });

  test(`${representation} rendering retains pricing warnings in totals, models, charts, and details`, () => {
    const records = parseCcusage(collector).map((record) => ({ ...record, hostId: record.missingPricing ? "unpriced" : "priced" }));
    const usage = { records, from: "2026-10-08", to: "2026-10-09", providers: ["codex"], hosts: ["priced", "unpriced"].map((hostId) => ({ hostId, status: "ok", usable: true })) };
    const elements = new Map<string, { textContent: string; innerHTML: string; hidden: boolean }>();
    const get = (selector: string) => {
      if (!elements.has(selector)) elements.set(selector, { textContent: "", innerHTML: "", hidden: false });
      return elements.get(selector)!;
    };
    const state = { range: "relative-7", modelsRange: "selected", representation, days: 2, chartScrollLeft: 0, hostSelections: new Map(), sourceSelections: new Map() };
    const context = {
      usage, state, document: { querySelector: () => null, querySelectorAll: () => [] },
      $: (selector: string) => Object.assign(get(selector), { querySelectorAll: () => [], setAttribute() {}, classList: { add() {} }, showModal() {} }),
      escapeHtml: String, closeHostStatusPopover() {}, bindChartTooltips() {}, activeChartTooltip: null, activeQuotaTooltip: null, activeModelDetails: null,
    };
    runInNewContext(`${presentation}\n${formatting}\n${dates}\n${rendering}\nrenderUsage(usage);`, context);
    assert.equal(get("#usage-total").textContent, "$1.75+");
    // Two days are less than a week or a month, so only the daily view has an average.
    assert.equal(get("#usage-average").hidden, representation !== "day");
    if (representation === "day") assert.equal(get("#usage-average-value").textContent, "$0.88+");
    assert.equal(get("#today-total").textContent, "$0.00+");
    assert.equal(get("#pricing-status").hidden, false);
    assert.match(get("#pricing-status").textContent, /reported costs only/);
    assert.match(get("#models-list").innerHTML, /unknown-price.*Pricing unavailable/);
    assert.match(get("#models-list").innerHTML, /free.*\$0\.00/);
    assert.match(get("#usage-chart").innerHTML, /aria-label="[^"]*\+, Pricing unavailable/);
    assert.match(get("#usage-chart").innerHTML, representation === "day" ? /\$0\.00\+.*Pricing unavailable/ : /\$1\.75\+.*Pricing unavailable/);
    if (representation === "day") assert.match(get("#usage-chart").innerHTML, /class="chart-average-point" style="left:75%;bottom:43\.75%"/);
    else assert.doesNotMatch(get("#usage-chart").innerHTML, /chart-average-line/);
    runInNewContext(`openUsageDetails(usageBuckets(filterUsageByHosts(usage, new Set(["priced", "unpriced"])), "${representation}").at(-1), "${representation}");`, context);
    assert.match(get("#day-details-summary").innerHTML, representation === "day" ? /\$0\.00\+/ : /\$1\.75\+/);
    assert.match(get("#day-details-content").innerHTML, /unknown-price.*Pricing unavailable/);
    assert.match(get("#day-details-content").innerHTML, representation === "day" ? /detail-group-total">\$0\.00\+ · / : /detail-group-total">\$1\.75\+ · /);
    if (representation !== "day") assert.match(get("#day-details-content").innerHTML, /2026-10-09.*\$0\.00\+/);
    state.hostSelections.set("unpriced", false);
    runInNewContext("renderUsage(usage);", context);
    assert.equal(get("#pricing-status").hidden, true);
    assert.equal(get("#usage-total").textContent, "$1.75");
    if (representation === "day") assert.equal(get("#usage-average-value").textContent, "$0.88");
    assert.equal(get("#today-total").textContent, "$0.00");
    assert.doesNotMatch(get("#models-list").innerHTML, /Pricing unavailable/);
    state.hostSelections.set("priced", false);
    runInNewContext("renderUsage(usage);", context);
    assert.equal(get("#usage-total").textContent, "$0.00");
    if (representation === "day") assert.equal(get("#usage-average-value").textContent, "$0.00");
    assert.doesNotMatch(get("#usage-chart").innerHTML, /chart-average-line/);
    assert.equal(get("#pricing-status").hidden, true);
  });
}

test("usage details list providers by shown spend, highest first, with token count breaking ties", () => {
  const record = (agent: string, modelName: string, cost: number, inputTokens: number) => ({ date: "2026-10-09", agent, modelBreakdowns: [{ modelName, cost, inputTokens }] });
  const records = parseCcusage({ daily: [record("codex", "small", 1, 10), record("claude", "big-a", 3, 10), record("claude", "big-b", 3, 10), record("grok", "tie-few", 1, 5), record("opencode", "tie-many", 1, 50), record("hermes", "float-a", 0.1, 1), record("hermes", "float-b", 0.2, 1), record("gemini", "float-c", 0.3, 9), record("alpha", "under-half", 0.14, 10), record("beta", "half-cent", 0.145, 5)] })
    .map((item) => ({ ...item, hostId: "local" }));
  const usage = { records, from: "2026-10-09", to: "2026-10-09", providers: ["codex", "claude", "grok", "opencode", "hermes", "gemini", "alpha", "beta"], hosts: [{ hostId: "local", status: "ok", usable: true }] };
  const elements = new Map<string, { textContent: string; innerHTML: string; hidden: boolean }>();
  const get = (selector: string) => {
    if (!elements.has(selector)) elements.set(selector, { textContent: "", innerHTML: "", hidden: false });
    return elements.get(selector)!;
  };
  const context = {
    usage, state: { range: "relative-7", modelsRange: "selected", representation: "day", days: 1, chartScrollLeft: 0, hostSelections: new Map(), sourceSelections: new Map() },
    document: { querySelector: () => null, querySelectorAll: () => [] },
    $: (selector: string) => Object.assign(get(selector), { querySelectorAll: () => [], setAttribute() {}, classList: { add() {} }, showModal() {} }),
    escapeHtml: String, closeHostStatusPopover() {}, bindChartTooltips() {}, activeChartTooltip: null, activeQuotaTooltip: null, activeModelDetails: null,
  };
  runInNewContext(`${presentation}\n${formatting}\n${dates}\n${rendering}\nopenUsageDetails(usageBuckets(summarizeSelectedRecords(usage.records), "day")[0], "day");`, context);
  const totals = Array.from(get("#day-details-content").innerHTML.matchAll(/detail-group-total">([^<]+)</g), (match) => match[1]);
  // 0.1 + 0.2 sums just above 0.3, but both show $0.30, so tokens decide.
  // 0.145 shows as $0.15, so it sorts above $0.14 despite fewer tokens.
  assert.deepEqual(totals, ["$6.00 · 20 tokens", "$1.00 · 50 tokens", "$1.00 · 10 tokens", "$1.00 · 5 tokens", "$0.30 · 9 tokens", "$0.30 · 2 tokens", "$0.15 · 5 tokens", "$0.14 · 10 tokens"]);
});

test("the average is per day, week or month, counting partial periods by their share", () => {
  const calendar = app.slice(app.indexOf("function calendarDate("), app.indexOf("function isOpenRouterUsageSource("));
  const periods = (from: string, to: string, representation: string) => runInNewContext(`${calendar}\nusageRangePeriodCount(from, to, representation)`, { from, to, representation }) as number;
  assert.equal(periods("2026-01-01", "2026-12-31", "month"), 12);
  assert.equal(periods("2026-01-01", "2026-12-31", "day"), 365);
  assert.equal(periods("2026-10-01", "2026-10-31", "month"), 1);
  assert.equal(periods("2026-10-03", "2026-10-09", "week"), 1);
  assert.equal(periods("2028-01-01", "2028-02-29", "month"), 2);
  assert.ok(Math.abs(periods("2026-01-01", "2026-02-14", "month") - 1.5) < 1e-9);
  assert.equal(periods("2026-10-09", "2026-10-03", "month"), 0);
  // Exact, or $3.28 over it would round to $1.02 instead of $1.03.
  assert.equal(periods("2027-01-01", "2027-04-06", "month"), 3.2);
  // The last point takes the header's average, whatever its own sum would round to.
  const points = runInNewContext(`${calendar}\nusageRunningAverages(from, buckets, "day", .025)`, { from: "2026-10-01", buckets: [{ to: "2026-10-01", costUsd: .039 }, { to: "2026-10-02", costUsd: .011 }] }) as Array<{ amount: number; soFar: boolean }>;
  assert.deepEqual(points.map(({ amount, soFar }) => [amount, soFar]), [[.039, false], [.025, false]]);
});

test("daily average hides for single-day calendar presets and unknown multi-day totals", () => {
  const render = (usage: unknown, range: string) => {
    const elements = new Map<string, { textContent: string; innerHTML: string; hidden: boolean }>();
    const get = (selector: string) => {
      if (!elements.has(selector)) elements.set(selector, { textContent: "", innerHTML: "", hidden: false });
      return elements.get(selector)!;
    };
    const context = {
      usage, state: { range, modelsRange: "selected", representation: "day", days: 1, chartScrollLeft: 0, hostSelections: new Map(), sourceSelections: new Map() },
      document: { querySelector: () => null, querySelectorAll: () => [] },
      $: (selector: string) => Object.assign(get(selector), { querySelectorAll: () => [], setAttribute() {}, classList: { add() {} }, showModal() {} }),
      escapeHtml: String, closeHostStatusPopover() {}, bindChartTooltips() {}, activeChartTooltip: null, activeQuotaTooltip: null, activeModelDetails: null,
    };
    runInNewContext(`${presentation}\n${formatting}\n${dates}\n${rendering}\nrenderUsage(usage);`, context);
    return get;
  };
  const singleDay = render({
    records: parseCcusage({ daily: [{ date: "2026-10-01", agent: "codex", modelBreakdowns: [{ modelName: "paid", cost: 4, inputTokens: 10 }] }] }).map((record) => ({ ...record, hostId: "local" })),
    from: "2026-10-01", to: "2026-10-01", providers: ["codex"], hosts: [{ hostId: "local", status: "ok", usable: true }],
  }, "calendar-month");
  assert.equal(singleDay("#usage-total").textContent, "$4.00");
  assert.equal(singleDay("#usage-total-caption").textContent, "This month");
  assert.equal(singleDay("#usage-average").hidden, true);
  assert.doesNotMatch(singleDay("#usage-chart").innerHTML, /chart-average-line/);

  const unknown = render({
    records: [], from: "2026-10-08", to: "2026-10-09", providers: ["codex"], hosts: [{ hostId: "offline", status: "error", usable: true }],
  }, "relative-7");
  assert.equal(unknown("#usage-total").textContent, "—");
  assert.equal(unknown("#usage-average").hidden, true);
  assert.doesNotMatch(unknown("#usage-chart").innerHTML, /chart-average-line/);
});

test("daily average and reference line hide when any selected host has incomplete coverage", () => {
  const render = (usage: unknown, hostSelections: Array<[string, boolean]> = []) => {
    const elements = new Map<string, { textContent: string; innerHTML: string; hidden: boolean }>();
    const get = (selector: string) => {
      if (!elements.has(selector)) elements.set(selector, { textContent: "", innerHTML: "", hidden: false });
      return elements.get(selector)!;
    };
    const context = {
      usage, state: { range: "relative-7", modelsRange: "selected", representation: "day", days: 7, chartScrollLeft: 0, hostSelections: new Map(hostSelections), sourceSelections: new Map() },
      document: { querySelector: () => null, querySelectorAll: () => [] },
      $: (selector: string) => Object.assign(get(selector), { querySelectorAll: () => [], setAttribute() {}, classList: { add() {} }, showModal() {} }),
      escapeHtml: String, closeHostStatusPopover() {}, bindChartTooltips() {}, activeChartTooltip: null, activeQuotaTooltip: null, activeModelDetails: null,
    };
    runInNewContext(`${presentation}\n${formatting}\n${dates}\n${rendering}\nrenderUsage(usage);`, context);
    return get;
  };
  const twoDayRecords = (hostId: string) => parseCcusage({
    daily: [
      { date: "2026-10-08", agent: "codex", modelBreakdowns: [{ modelName: "paid", cost: 21, inputTokens: 10 }] },
      { date: "2026-10-09", agent: "codex", modelBreakdowns: [{ modelName: "paid", cost: 21, inputTokens: 10 }] },
    ],
  }).map((record) => ({ ...record, hostId }));

  const incomplete = render({
    records: twoDayRecords("local"), from: "2026-10-03", to: "2026-10-09", providers: ["codex"],
    hosts: [{ hostId: "local", status: "ok", usable: true, complete: false, missingDates: ["2026-10-03", "2026-10-04", "2026-10-05", "2026-10-06", "2026-10-07"] }],
  });
  assert.equal(incomplete("#usage-total").textContent, "$42.00");
  assert.equal(incomplete("#usage-average").hidden, true);
  assert.doesNotMatch(incomplete("#usage-chart").innerHTML, /chart-average-line/);

  const covered = render({
    records: twoDayRecords("local"), from: "2026-10-03", to: "2026-10-09", providers: ["codex"],
    hosts: [{ hostId: "local", status: "ok", usable: true, complete: true, missingDates: [] }],
  });
  assert.equal(covered("#usage-total").textContent, "$42.00");
  assert.equal(covered("#usage-average").hidden, false);
  assert.equal(covered("#usage-average-value").textContent, "$6.00");
  assert.match(covered("#usage-chart").innerHTML, /chart-average-line/);

  const multiHost = {
    records: [...twoDayRecords("complete-host"), ...twoDayRecords("partial-host")],
    from: "2026-10-03", to: "2026-10-09", providers: ["codex"],
    hosts: [
      { hostId: "complete-host", status: "ok", usable: true, complete: true },
      { hostId: "partial-host", status: "ok", usable: true, complete: false },
    ],
  };
  const bothSelected = render(multiHost);
  assert.equal(bothSelected("#usage-average").hidden, true);
  assert.doesNotMatch(bothSelected("#usage-chart").innerHTML, /chart-average-line/);
  const partialOff = render(multiHost, [["partial-host", false]]);
  assert.equal(partialOff("#usage-average").hidden, false);
  assert.equal(partialOff("#usage-average-value").textContent, "$6.00");
  assert.match(partialOff("#usage-chart").innerHTML, /chart-average-line/);

  const noProviders = render({
    records: [], from: "2026-10-03", to: "2026-10-09", providers: [],
    hosts: [{ hostId: "local", status: "ok", usable: true, complete: false }],
  });
  assert.equal(noProviders("#usage-total").textContent, "$0.00");
  assert.equal(noProviders("#usage-average").hidden, false);
  assert.equal(noProviders("#usage-average-value").textContent, "$0.00");
});

test("OpenRouter-only ranges keep daily average and chart line when ccusage snapshots are incomplete", () => {
  const openRouterId = `openrouter-${"a".repeat(24)}`;
  const sevenDayRecords = (provider: string, dailyCost: number) => parseCcusage({
    daily: Array.from({ length: 7 }, (_, index) => ({
      date: `2026-10-0${index + 3}`,
      agent: provider,
      modelBreakdowns: [{ modelName: "paid", cost: dailyCost, inputTokens: 10 }],
    })),
  }).map((record) => ({ ...record, hostId: "local" }));
  const render = (usage: unknown, sourceSelections: Array<[string, boolean]> = [], modelsRange = "selected", hostSelections: Array<[string, boolean]> = []) => {
    const elements = new Map<string, { textContent: string; innerHTML: string; hidden: boolean }>();
    const get = (selector: string) => {
      if (!elements.has(selector)) elements.set(selector, { textContent: "", innerHTML: "", hidden: false });
      return elements.get(selector)!;
    };
    const context = {
      usage, state: { range: "relative-7", modelsRange, representation: "day", days: 7, chartScrollLeft: 0, hostSelections: new Map(hostSelections), sourceSelections: new Map(sourceSelections) },
      document: { querySelector: () => null, querySelectorAll: () => [] },
      $: (selector: string) => Object.assign(get(selector), { querySelectorAll: () => [], setAttribute() {}, classList: { add() {} }, showModal() {} }),
      escapeHtml: String, closeHostStatusPopover() {}, bindChartTooltips() {}, activeChartTooltip: null, activeQuotaTooltip: null, activeModelDetails: null,
    };
    runInNewContext(`${presentation}\n${formatting}\n${dates}\n${rendering}\nrenderUsage(usage);`, context);
    return get;
  };
  const openRouterOnly = render({
    records: sevenDayRecords(openRouterId, 6),
    from: "2026-10-03", to: "2026-10-09",
    providers: [openRouterId],
    sources: [{ provider: openRouterId, complete: true, snapshotCoverage: false }],
    sourceLabels: { [openRouterId]: "Home" },
    hosts: [{ hostId: "local", status: "ok", usable: true, complete: false, missingDates: ["2026-10-03"] }],
  });
  assert.equal(openRouterOnly("#usage-total").textContent, "$42.00");
  assert.equal(openRouterOnly("#usage-average").hidden, false);
  assert.equal(openRouterOnly("#usage-average-value").textContent, "$6.00");
  assert.equal(openRouterOnly("#today-total").textContent, "$6.00");
  assert.equal(openRouterOnly("#today-caption").textContent, "Today so far");
  assert.match(openRouterOnly("#usage-chart").innerHTML, /chart-average-line/);

  const mixedUsage = {
    records: [...sevenDayRecords("codex", 1), ...sevenDayRecords(openRouterId, 6)],
    from: "2026-10-03", to: "2026-10-09",
    providers: ["codex", openRouterId],
    sources: [
      { provider: "codex", complete: true, snapshotCoverage: true },
      { provider: openRouterId, complete: true, snapshotCoverage: false },
    ],
    sourceLabels: { [openRouterId]: "Home" },
    hosts: [{ hostId: "local", status: "ok", usable: true, complete: false, missingDates: ["2026-10-03"] }],
  };
  const bothOn = render(mixedUsage);
  assert.equal(bothOn("#usage-average").hidden, true);
  assert.doesNotMatch(bothOn("#usage-chart").innerHTML, /chart-average-line/);
  const codexOff = render(mixedUsage, [["codex", false]]);
  assert.equal(codexOff("#usage-total").textContent, "$42.00");
  assert.equal(codexOff("#usage-average").hidden, false);
  assert.equal(codexOff("#usage-average-value").textContent, "$6.00");
  assert.match(codexOff("#usage-chart").innerHTML, /chart-average-line/);

  // Partial OpenRouter coverage hides average and line even when ccusage host.complete is true.
  const partialOpenRouterBase = {
    records: sevenDayRecords(openRouterId, 21).slice(5),
    from: "2026-10-03", to: "2026-10-09",
    providers: [openRouterId],
    sourceLabels: { [openRouterId]: "Home" },
  };
  for (const hostComplete of [false, true]) {
    for (const sources of [[{ provider: openRouterId, complete: false, snapshotCoverage: false }], undefined]) {
      const partial = render({
        ...partialOpenRouterBase,
        ...(sources ? { sources } : {}),
        hosts: [{ hostId: "local", status: "ok", usable: true, complete: hostComplete }],
      });
      assert.equal(partial("#usage-total").textContent, "$42.00");
      assert.equal(partial("#usage-average").hidden, true);
      assert.doesNotMatch(partial("#usage-chart").innerHTML, /chart-average-line/);
    }
  }

  // Missing dates from before OpenRouter's stored history starts do not hide the average.
  const sinceStart = render({
    ...partialOpenRouterBase, sources: [{ provider: openRouterId, complete: false, completeSinceStart: true, snapshotCoverage: false }],
    hosts: [{ hostId: "local", status: "ok", usable: true, complete: true }],
  });
  assert.equal(sinceStart("#usage-average").hidden, false);
  assert.equal(sinceStart("#usage-average-value").textContent, "$6.00");
  assert.match(sinceStart("#usage-chart").innerHTML, /chart-average-line/);

  // Mixed selection with healthy ccusage host still hides average when OpenRouter is partial, and toggling OpenRouter off restores Codex.
  const mixedPartialOpenRouter = {
    records: [...sevenDayRecords("codex", 1), ...sevenDayRecords(openRouterId, 21).slice(5)],
    from: "2026-10-03", to: "2026-10-09",
    providers: ["codex", openRouterId],
    sources: [
      { provider: "codex", complete: true, snapshotCoverage: true },
      { provider: openRouterId, complete: false, snapshotCoverage: false },
    ],
    sourceLabels: { [openRouterId]: "Home" },
    hosts: [{ hostId: "local", status: "ok", usable: true, complete: true }],
  };
  const mixedPartialOn = render(mixedPartialOpenRouter);
  assert.equal(mixedPartialOn("#usage-average").hidden, true);
  assert.doesNotMatch(mixedPartialOn("#usage-chart").innerHTML, /chart-average-line/);
  const openRouterOff = render(mixedPartialOpenRouter, [[openRouterId, false]]);
  assert.equal(openRouterOff("#usage-total").textContent, "$7.00");
  assert.equal(openRouterOff("#usage-average").hidden, false);
  assert.equal(openRouterOff("#usage-average-value").textContent, "$1.00");
  assert.match(openRouterOff("#usage-chart").innerHTML, /chart-average-line/);

  // OpenRouter refresh failure marks source incomplete and hides average and line.
  const refreshFailed = render({
    records: sevenDayRecords(openRouterId, 6),
    from: "2026-10-03", to: "2026-10-09",
    providers: [openRouterId],
    sources: [{ provider: openRouterId, complete: false, snapshotCoverage: false, error: "One or more OpenRouter usage keys could not be refreshed" }],
    sourceLabels: { [openRouterId]: "Home" },
    error: "One or more OpenRouter usage keys could not be refreshed",
    hosts: [{ hostId: "local", status: "ok", usable: true, complete: true }],
  });
  assert.equal(refreshFailed("#usage-average").hidden, true);
  assert.doesNotMatch(refreshFailed("#usage-chart").innerHTML, /chart-average-line/);

  // Covered OpenRouter-only zero-spend range (empty snapshots) is a known $0.00/day even when ccusage host.complete is false.
  const coveredZero = render({
    records: [],
    from: "2026-10-03", to: "2026-10-09",
    providers: [openRouterId],
    sources: [{ provider: openRouterId, complete: true, snapshotCoverage: false }],
    sourceLabels: { [openRouterId]: "Home" },
    hosts: [{ hostId: "local", status: "ok", usable: true, complete: false, missingDates: ["2026-10-03"] }],
  });
  assert.equal(coveredZero("#usage-total").textContent, "$0.00");
  assert.equal(coveredZero("#usage-average").hidden, false);
  assert.equal(coveredZero("#usage-average-value").textContent, "$0.00");
  assert.equal(coveredZero("#today-total").textContent, "$0.00");
  assert.equal(coveredZero("#today-caption").textContent, "Today so far");
  assert.doesNotMatch(coveredZero("#usage-chart").innerHTML, /chart-average-line/);

  // Missing dates from before the stored history starts leave a zero known too.
  const zeroSinceStart = render({
    records: [], from: "2026-10-03", to: "2026-10-09", providers: [openRouterId],
    sources: [{ provider: openRouterId, complete: false, completeSinceStart: true, lastDateComplete: true, snapshotCoverage: false }],
    sourceLabels: { [openRouterId]: "Home" },
    hosts: [{ hostId: "local", status: "ok", usable: true, complete: false, missingDates: ["2026-10-03"] }],
  });
  assert.equal(zeroSinceStart("#usage-total").textContent, "$0.00");
  assert.equal(zeroSinceStart("#usage-average-value").textContent, "$0.00");
  assert.equal(zeroSinceStart("#usage-average").hidden, false);

  const coveredZeroNoUsableHost = render({
    records: [],
    from: "2026-10-03", to: "2026-10-09",
    providers: [openRouterId],
    sources: [{ provider: openRouterId, complete: true, snapshotCoverage: false }],
    sourceLabels: { [openRouterId]: "Home" },
    hosts: [{ hostId: "local", status: "error", usable: false, complete: false }],
  });
  assert.equal(coveredZeroNoUsableHost("#usage-total").textContent, "$0.00");
  assert.equal(coveredZeroNoUsableHost("#usage-average").hidden, false);
  assert.equal(coveredZeroNoUsableHost("#usage-average-value").textContent, "$0.00");
  assert.equal(coveredZeroNoUsableHost("#today-total").textContent, "$0.00");
  assert.equal(coveredZeroNoUsableHost("#today-caption").textContent, "Today so far");

  const uncoveredZero = render({
    records: [],
    from: "2026-10-03", to: "2026-10-09",
    providers: [openRouterId],
    sources: [{ provider: openRouterId, complete: false, snapshotCoverage: false }],
    sourceLabels: { [openRouterId]: "Home" },
    hosts: [{ hostId: "local", status: "ok", usable: true, complete: false, missingDates: ["2026-10-03"] }],
  });
  assert.equal(uncoveredZero("#usage-total").textContent, "—");
  assert.equal(uncoveredZero("#usage-average").hidden, true);
  assert.equal(uncoveredZero("#today-total").textContent, "—");
  assert.doesNotMatch(uncoveredZero("#usage-chart").innerHTML, /chart-average-line/);

  // A healthy ccusage host cannot vouch for an OpenRouter source that is missing coverage.
  const healthyHost = [{ hostId: "local", status: "ok", usable: true, complete: true }];
  const incompleteOpenRouter = { provider: openRouterId, complete: false, snapshotCoverage: false };
  const completeCodex = { provider: "codex", complete: true, snapshotCoverage: true };
  const range = { from: "2026-10-03", to: "2026-10-09", sourceLabels: { [openRouterId]: "Home" }, hosts: healthyHost };
  for (const [providers, sources] of [
    [[openRouterId], [incompleteOpenRouter]],
    [["codex", openRouterId], [completeCodex, incompleteOpenRouter]],
    [[openRouterId, "codex"], [incompleteOpenRouter, completeCodex]],
  ]) {
    const empty = render({ ...range, records: [], providers, sources });
    assert.equal(empty("#usage-total").textContent, "—");
    assert.equal(empty("#today-total").textContent, "—");
    assert.equal(empty("#today-caption").textContent, "Today so far");
    const emptyToday = render({ ...range, records: sevenDayRecords(openRouterId, 6).slice(0, 6), providers, sources }, [], "today");
    assert.equal(emptyToday("#usage-total").textContent, "$36.00");
    assert.equal(emptyToday("#today-total").textContent, "—");
    assert.match(emptyToday("#models-list").innerHTML, /Today's usage is unavailable/);
  }
  const mixedToday = render({ ...range, records: sevenDayRecords("codex", 1), providers: ["codex", openRouterId], sources: [completeCodex, incompleteOpenRouter] }, [], "today");
  assert.equal(mixedToday("#today-total").textContent, "$1.00");
  assert.equal(mixedToday("#today-caption").textContent, "Today so far · partial");
  assert.equal(mixedToday("#models-status").hidden, false);
  const healthyCodexZero = render({ ...range, records: [], providers: ["codex", openRouterId], sources: [completeCodex, incompleteOpenRouter] }, [[openRouterId, false]]);
  assert.equal(healthyCodexZero("#usage-total").textContent, "$0.00");
  assert.equal(healthyCodexZero("#today-total").textContent, "$0.00");
  assert.equal(healthyCodexZero("#today-caption").textContent, "Today so far");

  // An older OpenRouter gap leaves a fully fetched today exact, while the range stays incomplete.
  const olderGap = { provider: openRouterId, complete: false, lastDateComplete: true, snapshotCoverage: false };
  const olderGapSpend = render({ ...range, records: sevenDayRecords("codex", 1), providers: ["codex", openRouterId], sources: [completeCodex, olderGap] }, [], "today");
  assert.equal(olderGapSpend("#today-total").textContent, "$1.00");
  assert.equal(olderGapSpend("#today-caption").textContent, "Today so far");
  assert.equal(olderGapSpend("#models-status").hidden, true);
  assert.equal(olderGapSpend("#usage-average").hidden, true);
  const olderGapZero = render({ ...range, records: [], providers: [openRouterId], sources: [olderGap] }, [], "today");
  assert.equal(olderGapZero("#usage-total").textContent, "—");
  assert.equal(olderGapZero("#today-total").textContent, "$0.00");
  assert.equal(olderGapZero("#today-caption").textContent, "Today so far");
  assert.match(olderGapZero("#models-list").innerHTML, /No model usage today/);

  // OpenRouter usage belongs to the local host, so its gaps matter only while that host is part of the view.
  const remoteCodex = sevenDayRecords("codex", 1).map((record) => ({ ...record, hostId: "remote" }));
  const remoteHost = { hostId: "remote", status: "ok", usable: true, local: false, complete: true };
  const localHost = { hostId: "local", status: "ok", usable: true, local: true, complete: true };
  const twoHosts = { ...range, records: remoteCodex, providers: ["codex", openRouterId], sources: [completeCodex, incompleteOpenRouter], hosts: [localHost, remoteHost] };
  const localDown = { ...twoHosts, hosts: [{ ...localHost, status: "error", usable: false }, remoteHost] };
  // The choice to leave out the local host still holds after that host becomes unusable.
  for (const remoteOnly of [render(twoHosts, [], "today", [["local", false]]), render(localDown, [], "today", [["local", false]])]) {
    assert.equal(remoteOnly("#today-total").textContent, "$1.00");
    assert.equal(remoteOnly("#today-caption").textContent, "Today so far");
    assert.equal(remoteOnly("#usage-average").hidden, false);
    assert.match(remoteOnly("#usage-chart").innerHTML, /chart-average-line/);
  }
  for (const view of [render(twoHosts, [], "today"), render(localDown, [], "today"), render(localDown, [], "today", [["local", true]])]) {
    assert.equal(view("#today-caption").textContent, "Today so far · partial");
    assert.equal(view("#usage-average").hidden, true);
  }
});

test("Cursor-only imports keep daily average after mergeUsageSources while Grok Build and Cursor errors honor coverage", () => {
  const sevenDayRecords = (provider: string, dailyCost: number) => parseCcusage({
    daily: Array.from({ length: 7 }, (_, index) => ({
      date: `2026-10-0${index + 3}`,
      agent: provider,
      modelBreakdowns: [{ modelName: "paid", cost: dailyCost, inputTokens: 10 }],
    })),
  }).map((record) => ({ ...record, hostId: "local" }));
  const renderMerged = (rawUsage: unknown, sourceSelections: Array<[string, boolean]> = []) => {
    const elements = new Map<string, { textContent: string; innerHTML: string; hidden: boolean }>();
    const get = (selector: string) => {
      if (!elements.has(selector)) elements.set(selector, { textContent: "", innerHTML: "", hidden: false });
      return elements.get(selector)!;
    };
    const context = {
      rawUsage, state: { range: "relative-7", modelsRange: "selected", representation: "day", days: 7, chartScrollLeft: 0, hostSelections: new Map(), sourceSelections: new Map(sourceSelections) },
      document: { querySelector: () => null, querySelectorAll: () => [] },
      $: (selector: string) => Object.assign(get(selector), { querySelectorAll: () => [], setAttribute() {}, classList: { add() {} }, showModal() {} }),
      escapeHtml: String, closeHostStatusPopover() {}, bindChartTooltips() {}, activeChartTooltip: null, activeQuotaTooltip: null, activeModelDetails: null,
    };
    runInNewContext(`${presentation}\n${formatting}\n${dates}\n${rendering}\nrenderUsage(mergeUsageSources(rawUsage));`, context);
    return get;
  };

  const cursorOnly = renderMerged({
    records: sevenDayRecords("cursor", 6),
    from: "2026-10-03", to: "2026-10-09",
    providers: ["cursor"],
    sources: [{ provider: "cursor", complete: true, snapshotCoverage: false }],
    hosts: [{ hostId: "local", status: "ok", usable: true, complete: false, missingDates: ["2026-10-03"] }],
  });
  assert.equal(cursorOnly("#usage-total").textContent, "$42.00");
  assert.equal(cursorOnly("#usage-average").hidden, false);
  assert.equal(cursorOnly("#usage-average-value").textContent, "$6.00");
  assert.match(cursorOnly("#usage-chart").innerHTML, /chart-average-line/);

  const cursorWithCodexOff = renderMerged({
    records: [...sevenDayRecords("codex", 1), ...sevenDayRecords("cursor", 6)],
    from: "2026-10-03", to: "2026-10-09",
    providers: ["codex", "cursor"],
    sources: [
      { provider: "codex", complete: true, snapshotCoverage: true },
      { provider: "cursor", complete: true, snapshotCoverage: false },
    ],
    hosts: [{ hostId: "local", status: "ok", usable: true, complete: false, missingDates: ["2026-10-03"] }],
  }, [["codex", false]]);
  assert.equal(cursorWithCodexOff("#usage-total").textContent, "$42.00");
  assert.equal(cursorWithCodexOff("#usage-average").hidden, false);
  assert.equal(cursorWithCodexOff("#usage-average-value").textContent, "$6.00");
  assert.match(cursorWithCodexOff("#usage-chart").innerHTML, /chart-average-line/);

  const cursorAndGrok = renderMerged({
    records: [...sevenDayRecords("cursor", 6), ...sevenDayRecords("grok", 2)],
    from: "2026-10-03", to: "2026-10-09",
    providers: ["cursor", "grok"],
    sources: [
      { provider: "cursor", complete: true, snapshotCoverage: false },
      { provider: "grok", complete: true, snapshotCoverage: true },
    ],
    hosts: [{ hostId: "local", status: "ok", usable: true, complete: false, missingDates: ["2026-10-03"] }],
  });
  assert.equal(cursorAndGrok("#usage-average").hidden, true);
  assert.doesNotMatch(cursorAndGrok("#usage-chart").innerHTML, /chart-average-line/);

  const cursorError = renderMerged({
    records: sevenDayRecords("cursor", 6),
    from: "2026-10-03", to: "2026-10-09",
    providers: ["cursor"],
    sources: [{ provider: "cursor", complete: false, snapshotCoverage: false, error: "Cursor costs unavailable" }],
    hosts: [{ hostId: "local", status: "ok", usable: true, complete: true }],
  });
  assert.equal(cursorError("#usage-average").hidden, true);
  assert.doesNotMatch(cursorError("#usage-chart").innerHTML, /chart-average-line/);

  const cursorErrorEmpty = renderMerged({
    records: [],
    from: "2026-10-03", to: "2026-10-09",
    providers: ["cursor"],
    sources: [{ provider: "cursor", complete: false, snapshotCoverage: false, error: "Cursor costs unavailable" }],
    hosts: [{ hostId: "local", status: "ok", usable: true, complete: true }],
  });
  assert.equal(cursorErrorEmpty("#usage-total").textContent, "—");
  assert.equal(cursorErrorEmpty("#today-total").textContent, "—");
});
