import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const app = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
const bundled = JSON.parse(readFileSync(new URL("../model-families.json", import.meta.url), "utf8")).families;
const modelFamilies = { ...bundled, composer: { name: "Composer", maker: "xai" } };
const between = (from: string, to: string) => app.slice(app.indexOf(from), app.indexOf(to));
const escape = between("const escapeHtml =", "const usageSourceNames =");
const presentation = between("const usageSourceNames =", "const HOT_USAGE_POLL_INTERVAL_MS");
const shift = app.slice(app.indexOf("function shiftDate("), app.indexOf("\n}", app.indexOf("function shiftDate(")) + 2);
const helpers = between("function recordTokens(", "function emptyUsageDay(");
const dates = between("function calendarDate(", "function formatTokens(");
const buckets = between("function emptyUsageDay(", "function usageBucketLabel(");
const pricing = between("function spend(", "function modelSpend(");
const coverage = between("function isOpenRouterUsageSource(", "function compactUsageDateRange(");
const tooltips = between("function allHostsDeselected(", "function bindSourceTooltips(");
const renderer = between("function renderUsage(", "function openUsageDetails(");

const makeState = (overrides: Record<string, unknown> = {}) => ({ chartGroup: "family", chartScrollLeft: 0, hostSelections: new Map(), sourceSelections: new Map<string, boolean>(), familySelections: new Map<string, boolean>(), dashboard: { usage: { modelFamilies } as Record<string, unknown> }, ...overrides });

test("model names map to families despite routes, prefixes, suffixes and unknown versions", () => {
  const expected: Record<string, string[]> = {
    "family:gpt": ["gpt-6.2-sol", "openai/gpt-5.6-luna", "~openai/gpt-mini-latest", "openai/gpt-oss-120b:free", "gpt-5.3-codex"],
    "family:o": ["o3", "openai/o4-mini"],
    "family:claude": ["claude-opus-5-6", "anthropic/claude-4.5-haiku-20251001"],
    "family:gemini": ["gemini-3.7-flash-exp-a", "antigravity-gemini-3.1-pro", "~google/gemini-flash-latest"],
    "family:gemma": ["google/gemma-4-e2b:2", "gemma-4-12b-it-mlx"],
    "family:grok": ["grok-4.7-build-fast", "cursor-grok-4.5-low"],
    "family:deepseek": ["deepseek-ai/DeepSeek-V4-Flash-0731", "deepseek-r1-distill-qwen-32b"],
    "family:minimax": ["MiniMaxAI/MiniMax-M3"],
    "family:qwen": ["qwen2_5-7b-instruct-1m", "Qwen/Qwen3.6-Plus"],
    "family:kimi": ["kimi-k3.2-flash"], "family:mimo": ["mimo-v2.6-pro"], "family:glm": ["z-ai/glm-4.5-air:free"], "family:composer": ["composer-2.5"],
    "family:hermes": ["hermes-4-405b", "nousresearch/Hermes-4-70B"],
    "family:other": ["hermes-agent", "hermes-default", "nous/Hermes-Agent", "auto", "my-low", "opencode-go/my-low", "openrouter/free", "model_placeholder_m50", "unknown", "big-pickle", "constructor", "gptish"],
  };
  for (const [id, models] of Object.entries(expected)) for (const model of models) {
    assert.equal(runInNewContext(`${presentation}\nmodelFamily(model)`, { state: makeState(), model }), id, model);
  }
  // models.dev's own family for a model comes before the name.
  const usage = { modelFamilies, familyByModel: { "nvidia/llama-3.1-nemotron-70b": "nemotron", "gpt-5": "missing", "hermes-agent": "hermes" } };
  for (const [model, id] of [["nvidia/llama-3.1-nemotron-70b", "family:nemotron"], ["llama-4", "family:llama"], ["gpt-5", "family:gpt"], ["hermes-agent", "family:other"]]) assert.equal(runInNewContext(`${presentation}\nmodelFamily(model)`, { state: makeState({ dashboard: { usage } }), model }), id, model);
  // A server without families, or an old offline copy, puts everything under Other.
  assert.equal(runInNewContext(`${presentation}\nmodelFamily("gpt-5")`, { state: makeState({ dashboard: null }) }), "family:other");
});

test("a family takes its own color, then its company's tool color, then a color shared by that company's families", () => {
  const run = (toolColors: Record<string, string>, ids: string[]) => Array.from(runInNewContext(`${presentation}\ntoolColors = colors; ids.map(toolColorValue)`, { state: makeState(), colors: toolColors, ids }) as string[]);
  const ids = ["family:claude", "family:gpt", "family:gemini", "family:gemma", "family:grok", "family:composer"];
  assert.deepEqual(run({}, ids), ["var(--claude)", "var(--mint)", "var(--antigravity)", "var(--antigravity)", "var(--grok)", "var(--grok)"]);
  assert.deepEqual(run({ claude: "#111111", grok: "#222222", cursor: "#333333", "family:gemma": "#444444" }, ids), ["#111111", "var(--mint)", "var(--antigravity)", "#444444", "#222222", "#222222"]);
  assert.deepEqual(run({ "family:claude": "#555555" }, ["claude", "family:claude"]), ["var(--claude)", "#555555"]);
  const common = run({}, ["kimi", "mimo", "deepseek", "glm", "minimax", "qwen", "nemotron", "mistral", "llama"].map((word) => `family:${word}`));
  assert.equal(new Set(common).size, common.length);
  assert.deepEqual(run({}, ["family:mistral", "family:codestral"]).map((color) => color === common[7]), [true, true]);
  assert.deepEqual(run({}, ["family:other"]), ["var(--neutral)"]);
});

test("changing a tool's color also changes the families that follow it, and Reset drops a family's own color", () => {
  const colorState = between("const toolColorsPath =", "let savedLabelIcons");
  const rows = new Map(["claude", "family:claude", "family:kimi"].map((id) => [id, { input: { value: "" }, reset: { hidden: true }, undo: { hidden: true } }]));
  const drawn = ["claude", "family:claude", "codex"].map((tool) => ({ dataset: { tool }, color: "", style: { setProperty(_name: string, value: string) { drawn.find((item) => item.dataset.tool === tool)!.color = value; } } }));
  const api = runInNewContext(`${escape}\n${presentation}\n${colorState}\n({ preview: previewToolColor, set: setToolColor, restore: restoreToolColor, get colors() { return toolColors; } })`, {
    state: makeState(),
    document: { querySelectorAll: (selector: string) => selector === "[data-tool]" ? drawn : [...rows].map(([id, value]) => ({ dataset: { toolRow: id }, querySelector: (target: string) => target.includes("tool-color") ? value.input : target.includes("reset") ? value.reset : value.undo })) },
  });
  api.preview("claude", "#111111");
  assert.deepEqual(drawn.map((item) => item.color), ["#111111", "#111111", ""]);
  assert.equal(rows.get("family:claude")!.input.value, "#111111");
  assert.equal(rows.get("family:claude")!.reset.hidden, true);
  api.preview("family:claude", "#222222");
  api.set("claude", "#333333");
  assert.deepEqual(drawn.map((item) => item.color), ["#333333", "#222222", ""]);
  // The tool reaching the family's color does not hide that the family has its own.
  api.set("claude", "#222222");
  assert.equal(rows.get("family:claude")!.reset.hidden, false);
  api.set("family:claude", null);
  assert.deepEqual({ ...api.colors }, { claude: "#222222" });
  assert.equal(rows.get("family:claude")!.reset.hidden, true);
  // Undo gives the family its own color back even while the tool has the same one.
  api.restore("family:claude", "#222222");
  assert.equal(rows.get("family:claude")!.reset.hidden, false);
  api.set("claude", "#444444");
  assert.deepEqual(drawn.map((item) => item.color), ["#444444", "#222222", ""]);
});

const record = (date: string, provider: string, model: string, costUsd: number, hostId = "one") => ({ date, provider, model, costUsd, hostId, inputTokens: costUsd * 10, cachedInputTokens: 0, cacheCreationTokens: 0, outputTokens: 0, reasoningTokens: 0 });

function renderChart(records: ReturnType<typeof record>[], state = makeState(), to = "2026-12-02") {
  const usage = { from: "2026-12-01", to, providers: ["codex", "opencode", "antigravity"], hosts: [{ hostId: "one", status: "ok" }], records, modelFamilies };
  state.dashboard.usage = usage;
  const elements = new Map<string, any>();
  const element = (selector: string) => { if (!elements.has(selector)) elements.set(selector, { innerHTML: "", textContent: "", querySelectorAll: () => [] }); return elements.get(selector); };
  const groupButtons = ["tool", "family"].map((chartGroup) => ({ dataset: { chartGroup }, pressed: "", classList: { toggle() {} }, setAttribute(_name: string, value: string) { groupButtons.find((button) => button.dataset.chartGroup === chartGroup)!.pressed = value; } }));
  let selected: any;
  runInNewContext(`${escape}\n${dates}\n${shift}\n${presentation}\n${coverage}\n${helpers}\n${buckets}\n${pricing}\n${renderer}\nrenderUsage(usage);`, {
    usage, state, $: element,
    document: { querySelector: () => null, querySelectorAll: (selector: string) => selector === "[data-chart-group]" ? groupButtons : [] },
    closeHostStatusPopover() {}, renderSpendMetrics(_usage: unknown, _hosts: unknown, _usable: unknown, value: unknown) { selected = value; }, renderTopModels() {}, updateRepresentationControls() {}, bindChartTooltips() {}, bindSourceTooltips() {},
    hostHealthy: () => true, activeRepresentation: () => "day", usageBucketLabel: (bucket: { date: string }) => bucket.date,
    money: (value: number) => `$${value.toFixed(2)}`, formatTokens: String, activeChartTooltip: null, requestAnimationFrame() {},
  });
  return { chart: element("#usage-chart").innerHTML as string, legend: element(".chart-legend").innerHTML as string, selected, groupButtons };
}
const legendIds = (html: string) => [...html.matchAll(/data-usage-source="([^"]+)"/g)].map((match) => match[1]);
const segmentIds = (html: string) => [...html.matchAll(/class="chart-segment[^"]*" data-tool="([^"]+)"/g)].map((match) => match[1]);
const records = [
  record("2026-12-01", "opencode", "gpt-6.2-sol", 3), record("2026-12-01", "codex", "gpt-6.3-astra", 2), record("2026-12-01", "opencode", "auto", 1),
  record("2026-12-01", "antigravity", "gemini-4-neon", 4), record("2026-12-01", "antigravity", "gemma-4-31b", 1), record("2026-12-02", "antigravity", "claude-opus-5-5", 5),
];

test("the chart, legend and hover group by family across tools with the same totals", () => {
  const byFamily = renderChart(records);
  assert.deepEqual(legendIds(byFamily.legend), ["family:claude", "family:gemini", "family:gemma", "family:gpt", "family:other"]);
  assert.deepEqual(segmentIds(byFamily.chart), ["family:gemini", "family:gemma", "family:gpt", "family:other", "family:claude"]);
  // Every family has a logo or a square in the legend.
  const marks = [...byFamily.legend.matchAll(/<button.*?<\/button>/g)].map(([button]) => button.match(/data-icon="([^"]+)"/)?.[1] ?? (button.includes("legend-key") ? "square" : "nothing"));
  assert.deepEqual(marks, ["claude", "gemini", "gemini", "openai", "square"]);
  assert.match(byFamily.chart, /<span class="harness-name">GPT<\/span><span class="harness-detail"> · \$5\.00/);
  assert.match(byFamily.chart, /<strong>\$11\.00 total/);
  assert.deepEqual(byFamily.groupButtons.map((button) => button.pressed), ["false", "true"]);
  // Gemini and Gemma share a color and touch, so a line parts them.
  assert.deepEqual([...byFamily.chart.matchAll(/chart-segment same-color" data-tool="([^"]+)"/g)].map((match) => match[1]), ["family:gemma"]);
  const byTool = renderChart(records, makeState({ chartGroup: "tool" }));
  assert.deepEqual(legendIds(byTool.legend), ["codex", "opencode", "antigravity"]);
  assert.doesNotMatch(byTool.chart, /family:/);
  assert.equal(byTool.selected.totalCostUsd, byFamily.selected.totalCostUsd);
  const heights = (html: string) => [...html.matchAll(/class="chart-stack" style="(height:[^"]+)"/g)].map((match) => match[1]);
  assert.deepEqual(heights(byTool.chart), heights(byFamily.chart));
});

test("the hover text lists the 12 largest families and the hovered one, and counts the rest", () => {
  const words = Object.keys(bundled).slice(0, 20);
  const { chart } = renderChart(words.map((word, index) => record("2026-12-01", "opencode", `${word}-1`, 20 - index)));
  const tips = [...chart.matchAll(/data-tool="([^"]+)".*?<span class="chart-tooltip">(.*?)<\/span><\/div>/g)].map((match) => ({ id: match[1], rows: (match[2].match(/class="harness-row/g) || []).length, hovered: /harness-row hovered/.test(match[2]), more: match[2].match(/\+(\d+) more · (\$[\d.]+)/)?.slice(1) }));
  assert.equal(tips.length, 20);
  assert.ok(tips.every((tip) => tip.hovered));
  assert.deepEqual(tips.find((tip) => tip.id === `family:${words[0]}`), { id: `family:${words[0]}`, rows: 12, hovered: true, more: ["8", "$36.00"] });
  assert.deepEqual(tips.find((tip) => tip.id === `family:${words[19]}`), { id: `family:${words[19]}`, rows: 13, hovered: true, more: ["7", "$35.00"] });
});

test("a single day draws one bar for each family", () => {
  const { chart } = renderChart(records.filter((item) => item.date === "2026-12-01"), makeState(), "2026-12-01");
  assert.equal((chart.match(/class="chart-column today-harness"/g) || []).length, 4);
  assert.match(chart, /aria-label="2026-12-01 GPT: \$5\.00"/);
});

test("tools and families keep separate filters, and hiding every family is a known zero", () => {
  const state = makeState();
  state.sourceSelections.set("opencode", false);
  state.familySelections.set("family:gpt", false);
  const byFamily = renderChart(records, state);
  assert.equal(byFamily.selected.totalCostUsd, 11);
  assert.match(byFamily.legend, /data-usage-source="family:gpt"[^>]*aria-pressed="false"/);
  state.chartGroup = "tool";
  assert.equal(renderChart(records, state).selected.totalCostUsd, 12);
  state.chartGroup = "family";
  for (const id of legendIds(byFamily.legend)) state.familySelections.set(id, false);
  const none = renderChart(records, state);
  assert.equal(none.selected.totalCostUsd, 0);
  assert.deepEqual([...none.selected.providers], []);
});

test("a family's legend tooltip counts it across tools", () => {
  const tooltip = (id: string): string => runInNewContext(`${escape}\n${helpers}\n${presentation}\n${coverage}\n${pricing}\n${tooltips}\nsourceUsageTooltip(usage, id, new Set(["one"]));`, {
    id,
    state: { ...makeState(), range: "relative-7" }, usage: { providers: ["codex", "opencode"], to: "2026-12-02", hosts: [{ hostId: "one", status: "ok" }], records },
    hostHealthy: () => true, money: (value: number) => `$${value.toFixed(2)}`, usagePresetLabel: () => "Last 7 days",
  });
  const html = tooltip("family:gpt");
  assert.match(html, /<strong>GPT<\/strong>/);
  assert.match(html, /data-icon="openai"/);
  // The square is an <i>, as in the chart's hover text. The box's own styles make a <span> invisible.
  assert.match(tooltip("family:other"), /agent-tooltip-heading"><i class="tooltip-harness-dot"/);
  // Those styles also give every <span> an automatic height, so a logo with a height in percent would be 0 pixels high.
  const styles = readFileSync(new URL("../public/styles.css", import.meta.url), "utf8");
  assert.match(styles, /\.quota-now-tooltip span \{ height: auto !important;/);
  const logo = styles.match(/\.source-icon \.icon-tinted \{([^}]*)\}/)![1];
  assert.match(logo, /width: 100%; aspect-ratio: 1;/);
  assert.doesNotMatch(logo, /[ ;]height:/);
  assert.match(html, /\$5\.00 · 50 tokens/);
});

const spending = between("function spend(", "function usagePresetLabel(");
type Entry = [model: string, costUsd: number, provider?: string, missingPricing?: boolean];
function details(models: Entry[], chartGroup = "tool"): string {
  const detail = app.slice(app.indexOf("function openUsageDetails("), app.indexOf("function renderStatus("));
  const elements = new Map<string, any>();
  const tool = (entry: Entry) => entry[2] ?? "opencode";
  const byModel = [...new Set(models.map(tool))].map((provider) => ({ provider, models: models.filter((entry) => tool(entry) === provider).map(([model, costUsd, , missingPricing]) => ({ model, costUsd, totalTokens: costUsd * 10, missingPricing })) }));
  runInNewContext(`${escape}\n${presentation}\n${spending}\n${detail}\nopenUsageDetails(bucket, "day");`, {
    bucket: { date: "2026-12-01", costUsd: 1, totalTokens: 1, days: [], byModel },
    state: makeState({ chartGroup }), usageBucketLabel: () => "", formatTokens: String, money: (value: number) => `$${value}`,
    $: (selector: string) => { if (!elements.has(selector)) elements.set(selector, { classList: { add() {} }, showModal() {} }); return elements.get(selector); },
  });
  return elements.get("#day-details-content").innerHTML;
}

/** The popup as indented lines: headings with their totals, then models. */
const outline = (html: string) => [...html.matchAll(/<h([34])>.*?detail-group-label"[^>]*>([^<]+)<.*?total">([^<]+)<|class="detail-model"><span>([^<]+)</g)].map((match) => match[4] ? `    ${match[4]}` : `${match[1] === "3" ? "" : "  "}${match[2]}: ${match[3]}`);

test("in Tools, the popup splits a tool's models by family, with subtotals, highest spend first", () => {
  assert.deepEqual(outline(details([["kimi-k3.2-flash", 2], ["gpt-6-luna", 1], ["gpt-6.2-sol", 14], ["claude-opus-5-6", 3]])), [
    "OpenCode: $20 · 200 tokens",
    "  GPT: $15 · 150 tokens", "    gpt-6.2-sol", "    gpt-6-luna",
    "  Claude: $3 · 30 tokens", "    claude-opus-5-6",
    "  Kimi: $2 · 20 tokens", "    kimi-k3.2-flash",
  ]);
});

/** The Families popup as indented lines: families, models with their only tool in brackets, then the tools of the others. */
const familyOutline = (html: string) => [...html.matchAll(/<(h3|h4|div class="detail-tool-row")>(.*?)<\/(?:h3|h4|div)>/g)].map(([, tag, row]) => {
  const [name, tool] = [...row.matchAll(/detail-group-label"[^>]*>([^<]+)</g)].map((match) => match[1]);
  return `${tag === "h3" ? "" : tag === "h4" ? "  " : "    "}${name}${tool ? ` [${tool}]` : ""}: ${row.match(/total">([^<]+)</)![1]}`;
});

test("in Families, the popup lists families, then models, then the tools that used them", () => {
  const html = details([["gpt-6.2-sol", 4], ["claude-opus-5-6", 3], ["gpt-6-luna", 1], ["gpt-6.2-sol", 9, "codex"], ["claude-opus-5-6", 20, "antigravity"]], "family");
  assert.deepEqual(familyOutline(html), [
    "Claude: $23 · 230 tokens",
    "  claude-opus-5-6: $23 · 230 tokens", "    Antigravity: $20 · 200 tokens", "    OpenCode: $3 · 30 tokens",
    "GPT: $14 · 140 tokens",
    "  gpt-6.2-sol: $13 · 130 tokens", "    Codex: $9 · 90 tokens", "    OpenCode: $4 · 40 tokens",
    "  gpt-6-luna [OpenCode]: $1 · 10 tokens",
  ]);
});

test("in Families, the popup counts a model once whatever route a tool recorded, and keeps versions and sizes apart", () => {
  const models: Entry[] = [["openai/gpt-5.4", 2], ["gpt-5.4", 5, "codex"], ["gpt-5.4", 1], ["openai/gpt-5.4-mini", 3], ["gpt-5.4-mini", 1]];
  assert.deepEqual(familyOutline(details(models, "family")), [
    "GPT: $12 · 120 tokens",
    "  gpt-5.4: $8 · 80 tokens", "    Codex: $5 · 50 tokens", "    OpenCode: $3 · 30 tokens",
    "  gpt-5.4-mini [OpenCode]: $4 · 40 tokens",
  ]);
  // Tools shows the names as recorded.
  assert.match(details(models), />openai\/gpt-5\.4</);
});

test("in Families, names that differ only in case are one model, shown with its capitals", () => {
  const expected = ["MiniMax: $8 · 80 tokens", "  MiniMax-M3: $8 · 80 tokens", "    Codex: $5 · 50 tokens", "    OpenCode: $3 · 30 tokens"];
  const models: Entry[] = [["minimax-m3", 2], ["MiniMaxAI/MiniMax-M3", 1], ["minimax-m3", 5, "codex"]];
  assert.deepEqual(familyOutline(details(models, "family")), expected);
  assert.deepEqual(familyOutline(details([...models].reverse(), "family")), expected);
});

test("in Families, a model without a price says so on its line and tool rows", () => {
  const html = details([["gpt-5.4", 5, "codex"], ["openai/gpt-5.4", 0, "opencode", true], ["kimi-k3.2-flash", 0, "opencode", true]], "family");
  assert.deepEqual(familyOutline(html), [
    "GPT: $5+ · 50 tokens",
    "  gpt-5.4: $5+ · Pricing unavailable · 50 tokens", "    Codex: $5 · 50 tokens", "    OpenCode: Pricing unavailable · 0 tokens",
    "Kimi: $0+ · 0 tokens", "  kimi-k3.2-flash [OpenCode]: Pricing unavailable · 0 tokens",
  ]);
});

test("families have their company's logo, and those without one a colored square", () => {
  const ids = ["gemini", "gemma", "nano", "veo", "gpt", "o", "whisper", "claude", "grok", "composer", "kimi", "other"];
  const icons = runInNewContext(`${escape}\n${presentation}\nids.map((id) => sourceIcon("family:" + id).match(/data-icon="([^"]+)"/)?.[1] ?? "square")`, { state: makeState(), ids });
  assert.deepEqual(Array.from(icons as string[]), ["gemini", "gemini", "gemini", "gemini", "openai", "openai", "openai", "claude", "grok", "cursor", "square", "square"]);
  // With models.dev's logos, only companies without one are left with a square. The dashboard's own logos come first.
  const usage = { modelFamilies, makerLogos: { moonshotai: "abc123", openai: "def456" } };
  const [kimi, gpt, hermes] = Array.from(runInNewContext(`${escape}\n${presentation}\n["kimi", "gpt", "hermes"].map((id) => sourceIcon("family:" + id))`, { state: makeState({ dashboard: { usage } }), fetch: async () => ({ ok: false }) }) as string[]);
  assert.match(kimi, /<i class="icon-tinted" data-logo="maker-moonshotai" data-tool="family:kimi" style="--tool-color:var\(--[a-z]+\)"><\/i>/);
  // The square is still there until the logo has loaded, and if it does not.
  assert.match(kimi, /icon-fallback"><span class="legend-key" data-tool="family:kimi"/);
  assert.match(gpt, /data-icon="openai"/);
  assert.doesNotMatch(gpt, /icon-tinted/);
  assert.doesNotMatch(hermes, /source-icon/);
});

test("the popup keeps a plain list when headings would group nothing", () => {
  for (const models of [[["gpt-6-luna", 1], ["gpt-6.2-sol", 14]], [["gpt-6-luna", 1], ["kimi-k3.2-flash", 2]], [["gpt-6-luna", 1]]] as Entry[][]) {
    const html = details(models);
    assert.doesNotMatch(html, /<h4>/);
    assert.equal((html.match(/class="detail-model"/g) || []).length, models.length);
  }
});

test("Settings lists used and changed families first and the rest under More families", () => {
  const colorState = between("const toolColorsPath =", "let savedLabelIcons");
  const appearance = between("let savedLabelIcons", "function settingsHashSection(");
  const element = { innerHTML: "" };
  const state = makeState();
  state.dashboard.usage = { modelFamilies, records };
  runInNewContext(`${escape}\n${presentation}\n${colorState}\n${appearance}\ntoolColors = { "family:kimi": "#123456", "family:retired": "#123456" }; renderAppearanceSettings({ providerOrder: ["codex"], providers: {} }, ["opencode"]);`, { state, $: () => element, document: { querySelectorAll: () => [] } });
  const [open, more] = element.innerHTML.split("<details");
  const ids = (html: string) => [...html.matchAll(/data-tool-row="([^"]+)"/g)].map((match) => match[1]);
  assert.deepEqual(ids(open), ["codex", "opencode", "family:claude", "family:gemini", "family:gemma", "family:gpt", "family:kimi", "family:other"]);
  assert.ok(ids(more).includes("family:qwen"));
  assert.equal(new Set([...ids(open), ...ids(more)]).size, 2 + Object.keys(modelFamilies).length + 1);
  assert.match(open, /data-tool-row="family:gemma".*?Same as Antigravity unless changed/);
  assert.match(open, /aria-label="GPT family color"/);
});
