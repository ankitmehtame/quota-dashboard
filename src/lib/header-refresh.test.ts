import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const app = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
const formatter = app.slice(app.indexOf("function formatHeaderRefresh("), app.indexOf("function renderHeaderRefresh("));
const renderer = app.slice(app.indexOf("function formatRefreshTime("), app.indexOf("function bindHeaderRefreshTooltip("));
const now = Date.parse("2026-10-09T12:00:00.000Z");
const FixedDate = class extends Date { static now() { return now; } };

function format(iso?: string): string {
  return runInNewContext(`${formatter}\nformatHeaderRefresh(iso);`, { Date: FixedDate, iso });
}

test("header refresh label formats completed time units and invalid timestamps", () => {
  assert.equal(format("2026-10-09T12:00:00.000Z"), "Refreshed just now");
  assert.equal(format("2026-10-09T11:36:00.000Z"), "Refreshed 24m ago");
  assert.equal(format("2026-10-09T10:55:00.000Z"), "Refreshed 1h 5m ago");
  assert.equal(format("2026-10-07T08:00:00.000Z"), "Refreshed 2d 4h ago");
  assert.equal(format("2026-10-09T11:59:00.001Z"), "Refreshed just now");
  assert.equal(format("2026-10-09T11:59:00.000Z"), "Refreshed 1m ago");
  assert.equal(format("2026-10-09T11:00:00.001Z"), "Refreshed 59m ago");
  assert.equal(format("2026-10-09T11:00:00.000Z"), "Refreshed 1h 0m ago");
  assert.equal(format("2026-10-08T12:00:00.001Z"), "Refreshed 23h 59m ago");
  assert.equal(format("2026-10-08T12:00:00.000Z"), "Refreshed 1d 0h ago");
  assert.equal(format("2026-10-09T12:01:00.000Z"), "Refreshed just now");
  assert.equal(format("not-a-date"), "Refreshed —");
  assert.equal(format(undefined), "Refreshed —");
});

test("header renderer prefers cache fetchedAt, falls back to serverNow, and clears invalid tooltip times", () => {
  const label = { textContent: "" };
  const tooltip = { textContent: "" };
  const state: { hour12: boolean; dashboard: { serverNow: string; cache?: { fetchedAt: string } } } = {
    hour12: false,
    dashboard: { serverNow: "2026-10-09T11:36:00.000Z" },
  };
  const render = () => runInNewContext(`${renderer}\nrenderHeaderRefresh();`, {
    Date: FixedDate,
    state,
    $: (selector: string) => selector === "#header-refresh-label" ? label : selector === "#header-refresh-tooltip" ? tooltip : {},
  });

  render();
  assert.equal(label.textContent, "Refreshed 24m ago");
  assert.ok(tooltip.textContent);

  state.dashboard = { serverNow: "2026-10-09T11:36:00.000Z", cache: { fetchedAt: "2026-10-09T10:55:00.000Z" } };
  render();
  assert.equal(label.textContent, "Refreshed 1h 5m ago");

  state.dashboard = { serverNow: "invalid" };
  render();
  assert.equal(label.textContent, "Refreshed —");
  assert.equal(tooltip.textContent, "Refresh time unavailable");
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
  assert.match(render, /const pointedKey = open && !tooltipWasOpen && \(open\.anchor\.matches\?\.\(":hover"\) \|\| open\.tooltip\.matches\?\.\(":hover"\)\) \? open\.anchor\.dataset\.focusKey : undefined;/);
  assert.ok(render.indexOf("const pointedKey") < render.indexOf("closeActiveQuotaTooltip()"));
  assert.ok(render.indexOf("bindQuotaTooltips()") < render.indexOf("quotaTooltipOpeners.get(pointedAnchor)"));
});

test("a quota redraw reopens a focused tooltip only if it was open", () => {
  const render = app.slice(app.indexOf("function renderQuotas("), app.indexOf("function toggleQuotaRow("));
  const bind = app.slice(app.indexOf("function bindQuotaTooltipTrigger("), app.indexOf("function bindQuotaTooltipDismissal("));
  assert.match(bind, /addEventListener\("focus", \(\) => \{\s*if \(!suppressQuotaTooltipFocus\)\s*show\(\);\s*\}\)/);
  assert.ok(render.indexOf("const tooltipWasOpen") < render.indexOf("closeActiveQuotaTooltip()"));
  assert.match(render, /suppressQuotaTooltipFocus = !tooltipWasOpen;[\s\S]*\.focus\(\{ preventScroll: true \}\)[\s\S]*finally \{\s*suppressQuotaTooltipFocus = false;\s*\}/);
});

test("a focused ring keeps its tooltip through a pending close and gets it back after another ring was hovered", () => {
  const binding = app.slice(app.indexOf("function closeActiveQuotaTooltip("), app.indexOf("function bindQuotaTooltips("));
  type Handler = (event: { pointerType?: string }) => void;
  type Node = { hidden: boolean; parentElement?: unknown; addEventListener(name: string, handler: Handler): void; contains(target: object): boolean; matches(selector: string): boolean; appendChild(node: Node): void; events: Map<string, Handler> };
  const node = (): Node => {
    const events = new Map<string, Handler>();
    return { hidden: true, events, addEventListener(name, handler) { events.set(name, handler); }, contains(target) { return target === this; }, matches() { return false; }, appendChild(child) { child.parentElement = this; } };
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
