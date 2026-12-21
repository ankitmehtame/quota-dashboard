import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

// Exercise the compiled renderer without running the dashboard's startup requests.
const app = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
const renderer = app.slice(app.indexOf("function renderUsage("), app.indexOf("function openUsageDetails("));
const dates = app.slice(app.indexOf("function calendarDate("), app.indexOf("function formatTokens("));
const presentation = app.slice(app.indexOf("const usageSourceNames ="), app.indexOf("const HOT_USAGE_POLL_INTERVAL_MS"));
const pricing = app.slice(app.indexOf("function spend("), app.indexOf("function modelSpend("));
const sourceFilter = app.slice(app.indexOf("function filterUsageBySources("), app.indexOf("function summarizeSelectedRecords("));

function renderChart(days: Array<{ date: string; costs: number[]; tokens?: number[]; missingPricing?: boolean[] }>, representation = "day", providers = ["codex", "opencode", "hermes", "antigravity"], hosts: Array<{ hostId: string; status?: string; usable?: boolean; complete?: boolean }> = [], page: { scale?: string; properties?: Record<string, string> } = {}): string {
  const buckets = days.map(({ date, costs, tokens, missingPricing }) => ({
    date, from: date, to: date, days: [],
    missingPricing: missingPricing?.some(Boolean) || false,
    costUsd: costs.reduce((total, cost) => total + cost, 0),
    totalTokens: (tokens || []).reduce((total, count) => total + count, 0),
    byProvider: Object.fromEntries(costs.map((costUsd, index) => [providers[index], { costUsd, totalTokens: tokens?.[index] || 0, missingPricing: missingPricing?.[index] || false }])),
  }));
  const chart = { innerHTML: "", querySelectorAll: () => [] };
  const elements = new Map<string, { innerHTML?: string; textContent?: string }>();
  const usage = { from: days[0].date, to: days.at(-1)!.date, daily: buckets, providers, hosts, totalCostUsd: buckets.reduce((total, bucket) => total + bucket.costUsd, 0) };
  const usableHosts = hosts.filter((host) => host.usable !== false);
  const properties: Record<string, string> = {};
  const scroll = { style: { setProperty: (name: string, value: string) => { properties[name] = value; } }, addEventListener() {}, scrollLeft: 0, scrollWidth: 0, clientWidth: 0, offsetHeight: 0, clientHeight: 0, parentElement: null };
  runInNewContext(`${dates}\n${presentation}\n${pricing}\n${sourceFilter}\n${renderer}\nrenderUsage(usage);`, {
    usage, state: { chartScrollLeft: 0, hostSelections: new Map(), sourceSelections: new Map() },
    document: { querySelector: (selector: string) => selector === ".chart-scroll" ? scroll : null, querySelectorAll: () => [] },
    $: (selector: string) => {
      if (selector === "#usage-chart") return chart;
      if (!elements.has(selector)) elements.set(selector, {});
      return elements.get(selector);
    },
    closeHostStatusPopover() {}, renderSpendMetrics() {}, renderTopModels() {}, updateRepresentationControls() {}, bindChartTooltips() {}, bindSourceTooltips() {},
    reconcileHostSelections: () => ({ hosts, usableHosts, selectedHostIds: new Set(usableHosts.map((host) => host.hostId)) }),
    filterUsageByHosts: () => usage,
    hostHealthy: (host: { status?: string; complete?: boolean }) => ["ok", "online"].includes(host.status || "ok") && host.complete !== false,
    hostUsable: (targetUsage: unknown, host: { usable?: boolean }) => host.usable !== false,
    hostHasRecords: () => true,
    activeRepresentation: () => representation,
    usageBuckets: () => buckets,
    usageBucketLabel: (bucket: { date: string }) => bucket.date,
    usageSourceNames: {}, escapeHtml: String, money: (value: number) => `$${value.toFixed(2)}`, formatTokens: String,
    activeChartTooltip: null, requestAnimationFrame() {}, window: { addEventListener() {} },
  });
  page.scale = elements.get("#chart-scale")?.innerHTML;
  page.properties = properties;
  return chart.innerHTML;
}

test("dynamic sources receive fallback labels and consistent colored bars and tooltip dots", () => {
  for (const dates of [["2026-10-04"], ["2026-10-04", "2026-10-05"]]) {
    const html = renderChart(dates.map((date) => ({ date, costs: [2, 3] })), "day", ["new-tool", "other-agent"]);
    assert.match(html, /New Tool/);
    assert.match(html, /Other Agent/);
    const colors = [...html.matchAll(/class="chart-segment" data-tool="[^"]+" style="--tool-color:var\(--([a-z]+)\)/g)].map((match) => match[1]);
    assert.ok(new Set(colors).size > 1);
    for (const color of colors) assert.ok(new RegExp(`tooltip-harness-dot" data-tool="[^"]+" style="--tool-color:var\\(--${color}\\)`).test(html));
  }
});

test("known sources have 14px tooltip icons while stacked segments retain palette colors", () => {
  const html = renderChart([{ date: "2026-10-04", costs: [1, 2, 3, 4] }]);
  for (const icon of ["openai", "opencode", "hermes", "antigravity"]) assert.match(html, new RegExp(`data-icon="${icon}"[^>]*width="14" height="14"`));
  for (const color of ["mint", "violet", "yellow", "antigravity"]) assert.match(html, new RegExp(`class="chart-segment" data-tool="[^"]+" style="--tool-color:var\\(--${color}\\);`));
});

function stackGeometry(html: string): Array<{ height: number; segments: Array<{ height: number }> }> {
  return [...html.matchAll(/<div class="chart-stack" style="([^"]*)">(.*?)<\/button>/g)].map((match) => ({
    height: Number(match[1].match(/height:([\d.]+)%/)?.[1] ?? 100),
    segments: [...match[2].matchAll(/style="--tool-color:[^;"]+;flex:([\d.]+) 1 0%"/g)].map((segment) => ({ height: Number(segment[1]) })),
  }));
}

for (const representation of ["day", "week", "month"]) {
  test(`${representation} chart tooltips and accessible labels mark unpriced usage`, () => {
    for (const dates of [["2026-10-04"], ["2026-10-04", "2026-10-05"]]) {
      const html = renderChart(dates.map((date) => ({ date, costs: [1.75, 0], tokens: [10, 10], missingPricing: [false, true] })), representation);
      assert.match(html, /\$1\.75\+ total/);
      assert.match(html, /aria-label="[^"]*\+, Pricing unavailable/);
      assert.match(html, /\$0\.00\+.*Pricing unavailable/);
    }
  });

  test(`${representation} bars scale by spend even with tiny and token-only sources`, () => {
    const html = renderChart([
      { date: "2026-10-04", costs: [36.15, 0.01, 0], tokens: [100, 1, 10] },
      { date: "2026-10-05", costs: [36.72, 0, 0] },
    ], representation);
    assert.match(html, /\$36\.16/);
    assert.match(html, /\$36\.72/);
    const stacks = stackGeometry(html);
    assert.equal(stacks.length, 2);
    // The axis runs to $40, the round value above the tallest bar.
    assert.ok(Math.abs(stacks[0].height - 36.16 / 40 * 100) < 1e-10);
    assert.ok(Math.abs(stacks[1].height - 36.72 / 40 * 100) < 1e-10);
    assert.ok(stacks[0].height < stacks[1].height);
    for (const stack of stacks) {
      let offset = 0;
      for (const segment of stack.segments) {
        assert.ok(segment.height > 0);
        offset += segment.height;
      }
      assert.ok(Math.abs(offset - 100) < 1e-10);
    }
  });
}

test("equal spend has equal stack height despite different provider mixes", () => {
  const stacks = stackGeometry(renderChart([
    { date: "2026-10-04", costs: [10, 0, 0], tokens: [1, 1, 1] },
    { date: "2026-10-05", costs: [5, 5, 0] },
  ]));
  const visibleHeight = (stack: typeof stacks[number]) => stack.height * stack.segments.reduce((total, segment) => total + segment.height, 0) / 100;
  assert.ok(Math.abs(visibleHeight(stacks[0]) - visibleHeight(stacks[1])) < 1e-10);
});

test("Hermes and Antigravity share a continuous flex stack with OpenCode", () => {
  const html = renderChart([
    { date: "2026-09-24", costs: [0, 0.01, 7.13, 11.27] },
    { date: "2026-09-25", costs: [25, 0, 0, 0] },
  ]);
  const stack = stackGeometry(html)[0];
  assert.equal(stack.segments.length, 3);
  assert.ok(Math.abs(stack.segments.reduce((total, segment) => total + segment.height, 0) - 100) < 1e-10);
  assert.match(html, /chart-segment" data-tool="hermes" style="--tool-color:var\(--yellow\)/);
  assert.match(html, /chart-segment" data-tool="antigravity" style="--tool-color:var\(--antigravity\)/);
  assert.doesNotMatch(html, /bottom:/);

  const styles = readFileSync(new URL("../public/styles.css", import.meta.url), "utf8");
  assert.match(styles, /\.chart-stack \{ position: relative; display: flex; flex-direction: column-reverse; justify-content: flex-start; gap: 0; \}/);
  assert.doesNotMatch(styles, /\.chart-segment \{[^}]*position: absolute/);
  assert.match(styles, /\.chart-segment:first-child \{ border-radius: 0; \}/);
  assert.match(styles, /\.chart-segment:last-child \{ border-radius: 2px 2px 0 0; \}/);
});

test("empty and token-only buckets stay finite and within their stacks", () => {
  const html = renderChart([
    { date: "2026-10-03", costs: [0, 0, 0] },
    { date: "2026-10-04", costs: [0, 0, 0], tokens: [1, 1, 1] },
    { date: "2026-10-05", costs: [0, 0, 0], tokens: [1, 0, 0] },
  ]);
  assert.doesNotMatch(html, /NaN|Infinity/);
  const stacks = stackGeometry(html);
  assert.deepEqual(stacks.map((stack) => stack.height), [0, 2, 2]);
  for (const stack of stacks.slice(1)) {
    assert.ok(Math.abs(stack.segments.reduce((total, segment) => total + segment.height, 0) - 100) < 1e-10);
  }
});

test("today-only view retains separate provider bars", () => {
  const html = renderChart([{ date: "2026-10-05", costs: [20, 10, 0] }]);
  assert.equal([...html.matchAll(/class="chart-column today-harness"/g)].length, 2);
  // Each source has its own bar, so the axis runs to $20, the tallest bar, and not to the day's $30.
  assert.match(html, /height:100%;bottom:0/);
  assert.match(html, /height:50%;bottom:0/);
});

test("today-only bars align to the bottom of reversed flex stacks", () => {
  const html = renderChart([{ date: "2026-10-05", costs: [0, 5.4, 0.06, 24.6] }]);
  assert.equal([...html.matchAll(/class="chart-column today-harness"/g)].length, 3);
  assert.match(html, /height:2%;bottom:0/);
  const styles = readFileSync(new URL("../public/styles.css", import.meta.url), "utf8");
  // Logical `start` means top, whereas `flex-start` follows column-reverse to the baseline.
  const stackRules = [...styles.matchAll(/\.chart-stack \{([^}]+)\}/g)].map((match) => match[1]).join(";");
  const alignment = [...stackRules.matchAll(/justify-content:\s*([^;]+)/g)].at(-1)?.[1];
  assert.equal(alignment, "flex-start");
});

test("daily average line spans calendar days and stays hidden for single-day, grouped, and zero charts", () => {
  const gapSpan = renderChart([
    { date: "2026-10-01", costs: [10] },
    { date: "2026-10-04", costs: [2] },
  ]);
  assert.match(gapSpan, /<div class="chart-average-line" style="--average-y:30%" aria-hidden="true"><\/div>/);
  // Its tooltip gives the amount: $12 over four calendar days.
  assert.match(gapSpan, /chart-average-tooltip" aria-hidden="true"><strong>\$3\.00\/day<\/strong><span>Daily average<\/span>/);
  // The latest bar is drawn like the others.
  assert.equal([...gapSpan.matchAll(/class="chart-column"/g)].length, 2);
  assert.doesNotMatch(renderChart([{ date: "2026-10-04", costs: [10] }]), /chart-average-/);
  assert.doesNotMatch(renderChart([{ date: "2026-10-01", costs: [10] }, { date: "2026-10-04", costs: [2] }], "week"), /chart-average-line/);
  assert.doesNotMatch(renderChart([{ date: "2026-10-01", costs: [10] }, { date: "2026-10-04", costs: [2] }], "month"), /chart-average-line/);
  assert.doesNotMatch(renderChart([{ date: "2026-10-04", costs: [0] }, { date: "2026-10-05", costs: [0] }]), /chart-average-line/);
  assert.doesNotMatch(renderChart([{ date: "2026-10-01", costs: [10] }, { date: "2026-10-04", costs: [2] }], "day", ["codex"], [{ hostId: "local", status: "ok", usable: true, complete: false }]), /chart-average-line/);

  const styles = readFileSync(new URL("../public/styles.css", import.meta.url), "utf8");
  const rule = styles.match(/\.chart-average-line\s*\{([^}]+)\}/)?.[1] ?? "";
  assert.match(rule, /bottom:\s*var\(--average-y\)/);
  assert.match(rule, /pointer-events:\s*none/);
  assert.match(rule, /z-index:\s*2/);
  assert.match(rule, /repeating-linear-gradient\(to right,\s*var\(--text\)[^,]*,\s*var\(--bg\)/);
  assert.match(rule, /box-shadow:[^;]*var\(--bg\)/);
});

test("the chart draws one gridline interval for each step of its scale", () => {
  for (const [cost, intervals] of [[12, 3], [18, 4], [42, 5]]) {
    const page: { scale?: string; properties?: Record<string, string> } = {};
    renderChart([{ date: "2026-10-04", costs: [cost] }, { date: "2026-10-05", costs: [1] }], "day", undefined, [], page);
    assert.equal(page.properties!["--chart-intervals"], String(intervals));
    assert.equal(page.scale!.match(/<span>/g)!.length, intervals + 1);
  }
  const styles = readFileSync(new URL("../public/styles.css", import.meta.url), "utf8");
  const grid = [...styles.matchAll(/^\.chart \{([^}]+)\}/gm)].at(-1)![1];
  assert.match(grid, /var\(--line\) calc\(100% \/ var\(--chart-intervals, 4\)\)\)/);
});

const tooltips = app.slice(app.indexOf("const AVERAGE_LINE_HOVER_PX"), app.indexOf("function positionQuotaTooltip("));

/** A chart 100px tall with one bar and an average line, and a mouse to point at it. The bar is one segment, unless
 * `part` gives the segment under the mouse its own bounds. */
function hoverChart(bar: { top: number; bottom: number }, lineY: number, part = bar) {
  const box = (top: number, bottom: number) => ({ getBoundingClientRect: () => ({ top, bottom, height: bottom - top }) });
  const line = { y: lineY, getBoundingClientRect() { return { top: this.y - 1, bottom: this.y + 1, height: 2 }; } };
  const classes = new Set<string>();
  const averageTooltip = { name: "average" };
  const barTooltip = { name: "bar" };
  const enters: Array<() => void> = [];
  const segment = {
    querySelector: () => barTooltip,
    addEventListener: (type: string, listener: () => void) => { if (type === "pointerenter") enters.push(listener); },
    ...box(part.top, part.bottom),
    closest: (selector: string) => selector === ".chart-stack" ? box(bar.top, bar.bottom) : segment,
  };
  const chart: Record<string, any> = {
    classList: { add: (name: string) => classes.add(name), remove: (name: string) => classes.delete(name), contains: (name: string) => classes.has(name) },
    querySelector: (selector: string) => selector === ".chart-average-line" ? line : averageTooltip,
    querySelectorAll: () => [segment],
    contains: (element: unknown) => element === chart || element === segment,
    closest: () => null,
  };
  const context: Record<string, any> = {
    chart, activeChartTooltip: null, positioned: [],
    positionChartTooltip: (_anchor: unknown, tooltip: { name: string }) => context.positioned.push(tooltip.name),
    // The bar covers x from 0 to 10; the rest of the chart is empty.
    document: { elementFromPoint: (x: number, y: number) => y < 0 || y > 100 ? {} : x <= 10 && y >= bar.top && y <= bar.bottom ? segment : chart },
  };
  runInNewContext(`${tooltips}\nbindChartTooltips(chart);`, context);
  return {
    line,
    move: (x: number, y: number, pointerType = "mouse") => chart.onpointermove({ pointerType, clientX: x, clientY: y }),
    enter: (x: number, y: number) => chart.onpointerenter({ pointerType: "mouse", clientX: x, clientY: y }),
    leave: () => chart.onpointerleave(),
    enterBar: () => enters.at(-1)!(),
    update: () => runInNewContext("updateAverageLineTooltip(chart)", context),
    redraw: () => { context.activeChartTooltip = null; runInNewContext("bindChartTooltips(chart)", context); },
    average: () => classes.has("average-hover"),
    active: () => context.activeChartTooltip?.tooltip.name ?? null,
  };
}

test("the average line's tooltip opens on the line and gives way to the bar's off it", () => {
  const chart = hoverChart({ top: 20, bottom: 100 }, 60);
  chart.move(5, 80);
  assert.equal(chart.average(), false);
  chart.move(5, 66);
  assert.deepEqual([chart.average(), chart.active()], [true, "average"]);
  // Crossing onto a bar along the line keeps the average's tooltip the one that later moves with the page.
  chart.enterBar();
  assert.equal(chart.active(), "average");
  chart.move(5, 67);
  assert.deepEqual([chart.average(), chart.active()], [false, "bar"]);
  chart.move(50, 60);
  assert.equal(chart.average(), true);
  chart.leave();
  assert.deepEqual([chart.average(), chart.active()], [false, null]);
});

test("only a mouse opens the average line's tooltip", () => {
  const chart = hoverChart({ top: 20, bottom: 100 }, 60);
  for (const pointerType of ["touch", "pen"]) {
    chart.move(5, 60, pointerType);
    assert.equal(chart.average(), false);
  }
});

test("a short bar under the average line's hover area keeps its own tooltip", () => {
  const chart = hoverChart({ top: 96, bottom: 100 }, 95);
  for (const y of [96, 98, 100]) {
    chart.move(5, y);
    assert.equal(chart.average(), false);
  }
  // Beside and above the bar, the line still answers.
  chart.move(50, 98);
  assert.equal(chart.average(), true);
  chart.move(5, 98);
  assert.deepEqual([chart.average(), chart.active()], [false, "bar"]);
  chart.move(5, 92);
  assert.equal(chart.average(), true);
});

test("a thin segment under the average line's hover area keeps its own tooltip beside the drawn line", () => {
  const chart = hoverChart({ top: 20, bottom: 100 }, 60, { top: 58, bottom: 62 });
  for (const [y, average] of [[58.5, false], [59, true], [60, true], [61, true], [61.5, false]] as Array<[number, boolean]>) {
    chart.move(5, y);
    assert.equal(chart.average(), average, String(y));
  }
  // A sliver of less than a pixel outside the hover area is too thin to point at.
  const sliver = hoverChart({ top: 20, bottom: 100 }, 60, { top: 53.7, bottom: 66.3 });
  sliver.move(5, 65);
  assert.equal(sliver.average(), false);
  sliver.move(5, 60);
  assert.equal(sliver.average(), true);
  // With exactly one pixel outside, the first row past the hover area already belongs to the next segment.
  const onePixel = hoverChart({ top: 20, bottom: 100 }, 60, { top: 58, bottom: 67 });
  onePixel.move(5, 65);
  assert.equal(onePixel.average(), false);
  // A segment that reaches further out of the hover area can show its tooltip there, so the whole area stays with the line.
  const thicker = hoverChart({ top: 20, bottom: 100 }, 60, { top: 58, bottom: 68 });
  thicker.move(5, 65);
  assert.equal(thicker.average(), true);
});

test("the average line's tooltip opens when the chart arrives under a still mouse", () => {
  const chart = hoverChart({ top: 20, bottom: 100 }, 60);
  chart.enter(5, 60);
  assert.deepEqual([chart.average(), chart.active()], [true, "average"]);
  chart.enterBar();
  assert.equal(chart.active(), "average");
});

test("the average line's tooltip follows the line when the page scrolls or the chart is redrawn under a still mouse", () => {
  const chart = hoverChart({ top: 20, bottom: 100 }, 60);
  chart.move(5, 60);
  chart.redraw();
  assert.deepEqual([chart.average(), chart.active()], [true, "average"]);
  chart.line.y = 30;
  chart.update();
  assert.deepEqual([chart.average(), chart.active()], [false, "bar"]);
  chart.line.y = 58;
  chart.redraw();
  assert.deepEqual([chart.average(), chart.active()], [true, "average"]);
});

test("page scrolls, sideways chart scrolls and resizes all check the average line's tooltip again", () => {
  const wiring = app.slice(app.indexOf("function repositionActiveChartTooltip("), app.indexOf('window.addEventListener("beforeunload"'));
  const listeners = new Map<string, () => void>();
  const target = (name: string) => ({ addEventListener: (type: string, listener: () => void) => listeners.set(`${name} ${type}`, listener) });
  let checks = 0;
  runInNewContext(wiring, {
    window: target("window"), $: (selector: string) => target(selector), updateAverageLineTooltip: () => { checks++; },
    activeChartTooltip: null, activeQuotaTooltip: null, activeHostStatusPopover: null,
  });
  for (const event of ["window scroll", "window resize", ".chart-scroll scroll"]) {
    checks = 0;
    listeners.get(event)!();
    assert.equal(checks, 1, event);
  }
});

test("closing the details places the open chart tooltip again once tooltips can be measured", () => {
  const start = app.indexOf('$("#day-details-dialog").addEventListener("close"');
  let close = () => {};
  const steps: string[] = [];
  runInNewContext(app.slice(start, app.indexOf("});", start) + 3), {
    $: () => ({
      addEventListener: (_type: string, listener: () => void) => { close = listener; },
      classList: { remove: (name: string) => steps.push(`remove ${name}`) },
    }),
    repositionActiveChartTooltip: () => steps.push("place"),
    activeDetailsTrigger: null, document: { activeElement: null },
  });
  close();
  assert.deepEqual(steps, ["remove suppress-tooltips", "place"]);
});
