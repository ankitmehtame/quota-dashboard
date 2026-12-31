import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const app = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
const dates = app.slice(app.indexOf("function calendarDate("), app.indexOf("function formatTokens("));
const presentation = app.slice(app.indexOf("const usageSourceNames ="), app.indexOf("const HOT_USAGE_POLL_INTERVAL_MS"));
const axes = app.slice(app.indexOf("const todayOnly = selectedUsage.from"), app.indexOf("const usageTooltip ="));

function renderAxes(buckets: Array<{ from: string; costUsd: number }>) {
  const elements = new Map<string, { innerHTML: string }>();
  runInNewContext(`${dates}\n${presentation}\n${axes}`, {
    buckets, runningAverages: [], providers: [], selectedUsage: { from: buckets[0]?.from, to: buckets.at(-1)?.from }, escapeHtml: String, money: (value: number) => `$${value.toFixed(2)}`,
    $: (selector: string) => {
      if (!elements.has(selector)) elements.set(selector, { innerHTML: "" });
      return elements.get(selector);
    },
  });
  return elements;
}

test("chart axes clear safely when no hosts or records are selected", () => {
  const elements = renderAxes([]);
  assert.equal(elements.get("#chart-scale")!.innerHTML, "");
  assert.equal(elements.get("#chart-dates")!.innerHTML, "");
});

test("chart dollar ticks are round and dates include an intermediate tick", () => {
  // Dates in this year carry no year; the test must not depend on the year it runs in.
  const year = new Date().getFullYear();
  const elements = renderAxes([
    { from: `${year}-10-01`, costUsd: 12 },
    { from: `${year}-10-02`, costUsd: 20 },
    { from: `${year}-10-03`, costUsd: 8 },
  ]);
  assert.equal(elements.get("#chart-scale")!.innerHTML, "<span>$20</span><span>$15</span><span>$10</span><span>$5</span><span>$0</span>");
  assert.equal((elements.get("#chart-dates")!.innerHTML.match(/<span>/g) || []).length, 3);
  assert.match(elements.get("#chart-dates")!.innerHTML, />2 Oct</);
  // A date in another year names it.
  const single = renderAxes([{ from: `${year - 1}-10-01`, costUsd: 0 }]);
  assert.equal(single.get("#chart-dates")!.innerHTML, `<span>1 Oct ${year - 1}</span>`);
  assert.equal(single.get("#chart-scale")!.innerHTML, "");
});

test("the chart's scale uses round steps with four to six labels", () => {
  const axis = (highest: number) => runInNewContext(`${dates}\nusageAxis(highest)`, { highest }) as { max: number; intervals: number; labels: string[] };
  for (const [highest, labels] of [
    [1e-12, "$0.01 $0.00"],
    [0.004, "$0.01 $0.00"],
    [0.08, "$0.08 $0.06 $0.04 $0.02 $0.00"],
    [0.9, "$1.00 $0.75 $0.50 $0.25 $0.00"],
    [4.2, "$5 $4 $3 $2 $1 $0"],
    [8, "$10.00 $7.50 $5.00 $2.50 $0.00"],
    [10.01, "$15 $10 $5 $0"],
    [18, "$20 $15 $10 $5 $0"],
    [20, "$20 $15 $10 $5 $0"],
    [42, "$50 $40 $30 $20 $10 $0"],
    [95, "$100 $75 $50 $25 $0"],
    [110, "$150 $100 $50 $0"],
    [180, "$200 $150 $100 $50 $0"],
    [387.42, "$400 $300 $200 $100 $0"],
    [950, "$1,000 $750 $500 $250 $0"],
    [4138.4, "$5,000 $4,000 $3,000 $2,000 $1,000 $0"],
  ] as Array<[number, string]>) assert.equal(axis(highest).labels.join(" "), labels, String(highest));
  // The top is never below the tallest bar, and from a few cents up there are always four to six labels.
  for (let highest = 0.03; highest < 100_000; highest *= 1.01) {
    const { max, intervals, labels } = axis(highest);
    assert.ok(max >= highest * (1 - 1e-9), String(highest));
    assert.ok(intervals >= 3 && intervals <= 5 && labels.length === intervals + 1, String(highest));
  }
  for (const none of [0, 1e15, 1e307, Number.NaN, Number.POSITIVE_INFINITY]) assert.equal(axis(none).labels.length, 0);
});

test("dashboard has one period control, no promotional hero, and settings sections", () => {
  const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
  // The page heading is for screen readers only; the quota rows start right under the top bar.
  assert.match(html, /<h1 class="visually-hidden" id="quota-heading">Your AI accounts<\/h1>/);
  assert.doesNotMatch(html, /dashboard-heading/);
  assert.match(html, /<header class="topbar">[\s\S]*id="account-summary"[\s\S]*<\/header>/);
  // Source and machine filters sit under the chart, after the data they filter.
  assert.ok(html.indexOf('id="usage-chart"') < html.indexOf('class="chart-filters"'));
  assert.ok(html.indexOf('class="chart-filters"') < html.indexOf('class="chart-legend"') && html.indexOf('class="chart-legend"') < html.indexOf('id="usage-hosts"'));
  assert.equal((html.match(/id="usage-range"/g) || []).length, 1);
  assert.doesNotMatch(html, /class="hero"|class="live-dot"|id="now-time"|id="last-refresh"/);
  assert.doesNotMatch(html, /manage-button|Manage providers/i);
  assert.doesNotMatch(html, /pacing-key|The fill shows quota used/);
  assert.doesNotMatch(html, /<details/);
  for (const section of ["appearance", "sources", "usage"]) assert.match(html, new RegExp(`data-settings-section="${section}"`));
  assert.match(html, /<section id="settings-panel-usage"[^>]*>\s*<h3 class="settings-panel-title">Import Grok usage<\/h3>\s*<div id="usage-import-settings"[^>]*><\/div>\s*<h3 class="settings-panel-title settings-panel-title-next">Load older usage<\/h3>\s*<div id="usage-cold-settings"/);
});

test("tooltip and machine-status backgrounds use the shared raised surface", () => {
  const styles = readFileSync(new URL("../public/styles.css", import.meta.url), "utf8");
  assert.doesNotMatch(styles, /#202925/i);
  for (const selector of ["chart-tooltip", "quota-now-tooltip", "usage-host-status-popover"]) {
    const rules = [...styles.matchAll(new RegExp(`\\.${selector}\\s*\\{([^}]*)\\}`, "g"))];
    assert.ok(rules.length > 0);
    for (const rule of rules) {
      if (/background:/.test(rule[1])) assert.match(rule[1], /background:\s*var\(--surface-raised\)/);
    }
  }
});

test("period and grouping use the same custom menu controls", () => {
  const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
  const controls = html.slice(html.indexOf('<div class="usage-controls">'), html.indexOf('<div class="usage-layout">'));
  assert.doesNotMatch(controls, /<select|<option/);
  for (const id of ["usage-range", "representation-menu-button"]) {
    assert.match(controls, new RegExp(`<button class="range-menu-button" id="${id}"[^>]*aria-haspopup="menu"`));
  }
  assert.equal((controls.match(/class="range-menu-items"/g) || []).length, 2);
  assert.equal((controls.match(/role="menuitemradio"/g) || []).length, 14);
});

test("dropdown interaction colors use blue action tokens, not provider mint", () => {
  const styles = readFileSync(new URL("../public/styles.css", import.meta.url), "utf8");
  const rules = [...styles.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter((rule) => /\.range-menu|\.range-tab|\.range-picker\.loading/.test(rule[1]));
  assert.ok(rules.length > 0);
  for (const rule of rules) assert.doesNotMatch(rule[2], /--mint|#a8f2cf/i);
  assert.match(styles, /\.range-menu-items button\.active\s*\{[^}]*color:\s*var\(--action\)/);
});

test("mint colors are reserved for provider data, not control or focus states", () => {
  const styles = readFileSync(new URL("../public/styles.css", import.meta.url), "utf8");
  const providerSelectors = new Set([".chart-bar"]);
  for (const rule of styles.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (/var\(--mint(?:-dark)?\)/.test(rule[2])) {
      assert.ok(providerSelectors.has(rule[1].trim()), `Unexpected mint control color: ${rule[1].trim()}`);
    }
  }
  assert.doesNotMatch(styles, /#(?:101413|171d1b|1c2421|2a3430|25302b|27312d|111714|050806|202925)\b/i);
  assert.match(styles, /\.switch:checked\s*\{[^}]*background:\s*color-mix\(in srgb, var\(--action\)/);
  assert.match(styles, /\.switch\s*\{[^}]*background:\s*var\(--bg\)/);
  assert.match(styles, /\.switch:checked::after\s*\{[^}]*background:\s*var\(--text\)/);
  assert.match(styles, /\.switch:focus-visible\s*\{[^}]*outline:\s*2px solid var\(--action\)/);
});

test("menu option focus stays inside the option and rows fit their menu", () => {
  const styles = readFileSync(new URL("../public/styles.css", import.meta.url), "utf8");
  assert.match(styles, /\.range-menu-items button:focus-visible\s*\{[^}]*outline-offset:\s*-2px/);
  assert.match(styles, /\.range-menu-items button\s*\{[^}]*width:\s*100%;[^}]*min-width:\s*0;[^}]*max-width:\s*100%/);
  assert.match(styles, /\.range-menu-items\s*\{[^}]*grid-template-columns:\s*minmax\(0, 1fr\)/);
});

test("on phones, Refresh usage shares the Usage heading's line and the menus take the next one", () => {
  const styles = readFileSync(new URL("../public/styles.css", import.meta.url), "utf8");
  const phone = styles.slice(styles.lastIndexOf("@media (max-width: 560px) {", styles.indexOf(".usage-controls { display: contents; }")));
  assert.match(phone, /\.usage-controls \{ display: contents; \}/);
  assert.match(phone, /\.usage-heading::after \{ content: ''; order: 2; flex-basis: 100%; \}/);
  assert.match(phone, /\.usage-refresh-button \{ order: 1; margin-left: auto; \}/);
  assert.match(phone, /\.usage-heading \.range-picker, \.usage-heading \.view-picker \{ order: 3; \}/);
  // The menus sit together on the left, not spread by the section heading's space-between.
  assert.match(phone, /\.usage-heading \{[^}]*justify-content: flex-start/);
});

test("the phone margin above Usage comes after the base rule, so it applies", () => {
  const styles = readFileSync(new URL("../public/styles.css", import.meta.url), "utf8");
  const base = styles.lastIndexOf(".usage-section { margin-top: 38px; }");
  const phone = styles.lastIndexOf(".usage-section { margin-top: 24px; }");
  assert.ok(base > 0 && phone > base);
  assert.ok(styles.lastIndexOf("@media (max-width: 560px) {", phone) > base, "the phone rule is in a media block after the base rule");
});
