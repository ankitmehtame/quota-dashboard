import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createContext, runInContext, runInNewContext } from "node:vm";

const app = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
const dates = app.slice(app.indexOf("function localApiDate("), app.indexOf("function formatTokens("));
const renderer = app.slice(app.indexOf("function formatFileSize("), app.indexOf("function renderColdUsageSettings("));
const escape = app.slice(app.indexOf("const escapeHtml ="), app.indexOf("const usageSourceNames ="));
const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");

const exportUrl = (from: string, end: string) => `https://grok.com/dashboard/api/dashboard/v2/export-billing-items-csv?scope=user&startTime=${from}T00%3A00%3A00.000Z&endTime=${end}T00%3A00%3A00.000Z`;

test("the Grok export runs from the last imported UTC day through today, within 31 days", () => {
  const range = (last: string | null | undefined) => runInNewContext(`${renderer}\ncursorExport(last, Date.parse("2026-12-21T15:42:00.000Z"))`, { last, URLSearchParams, document: { addEventListener() {} } });
  const check = (last: string | null | undefined, from: string) => assert.deepEqual({ ...range(last) }, { href: exportUrl(from, "2026-12-22"), from, to: "2026-12-21" });
  check("2026-12-19T23:30:00.000Z", "2026-12-19");
  check("2026-12-21T01:00:00.000Z", "2026-12-21");
  // Exactly 31 days still fits; anything older is cut to the latest 31.
  check("2026-11-21T00:00:00.000Z", "2026-11-21");
  check("2026-11-20T23:59:59.000Z", "2026-11-21");
  // Nothing imported yet: 30 days. A row dated in the future never gives an empty range.
  for (const last of [null, undefined, "nonsense"]) check(last, "2026-11-22");
  check("2027-01-05T00:00:00.000Z", "2026-12-21");
});

test("Usage settings place the Cursor import above Load older usage", () => {
  assert.ok(html.indexOf('id="usage-import-settings"') > 0);
  assert.ok(html.indexOf('id="usage-import-settings"') < html.indexOf('id="usage-cold-settings"'));
});

test("Cursor import defaults to the local machine, posts the CSV to the chosen machine and shows an escaped summary", async () => {
  const hostId = 'odd-"<host>';
  const trigger = { textContent: "", disabled: false };
  const submitButton = { textContent: "", disabled: false };
  const result = { innerHTML: "", hidden: true };
  const fileName = { textContent: "" };
  const fileMeta = { textContent: "" };
  const callbacks: Array<() => void> = [];
  const items = ["controller", hostId].map((value, index) => ({
    dataset: { importHost: value }, textContent: index ? hostId : "controller (local)",
    addEventListener(_event: string, callback: () => void) { callbacks[index] = callback; },
    classList: { toggle() {} }, setAttribute() {},
  }));
  const settings = { innerHTML: "", querySelectorAll: () => items };
  const file = { name: "usage.csv", size: 2048 };
  let onChange!: () => void;
  const fileInput = { disabled: false, files: [file], addEventListener(_event: string, callback: () => void) { onChange = callback; } };
  let submit!: (event: { preventDefault(): void }) => Promise<void>;
  const form = { addEventListener(_event: string, callback: typeof submit) { submit = callback; } };
  const elements: Record<string, unknown> = {
    "#usage-import-settings": settings, "#import-host-button": trigger, "#import-file": fileInput,
    "#import-file-name": fileName, "#import-file-meta": fileMeta, "#cursor-import-form": form, "#import-result": result, "#import-submit": submitButton,
  };
  const exportEvents: Record<string, Array<(event?: unknown) => unknown>> = {};
  let onTimeout!: () => void;
  const opened: string[] = [];
  let keys = "";
  class FakeMouse {
    button = 0; shiftKey = false; ctrlKey = false; preventDefault = () => {};
    constructor(public type: string, init: object = {}) { Object.assign(this, init); }
  }
  // Like a browser: the link opens unless a click handler prevents it.
  const exportLink = { href: "", dispatchEvent(event: FakeMouse) { let prevented = false; event.preventDefault = () => { prevented = true; }; for (const callback of exportEvents[event.type]) callback(event); if (!prevented && event.button < 2) { opened.push(exportLink.href); keys = `${event.shiftKey ? "shift" : ""}${event.ctrlKey ? "ctrl" : ""}`; } }, click() { exportLink.dispatchEvent(new FakeMouse("click")); }, addEventListener(name: string, callback: (event?: unknown) => unknown) { (exportEvents[name] ??= []).push(callback); } };
  const exportRange = { textContent: "" };
  Object.assign(elements, { "#cursor-export-link": exportLink, "#cursor-export-range": exportRange });
  const dialog = { open: true };
  Object.assign(elements, { "#settings-dialog": dialog });
  let onVisibility!: () => void;
  const document = { visibilityState: "visible", addEventListener(_event: string, callback: () => void) { onVisibility = callback; } };
  let now = Date.parse("2026-12-21T23:59:00.000Z");
  class FakeDate extends Date { static now() { return now; } }
  let providers: () => Promise<unknown> = async () => { throw new Error("offline"); };
  const requests: Array<{ url: string; body: unknown; contentType: string }> = [];
  let reloaded = 0;
  let settingsReloaded = 0;
  let dashboardFails = false;
  const toasts: string[] = [];
  const response = { hostId, rows: 3, cursorRows: 2, added: 2, updated: 0, moved: 1, skipped: 1, skippedByProduct: { "grok-build": 1 }, invalid: 0, from: "2026-11-27", to: "2026-11-27", unpricedModels: [{ model: "<model>", rows: 1 }] };
  // A redraw gives fresh elements: enabled controls and an empty, hidden result.
  const redrawForm = () => {
    Object.assign(result, { innerHTML: "", hidden: true });
    for (const control of [submitButton, fileInput, trigger]) control.disabled = false;
    runInContext("renderCursorImportSettings(usage)", context);
  };
  let importReply: () => Promise<unknown> = async () => ({ ok: true, json: async () => response });
  let dashboardReply: () => Promise<void> = async () => {};
  const context = createContext({
    Date: FakeDate, URLSearchParams, document, MouseEvent: FakeMouse, window: {}, setTimeout: (callback: () => void) => { onTimeout = callback; },
    usage: { hosts: [{ hostId: "controller", local: true }, { hostId }] },
    bindRangeMenus() {}, closeRangeMenus() {}, showToast(message: string) { toasts.push(message); }, loadDashboard: async () => { reloaded++; await dashboardReply(); if (dashboardFails) throw new Error("Dashboard request failed"); }, loadSettings: async () => { settingsReloaded++; redrawForm(); },
    fetch: async (url: string, options: { body: unknown; headers: Record<string, string> }) => {
      if (url === "/api/v1/providers") return { ok: true, json: providers };
      requests.push({ url, body: options.body, contentType: options.headers["Content-Type"] });
      return importReply();
    },
    $: (selector: string) => elements[selector],
  });
  runInContext(`${escape}\n${dates}\n${renderer}\naskCursorExportDate()("2026-12-19T23:30:00.000Z"); renderCursorImportSettings(usage);`, context);
  assert.match(settings.innerHTML, /aria-checked="true" class="active" data-import-host="controller"/);
  assert.match(settings.innerHTML, /data-import-host="odd-&quot;&lt;host&gt;"/);
  assert.match(settings.innerHTML, /type="file" accept="\.csv,text\/csv"/);
  assert.match(settings.innerHTML, /<a [^>]*id="cursor-export-link" target="_blank" rel="noopener noreferrer".*<button class="import-submit cold-submit" id="import-submit" type="submit">Import usage<\/button>/);
  assert.equal(exportLink.href, exportUrl("2026-12-19", "2026-12-22"));
  assert.match(exportRange.textContent, /19.*21.*\(UTC\)$/);
  // Settings left open past midnight: the link is brought up to date before it is followed.
  now += 120_000;
  for (const name of ["pointerdown", "focus", "contextmenu"]) {
    exportLink.href = "";
    for (const callback of exportEvents[name]) callback();
    assert.equal(exportLink.href, exportUrl("2026-12-19", "2026-12-23"));
  }
  // Rows imported in another tab or through the API move the start date without Settings being reopened.
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  await settle();
  for (const [index, name] of ["pointerenter", "pointerdown", "focus"].entries()) {
    const day = `2026-12-2${index}`;
    providers = async () => ({ cursorLastEventTime: `${day}T08:00:00.000Z` });
    for (const callback of exportEvents[name]) callback();
    await settle();
    assert.equal(exportLink.href, exportUrl(day, "2026-12-23"));
  }
  // Coming back to the page asks too, but only while Settings is open.
  let asked = 0;
  providers = async () => { asked++; return { cursorLastEventTime: "2026-12-21T08:00:00.000Z" }; };
  document.visibilityState = "hidden";
  onVisibility();
  document.visibilityState = "visible";
  dialog.open = false;
  onVisibility();
  await settle();
  assert.equal(asked, 0);
  dialog.open = true;
  onVisibility();
  await settle();
  assert.equal(asked, 1);
  assert.equal(exportLink.href, exportUrl("2026-12-21", "2026-12-23"));
  // An older reply that arrives last does not undo a newer one, and a failed request keeps the dates.
  let answerLate!: (data: unknown) => void;
  providers = () => new Promise((resolve) => { answerLate = resolve; });
  exportEvents.pointerenter[0]();
  await settle();
  providers = async () => ({ cursorLastEventTime: "2026-12-21T08:00:00.000Z" });
  exportEvents.pointerenter[0]();
  await settle();
  answerLate({ cursorLastEventTime: "2026-12-01T08:00:00.000Z" });
  await settle();
  providers = async () => { throw new Error("offline"); };
  exportEvents.pointerenter[0]();
  await settle();
  assert.equal(exportLink.href, exportUrl("2026-12-21", "2026-12-23"));
  // A reply that arrives while a later request is still pending counts.
  providers = async () => ({ cursorLastEventTime: "2026-12-20T08:00:00.000Z" });
  exportEvents.pointerenter[0]();
  providers = () => new Promise(() => {});
  exportEvents.pointerenter[0]();
  await settle();
  assert.equal(exportLink.href, exportUrl("2026-12-20", "2026-12-23"));
  // With a recent answer the click goes straight through.
  exportLink.click();
  assert.deepEqual(opened.splice(0), [exportUrl("2026-12-20", "2026-12-23")]);
  // Enter on a link that kept its focus: the click waits for the current date, then opens the link once.
  now += 60_000;
  providers = async () => ({ cursorLastEventTime: "2026-12-22T00:00:30.000Z" });
  exportLink.click();
  assert.deepEqual(opened, []);
  await settle();
  assert.deepEqual(opened.splice(0), [exportUrl("2026-12-22", "2026-12-23")]);
  // The replayed click keeps its keys, and a middle click waits too. A right click opens nothing.
  for (const [type, init, expected] of [["click", { shiftKey: true }, "shift"], ["auxclick", { button: 1 }, "ctrl"]] as const) {
    now += 60_000;
    exportLink.dispatchEvent(new FakeMouse(type, init));
    assert.deepEqual(opened, []);
    await settle();
    assert.deepEqual(opened.splice(0), [exportUrl("2026-12-22", "2026-12-23")]);
    assert.equal(keys, expected);
  }
  // Nor do the Back and Forward buttons.
  now += 60_000;
  for (const button of [2, 3, 4]) exportLink.dispatchEvent(new FakeMouse("auxclick", { button }));
  // WebKitGTK sends Back and Forward as button 0 and would open the link itself.
  exportLink.dispatchEvent(new FakeMouse("auxclick", { button: 0 }));
  await settle();
  assert.deepEqual(opened, []);
  // A server that does not answer, or fails, does not hold the link back.
  now += 60_000;
  providers = () => new Promise(() => {});
  exportLink.click();
  await settle();
  assert.deepEqual(opened, []);
  onTimeout();
  await settle();
  assert.equal(opened.splice(0).length, 1);
  providers = async () => { throw new Error("offline"); };
  exportLink.click();
  await settle();
  assert.deepEqual(opened, [exportUrl("2026-12-22", "2026-12-23")]);
  onChange();
  assert.equal(fileName.textContent, "usage.csv");
  assert.equal(fileMeta.textContent, "2.0 KB");
  await submit({ preventDefault() {} });
  assert.deepEqual(requests[0], { url: "/api/v1/usage/import?hostId=controller", body: file, contentType: "text/csv" });
  callbacks[1]();
  assert.equal(trigger.textContent, hostId);
  await submit({ preventDefault() {} });
  assert.equal(requests[1].url, `/api/v1/usage/import?hostId=${encodeURIComponent(hostId)}`);
  assert.equal(result.hidden, false);
  assert.equal(reloaded, 2);
  // Settings reload after each import so the new Cursor source toggle appears; the summary survives the redraw.
  assert.equal(settingsReloaded, 2);
  assert.match(result.innerHTML, /Imported 2 Cursor rows for Fri, 27 Nov(?: 2026)? on odd-&quot;&lt;host&gt;/);
  assert.match(result.innerHTML, /1 skipped: grok-build \(counted by ccusage\)/);
  assert.match(result.innerHTML, /import-stat import-warning"><span class="import-stat-value">1<\/span><span class="import-stat-label">moved host/);
  assert.match(result.innerHTML, /1 row unpriced: &lt;model&gt;\. Add it to ccusage pricingOverrides\./);
  assert.doesNotMatch(result.innerHTML, /<model>|<host>/);
  // The rows are saved even when the dashboard reload fails: Settings still reloads and shows the summary.
  dashboardFails = true;
  await submit({ preventDefault() {} });
  assert.deepEqual(toasts.slice(-2), ["Cursor usage imported", "Dashboard request failed"]);
  assert.equal(settingsReloaded, 3);
  assert.equal(result.hidden, false);
  assert.match(result.innerHTML, /Imported 2 Cursor rows/);
  dashboardFails = false;
  // The form says what is going on until everything is loaded, also when Settings is redrawn meanwhile.
  file.name = "<usage>.csv";
  let answerImport!: (reply: unknown) => void;
  let answerDashboard!: () => void;
  importReply = () => new Promise((resolve) => { answerImport = resolve; });
  dashboardReply = () => new Promise((resolve) => { answerDashboard = resolve; });
  const busy = () => [submitButton, fileInput, trigger].map((control) => control.disabled);
  let importing = submit({ preventDefault() {} });
  for (const redraw of [false, true]) {
    if (redraw) redrawForm();
    assert.equal(submitButton.textContent, "Importing…");
    assert.deepEqual(busy(), [true, true, true]);
    assert.equal(result.hidden, false);
    assert.match(result.innerHTML, /Importing &lt;usage&gt;\.csv/);
  }
  answerImport({ ok: true, json: async () => response });
  await settle();
  for (const redraw of [false, true]) {
    if (redraw) redrawForm();
    assert.equal(submitButton.textContent, "Updating…");
    assert.deepEqual(busy(), [true, true, true]);
    assert.match(result.innerHTML, /Imported 2 Cursor rows/);
  }
  answerDashboard();
  await importing;
  assert.equal(submitButton.textContent, "Import usage");
  assert.deepEqual(busy(), [false, false, false]);
  assert.equal(result.hidden, false);
  assert.match(result.innerHTML, /Imported 2 Cursor rows/);
  // A failed import frees the form for another try and leaves no progress or older summary behind.
  importing = submit({ preventDefault() {} });
  answerImport({ ok: false, json: async () => ({ error: "Bad CSV" }) });
  await importing;
  assert.equal(toasts.at(-1), "Bad CSV");
  assert.equal(submitButton.textContent, "Import usage");
  assert.deepEqual(busy(), [false, false, false]);
  assert.equal(result.hidden, true);
  assert.equal(result.innerHTML, "");
  // An import that redraws the form while a click waits: the click follows the new date, not the older late reply.
  opened.length = 0;
  const waiting = exportEvents.click[0];
  let late!: (data: unknown) => void;
  providers = () => new Promise((resolve) => { late = resolve; });
  now += 60_000;
  waiting(new FakeMouse("click"));
  await settle();
  const redrawn = { href: "", addEventListener() {} };
  elements["#cursor-export-link"] = redrawn;
  runInContext('askCursorExportDate()("2026-12-22T08:00:00.000Z"); renderCursorImportSettings(usage)', context);
  late({ cursorLastEventTime: "2026-12-10T08:00:00.000Z" });
  await settle();
  assert.equal(redrawn.href, exportUrl("2026-12-22", "2026-12-23"));
  assert.deepEqual(opened, [exportUrl("2026-12-22", "2026-12-23")]);
  // Settings data requested before the click's own request does not replace the newer answer, whichever lands first.
  for (const settingsFirst of [true, false]) {
    opened.length = 0;
    now += 60_000;
    runInContext("settingsAnswer = askCursorExportDate()", context);
    waiting(new FakeMouse("click"));
    await settle();
    const redraw = () => runInContext('settingsAnswer("2026-12-15T08:00:00.000Z"); renderCursorImportSettings(usage)', context);
    if (settingsFirst) redraw();
    late({ cursorLastEventTime: "2026-12-21T08:00:00.000Z" });
    await settle();
    if (!settingsFirst) redraw();
    assert.deepEqual(opened, [exportUrl("2026-12-21", "2026-12-23")]);
    assert.equal(redrawn.href, exportUrl("2026-12-21", "2026-12-23"));
  }
});

test("Settings takes the export date and the server's version from a good reply only", async () => {
  const loader = app.slice(app.indexOf("async function loadSettings("), app.indexOf("function showToast("));
  for (const ok of [true, false]) {
    const answers: unknown[] = [];
    const versions: unknown[] = [];
    // Stops right after the reply is read; the rest of Settings has its own tests.
    await assert.rejects(runInNewContext(`${loader}\nloadSettings();`, {
      askCursorExportDate: () => (last: unknown) => { answers.push(last); },
      askServerVersion: () => (version: unknown) => { versions.push(version); },
      fetch: async () => ({ ok, json: async () => (ok ? { version: "1.3.0", cursorLastEventTime: "2026-12-21T08:00:00.000Z" } : { error: "Internal error" }) }),
      fetchLabelIcons: async () => { throw new Error("stop"); },
    }), /stop/);
    assert.deepEqual(answers, ok ? ["2026-12-21T08:00:00.000Z"] : []);
    assert.deepEqual(versions, ok ? ["1.3.0"] : []);
  }
});
