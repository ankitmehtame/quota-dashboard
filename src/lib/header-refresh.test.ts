import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const app = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
const formatter = app.slice(app.indexOf("function formatHeaderRefresh("), app.indexOf("function renderHeaderRefresh("));
const renderer = app.slice(app.indexOf("function formatHeaderRefresh("), app.indexOf("/** A refresh button's popup opens on mouse hover"));
const styles = readFileSync(new URL("../public/styles.css", import.meta.url), "utf8");
const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
const now = Date.parse("2026-10-09T12:00:00.000Z");
const FixedDate = class extends Date { static now() { return now; } };

function format(iso?: string): string {
  return runInNewContext(`${formatter}\nformatHeaderRefresh(iso);`, { Date: FixedDate, iso });
}

test("header refresh label formats completed time units and invalid timestamps", () => {
  assert.equal(format("2026-10-09T12:00:00.000Z"), "Refreshed just now");
  assert.equal(format("2026-10-09T11:36:00.000Z"), "Refreshed 24m ago");
  assert.equal(format("2026-10-09T10:55:00.000Z"), "Refreshed 1h 05m ago");
  assert.equal(format("2026-10-07T08:00:00.000Z"), "Refreshed 2d 04h ago");
  assert.equal(format("2026-10-09T11:59:00.001Z"), "Refreshed just now");
  assert.equal(format("2026-10-09T11:59:00.000Z"), "Refreshed 1m ago");
  assert.equal(format("2026-10-09T11:00:00.001Z"), "Refreshed 59m ago");
  assert.equal(format("2026-10-09T11:00:00.000Z"), "Refreshed 1h 00m ago");
  assert.equal(format("2026-10-08T12:00:00.001Z"), "Refreshed 23h 59m ago");
  assert.equal(format("2026-10-08T12:00:00.000Z"), "Refreshed 1d 00h ago");
  assert.equal(format("2026-10-09T12:01:00.000Z"), "Refreshed just now");
  assert.equal(format("not-a-date"), "Refreshed —");
  assert.equal(format(undefined), "Refreshed —");
});

test("Refresh all's icon is green within the hour and yellow after it, and its popup says how long ago and when", () => {
  const classes = new Set<string>();
  const button = { dataset: {} as Record<string, string>, classList: { toggle(name: string, on: boolean) { if (on) classes.add(name); else classes.delete(name); } } };
  const tooltip = { innerHTML: "" };
  const positioned: unknown[] = [];
  const state: { hour12: boolean; dashboard: { serverNow: string; cache?: { fetchedAt: string } } } = {
    hour12: false,
    dashboard: { serverNow: "2026-10-09T11:36:00.000Z" },
  };
  const context = {
    Date: FixedDate,
    // Checks that the time is formatted against the same clock as its age.
    formatDateTime: (_iso: string, at: number) => { assert.equal(at, now); return "Oct 9, 11:36"; },
    state, escapeHtml: String, activeQuotaTooltip: null as { tooltip: unknown } | null,
    positionQuotaTooltip: (...args: unknown[]) => positioned.push(args),
    document: { getElementById: (id: string) => id === "refresh-button" ? button : id === "refresh-freshness" ? tooltip : null },
  };
  const render = runInNewContext(`const STALE_REFRESH_MS = 60 * 60_000;\n${renderer}\nrenderHeaderRefresh;`, context) as () => void;

  // Falls back to the server's time when there is no cache time.
  render();
  assert.deepEqual([...classes], ["is-fresh"]);
  assert.equal(tooltip.innerHTML, "<strong>Refreshed 24m ago</strong> <span>Oct 9, 11:36</span>");
  assert.equal(positioned.length, 0, "a closed popup is not moved");

  // Prefers the cache time; exactly an hour is still fresh, and anything older is stale.
  state.dashboard = { serverNow: "2026-10-09T11:36:00.000Z", cache: { fetchedAt: "2026-10-09T11:00:00.000Z" } };
  render();
  assert.deepEqual([...classes], ["is-fresh"]);
  state.dashboard = { serverNow: "2026-10-09T11:36:00.000Z", cache: { fetchedAt: "2026-10-09T10:55:00.000Z" } };
  context.activeQuotaTooltip = { tooltip };
  render();
  assert.deepEqual([...classes], ["is-stale"]);
  assert.equal(tooltip.innerHTML, "<strong>Refreshed 1h 05m ago</strong> <span>Oct 9, 11:36</span> <span>Over an hour old</span>");
  assert.deepEqual(positioned, [[button, tooltip]], "an open popup is placed again for its new text");

  // A refresh's status (Refresh all has no native title) is the popup's last line.
  button.dataset.status = "Usage refresh failed";
  render();
  assert.equal(tooltip.innerHTML, "<strong>Refreshed 1h 05m ago</strong> <span>Oct 9, 11:36</span> <span>Over an hour old</span> <span>Usage refresh failed</span>");
  delete button.dataset.status;

  // An unknown time shows neither colour.
  state.dashboard = { serverNow: "invalid" };
  render();
  assert.deepEqual([...classes], []);
  assert.equal(tooltip.innerHTML, "<strong>Refresh time unavailable</strong>");
});

test("the header has no refreshed-time line; Refresh all carries the popup and colours only its icon", () => {
  assert.doesNotMatch(html, /header-refresh/);
  assert.match(html, /id="refresh-button"[^>]*aria-describedby="refresh-freshness"/);
  assert.doesNotMatch(html, /id="refresh-button"[^>]*title=/);
  assert.match(html, /<span class="quota-now-tooltip" id="refresh-freshness" role="tooltip" hidden>/);
  assert.match(styles, /\.refresh-button\.is-fresh \.refresh-icon, \.usage-refresh-button\.is-fresh \.refresh-icon\s*\{\s*color:\s*var\(--fresh\)/);
  assert.match(styles, /\.refresh-button\.is-stale \.refresh-icon, \.usage-refresh-button\.is-stale \.refresh-icon\s*\{\s*color:\s*var\(--stale\)/);
  assert.match(styles, /#refresh-button, #usage-refresh-button\s*\{[^}]*-webkit-touch-callout:\s*none/);
});

test("Refresh usage carries its own popup like Refresh all, with no native title", () => {
  assert.match(html, /id="usage-refresh-button"[^>]*aria-describedby="usage-refresh-freshness"/);
  assert.doesNotMatch(html, /id="usage-refresh-button"[^>]*title=/);
  assert.match(html, /<span class="quota-now-tooltip" id="usage-refresh-freshness" role="tooltip" hidden>/);
  assert.match(app, /bindRefreshTooltip\("usage-refresh-button", "usage-refresh-freshness"\);/);
  // A popup with many hosts scrolls instead of running off the screen.
  assert.match(styles, /#usage-refresh-freshness\.is-positioned\s*\{[^}]*max-height:\s*calc\(100vh - 16px\);\s*max-height:\s*calc\(100dvh - 16px\);[^}]*overflow-y:\s*auto/);
});

test("Refresh usage's icon follows the newest active host's run, and its popup lists every active host", () => {
  const classes = new Set<string>();
  const button = { dataset: {} as Record<string, string>, classList: { toggle(name: string, on: boolean) { if (on) classes.add(name); else classes.delete(name); } } };
  const tooltip = { innerHTML: "" };
  type Host = { hostId: string; generatedAt?: string | null; status: string; active?: boolean; stale?: boolean; error?: string | null; unreachable?: boolean };
  const state: { hour12: boolean; dashboard: { usage: { hosts: Host[] } } | null } = { hour12: false, dashboard: { usage: { hosts: [] } } };
  const context = {
    Date: FixedDate, Number,
    // The server's clock, which the popup measures ages on; the browser's (Date.now) can differ.
    serverNow: now,
    estimatedServerNow: () => context.serverNow,
    formatDateTime: (iso: string) => new Date(iso).toISOString().slice(11, 16),
    state, escapeHtml: String, activeQuotaTooltip: null, positionQuotaTooltip() {},
    document: { getElementById: (id: string) => id === "usage-refresh-button" ? button : id === "usage-refresh-freshness" ? tooltip : null },
  };
  const render = runInNewContext(`const STALE_REFRESH_MS = 60 * 60_000;\n${renderer}\nrenderUsageRefresh;`, context) as () => void;

  // No hosts: no colour and no time.
  render();
  assert.deepEqual([...classes], []);
  assert.equal(tooltip.innerHTML, "<strong>Refresh time unavailable</strong>");

  // The newest run sets the colour and headline even when another host is far behind; hosts are listed newest first
  // with why they may be behind, and inactive hosts (imports) are left out. Age notes use the icon's hour, not the
  // server's shorter stale window.
  state.dashboard = { usage: { hosts: [
    { hostId: "laptop", generatedAt: "2026-10-09T09:00:00.000Z", status: "offline", stale: true },
    { hostId: "ubclient", generatedAt: "2026-10-09T11:36:00.000Z", status: "ok", stale: true },
    { hostId: "cursor-import", generatedAt: null, status: "ok", active: false },
    { hostId: "vps", generatedAt: null, status: "unknown", stale: true },
    { hostId: "nas", generatedAt: "2026-10-09T10:00:00.000Z", status: "error", error: "boom", unreachable: true },
    { hostId: "pi", generatedAt: "2026-10-09T10:30:00.000Z", status: "offline", unreachable: true },
    { hostId: "mini", generatedAt: "2026-10-09T10:15:00.000Z", status: "ok" },
  ] } };
  render();
  assert.deepEqual([...classes], ["is-fresh"]);
  assert.equal(tooltip.innerHTML, "<strong>Refreshed 24m ago</strong> <span>11:36</span>"
    + " <span>ubclient: 24m ago · 11:36</span> <span>pi: 1h 30m ago · 10:30 · not reachable</span>"
    + " <span>mini: 1h 45m ago · 10:15 · over an hour old</span> <span>nas: 2h 00m ago · 10:00 · error</span>"
    + " <span>laptop: 3h 00m ago · 09:00 · offline</span> <span>vps: no run yet</span>");

  // A run stamped more than a minute ahead is not the newest: it cannot keep the icon green for usage over an hour
  // old. A minute ahead is clock noise and still counts.
  state.dashboard = { usage: { hosts: [
    { hostId: "fast", generatedAt: "2026-10-09T14:00:00.000Z", status: "ok", stale: true },
    { hostId: "local", generatedAt: "2026-10-09T10:00:00.000Z", status: "ok", stale: true },
  ] } };
  render();
  assert.deepEqual([...classes], ["is-stale"]);
  assert.equal(tooltip.innerHTML, "<strong>Refreshed 2h 00m ago</strong> <span>10:00</span> <span>Over an hour old</span>"
    + " <span>fast: just now · 14:00 · clock ahead</span> <span>local: 2h 00m ago · 10:00 · over an hour old</span>");
  state.dashboard = { usage: { hosts: [{ hostId: "local", generatedAt: "2026-10-09T12:01:00.000Z", status: "ok" }] } };
  render();
  assert.deepEqual([...classes], ["is-fresh"]);
  assert.equal(tooltip.innerHTML, "<strong>Refreshed just now</strong> <span>12:01</span> <span>local: just now · 12:01</span>");

  // Ages and "ahead" are judged on the server's clock. With the browser 5 minutes fast, a run stamped 4m 30s ahead of
  // the server is still ahead, and a run 2h before the server's time is 2h old, not 2h 5m.
  context.serverNow = Date.parse("2026-10-09T11:55:00.000Z");
  state.dashboard = { usage: { hosts: [
    { hostId: "fast", generatedAt: "2026-10-09T11:59:30.000Z", status: "ok" },
    { hostId: "local", generatedAt: "2026-10-09T09:55:00.000Z", status: "ok" },
  ] } };
  render();
  assert.deepEqual([...classes], ["is-stale"]);
  assert.equal(tooltip.innerHTML, "<strong>Refreshed 2h 00m ago</strong> <span>09:55</span> <span>Over an hour old</span>"
    + " <span>fast: just now · 11:59 · clock ahead</span> <span>local: 2h 00m ago · 09:55 · over an hour old</span>");
  context.serverNow = now;

  // With only a run stamped ahead there is no known time.
  state.dashboard = { usage: { hosts: [{ hostId: "fast", generatedAt: "2026-10-09T14:00:00.000Z", status: "ok" }] } };
  render();
  assert.deepEqual([...classes], []);
  assert.equal(tooltip.innerHTML, "<strong>Refresh time unavailable</strong> <span>fast: just now · 14:00 · clock ahead</span>");

  // When even the newest run is over an hour old the icon turns yellow; a refresh's status is the last line.
  state.dashboard = { usage: { hosts: [{ hostId: "laptop", generatedAt: "2026-10-09T10:55:00.000Z", status: "ok", stale: true }] } };
  button.dataset.status = "Waiting for fresh usage from laptop…";
  render();
  assert.deepEqual([...classes], ["is-stale"]);
  assert.equal(tooltip.innerHTML, "<strong>Refreshed 1h 05m ago</strong> <span>10:55</span> <span>Over an hour old</span>"
    + " <span>laptop: 1h 05m ago · 10:55 · over an hour old</span> <span>Waiting for fresh usage from laptop…</span>");
});

test("a long press on Refresh all opens its popup and does not refresh; a tap or a scroll does neither", () => {
  const binding = app.slice(app.indexOf("function bindRefreshTooltip("), app.indexOf("function formatRenewalDate("));
  type Event = Record<string, unknown> & { stopped: boolean };
  type Listener = { handler: (event: Event) => void; capture: boolean };
  const listeners = new Map<string, Listener[]>();
  const button = { addEventListener(name: string, handler: (event: Event) => void, capture = false) { listeners.set(name, [...(listeners.get(name) ?? []), { handler, capture }]); } };
  const tooltip = {};
  // Like the browser at the target: capturing listeners first, and stopImmediatePropagation skips the rest.
  const fire = (name: string, event: Event) => {
    const all = listeners.get(name) ?? [];
    for (const { handler } of [...all.filter((entry) => entry.capture), ...all.filter((entry) => !entry.capture)]) {
      handler(event);
      if (event.stopped) break;
    }
  };
  let opened = 0;
  let closed = 0;
  let pending: (() => void) | null = null;
  let clock = 0;
  const context = {
    Date: { now: () => clock }, Math,
    window: { setTimeout(handler: () => void) { pending = handler; return 1; }, clearTimeout() { pending = null; } },
    document: { getElementById: (id: string) => id === "refresh-freshness" ? tooltip : button },
    bindQuotaTooltipTrigger: (_anchor: unknown, _tooltip: unknown, showOnClick: boolean, focusVisibleOnly: boolean) => { assert.equal(showOnClick, false); assert.equal(focusVisibleOnly, true); },
    quotaTooltipOpeners: { get: () => () => { opened += 1; context.activeQuotaTooltip = { tooltip }; } },
    activeQuotaTooltip: null as { tooltip: unknown } | null,
    closeActiveQuotaTooltip: () => { closed += 1; context.activeQuotaTooltip = null; },
  };
  runInNewContext(`const REFRESH_LONG_PRESS_MS = 500;\nconst REFRESH_LONG_PRESS_MENU_GRACE_MS = 1_000;\n${binding}\nbindRefreshTooltip("refresh-button", "refresh-freshness");`, context);
  const event = (extra: Record<string, unknown> = {}) => {
    const record: Event & { prevented: boolean } = { prevented: false, stopped: false, preventDefault() { record.prevented = true; }, stopImmediatePropagation() { record.stopped = true; }, ...extra };
    return record;
  };
  const touch = { pointerType: "touch", clientX: 10, clientY: 10 };
  const runTimer = () => { const handler = pending; pending = null; handler?.(); };

  // A held touch opens the popup once its timer runs, and the click on release is swallowed, leaving the popup open.
  fire("pointerdown", event(touch));
  runTimer();
  assert.equal(opened, 1);
  fire("pointerup", event(touch));
  // Windows sends the long press's context menu on release; it must not open the browser's menu over the popup.
  const onRelease = event();
  fire("contextmenu", onRelease);
  assert.ok(onRelease.prevented);
  assert.equal(opened, 1, "the popup is already open");
  const release = event({ detail: 1 });
  fire("click", release);
  assert.ok(release.prevented && release.stopped);
  assert.equal(closed, 0);

  // The next tap refreshes as usual, and refreshing closes the open popup.
  fire("pointerdown", event(touch));
  fire("pointerup", event(touch));
  const tap = event({ detail: 1 });
  fire("click", tap);
  assert.ok(!tap.prevented && !tap.stopped);
  assert.equal(pending, null, "releasing early cancels the long press");
  assert.equal(closed, 1);

  // A finger that moves to scroll cancels it, and a context menu after that is the browser's.
  fire("pointerdown", event(touch));
  fire("pointermove", event({ ...touch, clientY: 40 }));
  assert.equal(pending, null);
  const afterScroll = event();
  fire("contextmenu", afterScroll);
  assert.ok(!afterScroll.prevented);
  assert.equal(opened, 1);

  // So is a context menu after the finger lifted.
  fire("pointerdown", event(touch));
  fire("pointerup", event(touch));
  fire("click", event({ detail: 1 }));
  const afterLift = event();
  fire("contextmenu", afterLift);
  assert.ok(!afterLift.prevented);

  // Android's context menu for a long press opens the popup instead, even after Chrome cancels the touch for it.
  fire("pointerdown", event(touch));
  clock += 450;
  fire("pointercancel", event(touch));
  const menu = event();
  fire("contextmenu", menu);
  assert.ok(menu.prevented);
  assert.equal(opened, 2);
  const androidRelease = event({ detail: 1 });
  fire("click", androidRelease);
  assert.ok(androidRelease.stopped);

  // A long press the browser then cancels leaves no click behind, so the next keyboard press still refreshes.
  fire("pointerdown", event(touch));
  runTimer();
  assert.equal(opened, 3);
  fire("pointercancel", event(touch));
  const enter = event({ detail: 0 });
  fire("click", enter);
  assert.ok(!enter.prevented && !enter.stopped);

  // A keyboard press refreshes even right after a long press whose release brought no click.
  fire("pointerdown", event(touch));
  runTimer();
  fire("pointerup", event(touch));
  const space = event({ detail: 0 });
  fire("click", space);
  assert.ok(!space.prevented && !space.stopped);

  // Windows sends the context menu on releasing a long press, however long it was held.
  fire("pointerdown", event(touch));
  runTimer();
  const beforeLong = opened;
  clock += 3_000;
  fire("pointerup", event(touch));
  const longHold = event();
  fire("contextmenu", longHold);
  assert.ok(longHold.prevented);
  assert.equal(opened, beforeLong, "the popup is already open");

  // Once the long press's release click is swallowed, the gesture is over: a context menu asked for from the keyboard
  // is the browser's.
  fire("pointerdown", event(touch));
  runTimer();
  fire("pointerup", event(touch));
  fire("click", event({ detail: 1 }));
  const keyboardMenu = event();
  fire("contextmenu", keyboardMenu);
  assert.ok(!keyboardMenu.prevented);

  // So is one well after a long press ended with no click or context menu (the finger slid off), or after a cancel.
  const opensBefore = opened;
  fire("pointerdown", event(touch));
  runTimer();
  fire("pointerup", event(touch));
  clock += 1_500;
  const late = event();
  fire("contextmenu", late);
  assert.ok(!late.prevented);
  fire("pointerdown", event(touch));
  fire("pointercancel", event(touch));
  clock += 1_500;
  const lateAfterCancel = event();
  fire("contextmenu", lateAfterCancel);
  assert.ok(!lateAfterCancel.prevented);
  assert.equal(opened, opensBefore + 1, "only the long press itself opened the popup");

  // A mouse press never starts a long press, and a right click keeps the browser's menu.
  fire("pointerdown", event({ pointerType: "mouse", clientX: 0, clientY: 0 }));
  assert.equal(pending, null);
  const rightClick = event();
  fire("contextmenu", rightClick);
  assert.ok(!rightClick.prevented);
});

test("the keyboard scrolls an open refresh popup that is taller than the screen, and nothing else", () => {
  const binding = app.slice(app.indexOf("function bindRefreshTooltip("), app.indexOf("function formatRenewalDate("));
  const listeners = new Map<string, Array<(event: Record<string, unknown>) => void>>();
  const button = { addEventListener(name: string, handler: (event: Record<string, unknown>) => void) { listeners.set(name, [...(listeners.get(name) ?? []), handler]); } };
  const tooltip = { scrollTop: 0, scrollHeight: 600, clientHeight: 300 };
  const context = {
    Date, Math,
    window: { setTimeout() { return 1; }, clearTimeout() {} },
    document: { getElementById: (id: string) => id === "usage-refresh-freshness" ? tooltip : button },
    bindQuotaTooltipTrigger() {}, quotaTooltipOpeners: { get: () => undefined }, closeActiveQuotaTooltip() {},
    activeQuotaTooltip: null as { tooltip: unknown } | null,
  };
  runInNewContext(`const REFRESH_LONG_PRESS_MS = 500;\nconst REFRESH_LONG_PRESS_MENU_GRACE_MS = 1_000;\n${binding}\nbindRefreshTooltip("usage-refresh-button", "usage-refresh-freshness");`, context);
  const press = (key: string, extra: Record<string, unknown> = {}) => {
    const event = { key, prevented: false, preventDefault() { event.prevented = true; }, ...extra };
    for (const handler of listeners.get("keydown") ?? []) handler(event);
    return event.prevented;
  };

  // A closed popup leaves the keys to the page.
  assert.equal(press("PageDown"), false);
  assert.equal(tooltip.scrollTop, 0);

  context.activeQuotaTooltip = { tooltip };
  assert.equal(press("ArrowDown"), true);
  assert.equal(tooltip.scrollTop, 40);
  assert.equal(press("PageDown"), true);
  assert.equal(tooltip.scrollTop, 300);
  assert.equal(press("ArrowUp"), true);
  assert.equal(tooltip.scrollTop, 260);
  assert.equal(press("End"), true);
  assert.equal(tooltip.scrollTop, 860, "the browser clamps it to the end");
  tooltip.scrollTop = 300;
  assert.equal(press("Home"), true);
  assert.equal(tooltip.scrollTop, -300, "the browser clamps it to the start");
  tooltip.scrollTop = 0;
  // Other keys, modified keys, and a popup that fits are left alone.
  assert.equal(press("Enter"), false);
  assert.equal(press("PageDown", { ctrlKey: true }), false);
  tooltip.scrollHeight = 300;
  assert.equal(press("PageDown"), false);
  assert.equal(tooltip.scrollTop, 0);
});

test("shared quota and refresh tooltip triggers support hover, focus, touch clicks, and dismissal", () => {
  const binding = app.slice(app.indexOf("function closeActiveQuotaTooltip("), app.indexOf("function bindQuotaTooltips("));
  type TooltipEvent = { pointerType?: string; target?: object; key?: string };
  const triggerEvents = new Map<string, (event: TooltipEvent) => void>();
  const documentEvents = new Map<string, (event: TooltipEvent) => void>();
  const tooltipEvents = new Map<string, (event: TooltipEvent) => void>();
  let hovered = false;
  const tooltip: { hidden: boolean; parentElement?: unknown; addEventListener(name: string, handler: (event: TooltipEvent) => void): void; contains(target: object): boolean; matches(selector: string): boolean } = {
    hidden: true,
    matches(selector) { return selector === ":hover" && hovered; },
    addEventListener(name, handler) { tooltipEvents.set(name, handler); },
    contains(target) { return target === this; },
  };
  // Hiding after the pointer leaves waits for a timer, so tests run it by hand.
  let pendingHide: (() => void) | null = null;
  const window = { setTimeout(handler: () => void) { pendingHide = handler; return 1; }, clearTimeout() { pendingHide = null; } };
  const runPendingHide = () => { const handler = pendingHide; pendingHide = null; handler?.(); };
  const body = { appendChild(node: typeof tooltip) { node.parentElement = body; } };
  const trigger = {
    addEventListener(name: string, handler: (event: TooltipEvent) => void) { triggerEvents.set(name, handler); },
    contains(target: object) { return target === this; },
    closest() { return null; },
    appendChild(node: typeof tooltip) { node.parentElement = trigger; },
  };
  tooltip.parentElement = trigger;
  runInNewContext(`${binding}\nbindQuotaTooltipTrigger(trigger, tooltip); bindQuotaTooltipDismissal();`, {
    trigger,
    tooltip,
    window,
    document: { body, addEventListener(name: string, handler: (event: TooltipEvent) => void) { documentEvents.set(name, handler); } },
    activeQuotaTooltip: null,
    suppressQuotaTooltipFocus: false,
    replacedQuotaTooltipAnchor: null,
    quotaTooltipOpeners: new WeakMap(),
    positionQuotaTooltip(anchor: unknown, target: unknown) { assert.equal(anchor, trigger); assert.equal(target, tooltip); },
    clearQuotaTooltip(target: unknown) { assert.equal(target, tooltip); },
  });
  triggerEvents.get("pointerenter")!({ pointerType: "mouse" });
  assert.equal(tooltip.hidden, false);
  triggerEvents.get("pointerleave")!({ pointerType: "mouse" });
  // The pointer can move onto the tooltip before it hides, and the tooltip stays open while hovered.
  assert.equal(tooltip.hidden, false);
  tooltipEvents.get("pointerenter")!({ pointerType: "mouse" });
  runPendingHide();
  assert.equal(tooltip.hidden, false);
  tooltipEvents.get("pointerleave")!({ pointerType: "mouse" });
  runPendingHide();
  assert.equal(tooltip.hidden, true);
  triggerEvents.get("pointerenter")!({ pointerType: "mouse" });
  triggerEvents.get("pointerleave")!({ pointerType: "mouse" });
  runPendingHide();
  assert.equal(tooltip.hidden, true);
  triggerEvents.get("pointerenter")!({ pointerType: "touch" });
  assert.equal(tooltip.hidden, true);
  triggerEvents.get("click")!({});
  triggerEvents.get("pointerleave")!({ pointerType: "touch" });
  assert.equal(tooltip.hidden, false);
  documentEvents.get("pointerdown")!({ target: trigger });
  assert.equal(tooltip.hidden, false);
  // Selecting text inside the tooltip does not close it.
  documentEvents.get("pointerdown")!({ target: tooltip });
  assert.equal(tooltip.hidden, false);
  documentEvents.get("pointerdown")!({ target: {} });
  assert.equal(tooltip.hidden, true);
  triggerEvents.get("focus")!({});
  assert.equal(tooltip.hidden, false);
  documentEvents.get("keydown")!({ key: "Escape" });
  assert.equal(tooltip.hidden, true);
  triggerEvents.get("focus")!({});
  triggerEvents.get("blur")!({});
  assert.equal(tooltip.hidden, true);
  // Pressing on the tooltip's text blurs the chip; the tooltip stays while the pointer is on it.
  triggerEvents.get("focus")!({});
  hovered = true;
  triggerEvents.get("blur")!({});
  assert.equal(tooltip.hidden, false);
  hovered = false;
  documentEvents.get("keydown")!({ key: "Escape" });
  assert.equal(tooltip.hidden, true);
});

test("a quota redraw brings back a hover-opened reset tooltip while the pointer is on it", () => {
  const render = app.slice(app.indexOf("function renderQuotas("), app.indexOf("function toggleQuotaRow("));
  const bind = app.slice(app.indexOf("function bindQuotaTooltipTrigger("), app.indexOf("function bindQuotaTooltipDismissal("));
  assert.match(bind, /quotaTooltipOpeners\.set\(anchor, show\)/);
  // Only a tooltip that is open, not focus-restored, and under the pointer is remembered, by its chip's focus key.
  assert.match(render, /const pointedKey = open && !tooltipWasOpen && \(quotaHoverArea\(open\.anchor\)\.matches\?\.\(":hover"\) \|\| open\.tooltip\.matches\?\.\(":hover"\)\) \? open\.anchor\.dataset\.focusKey : undefined;/);
  assert.ok(render.indexOf("const pointedKey") < render.indexOf("closeActiveQuotaTooltip()"));
  assert.ok(render.indexOf("bindQuotaTooltips()") < render.indexOf("quotaTooltipOpeners.get(pointedAnchor)"));
});

test("a quota redraw reopens a focused tooltip only if it was open", () => {
  const render = app.slice(app.indexOf("function renderQuotas("), app.indexOf("function toggleQuotaRow("));
  const bind = app.slice(app.indexOf("function bindQuotaTooltipTrigger("), app.indexOf("function bindQuotaTooltipDismissal("));
  assert.match(bind, /addEventListener\("focus", \(\) => \{\s*if \(!suppressQuotaTooltipFocus && \(!focusVisibleOnly \|\| anchor\.matches\(":focus-visible"\)\)\)\s*show\(\);\s*\}\)/);
  assert.ok(render.indexOf("const tooltipWasOpen") < render.indexOf("closeActiveQuotaTooltip()"));
  assert.match(render, /suppressQuotaTooltipFocus = !tooltipWasOpen;[\s\S]*\.focus\(\{ preventScroll: true \}\)[\s\S]*finally \{\s*suppressQuotaTooltipFocus = false;\s*\}/);
});

test("a quota redraw keeps focus on OpenRouter's refresh or details button when its key count changes", () => {
  const render = app.slice(app.indexOf("function renderQuotas("), app.indexOf("function toggleQuotaRow("));
  // The exact key first, then the one OpenRouter row's control under its other key form.
  assert.match(render, /querySelector\(`\[data-focus-key="\$\{CSS\.escape\(focusKey\)\}"\]`\)\s*\?\? \(\(control === "refresh" \|\| control === "toggle"\) && row === "openrouter"/);
  assert.match(render, /\[data-focus-key="\$\{control\}:openrouter"\], \[data-focus-key\^="\$\{control\}:openrouter:"\]/);
});

test("a focused ring keeps its tooltip through a pending close and gets it back after another ring was hovered", () => {
  const binding = app.slice(app.indexOf("function closeActiveQuotaTooltip("), app.indexOf("function bindQuotaTooltips("));
  type Handler = (event: { pointerType?: string }) => void;
  type Node = { hidden: boolean; parentElement?: unknown; addEventListener(name: string, handler: Handler): void; contains(target: object): boolean; closest(selector: string): null; matches(selector: string): boolean; appendChild(node: Node): void; events: Map<string, Handler> };
  const node = (): Node => {
    const events = new Map<string, Handler>();
    return { hidden: true, events, addEventListener(name, handler) { events.set(name, handler); }, contains(target) { return target === this; }, closest() { return null; }, matches() { return false; }, appendChild(child) { child.parentElement = this; } };
  };
  const [weekly, weeklyTip, short, shortTip] = [node(), node(), node(), node()];
  weeklyTip.parentElement = weekly;
  shortTip.parentElement = short;
  const timers = new Map<number, () => void>();
  let nextTimer = 0;
  const window = { setTimeout(handler: () => void) { timers.set(++nextTimer, handler); return nextTimer; }, clearTimeout(id: number) { timers.delete(id); } };
  const runTimers = () => { const due = [...timers.values()]; timers.clear(); for (const handler of due) handler(); };
  const document = { activeElement: null as unknown, body: { appendChild(child: Node) { child.parentElement = document.body; } }, addEventListener() {} };
  const closeActive = runInNewContext(`${binding}\nbindQuotaTooltipTrigger(weekly, weeklyTip); bindQuotaTooltipTrigger(short, shortTip); closeActiveQuotaTooltip;`, {
    weekly, weeklyTip, short, shortTip, window, document,
    activeQuotaTooltip: null, suppressQuotaTooltipFocus: false, replacedQuotaTooltipAnchor: null, quotaTooltipOpeners: new Map(),
    positionQuotaTooltip() {}, clearQuotaTooltip() {},
  });
  const mouse = { pointerType: "mouse" };
  // The pointer leaves the weekly ring, then Tab focuses it before the grace period ends: it keeps its tooltip.
  weekly.events.get("pointerenter")!(mouse);
  weekly.events.get("pointerleave")!(mouse);
  document.activeElement = weekly;
  weekly.events.get("focus")!({});
  runTimers();
  assert.equal(weeklyTip.hidden, false);
  // Hovering the 5-hour ring takes over; when the pointer leaves it, the focused weekly ring's tooltip comes back.
  short.events.get("pointerenter")!(mouse);
  assert.equal(weeklyTip.hidden, true);
  assert.equal(shortTip.hidden, false);
  short.events.get("pointerleave")!(mouse);
  runTimers();
  assert.equal(shortTip.hidden, true);
  assert.equal(weeklyTip.hidden, false);
  // The pointer leaving and coming back onto the 5-hour ring within the grace period keeps that record.
  short.events.get("pointerenter")!(mouse);
  short.events.get("pointerleave")!(mouse);
  short.events.get("pointerenter")!(mouse);
  short.events.get("pointerleave")!(mouse);
  runTimers();
  assert.equal(shortTip.hidden, true);
  assert.equal(weeklyTip.hidden, false);
  // A tooltip closed on purpose (Escape, or a scroll that hid its ring) stays closed after another ring's hover ends.
  closeActive();
  assert.equal(weeklyTip.hidden, true);
  short.events.get("pointerenter")!(mouse);
  short.events.get("pointerleave")!(mouse);
  runTimers();
  assert.equal(shortTip.hidden, true);
  assert.equal(weeklyTip.hidden, true);
  // Without focus anywhere, a hover-opened tooltip just closes.
  document.activeElement = null;
  weekly.events.get("blur")!({});
  assert.equal(weeklyTip.hidden, true);
  short.events.get("pointerenter")!(mouse);
  short.events.get("pointerleave")!(mouse);
  runTimers();
  assert.equal(shortTip.hidden, true);
  assert.equal(weeklyTip.hidden, true);
});
