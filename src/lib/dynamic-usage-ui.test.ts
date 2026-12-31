import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const app = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
const presentation = app.slice(app.indexOf("const usageSourceNames ="), app.indexOf("const HOT_USAGE_POLL_INTERVAL_MS"));
const escape = app.slice(app.indexOf("const escapeHtml ="), app.indexOf("const usageSourceNames ="));

test("service worker keeps custom label icons available offline across revision URLs", async () => {
  const listeners = new Map<string, (event: unknown) => void>();
  const stored = new Map<string, Response>();
  let offline = false;
  runInNewContext(readFileSync(new URL("../public/sw.js", import.meta.url), "utf8"), {
    URL, Request, Response,
    self: { location: { origin: "https://dashboard.test" }, addEventListener: (type: string, listener: (event: unknown) => void) => listeners.set(type, listener) },
    caches: { open: async () => ({ put: async (key: Request, response: Response) => { stored.set(key.url, response); }, match: async (key: Request) => stored.get(key.url)?.clone() }) },
    fetch: async () => { if (offline) throw new Error("Offline"); return new Response("<svg/>", { headers: { "content-type": "image/svg+xml" } }); },
  });
  const request = async (revision: string) => {
    let response!: Promise<Response>;
    const pending: Promise<unknown>[] = [];
    listeners.get("fetch")!({ request: new Request(`https://dashboard.test/icons/selfhst-home-assistant.svg?v=${revision}`), respondWith: (value: Promise<Response>) => { response = value; }, waitUntil: (value: Promise<unknown>) => pending.push(value) });
    const result = await response;
    await Promise.all(pending);
    return result;
  };
  assert.equal(await (await request("first")).text(), "<svg/>");
  offline = true;
  assert.equal(await (await request("second")).text(), "<svg/>");
  assert.deepEqual([...stored.keys()], ["https://dashboard.test/icons/selfhst-home-assistant.svg"]);
});

test("usage date stays inline without an arbitrary width cap and cannot wrap internally", () => {
  const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
  const styles = readFileSync(new URL("../public/styles.css", import.meta.url), "utf8");
  assert.match(html, /<div class="usage-total-row">\s*<strong id="usage-total">\$0\.00<\/strong>\s*<span class="usage-average" id="usage-average" hidden><span class="visually-hidden" id="usage-average-label">Daily average <\/span><span id="usage-average-value">\$0\.00<\/span><span class="usage-average-unit" id="usage-average-unit">\/day<\/span><\/span>\s*<\/div>/);
  assert.match(html, /class="usage-caption"><span id="usage-total-caption">Today<\/span> · <span id="usage-total-date" class="usage-date">—<\/span><\/span>/);
  assert.match(styles, /\.chart-topline \.usage-average\[hidden\]\s*\{\s*display:\s*none;\s*\}/);
  assert.match(styles, /\.chart-topline \.usage-average span:where\(:not\(\.visually-hidden\)\)\s*\{/);
  assert.match(styles, /\.chart-topline \.usage-average \.usage-average-unit\s*\{[^}]*font-weight:\s*400;[^}]*color:\s*var\(--faint\);/);
  assert.match(styles, /\.usage-caption span\s*\{[^}]*display:\s*inline;/);
  assert.match(styles, /\.usage-caption \.usage-date\s*\{[^}]*display:\s*inline-block;[^}]*white-space:\s*nowrap;/);
  assert.doesNotMatch(styles, /\.usage-metric span\s*\{[^}]*max-width:/);
  const updates = app.split("\n").filter((line) => /\$\("#usage-total-(caption|date)"\)\.textContent =/.test(line)).join("\n");
  const elements = new Map<string, { textContent: string }>();
  runInNewContext(updates, {
    $: (selector: string) => {
      if (!elements.has(selector)) elements.set(selector, { textContent: "" });
      return elements.get(selector);
    },
    state: { range: "calendar-month" }, usagePresetLabel: () => "This month", dateRange: "Oct 1–19",
  });
  assert.equal(elements.get("#usage-total-caption")?.textContent, "This month");
  assert.equal(elements.get("#usage-total-date")?.textContent, "—");
  assert.match(updates, /\$\("#usage-total-date"\)\.textContent = dateRange;/);
});

test("known source names and colors remain curated and fallback colors are stable", () => {
  const result = runInNewContext(`${presentation}; [usageSourceName("opencode"), usageSourceColor("codex"), usageSourceColor("opencode"), usageSourceColor("hermes"), usageSourceColor("antigravity"), usageSourceName("new_tool.v2"), usageSourceColor("new-tool"), usageSourceColor("new-tool")]`);
  assert.deepEqual(Array.from(result).slice(0, 6), ["OpenCode", "mint", "violet", "yellow", "antigravity", "New Tool V2"]);
  assert.equal(result[6], result[7]);
  assert.deepEqual(Array.from(runInNewContext(`${presentation}; [usageSourceColor("claude"), usageSourceColor("gemini"), usageSourceColor("gemini-cli")]`)), ["claude", "gemini", "gemini"]);
});

test("expanded fallback palette has matching bar, legend, and tooltip styles", () => {
  const styles = readFileSync(new URL("../public/styles.css", import.meta.url), "utf8");
  const colors: string[] = Array.from(runInNewContext(`${presentation}; Array.from({ length: 128 }, (_, index) => usageSourceColor('future-tool-' + index))`));
  assert.equal(new Set(colors).size, 6);
  for (const reserved of ["claude", "antigravity", "gemini", "orange", "blue"]) assert.ok(!colors.includes(reserved));
  for (const color of ["rose", "yellow", "teal", "claude", "antigravity", "gemini"]) {
    if (!["claude", "antigravity", "gemini"].includes(color)) assert.ok(colors.includes(color));
    assert.ok(styles.includes(`--${color}:`));
  }
  assert.match(styles, /\.legend-key, \.tooltip-harness-dot, \.chart-segment \{ background: var\(--tool-color/);
});

test("usage breakdown header badges have spacing before the agent name", () => {
  const styles = readFileSync(new URL("../public/styles.css", import.meta.url), "utf8");
  assert.match(styles, /\.detail-group h3 \.legend-key\s*\{[^}]*margin:\s*0 6px 0 0\s*;/);
});

test("chart legend groups each dynamic badge with its escaped label", () => {
  const start = app.indexOf('$(".chart-legend").innerHTML =');
  const legend = app.slice(start, app.indexOf('document.querySelectorAll("[data-usage-source]")', start));
  const element = { innerHTML: "" };
  const render = (providers: string[]) => runInNewContext(`${escape}\n${presentation}\n${legend}`, {
    $: () => element,
    enabledSources: new Set(providers), chartGroups: providers,
    state: { sourceSelections: new Map() },
    sourceColors: () => "mint",
    sourceNames: (provider: string) => provider,
  });
  render(["Codex", "A long agent name", "<agent>"]);
  assert.match(element.innerHTML, />Codex<\/button>/);
  assert.match(element.innerHTML, />A long agent name<\/button>/);
  assert.match(element.innerHTML, />&lt;agent&gt;<\/button>/);
  assert.equal((element.innerHTML.match(/aria-pressed="true"/g) || []).length, 3);
  assert.doesNotMatch(element.innerHTML, /class="legend-key"/);
  render(["codex"]);
  assert.match(element.innerHTML, /data-icon="openai"[^>]*width="14" height="14"/);
  render([]);
  assert.equal(element.innerHTML, "No local usage sources enabled");
});

test("placeholder legend groups badges and labels, with non-wrapping flex items", () => {
  const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
  const legend = html.match(/<div class="chart-legend">(.*?)<\/div>/)![1];
  const expected = runInNewContext(`${escape}\n${presentation}\n["codex", "opencode", "hermes", "antigravity"].map(id => '<span class="chart-legend-item">' + sourceIcon(id) + usageSourceName(id) + '</span>').join('');`);
  assert.equal(legend, expected);
  const styles = readFileSync(new URL("../public/styles.css", import.meta.url), "utf8");
  const itemStyles = styles.match(/\.chart-legend \.chart-legend-item\s*\{([^}]*)\}/)![1];
  for (const rule of [/display:\s*inline-flex;/, /align-items:\s*center;/, /white-space:\s*nowrap;/, /gap:\s*6px;/]) {
    assert.match(itemStyles, rule);
  }
  assert.match(styles, /\.chart-legend \.legend-key\s*\{[^}]*flex-shrink:\s*0;/);
});

test("settings list dynamic sources, honor saved toggles, and escape labels and IDs", async () => {
  const settings = app.slice(app.indexOf("async function loadSettings("), app.indexOf("function showToast("));
  const elements = new Map<string, { innerHTML: string }>();
  await runInNewContext(`${escape}\n${presentation}\n${settings}\nloadSettings();`, {
    fetch: async () => ({ ok: true, json: async () => ({ providerOrder: [], providers: {}, usageSources: { "new-tool": { enabled: true }, "another-agent": { enabled: false }, 'odd-"<tool>': { enabled: true } } }) }),
    state: { hour12: false }, fetchLabelIcons() {}, askCursorExportDate: () => () => {}, askServerVersion: () => () => {}, askCursorImportRedraw: () => () => {}, renderColdUsageSettings() {}, renderDeviceSettings() {}, renderAppearanceSettings() {},
    document: { querySelectorAll: () => [] },
    $: (selector: string) => {
      if (!elements.has(selector)) elements.set(selector, { innerHTML: "" });
      return elements.get(selector);
    },
  });
  const html = elements.get("#provider-settings")!.innerHTML;
  assert.match(html, /New Tool usage/);
  assert.match(html, /data-provider="new-tool" checked/);
  assert.match(html, /data-provider="another-agent"\s+aria-label/);
  assert.doesNotMatch(html, /<tool>|data-provider="odd-"/);
  assert.match(html, /&quot;&lt;tool&gt;/i);
});

test("settings show icons in both provider sections without changing controls", async () => {
  const settings = app.slice(app.indexOf("async function loadSettings("), app.indexOf("function showToast("));
  const elements = new Map<string, { innerHTML: string }>();
  const providerOrder = ["codex", "openrouter", "opencode-go", "ollama", "claude"];
  const usageSources = Object.fromEntries(["codex", "opencode", "hermes", "antigravity", "custom-agent"].map((id) => [id, { enabled: true }]));
  await runInNewContext(`${escape}\n${presentation}\n${settings}\nloadSettings();`, {
    fetch: async () => ({ ok: true, json: async () => ({ providerOrder, providers: Object.fromEntries(providerOrder.map((id) => [id, { name: id, description: "Example", enabled: true }])), usageSources }) }),
    state: { hour12: false }, fetchLabelIcons() {}, askCursorExportDate: () => () => {}, askServerVersion: () => () => {}, askCursorImportRedraw: () => () => {}, renderColdUsageSettings() {}, renderDeviceSettings() {}, renderAppearanceSettings() {}, document: { querySelectorAll: () => [] },
    $: (selector: string) => { if (!elements.has(selector)) elements.set(selector, { innerHTML: "" }); return elements.get(selector); },
  });
  const html = elements.get("#provider-settings")!.innerHTML;
  const quota = html.split("Quota providers</p>")[1].split("<p class=\"settings-group\">Usage sources")[0];
  const usage = html.split("Usage sources</p>")[1];
  assert.equal((quota.match(/<img /g) || []).length, 5);
  assert.equal((usage.match(/<img /g) || []).length, 4);
  for (const icon of ["openai", "openrouter", "opencode", "ollama", "claude"]) assert.match(quota, new RegExp(`data-icon="${icon}"[^>]*width="14" height="14"`));
  assert.match(usage, /class="legend-key" data-tool="custom-agent" style="--tool-color:var\(--\w+\)"><\/span>Custom Agent usage/);
  assert.match(quota, /data-provider="codex" checked/);
  assert.match(usage, /data-kind="usage" data-provider="custom-agent" checked/);
  assert.doesNotMatch(html, /12-hour times/);
});

const appearance = app.slice(app.indexOf("function renderAppearanceSettings("), app.indexOf("function settingsHashSection("));
const colorState = app.slice(app.indexOf("const settingsSections ="), app.indexOf("function renderAppearanceSettings("));

test("Appearance keeps icon fields inline with label colors and shows actual built-in sources read-only", () => {
  const id = `openrouter-${"a".repeat(24)}`;
  let html = "";
  runInNewContext(`${escape}\n${presentation}\n${colorState}\n${appearance}\nconfiguredLabelNames = { [id]: 'Home <lab>' }; renderAppearanceSettings(data, []);`, {
    id, data: { providerOrder: ["codex", "hermes"], providers: {} }, state: { hour12: false },
    document: { querySelectorAll: () => [] }, $: () => ({ set innerHTML(value: string) { html = value; } }),
  });
  assert.match(html, /selfh.st: openai-light/);
  assert.match(html, /theSVG: nousresearch-hermes\/default/);
  assert.equal((html.match(/data-label-icon=/g) || []).length, 1);
  assert.match(html, /Home &lt;lab&gt;/);
  assert.match(html, new RegExp(`data-tool-color="${id}"`));
  assert.match(html, /href="https:\/\/selfh.st\/icons\/"[^>]*rel="noopener noreferrer"/);
  assert.doesNotMatch(html, /src="https:/);
});

test("label edits preview once, save failed slugs on exit, reject unsafe slugs and clear assignments", async () => {
  const id = `openrouter-${"a".repeat(24)}`;
  const requests: Array<{ url: string; body: any }> = [];
  const api = runInNewContext(`${escape}\n${presentation}\n${colorState}\n({ preview: previewLabelIcon, save: saveLabelIcons, fetch: fetchLabelIcons, icon: sourceIcon, get icons() { return labelIcons; }, errors: labelIconErrors })`, {
    state: {}, document: { querySelectorAll: () => [] },
    fetch: async (url: string, options?: { method?: string; body?: string }) => {
      requests.push({ url, body: options?.body ? JSON.parse(options.body) : null });
      return { ok: true, json: async () => url.endsWith("preview") ? { revision: null, error: "Missing icon" } : options?.method === "PUT" ? { icons: Object.fromEntries(Object.entries(JSON.parse(options.body!).icons).filter(([, value]) => value !== null)) } : { icons: {}, labels: {} } };
    },
  });
  const input = { dataset: { labelIcon: id }, value: " missing-icon " };
  await api.preview(input);
  assert.equal(input.value, "missing-icon");
  assert.equal(api.icons[id], "missing-icon");
  assert.equal(api.errors.get(id), "Missing icon");
  assert.doesNotMatch(api.icon(id), /<img/);
  await api.preview(input);
  assert.equal(requests.length, 1, "unchanged blur and Enter do not retry failed fetches");
  await api.fetch();
  assert.equal(api.icons[id], "missing-icon", "refetch preserves unsaved edits");
  await api.save();
  assert.deepEqual(requests.at(-1)?.body.icons, { [id]: "missing-icon" });
  input.value = "https://evil.test/icon.svg";
  const before = requests.length;
  await api.preview(input);
  assert.equal(requests.length, before);
  assert.equal(api.icons[id], "missing-icon");
  input.value = "";
  await api.preview(input);
  await api.save();
  assert.deepEqual(requests.at(-1)?.body.icons, { [id]: null });
});

test("restored icon fields adopt remote changes unless their raw input was edited", async () => {
  const id = `openrouter-${"a".repeat(24)}`;
  const input = { dataset: { labelIcon: id }, value: "first" };
  let remote = "first";
  const puts: unknown[] = [];
  const api = runInNewContext(`${escape}\n${presentation}\n${colorState}\n({ fetch: fetchLabelIcons, save: saveLabelIcons, baselines: labelIconInputBaselines, get icons() { return labelIcons; } })`, {
    state: {}, document: { querySelectorAll: (selector: string) => selector === "[data-label-icon]" ? [input] : [] },
    fetch: async (url: string, options?: { method?: string; body?: string }) => {
      if (options?.method === "PUT") { puts.push(JSON.parse(options.body!)); return { ok: true, json: async () => ({ icons: { [id]: remote } }) }; }
      if (url.endsWith("preview")) return { ok: true, json: async () => ({ revision: null }) };
      return { ok: true, json: async () => ({ icons: { [id]: remote }, labels: { [id]: "Home" }, labelsConfirmed: true }) };
    },
  });
  api.baselines.set(input, input.value);
  await api.fetch();
  remote = "second";
  await api.fetch();
  assert.equal(input.value, "second");
  await api.save();
  assert.equal(puts.length, 0, "closing an untouched restored field does not overwrite the server");
  input.value = "unblurred";
  remote = "third";
  await api.fetch();
  assert.equal(input.value, "unblurred");
  assert.equal(api.icons[id], "third");
  await api.save();
  assert.equal((puts[0] as any).icons[id], "unblurred");
});

test("successful previews render same-origin icons and stale preview responses cannot replace newer edits", async () => {
  const id = `openrouter-${"b".repeat(24)}`;
  const completions = new Map<string, (value: unknown) => void>();
  const api = runInNewContext(`${escape}\n${presentation}\n${colorState}\n({ preview: previewLabelIcon, icon: sourceIcon, get icons() { return labelIcons; }, get revisions() { return iconRevisions; } })`, {
    state: {}, document: { querySelectorAll: () => [] },
    fetch: (_: string, options: { body: string }) => new Promise((resolve) => completions.set(JSON.parse(options.body).slug, (value) => resolve({ ok: true, json: async () => value }))),
  });
  const input = { dataset: { labelIcon: id }, value: "first" };
  const first = api.preview(input);
  await Promise.resolve();
  input.value = "second";
  const second = api.preview(input);
  await Promise.resolve();
  completions.get("second")!({ revision: "2".repeat(64) });
  await second;
  completions.get("first")!({ revision: "1".repeat(64) });
  await first;
  assert.equal(api.icons[id], "second");
  assert.match(api.icon(id), /src="\/icons\/selfhst-second.svg\?v=2{64}"/);
  assert.equal(api.revisions["selfhst-first"], undefined);
});

test("preview loading suppresses fetch errors and save failures clear on retry", async () => {
  const id = `openrouter-${"c".repeat(24)}`;
  const error = { textContent: "", hidden: true };
  let finish!: (value: unknown) => void;
  let failSave = true;
  const toasts: string[] = [];
  const api = runInNewContext(`${escape}\n${presentation}\n${colorState}\n({ preview: previewLabelIcon, save: saveLabelIcons, errors: labelIconErrors })`, {
    state: {}, showToast: (value: string) => toasts.push(value),
    document: { querySelectorAll: (selector: string) => selector === "[data-tool-row]" ? [{ dataset: { toolRow: id }, querySelector: (s: string) => s === "[data-icon-error]" ? error : null }] : [] },
    fetch: (url: string) => url.endsWith("preview") ? new Promise((resolve) => { finish = resolve; }) : Promise.resolve({ ok: !failSave, json: async () => ({ icons: { [id]: "example" } }) }),
  });
  const preview = api.preview({ dataset: { labelIcon: id }, value: "example" });
  assert.equal(error.textContent, "");
  finish({ ok: true, json: async () => ({ revision: null, error: "Missing icon" }) });
  await preview;
  assert.equal(error.textContent, "Missing icon");
  await api.save();
  assert.match(error.textContent, /could not be saved/);
  assert.equal(toasts.length, 1);
  failSave = false;
  await api.save();
  assert.equal(api.errors.has(id), false);
  assert.match(error.textContent, /Icon unavailable/);
});

test("offline and malformed preview responses show a fixed Appearance error", async () => {
  const id = `openrouter-${"d".repeat(24)}`;
  let mode = 0;
  const api = runInNewContext(`${escape}\n${presentation}\n${colorState}\n({ preview: previewLabelIcon, errors: labelIconErrors })`, {
    state: {}, document: { querySelectorAll: () => [] },
    fetch: async () => {
      if (!mode++) throw new Error("private browser detail");
      return { ok: false, json: async () => { throw new Error("parser detail"); } };
    },
  });
  const input = { dataset: { labelIcon: id }, value: "first" };
  await api.preview(input);
  assert.equal(api.errors.get(id), "Icon unavailable. Edit the slug to retry.");
  input.value = "second";
  await api.preview(input);
  assert.equal(api.errors.get(id), "Icon unavailable. Edit the slug to retry.");
});

test("settings list the Grok usage source with the other known tools, before unknown tools", async () => {
  const settings = app.slice(app.indexOf("async function loadSettings("), app.indexOf("function showToast("));
  const elements = new Map<string, { innerHTML: string }>();
  const providerOrder = ["codex", "grok"];
  const usageSources = Object.fromEntries(["custom-agent", "grok", "aaa-agent", "claude", "codex"].map((id) => [id, { enabled: true }]));
  await runInNewContext(`${escape}\n${presentation}\n${settings}\nloadSettings();`, {
    fetch: async () => ({ ok: true, json: async () => ({ providerOrder, providers: Object.fromEntries(providerOrder.map((id) => [id, { name: id, description: "Example", enabled: true }])), usageSources }) }),
    state: { hour12: false }, fetchLabelIcons() {}, askCursorExportDate: () => () => {}, askServerVersion: () => () => {}, askCursorImportRedraw: () => () => {}, renderColdUsageSettings() {}, renderDeviceSettings() {}, renderAppearanceSettings() {}, document: { querySelectorAll: () => [] },
    $: (selector: string) => { if (!elements.has(selector)) elements.set(selector, { innerHTML: "" }); return elements.get(selector); },
  });
  const usage = elements.get("#provider-settings")!.innerHTML.split("Usage sources</p>")[1];
  const rows = [...usage.matchAll(/data-kind="usage" data-provider="([^"]+)"/g)].map((match) => match[1]);
  assert.deepEqual(rows, ["codex", "claude", "grok", "aaa-agent", "custom-agent"]);
  assert.match(usage, /data-icon="grok"/);
});

test("appearance lists each tool once by canonical id with color controls and the per-device clock toggle", () => {
  const elements = new Map<string, { innerHTML: string }>();
  const providerOrder = ["codex", "openrouter", "opencode-go", "ollama", "claude"];
  // gemini-cli and cursor are drawn as Antigravity and Grok Build, so they share those rows instead of getting their own.
  const usageIds = ["codex", "opencode", "gemini-cli", "custom-agent", "claude", "cursor", "antigravity"];
  runInNewContext(`${escape}\n${presentation}\n${colorState}\n${appearance}\nrenderAppearanceSettings(data, usageIds);`, {
    data: { providerOrder, providers: Object.fromEntries(providerOrder.map((id) => [id, { name: `Provider ${id}` }])) }, usageIds,
    state: { hour12: true }, document: { querySelectorAll: () => [] },
    $: (selector: string) => { if (!elements.has(selector)) elements.set(selector, { innerHTML: "" }); return elements.get(selector); },
  });
  const html = elements.get("#appearance-settings")!.innerHTML;
  const rows = [...html.matchAll(/data-tool-row="([^"]+)"/g)].map((match) => match[1]);
  assert.deepEqual(rows, ["codex", "openrouter", "opencode", "ollama", "claude", "antigravity", "custom-agent", "grok"]);
  assert.match(html, /<input class="switch" type="checkbox" data-kind="time-format" checked/);
  assert.ok(html.indexOf("12-hour times") < html.indexOf('class="settings-group">Colors'));
  assert.match(html, /data-tool-color="openrouter" value="#66c9bf"/);
  assert.match(html, /data-tool-color="opencode" value="#c7b8ff"/);
  assert.equal((html.match(/<button[^>]*data-color-reset[^>]* hidden/g) || []).length, 8);
  assert.equal((html.match(/<button[^>]*data-color-undo[^>]* hidden/g) || []).length, 8);
});

test("default tool colors match the stylesheet and overrides win only for the canonical tool", () => {
  const styles = readFileSync(new URL("../public/styles.css", import.meta.url), "utf8");
  const tokens = runInNewContext(`${presentation}; colorTokenHex`) as Record<string, string>;
  for (const [token, hex] of Object.entries(tokens)) assert.ok(styles.includes(`--${token}: ${hex};`), token);
  const result = runInNewContext(`${presentation}; toolColors = { opencode: "#112233" }; [toolColorValue("opencode-go"), toolColorValue("opencode"), toolColorValue("codex"), toolColorValue("openrouter"), defaultToolHex("ollama")]`);
  assert.deepEqual(Array.from(result), ["#112233", "#112233", "var(--mint)", "var(--teal)", "#aeb8b2"]);
});

function colorHarness(fetchImpl: (url: string, init?: { method?: string; body?: string; keepalive?: boolean }) => Promise<{ ok: boolean; json?: () => Promise<unknown> }>) {
  const rows = new Map<string, { input: { value: string }; reset: { hidden: boolean }; undo: { hidden: boolean } }>();
  const toasts: string[] = [];
  const row = (id: string) => { if (!rows.has(id)) rows.set(id, { input: { value: "" }, reset: { hidden: true }, undo: { hidden: true } }); return rows.get(id)!; };
  const context: Record<string, unknown> = {
    fetch: fetchImpl, showToast: (message: string) => toasts.push(message),
    document: {
      querySelectorAll: (selector: string) => selector === "[data-tool-row]" ? [...rows].map(([id, value]) => ({ dataset: { toolRow: id }, querySelector: (target: string) => target.includes("tool-color") ? value.input : target.includes("reset") ? value.reset : value.undo })) : [],
    },
  };
  const api = runInNewContext(`${escape}\n${presentation}\n${colorState}\n({ preview: previewToolColor, set: setToolColor, save: saveToolColors, refetch: fetchToolColors, adopt: adoptServerColors, clean: cleanToolColors, get colors() { return toolColors; }, get saved() { return savedToolColors; }, undo: colorUndo, editStart: colorEditStart })`, context) as {
    preview(id: string, color: string): void; set(id: string, color: string | null): void; save(keepalive?: boolean): Promise<void>; refetch(): Promise<void>; adopt(colors: Record<string, string>): void; clean(raw: unknown): Record<string, string>;
    colors: Record<string, string>; saved: Record<string, string>; undo: Map<string, string | null>; editStart: Map<string, string | null>;
  };
  return { api, row, toasts };
}

test("live color edits keep one undo step per tool and treat the default hex as no override", () => {
  const { api, row } = colorHarness(async () => ({ ok: true }));
  row("codex");
  api.preview("codex", "#111111");
  api.preview("codex", "#222222");
  assert.equal(api.undo.get("codex"), null);
  assert.equal(row("codex").undo.hidden, false);
  assert.equal(row("codex").reset.hidden, false);
  api.editStart.delete("codex");
  api.preview("codex", "#333333");
  assert.equal(api.undo.get("codex"), "#222222");
  api.editStart.delete("codex");
  api.preview("codex", "#a8f2cf");
  assert.equal(api.colors.codex, undefined);
  assert.equal(row("codex").reset.hidden, true);
});

test("color changes save as one batched PUT with nulls for removed overrides and revert with a toast on failure", async () => {
  const requests: Array<{ url: string; method?: string; body: unknown; keepalive?: boolean }> = [];
  let ok = true;
  const { api, row, toasts } = colorHarness(async (url, init) => { requests.push({ url, method: init?.method, body: init?.body && JSON.parse(init.body), keepalive: init?.keepalive }); return { ok }; });
  row("codex"); row("claude");
  api.adopt({ claude: "#abcdef" });
  api.preview("codex", "#111111");
  api.editStart.delete("codex");
  api.set("claude", null);
  await api.save();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, "/api/v1/appearance/colors");
  assert.equal(requests[0].method, "PUT");
  assert.deepEqual(requests[0].body, { colors: { codex: "#111111", claude: null } });
  assert.deepEqual({ ...api.saved }, { codex: "#111111" });
  await api.save();
  assert.equal(requests.length, 1, "nothing left to save");

  ok = false;
  api.preview("codex", "#222222");
  api.editStart.delete("codex");
  await api.save();
  assert.equal(api.colors.codex, "#111111");
  assert.equal(row("codex").input.value, "#111111");
  assert.equal(api.undo.get("codex"), "#111111", "undo history is left unchanged by a failed save");
  assert.deepEqual(toasts, ["Colors could not be saved"]);

  ok = true;
  api.preview("codex", "#333333");
  await api.save(true);
  assert.equal(requests.at(-1)!.keepalive, true);
});

test("a failed save does not roll back a tool edited again while the request was pending", async () => {
  const pending: Array<(value: { ok: boolean }) => void> = [];
  const { api, row } = colorHarness(() => new Promise((resolve) => pending.push(resolve)));
  row("codex");
  api.adopt({ codex: "#111111" });
  api.set("codex", "#222222");
  const first = api.save();
  await new Promise((resolve) => setImmediate(resolve));
  api.set("codex", "#333333");
  const second = api.save();
  pending.shift()!({ ok: false });
  await first;
  assert.equal(api.colors.codex, "#333333", "the newer edit survives the older failure");
  await new Promise((resolve) => setImmediate(resolve));
  pending.shift()!({ ok: true });
  await second;
  assert.deepEqual({ ...api.saved }, { codex: "#333333" });
});

test("keepalive saves count as saved so a later reset is still sent", async () => {
  const bodies: unknown[] = [];
  const { api } = colorHarness(async (_url, init) => { bodies.push(init?.body && JSON.parse(init.body)); return { ok: true }; });
  api.set("codex", "#123456");
  await api.save(true);
  assert.deepEqual({ ...api.saved }, { codex: "#123456" });
  api.set("codex", null);
  await api.save();
  assert.deepEqual(bodies.at(-1), { colors: { codex: null } });
});

test("a restore refetch waits for an outstanding keepalive PUT before reading colors", async () => {
  let server: Record<string, string> = {};
  let finishPut: (() => void) | undefined;
  const { api } = colorHarness((_url, init) => {
    if (init?.method === "PUT") return new Promise((resolve) => { finishPut = () => { server = { ...server, ...JSON.parse(init.body!).colors }; resolve({ ok: true }); }; });
    return Promise.resolve({ ok: true, json: async () => ({ colors: { ...server } }) });
  });
  api.set("codex", "#123456");
  await api.save(true);
  let refetched = false;
  const refetch = api.refetch().then(() => { refetched = true; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(refetched, false, "the GET waits for the pending PUT");
  finishPut!();
  await refetch;
  assert.deepEqual({ ...server }, { codex: "#123456" });
  assert.deepEqual({ ...api.colors }, { codex: "#123456" });
  assert.deepEqual({ ...api.saved }, { codex: "#123456" });
});

test("refetched colors follow the server except for unsaved local edits", () => {
  const { api } = colorHarness(async () => ({ ok: true }));
  api.adopt({ codex: "#111111", claude: "#222222" });
  assert.deepEqual({ ...api.colors }, { codex: "#111111", claude: "#222222" });
  api.set("codex", "#999999");
  api.adopt({ codex: "#444444", claude: "#555555", hermes: "#666666" });
  assert.deepEqual({ ...api.colors }, { codex: "#999999", claude: "#555555", hermes: "#666666" });
  assert.deepEqual({ ...api.clean({ a: "#ABCDEF", b: "red", c: 4 }) }, { a: "#abcdef" });
});

test("settings sections use hash URLs, replaceState for switching, and keep the last section per device", () => {
  const navigation = app.slice(app.indexOf("function settingsHashSection("), app.indexOf("function bindSettingsDialog("));
  const bind = app.slice(app.indexOf("function bindSettingsDialog("), app.indexOf('$("#refresh-button")'));
  const history: string[] = [];
  const storage = new Map<string, string>();
  const location = { hash: "#settings/usage", pathname: "/", search: "" };
  const context = {
    location, localStorage: { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value) },
    history: { replaceState: (_: unknown, __: string, url: string) => { history.push(url); location.hash = url; } },
    document: { querySelectorAll: () => [] }, saveLabelIcons: () => Promise.resolve(), saveToolColors: () => { history.push("save"); return Promise.resolve(); }, settingsSections: ["appearance", "sources", "usage"], settingsSectionStorageKey: "k",
  };
  const api = runInNewContext(`let activeSettingsSection = null;\n${navigation}\n({ hash: settingsHashSection, stored: storedSettingsSection, show: showSettingsSection })`, context) as { hash(): string | null; stored(): string; show(section: string, update?: boolean): void };
  assert.equal(api.hash(), "usage");
  location.hash = "#settings/bogus";
  assert.equal(api.hash(), null);
  assert.equal(api.stored(), "sources");
  api.show("appearance");
  assert.deepEqual(history, ["#settings/appearance"]);
  assert.equal(api.stored(), "appearance");
  api.show("sources");
  assert.deepEqual(history, ["#settings/appearance", "save", "#settings/sources"]);
  assert.match(bind, /dialog\.addEventListener\("close"/);
  assert.match(bind, /window\.addEventListener\("pagehide", \(\) => \{ void saveToolColors\(true\); void saveLabelIcons\(true\); \}\)/);
  assert.match(bind, /window\.addEventListener\("pageshow", \(event\) => \{\s*if \(!event\.persisted\)\s*return;\s*void fetchToolColors\(\)/);
  assert.match(bind, /history\.back\(\)/);
});

test("usage shows Gemini as Antigravity and Cursor as Grok Build without touching other sources", () => {
  const record = (provider: string, model: string, costUsd: number) => ({ hostId: "h", date: "2026-12-01", provider, model, inputTokens: 1, cachedInputTokens: 0, cacheCreationTokens: 0, outputTokens: 1, reasoningTokens: 0, costUsd });
  const usage = {
    totalCostUsd: 10,
    providers: ["codex", "antigravity", "gemini", "grok", "cursor"],
    records: [record("gemini", "gemini-3-pro", 1), record("cursor", "grok-4.7-medium", 2), record("grok", "grok-4.7-build", 3), record("codex", "gpt", 4)],
    byProvider: [{ provider: "grok", costUsd: 3, totalTokens: 2 }, { provider: "cursor", costUsd: 2, totalTokens: 2, missingPricing: true }],
    byModel: [{ provider: "cursor", model: "m", costUsd: 2 }, { provider: "grok", model: "m", costUsd: 3 }],
    daily: [{ date: "2026-12-01", costUsd: 10, totalTokens: 8, byProvider: { gemini: { costUsd: 1, totalTokens: 2 }, antigravity: { costUsd: 1, totalTokens: 2 } }, byModel: [{ provider: "cursor", models: [{ model: "m", costUsd: 2 }] }, { provider: "grok", models: [{ model: "m", costUsd: 3 }] }] }],
  };
  const merged = JSON.parse(JSON.stringify(runInNewContext(`${presentation}; mergeUsageSources(usage)`, { usage, state: undefined })));
  assert.deepEqual(merged.providers, ["codex", "antigravity", "grok"]);
  assert.deepEqual(merged.records.map((entry: { provider: string }) => entry.provider), ["antigravity", "grok", "grok", "codex"]);
  assert.deepEqual(merged.byProvider, [{ provider: "grok", costUsd: 5, totalTokens: 4, missingPricing: true }]);
  assert.deepEqual(merged.byModel, [{ provider: "grok", model: "m", costUsd: 5, totalTokens: 0, missingPricing: false }]);
  assert.deepEqual(merged.daily[0].byProvider, { antigravity: { costUsd: 2, totalTokens: 4, missingPricing: false } });
  assert.deepEqual(merged.daily[0].byModel, [{ provider: "grok", models: [{ model: "m", costUsd: 5, totalTokens: 0, missingPricing: false }] }]);
  assert.equal(runInNewContext(`${presentation}; usageSourceName("grok")`, { state: undefined }), "Grok Build");
  const untouched = { totalCostUsd: 1, providers: ["codex"], records: [record("codex", "gpt", 1)] };
  assert.equal(runInNewContext(`${presentation}; mergeUsageSources(usage) === usage`, { usage: untouched, state: undefined }), true);
  const cursorOnly = {
    totalCostUsd: 6,
    providers: ["cursor"],
    sources: [{ provider: "cursor", complete: true, snapshotCoverage: false }],
    records: [record("cursor", "grok-4.7", 6)],
  };
  const mergedCursor = JSON.parse(JSON.stringify(runInNewContext(`${presentation}; mergeUsageSources(usage)`, { usage: cursorOnly, state: undefined })));
  assert.deepEqual(mergedCursor.providers, ["grok"]);
  assert.deepEqual(mergedCursor.sources, [{ provider: "grok", complete: true, snapshotCoverage: false }]);
  const cursorAndGrok = {
    totalCostUsd: 10,
    providers: ["cursor", "grok"],
    sources: [
      { provider: "cursor", complete: true, snapshotCoverage: false },
      { provider: "grok", complete: true, snapshotCoverage: true },
    ],
    records: [record("cursor", "grok-4.7", 6), record("grok", "grok-4.7-build", 4)],
  };
  const mergedBoth = JSON.parse(JSON.stringify(runInNewContext(`${presentation}; mergeUsageSources(usage)`, { usage: cursorAndGrok, state: undefined })));
  assert.deepEqual(mergedBoth.providers, ["grok"]);
  assert.deepEqual(mergedBoth.sources, [{ provider: "grok", complete: true, lastDateComplete: true, snapshotCoverage: true, error: null }]);
  for (const [cursorLast, grokLast, expected] of [[true, true, true], [false, true, false], [true, false, false]]) {
    const usage = { ...cursorAndGrok, sources: [
      { provider: "cursor", complete: false, lastDateComplete: cursorLast, snapshotCoverage: false },
      { provider: "grok", complete: true, lastDateComplete: grokLast, snapshotCoverage: true },
    ] };
    const [merged] = JSON.parse(JSON.stringify(runInNewContext(`${presentation}; mergeUsageSources(usage)`, { usage, state: undefined }))).sources;
    assert.equal(merged.complete, false);
    assert.equal(merged.lastDateComplete, expected);
  }
});
