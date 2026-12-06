import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const app = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
const lifecycle = app.slice(app.indexOf("function setRefreshStatus("), app.indexOf("async function loadUsage("));

function setup() {
  const buttons = ["refresh-button", "usage-refresh-button"].map((id) => ({
    id, title: "", disabled: false, refreshing: false, completed: false, attributes: new Map<string, string>(),
    classList: { toggle(name: string, value: boolean) {
      const button = buttons.find((button) => button.id === id)!;
      if (name === "is-refreshing") button.refreshing = value;
      if (name === "is-refreshed") button.completed = value;
    } },
    setAttribute(name: string, value: string) { this.attributes.set(name, value); },
    querySelector() { return { setAttribute() {} }; },
  }));
  const messages: string[] = [];
  const status = { textContent: "", hidden: true };
  const timers = new Map<number, { callback: () => void; delay: number }>();
  let timerId = 0;
  const context = {
    document: { querySelectorAll: () => buttons },
    window: {
      clearTimeout(id: number) { timers.delete(id); },
      setTimeout(callback: () => void, delay: number) { timers.set(++timerId, { callback, delay }); return timerId; },
    },
    Date, Set, Map, AbortController, messages, showToast: (message: string) => messages.push(message),
    $: (selector: string) => selector === "#usage-refresh-status" ? status : { textContent: "" },
    HOT_USAGE_RETRY_GRACE_PERIOD_MS: 15_000,
    HOT_USAGE_POLL_TIMEOUT_MS: 120_000,
    HOT_USAGE_POLL_INTERVAL_MS: 5_000,
    USAGE_REQUEST_TIMEOUT_MS: 20_000,
  };
  const usageRequests: Array<{ signal: AbortSignal; resolve: (usage: unknown) => void }> = [];
  Object.assign(context, { loadUsage: (_silent: boolean, signal: AbortSignal) => new Promise((resolve) => usageRequests.push({ signal, resolve })) });
  const api = runInNewContext(`
    let activeRefreshes = 0;
    let activeRefreshButton = null;
    let completedRefreshButton = null;
    let refreshCompletionTimer = null;
    let hotUsagePoller = null;
    ${lifecycle}
    ({ beginRefresh, endRefresh, stopHotUsagePolling, startHotUsagePolling, pollHotUsage,
       evaluate: (usage) => evaluateHotUsagePoll(hotUsagePoller, usage) });
  `, context);
  return { api, buttons, messages, status, timers, usageRequests };
}

for (const buttonId of ["refresh-button", "usage-refresh-button"]) {
  test(`${buttonId} stays animated through host polling and resets on completion`, () => {
    const { api, buttons, status, timers } = setup();
    const clicked = buttons.find((button) => button.id === buttonId)!;
    assert.equal(api.beginRefresh(buttonId), true);
    assert.equal(status.textContent, "Loading saved usage…");
    assert.equal(status.hidden, false);
    assert.ok(buttons.every((button) => button.disabled));
    assert.equal(clicked.refreshing, true);
    assert.equal(clicked.attributes.get("aria-busy"), "true");
    assert.equal(buttons.filter((button) => button.refreshing).length, 1);
    const host = { hostId: "local", category: "hot", generatedAt: "2026-10-21T12:00:00Z", status: "online" };
    api.startHotUsagePolling(new Map([["local", { generatedAt: Date.parse(host.generatedAt), error: null }]]), { hosts: [host] }, Date.now(), new Set(["local"]));
    api.endRefresh();
    assert.equal(status.textContent, "Waiting for fresh usage from local…");
    assert.equal(clicked.refreshing, true);
    assert.ok(buttons.every((button) => !button.disabled), "waiting on hosts does not lock the buttons");
    assert.equal(clicked.title, "Waiting for fresh usage from local… Click to refresh again.");
    api.evaluate({ hosts: [{ ...host, generatedAt: "2026-10-21T12:01:00Z" }] });
    assert.ok(buttons.every((button) => !button.disabled && !button.refreshing));
    assert.equal(clicked.attributes.get("aria-busy"), "false");
    assert.equal(status.textContent, "Usage refresh complete");
    assert.equal(clicked.completed, true);
    assert.match(clicked.attributes.get("aria-label")!, /Refresh complete/);
    const completionTimer = [...timers.values()].find((timer) => timer.delay === 3_000);
    assert.ok(completionTimer);
    completionTimer.callback();
    assert.equal(clicked.completed, false);
    assert.doesNotMatch(clicked.attributes.get("aria-label")!, /Refresh complete/);
    assert.equal(api.beginRefresh(buttonId), true);
    assert.equal(clicked.completed, false);
  });
}

test("a click while hosts are awaited starts the refresh over", () => {
  const { api, buttons, timers } = setup();
  const host = { hostId: "laptop", category: "hot", generatedAt: "2026-10-21T12:00:00Z", status: "online" };
  api.beginRefresh("usage-refresh-button");
  api.startHotUsagePolling(new Map([["laptop", { generatedAt: Date.parse(host.generatedAt), error: null }]]), { hosts: [host] }, Date.now(), new Set(["laptop"]));
  api.endRefresh();
  assert.equal(timers.size, 1, "the poll is scheduled");
  assert.equal(api.beginRefresh("refresh-button"), true);
  assert.equal(timers.size, 0, "the old poll is cancelled");
  assert.ok(buttons.every((button) => button.disabled), "starting a refresh still locks the buttons");
  assert.equal(buttons[0].refreshing, true);
  assert.equal(buttons[1].refreshing, false);
  assert.equal(api.beginRefresh("usage-refresh-button"), false, "no second refresh while one is being started");
  assert.equal(buttons[1].title, "Refresh usage", "the button left behind does not keep the old waiting title");
});

test("starting over cancels a poll still waiting for its answer", async () => {
  const { api, usageRequests } = setup();
  const host = { hostId: "laptop", category: "hot", generatedAt: "2026-10-21T12:00:00Z", status: "online" };
  api.beginRefresh("usage-refresh-button");
  api.startHotUsagePolling(new Map([["laptop", { generatedAt: Date.parse(host.generatedAt), error: null }]]), { hosts: [host] }, Date.now(), new Set(["laptop"]));
  api.endRefresh();
  const poll = api.pollHotUsage();
  assert.equal(usageRequests.length, 1);
  assert.equal(usageRequests[0].signal.aborted, false);
  api.beginRefresh("usage-refresh-button");
  assert.equal(usageRequests[0].signal.aborted, true, "the late answer is not applied");
  usageRequests[0].resolve(null);
  await poll;
});

test("a host that cannot be woken is waited on through the grace period, then skipped", () => {
  const { api, status, messages } = setup();
  const local = { hostId: "local", category: "hot", generatedAt: "2026-10-21T12:00:00Z", status: "online" };
  const laptop = { hostId: "laptop", category: "hot", generatedAt: "2026-10-21T11:00:00Z", status: "online", unreachable: true };
  const baseline = new Map([local, laptop].map((host) => [host.hostId, { generatedAt: Date.parse(host.generatedAt), error: null }]));
  const freshLocal = { ...local, generatedAt: "2026-10-21T12:01:00Z" };
  api.beginRefresh("usage-refresh-button");
  api.startHotUsagePolling(baseline, { hosts: [local, laptop] }, Date.now(), new Set(["local", "laptop"]));
  api.endRefresh();
  assert.equal(api.evaluate({ hosts: [freshLocal, laptop] }), false, "the flag may predate this refresh");
  assert.equal(status.textContent, "Waiting for fresh usage from laptop…");
  assert.equal(messages.length, 0);

  const late = setup();
  late.api.beginRefresh("usage-refresh-button");
  late.api.startHotUsagePolling(baseline, { hosts: [freshLocal, laptop] }, Date.now() - 15_001, new Set(["local", "laptop"]));
  late.api.endRefresh();
  assert.equal(late.status.textContent, "Waiting for fresh usage from laptop…", "the usage the refresh starts from never skips a host");
  assert.equal(late.api.evaluate({ hosts: [freshLocal, laptop] }), true);
  assert.equal(late.status.textContent, "Hot usage refresh partially complete: laptop not reachable");
  assert.deepEqual(late.messages.slice(-1), ["Hot usage refresh partially complete: laptop not reachable"]);

  const arrived = setup();
  arrived.api.beginRefresh("usage-refresh-button");
  arrived.api.startHotUsagePolling(baseline, { hosts: [local, laptop] }, Date.now() - 15_001, new Set(["local", "laptop"]));
  arrived.api.endRefresh();
  const freshLaptop = { ...laptop, generatedAt: "2026-10-21T11:05:00Z" };
  assert.equal(arrived.api.evaluate({ hosts: [freshLocal, freshLaptop] }), true);
  assert.equal(arrived.status.textContent, "Usage refresh complete", "a host whose new run arrived is not reported missing");

  const alone = setup();
  alone.api.beginRefresh("usage-refresh-button");
  alone.api.startHotUsagePolling(baseline, { hosts: [laptop] }, Date.now() - 15_001, new Set(["laptop"]));
  alone.api.endRefresh();
  assert.equal(alone.api.evaluate({ hosts: [laptop] }), true);
  assert.ok(alone.buttons.every((button) => !button.disabled && !button.refreshing));
  assert.equal(alone.status.textContent, "Hot usage refresh failed: laptop not reachable");
  assert.deepEqual(alone.messages, ["Hot usage refresh failed: laptop not reachable"]);
});

test("a retry of a failed host is waited on while its run is still going, and a new failure ends the refresh", () => {
  const failed = { hostId: "local", category: "hot", generatedAt: "2026-10-21T12:00:00Z", status: "error", error: "Collection failed", errorAt: "2026-10-21T12:05:00Z" };
  const baseline = new Map([[failed.hostId, { generatedAt: Date.parse(failed.generatedAt), error: failed.error, errorAt: failed.errorAt }]]);
  const start = () => {
    const context = setup();
    context.api.beginRefresh("usage-refresh-button");
    // Past the 15-second grace period: the online attempt alone can take two minutes.
    context.api.startHotUsagePolling(baseline, { hosts: [failed] }, Date.now() - 15_001, new Set(["local"]));
    context.api.endRefresh();
    return context;
  };

  const waiting = start();
  assert.equal(waiting.api.evaluate({ hosts: [failed] }), false, "the error from before the refresh is not this refresh's failure");
  assert.equal(waiting.status.textContent, "Waiting for fresh usage from local…");
  assert.equal(waiting.messages.length, 0);
  const recovered = { ...failed, status: "ok", error: null, errorAt: null, generatedAt: "2026-10-21T12:12:00Z" };
  assert.equal(waiting.api.evaluate({ hosts: [recovered] }), true);
  assert.equal(waiting.status.textContent, "Usage refresh complete");

  // The same error from a newer run: the retry ended without recovering. Alone, the host fails the refresh.
  const again = start();
  assert.equal(again.api.evaluate({ hosts: [{ ...failed, errorAt: "2026-10-21T12:12:00Z" }] }), true);
  assert.equal(again.status.textContent, "Hot usage refresh failed: local: Collection failed");

  // Next to a healthy host, it does not stop the refresh before that host reports, and is then reported as not recovered.
  const desk = { hostId: "desk", category: "hot", generatedAt: "2026-10-21T12:00:00Z", status: "ok" };
  const mixedBaseline = new Map<string, { generatedAt: number; error: string | null; errorAt: string | null }>([...baseline, [desk.hostId, { generatedAt: Date.parse(desk.generatedAt), error: null, errorAt: null }]]);
  const mixed = setup();
  mixed.api.beginRefresh("usage-refresh-button");
  mixed.api.startHotUsagePolling(mixedBaseline, { hosts: [failed, desk] }, Date.now() - 15_001, new Set(["local", "desk"]));
  mixed.api.endRefresh();
  const failedAgain = { ...failed, errorAt: "2026-10-21T12:12:00Z" };
  assert.equal(mixed.api.evaluate({ hosts: [failedAgain, desk] }), false, "desk has not reported yet");
  assert.equal(mixed.api.evaluate({ hosts: [failedAgain, { ...desk, generatedAt: "2026-10-21T12:12:30Z" }] }), true);
  assert.equal(mixed.status.textContent, "Hot usage refresh partially complete: local did not recover");

  // A host the dashboard could not wake runs no retry, so its unchanged error gets only the grace period.
  const asleep = setup();
  const unreachable = { ...failed, unreachable: true };
  asleep.api.beginRefresh("usage-refresh-button");
  asleep.api.startHotUsagePolling(baseline, { hosts: [unreachable] }, Date.now() - 15_001, new Set(["local"]));
  asleep.api.endRefresh();
  assert.match(asleep.status.textContent, /failed: local: Collection failed/);

  // An error with no time behind it keeps the grace period.
  const untimed = setup();
  const storage = { ...failed, error: "Usage could not be stored", errorAt: null };
  untimed.api.beginRefresh("usage-refresh-button");
  untimed.api.startHotUsagePolling(new Map([["local", { generatedAt: Date.parse(storage.generatedAt), error: storage.error, errorAt: null }]]), { hosts: [storage] }, Date.now() - 15_001, new Set(["local"]));
  untimed.api.endRefresh();
  assert.match(untimed.status.textContent, /failed: local: Usage could not be stored/);
});

test("starting another refresh cancels the previous completion timer", () => {
  const { api, buttons, timers } = setup();
  api.beginRefresh("refresh-button");
  api.startHotUsagePolling(new Map(), { hosts: [{ hostId: "local", category: "hot", generatedAt: new Date().toISOString(), status: "online" }] }, Date.now(), new Set(["local"]));
  api.endRefresh();
  assert.equal(buttons[0].completed, true);
  assert.ok([...timers.values()].some((timer) => timer.delay === 3_000));
  api.beginRefresh("usage-refresh-button");
  assert.equal(buttons[0].completed, false);
  assert.equal(buttons[1].refreshing, true);
  assert.ok(![...timers.values()].some((timer) => timer.delay === 3_000));
});

test("refresh waits for every host to report a newer hot run", () => {
  const { api, status } = setup();
  const local = { hostId: "local", category: "hot", generatedAt: "2026-10-21T12:00:00Z", status: "online" };
  const idle = { hostId: "idle-mac", category: "cold", generatedAt: "2026-10-21T11:00:00Z", status: "ok" };
  const baseline = new Map([local, idle].map((host) => [host.hostId, { generatedAt: Date.parse(host.generatedAt), error: null }]));
  api.beginRefresh("refresh-button");
  api.startHotUsagePolling(baseline, { hosts: [local, idle] }, Date.now(), new Set(["local", "idle-mac"]));
  api.endRefresh();
  const freshLocal = { ...local, generatedAt: "2026-10-21T12:01:00Z" };
  assert.equal(api.evaluate({ hosts: [freshLocal, idle] }), false);
  assert.equal(api.evaluate({ hosts: [freshLocal, { ...idle, category: "hot", generatedAt: "2026-10-21T12:01:00Z" }] }), true);
  assert.equal(status.textContent, "Usage refresh complete");
});

test("refresh completes when a host's hot run is stamped earlier after a clock correction", () => {
  const { api, status } = setup();
  const host = { hostId: "remote", category: "hot", generatedAt: "2026-10-21T17:00:00Z", status: "ok" };
  api.beginRefresh("refresh-button");
  api.startHotUsagePolling(new Map([["remote", { generatedAt: Date.parse(host.generatedAt), error: null }]]), { hosts: [host] }, Date.now(), new Set(["remote"]));
  api.endRefresh();
  assert.equal(api.evaluate({ hosts: [host] }), false);
  assert.equal(api.evaluate({ hosts: [{ ...host, generatedAt: "2026-10-21T12:00:00Z" }] }), true);
  assert.equal(status.textContent, "Usage refresh complete");
});

test("manual refresh waits for analytics and reports its failure", () => {
  const { api, status } = setup();
  const host = { hostId: "local", category: "hot", generatedAt: "2026-10-21T12:00:00Z", status: "online" };
  api.beginRefresh("refresh-button");
  api.startHotUsagePolling(new Map([["local", { generatedAt: Date.parse(host.generatedAt), error: null }]]), { hosts: [host] }, Date.now(), new Set(["local"]));
  api.endRefresh();
  const fresh = { ...host, generatedAt: "2026-10-21T12:01:00Z" };
  assert.equal(api.evaluate({ hosts: [fresh], analyticsRefreshing: true }), false);
  assert.equal(api.evaluate({ hosts: [fresh], analyticsRefreshing: false, error: "OpenRouter refresh failed" }), true);
  assert.match(status.textContent, /incomplete: OpenRouter refresh failed/);
});

test("failed requests, missing hosts, host failures, and polling timeouts clear loading", () => {
  for (const outcome of ["request failure", "no hosts", "host failure", "timeout"]) {
    const { api, buttons, status } = setup();
    api.beginRefresh("refresh-button");
    if (outcome !== "request failure") {
      const startedAt = Date.now() - (outcome === "timeout" ? 120_001 : 0);
      api.startHotUsagePolling(new Map(), null, startedAt, new Set(outcome === "no hosts" ? [] : ["local"]));
    }
    api.endRefresh();
    if (outcome === "host failure") api.evaluate({ hosts: [{ hostId: "local", error: "Collection failed" }] });
    assert.ok(buttons.every((button) => !button.disabled && !button.refreshing), outcome);
    if (outcome === "no hosts") assert.match(status.textContent, /No active hosts/);
    if (outcome === "host failure") assert.match(status.textContent, /failed: Collection failed/);
    if (outcome === "timeout") assert.match(status.textContent, /still running/);
  }
});

test("both refresh controls use decorative icons and motion respects user preferences", () => {
  const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
  const css = readFileSync(new URL("../public/styles.css", import.meta.url), "utf8");
  assert.equal((html.match(/class="refresh-icon"/g) || []).length, 2);
  assert.match(css, /\.is-refreshing \.refresh-icon\s*\{ animation: refresh-spin \.9s linear infinite;/);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)[\s\S]*animation: none !important/);
  assert.match(css, /\.usage-refresh-status\s*\{ position: absolute; width: 1px; height: 1px;/);
});

test("a usage answer that arrives after its request was given up on is reported and not applied", async () => {
  const start = app.indexOf("async function loadUsage(");
  const loadUsageSource = app.slice(start, app.indexOf("\nasync function ", start + 1));
  const deadline = new AbortController();
  const toasts: string[] = [];
  const statusCopy = { textContent: "" };
  const shown = { usage: { hosts: ["shown"] } };
  const context = {
    state: { dashboard: shown, chartScrollLeft: 0 },
    document: { querySelector: () => null },
    setUsageLoading: () => {}, usageQuery: () => "", sampleServerClock: () => {}, mergeUsageSources: (usage: unknown) => usage,
    renderUsage: () => { throw new Error("late usage rendered"); }, renderStatus: () => {},
    showToast: (message: string) => toasts.push(message), $: () => statusCopy,
    // The response is parsed only after the deadline has passed.
    fetch: async () => ({ ok: true, json: async () => { deadline.abort(); return { usage: { hosts: ["late"] }, serverNow: "" }; } }),
  };
  const loadUsage = runInNewContext(`${loadUsageSource}; loadUsage`, context) as (silent: boolean, signal?: AbortSignal) => Promise<unknown>;
  assert.equal(await loadUsage(false, deadline.signal), null);
  assert.equal(context.state.dashboard, shown);
  assert.deepEqual(toasts, ["Usage request timed out"]);
  assert.equal(statusCopy.textContent, "Usage request timed out");
});

test("a refresh that loads the dashboard again does so within its deadline", async () => {
  const start = app.indexOf("async function loadUsage(");
  const loadUsageSource = app.slice(start, app.indexOf("\nasync function ", start + 1));
  const signals: Array<AbortSignal | undefined> = [];
  const context = {
    state: { dashboard: null },
    loadDashboard: (_refresh: boolean, signal?: AbortSignal) => {
      signals.push(signal);
      return new Promise<void>((_resolve, reject) => signal?.addEventListener("abort", () => reject(new Error("The operation was aborted."))));
    },
  };
  const loadUsage = runInNewContext(`${loadUsageSource}; loadUsage`, context) as (silent: boolean, signal?: AbortSignal) => Promise<unknown>;
  const deadline = new AbortController();
  const result = loadUsage(false, deadline.signal);
  assert.equal(signals[0], deadline.signal, "the deadline reaches the dashboard request");
  deadline.abort();
  await assert.rejects(result, /Usage request timed out/);
});

function runLoadDashboard(fetchDashboard: (signal?: AbortSignal) => Promise<unknown>, appearance: () => Promise<void>) {
  const appearanceSignals: unknown[] = [];
  const start = app.indexOf("async function loadDashboard(");
  const source = app.slice(start, app.indexOf("\nasync function ", start + 1) > 0 && app.indexOf("\nasync function ", start + 1) < app.indexOf("\nfunction ", start + 1) ? app.indexOf("\nasync function ", start + 1) : app.indexOf("\nfunction ", start + 1));
  const element = () => ({ textContent: "", innerHTML: "", hidden: false });
  const context = {
    state: { dashboard: null as unknown, range: "30d" },
    document: { querySelector: () => null },
    setUsageLoading: () => {}, $: element, usagePresetLabel: () => "", rerenderQuotas: () => {}, quotaGridLoads: 0,
    usageQuery: () => "", mergeUsageSources: (usage: unknown) => usage, sampleServerClock: () => {},
    renderQuotas: () => {}, renderUsage: () => {}, renderStatus: () => {}, providerOrder: [] as string[],
    fetch: (_url: string, init?: { signal?: AbortSignal }) => fetchDashboard(init?.signal),
    fetchToolColors: (signal?: AbortSignal) => { appearanceSignals.push(signal); return appearance(); },
    fetchLabelIcons: async (signal?: AbortSignal) => { appearanceSignals.push(signal); }, Promise,
  };
  const loadDashboard = runInNewContext(`${source}; loadDashboard`, context) as (refresh: boolean, signal?: AbortSignal) => Promise<void>;
  return { context, loadDashboard, appearanceSignals };
}

test("an aborted dashboard load writes nothing, even when its answer is parsed afterwards", async () => {
  const deadline = new AbortController();
  const { context, loadDashboard } = runLoadDashboard(async () => ({ ok: true, json: async () => { deadline.abort(); return { usage: { hosts: [] }, providerOrder: [], serverNow: "" }; } }), async () => {});
  await assert.rejects(loadDashboard(false, deadline.signal), /aborted/);
  assert.equal(context.state.dashboard, null);
});

// A stall that the code under test fails to end must fail here, not hang the run.
test("the deadline also ends a dashboard load stalled on its appearance requests", { timeout: 2_000 }, async () => {
  const deadline = new AbortController();
  const { context, loadDashboard, appearanceSignals } = runLoadDashboard(async () => ({ ok: true, json: async () => ({ usage: { hosts: [] }, providerOrder: [], serverNow: "" }) }), () => new Promise<void>(() => {}));
  const load = loadDashboard(false, deadline.signal);
  assert.deepEqual(appearanceSignals, [deadline.signal, deadline.signal], "both appearance requests get the deadline, so they drop late answers");
  deadline.abort();
  await assert.rejects(load, /aborted/);
  assert.equal(context.state.dashboard, null);
});

test("the Refresh usage button waits for the page's first load, and retries it once it has failed", async () => {
  const start = app.indexOf('$("#usage-refresh-button").addEventListener(');
  const source = app.slice(start, app.indexOf("bindSettingsDialog();", start));
  const run = async (firstDashboardLoadPending: boolean) => {
    let click: () => Promise<void> = async () => {};
    const posts: string[] = [];
    const toasts: string[] = [];
    const usageSignals: unknown[] = [];
    const context = {
      $: () => ({ addEventListener: (_event: string, listener: () => Promise<void>) => { click = listener; } }),
      firstDashboardLoadPending, state: { dashboard: null },
      beginRefresh: () => true, endRefresh: () => {}, setRefreshStatus: () => {}, showToast: (message: string) => toasts.push(message),
      usageHotBaseline: () => new Map(), usageHotTargetIds: () => new Set(), startHotUsagePolling: () => {},
      startUsageRefresh: async () => { posts.push("refresh"); return null; },
      loadUsage: async (_silent: boolean, signal: unknown) => { usageSignals.push(signal); return { hosts: [] }; }, AbortSignal, USAGE_REQUEST_TIMEOUT_MS: 20_000, Date,
    };
    runInNewContext(source, context);
    await click();
    return { posts, toasts, usageSignals };
  };
  const loading = await run(true);
  assert.deepEqual(loading.posts, [], "no refresh while the first load runs");
  assert.deepEqual(loading.toasts, ["Usage is still loading. Refresh usage once it appears."]);
  const failed = await run(false);
  assert.deepEqual(failed.posts, ["refresh"], "after the first load failed, a click starts a refresh that loads it again");
  assert.equal(failed.usageSignals.length, 1);
  assert.ok(failed.usageSignals[0] instanceof AbortSignal, "the usage load runs under the refresh's deadline");
});

test("the page's first load clears the pending flag once it settles, also when it fails", async () => {
  const start = app.indexOf("loadDashboard().catch(");
  const source = app.slice(start, app.indexOf(";\n", app.indexOf(".finally(", start)) + 1);
  const context = {
    firstDashboardLoadPending: true,
    loadDashboard: () => Promise.reject(new Error("Dashboard request failed")),
    $: () => ({ textContent: "" }), showToast: () => {},
  };
  runInNewContext(source, context);
  assert.equal(context.firstDashboardLoadPending, true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(context.firstDashboardLoadPending, false);
});


test("appearance answers that arrive after the deadline are dropped", async () => {
  // One deadline per call, so each reaches its fetch before being aborted.
  let deadline = new AbortController();
  const fetched: string[] = [];
  const adopted: unknown[] = [];
  const extract = (name: string) => { const start = app.indexOf(`async function ${name}(`); return app.slice(start, app.indexOf("\n}\n", start) + 2); };
  const context = {
    keepaliveColorSave: null, keepaliveIconSave: null, toolColorsPath: "/colors", labelIconsPath: "/icons",
    adoptServerColors: (colors: unknown) => adopted.push(colors), cleanToolColors: (colors: unknown) => colors,
    labelIcons: { kept: "icon" } as Record<string, string>, savedLabelIcons: {}, configuredLabelNames: { kept: "label" }, labelIconErrors: new Map(),
    labelIconInputBaselines: new Map(), previewedLabelIcons: new Map(), iconRevisions: {}, document: { querySelectorAll: () => [] },
    // Each answer is parsed only after the deadline has passed.
    fetch: async (url: string) => { fetched.push(url); return { ok: true, json: async () => { deadline.abort(); return { colors: { a: "#fff" }, labels: {}, icons: {} }; } }; },
  };
  const api = runInNewContext(`${extract("fetchToolColors")}\n${extract("fetchLabelIcons")}\n({ fetchToolColors, fetchLabelIcons, icons: () => labelIcons, names: () => configuredLabelNames })`, context);
  await api.fetchToolColors(deadline.signal);
  assert.deepEqual(adopted, [], "late colors are not adopted");
  deadline = new AbortController();
  await api.fetchLabelIcons(deadline.signal);
  assert.deepEqual(fetched, ["/colors", "/icons"], "both answers were fetched and parsed");
  assert.deepEqual(api.icons(), { kept: "icon" }, "late icons are not applied");
  assert.deepEqual(api.names(), { kept: "label" });
});
