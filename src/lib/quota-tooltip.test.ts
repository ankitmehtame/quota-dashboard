import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const app = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
const styles = readFileSync(new URL("../public/styles.css", import.meta.url), "utf8");

test("quota tooltips are portaled above the sticky header and restored on close", () => {
  const close = app.slice(app.indexOf("function closeActiveQuotaTooltip()"), app.indexOf("function bindQuotaTooltipTrigger("));
  const bind = app.slice(app.indexOf("function bindQuotaTooltipTrigger("), app.indexOf("function bindQuotaTooltipDismissal("));

  assert.match(bind, /document\.body\.appendChild\(tooltip\)/);
  assert.match(close, /tooltip\.parentElement === document\.body\)[\s\S]*anchor\.appendChild\(tooltip\)/);
  assert.match(styles, /\.quota-now-tooltip\.is-positioned\s*\{[^}]*z-index:\s*40/s);
  assert.match(styles, /\.quota-now-tooltip\.is-positioned\s*\{[^}]*font-family:\s*var\(--mono\)/s);
});

test("quota rerenders close active card tooltips without closing the header tooltip", () => {
  const render = app.slice(app.indexOf("function renderQuotas("), app.indexOf("function recordTokens("));

  assert.match(render, /activeQuotaTooltip\?\.anchor\.closest\("#quota-grid"\)/);
  assert.match(render, /closeActiveQuotaTooltip\(\)/);
  assert.match(render, /\.innerHTML\s*=/);
  assert.match(render, /bindQuotaTooltips\(\)/);
  // Tooltips are bound before focus returns, so a focused reset chip shows its list again after the redraw.
  const body = render.slice(0, render.indexOf("function toggleQuotaRow("));
  assert.ok(body.indexOf("bindQuotaTooltips()") < body.indexOf(".focus({ preventScroll: true })"));
  // Fallbacks are followed until one is on the page: a pill's ring may have gone with it, leaving the row's toggle.
  assert.match(body, /for \(let key = same \? null : quotaFocusFallbackKey\(focusKey, focusRowKey\); key && !fallback; key = quotaFocusFallbackKey\(key, focusRowKey\)\) \{\s*fallback = [^;]*;\s*\}\s*const target = same \?\? fallback;/);
  // A focused control, the same one or a fallback, is scrolled wholly into the list's view when the redraw leaves it out.
  assert.match(body, /if \(target && document\.activeElement === target && quotaFocusHidden\(target, grid\)\)\s*target\.scrollIntoView\(\{ block: "nearest" \}\);/);
  // The view is below the list's sticky titles and above its fade (its scroll paddings) and below the page's top bar; a
  // list off screen is left alone, so a page scrolled away from it does not jump back at each redraw.
  assert.match(app, /function quotaFocusHidden\(control, grid\) \{[^]*?if \(list\.bottom <= pageTop \|\| list\.top >= window\.innerHeight\)\s*return false;[^]*?list\.bottom - \(parseFloat\(padding\.scrollPaddingBottom\) \|\| 0\)[^]*?return box\.top < top \|\| box\.bottom > bottom;/);
  // The list is sized for its new rows before its scroll is restored and focus is followed, so both measure it as shown,
  // and whether rows are below (the fade's scroll padding) is marked for the restored scroll.
  assert.ok(render.indexOf("sizeQuotaPanel()") > render.indexOf(".innerHTML") && render.indexOf("sizeQuotaPanel()") < render.indexOf("quotaFocusHidden(target, grid)"));
  assert.match(render, /sizeQuotaPanel\(\);\s*grid\.scrollTop = scrollTop;\s*updateQuotaMore\(\);/);
  // The list's top scroll padding is its sticky titles' drawn height, so larger text cannot leave a control under them.
  assert.match(app, /function sizeQuotaPanel\(\)[^]*?grid\.style\.scrollPaddingTop = titles && titles\.offsetParent !== null \? `\$\{Math\.ceil\(titles\.getBoundingClientRect\(\)\.height\) \+ 4\}px` : "";/);
  // That scroll may move the page too, so the page keeps what it scrolls to clear of the sticky top bar: its scroll
  // padding follows the bar's height while the bar sticks, and is dropped when it does not.
  assert.match(app, /function sizePageScrollPadding\(\)[^]*?getComputedStyle\(bar\)\.position === "sticky"[^]*?document\.documentElement\.style\.scrollPaddingTop = sticky \? `\$\{bar\.offsetHeight\}px` : "";/);
  assert.match(app, /new ResizeObserver\(\(\) => \{\s*sizePageScrollPadding\(\);\s*sizeQuotaPanel\(\);\s*\}\)\.observe\(\$\("\.topbar"\)\)/);
  // The brand link's target drops its own margin for the bar while the padding keeps that room, so the two do not add.
  assert.match(app, /document\.documentElement\.classList\.toggle\("has-sticky-bar", sticky\);/);
  assert.match(styles, /\.has-sticky-bar #top \{ scroll-margin-top: 0; \}/);
  // What the list scrolls into view stops above the fade over its last rows, which the view check leaves out too.
  assert.match(styles, /\.quota-grid\.has-more \{ scroll-padding-bottom: 36px; [^}]*mask-image: linear-gradient\(to bottom, #000 calc\(100% - 36px\)/);
});

test("a tap on the text beside a ring opens the ring's tooltip instead of the row", () => {
  const click = app.slice(app.indexOf('$("#quota-grid").addEventListener("click"'), app.indexOf('$("#quota-more").addEventListener("click"'));
  const ring = click.indexOf('closest(".quota-cell.has-ring")');
  assert.ok(ring > 0);
  assert.match(click.slice(ring), /quotaTooltipOpeners\.get\(ring\)[\s\S]*return;/);
  assert.ok(ring < click.indexOf("toggleQuotaRow(key)"));
  // A press on that text neither dismisses an open tooltip nor takes focus from its ring, so it does not flicker.
  const dismissal = app.slice(app.indexOf("function bindQuotaTooltipDismissal("), app.indexOf("function bindQuotaTooltips("));
  assert.match(dismissal, /anchor\.closest\("\.quota-cell\.has-ring"\)[\s\S]*area\?\.contains\(target\)/);
  // No press in the list is cancelled, so the text beside a ring can always be selected.
  assert.doesNotMatch(app, /\$\("#quota-grid"\)\.addEventListener\("mousedown"/);
  // Anything else on the summary, such as the provider's name and icon, still opens the row.
  assert.match(click, /closest\("\.quota-row-summary"\)[^\n]*dataset\.rowKey;\s*if \(key\)\s*toggleQuotaRow\(key\);/);
});

test("pointing at the amount beside the credit's pill counts as pointing at the pill, across a redraw too", () => {
  const area = app.slice(app.indexOf("function quotaHoverArea("), app.indexOf("function bindQuotaTooltipTrigger("));
  const note = {};
  const pill = { closest: (selector: string) => selector === ".quota-row-note.has-pace" ? note : null };
  const ring = { closest: () => null };
  assert.deepEqual(Array.from(runInNewContext(`${area}\n[quotaHoverArea(pill) === note, quotaHoverArea(ring) === ring]`, { note, pill, ring }) as boolean[]), [true, true]);
  assert.match(app, /const hoverArea = quotaHoverArea\(anchor\);\s*hoverArea\.addEventListener\("pointerenter"/);
});

test("a press on a ring's text keeps its tooltip until the click, and a release without one closes it", () => {
  const binding = app.slice(app.indexOf("function closeActiveQuotaTooltip("), app.indexOf("function bindQuotaTooltips("));
  type Handler = (event: { pointerType?: string }) => void;
  const events = () => new Map<string, Handler>();
  const cell = { events: events(), addEventListener(name: string, handler: Handler) { this.events.set(name, handler); } };
  const node = () => ({ hidden: true, parentElement: undefined as unknown, events: events(), addEventListener(name: string, handler: Handler) { this.events.set(name, handler); }, contains(target: object) { return target === this; }, closest(selector: string) { return selector === ".quota-cell.has-ring" ? cell : null; }, matches() { return false; }, appendChild(child: { parentElement?: unknown }) { child.parentElement = this; } });
  const [ring, tip] = [node(), node()];
  let onTip = false;
  tip.matches = () => onTip;
  tip.parentElement = ring;
  const timers = new Map<number, () => void>();
  let nextTimer = 0;
  const window = { setTimeout(handler: () => void) { timers.set(++nextTimer, handler); return nextTimer; }, clearTimeout(id: number) { timers.delete(id); } };
  const runTimers = () => { const due = [...timers.values()]; timers.clear(); for (const handler of due) handler(); };
  const documentEvents = new Map<string, Handler>();
  const document = { activeElement: null as unknown, body: { appendChild(child: { parentElement?: unknown }) { child.parentElement = document.body; } },
    addEventListener(name: string, handler: Handler) { documentEvents.set(name, handler); }, removeEventListener(name: string) { documentEvents.delete(name); } };
  runInNewContext(`${binding}\nbindQuotaTooltipTrigger(ring, tip);`, {
    ring, tip, window, document, activeQuotaTooltip: null, suppressQuotaTooltipFocus: false, replacedQuotaTooltipAnchor: null,
    quotaTooltipOpeners: new Map(), positionQuotaTooltip() {}, clearQuotaTooltip() {},
  });
  const mouse = { pointerType: "mouse" };
  const release = () => documentEvents.get("pointerup")!(mouse);
  // A focused ring's tooltip survives the press on its text taking focus away; the click focuses the ring again.
  document.activeElement = ring;
  ring.events.get("focus")!({});
  cell.events.get("pointerdown")!(mouse);
  document.activeElement = null;
  ring.events.get("blur")!({});
  assert.equal(tip.hidden, false);
  release();
  document.activeElement = ring;
  ring.events.get("focus")!({});
  runTimers();
  assert.equal(tip.hidden, false);
  assert.equal(documentEvents.size, 0);
  // A held press on the text cancels a hover's pending close, and the click opens the tooltip again.
  document.activeElement = null;
  ring.events.get("blur")!({});
  assert.equal(tip.hidden, true);
  ring.events.get("pointerenter")!(mouse);
  ring.events.get("pointerleave")!(mouse);
  cell.events.get("pointerdown")!(mouse);
  runTimers();
  assert.equal(tip.hidden, false);
  release();
  ring.events.get("click")!({});
  runTimers();
  assert.equal(tip.hidden, false);
  // A drag out of the cell brings no click, so the release closes the tooltip after the grace period.
  cell.events.get("pointerdown")!(mouse);
  release();
  assert.equal(tip.hidden, false);
  runTimers();
  assert.equal(tip.hidden, true);
  // A press dragged onto the open tooltip and released there leaves it open until the pointer leaves it.
  ring.events.get("pointerenter")!(mouse);
  cell.events.get("pointerdown")!(mouse);
  onTip = true;
  tip.events.get("pointerenter")!(mouse);
  release();
  runTimers();
  assert.equal(tip.hidden, false);
  onTip = false;
  tip.events.get("pointerleave")!(mouse);
  runTimers();
  assert.equal(tip.hidden, true);
  // The press is over, so a later blur closes the tooltip at once again.
  document.activeElement = ring;
  ring.events.get("focus")!({});
  document.activeElement = null;
  ring.events.get("blur")!({});
  assert.equal(tip.hidden, true);
});

test("summary rings open the quota tooltip, draw exact arcs, and keep their text on one line each beside the ring", () => {
  const bind = app.slice(app.indexOf("function bindQuotaTooltips("), app.indexOf("function positionHostStatusPopover("));
  assert.match(bind, /\.quota-ring/);
  // Round caps would add half the stroke at each end, closing a 96% ring and inflating a 1% one.
  assert.match(styles, /\.quota-ring-arc\s*\{[^}]*stroke-linecap:\s*butt/);
  // The text never drops under the ring, however narrow the cell: a row stays one ring tall.
  assert.match(styles, /\.quota-cell\.has-ring\s*\{[^}]*flex-wrap:\s*nowrap/);
  assert.match(styles, /\.quota-ring-text\s*\{[^}]*flex:\s*1 1 0;[^}]*min-width:\s*0/);
  // A line too long for the cell ends in an ellipsis instead of taking another; the tooltip has it in full.
  assert.match(styles, /\.quota-cell\.has-ring \.quota-cell-label, \.quota-cell\.has-ring \.quota-cell-sub\s*\{[^}]*text-overflow:\s*ellipsis;\s*white-space:\s*nowrap/);
  // A line with a pace pill shows overflow for the pill's focus ring, so it resets its minimum width to stay inside the
  // cell, and its text cuts itself.
  assert.match(styles, /\.quota-cell\.has-ring \.quota-cell-sub\.has-pace\s*\{[^}]*min-width:\s*0;\s*overflow:\s*visible/);
  assert.match(styles, /\.quota-cell-sub\.has-pace \.quota-cell-sub-text\s*\{[^}]*min-width:\s*0;\s*overflow:\s*hidden;\s*text-overflow:\s*ellipsis/);
  // A bar cell's pill stays with the value it leads, so a narrow screen's reversed reading keeps it just before the
  // value. Its reading shows overflow for the pill's focus ring, and the label still cuts itself.
  assert.match(styles, /\.quota-cell-reading\.has-pace\s*\{\s*overflow:\s*visible;\s*\}/);
  // Like the value alone, the pair is no wider than the reading, and past that the value cuts itself, not the pill.
  assert.match(styles, /\.quota-cell-paced\s*\{[^}]*flex:\s*0 0 auto;\s*display:\s*inline-flex;[^}]*max-width:\s*100%;\s*min-width:\s*0/);
  assert.match(styles, /\.quota-cell-paced \.quota-cell-value\s*\{\s*flex:\s*0 1 auto;\s*\}/);
  // A bar's pill sits above the bar's tick (z-index 2), whose press area reaches into the lines beside the bar.
  assert.match(styles, /\.quota-now-marker\s*\{[^}]*z-index:\s*2;/);
  assert.match(styles, /\.quota-cell-paced \.quota-pace, \.quota-pacing\.has-pace \.quota-pace\s*\{\s*z-index:\s*3;\s*\}/);
  // The sticky column titles stay above it as rows scroll under them.
  assert.match(styles, /\.quota-columns\s*\{[^}]*position:\s*sticky;[^}]*z-index:\s*4;/);
  assert.match(styles, /\.quota-cell-label\s*\{[^}]*min-width:\s*0;\s*overflow:\s*hidden;\s*text-overflow:\s*ellipsis/);
  // Below 375px the pill drops to its coloured icon so countdowns still fit beside it.
  assert.match(styles, /@media \(max-width: 374px\) \{\s*\.quota-pace, \.quota-pace:hover \{ padding: 0; border: 0; background: none; \}/);
  assert.doesNotMatch(styles, /\.quota-cell\.has-ring[^{]*\{[^}]*line-clamp/);
});

test("a quota list too long for its space ends just past a whole row, never through one", () => {
  const source = app.slice(app.indexOf("function quotaWholeRowsHeight("), app.indexOf("/** Rows whose summary line"));
  const height = runInNewContext(`${source}; quotaWholeRowsHeight;`, {}) as (grid: unknown, cap: number) => number;
  // Rows 90px tall with 6px gaps start at 0, 96, 192 and 288.
  const rowsOf = (heights: number[], open = -1) => {
    let top = 0;
    return heights.map((offsetHeight, i) => {
      const row = { offsetTop: top, offsetHeight, classList: { contains: (name: string) => name === "is-expanded" && i === open } };
      top += offsetHeight + 6;
      return row;
    });
  };
  const grid = (count: number, tall = 90) => ({ querySelectorAll: () => rowsOf(Array.from({ length: count }, (_, i) => (i === 0 ? tall : 90))) });
  const withOpen = (heights: number[], open: number) => ({ querySelectorAll: () => rowsOf(heights, open) });
  // Three whole rows and a 24px look at the fourth fit in 345px; the list stops there rather than at 345.
  assert.equal(height(grid(5), 345), 288 + 24);
  // Two rows fit when three and the look do not.
  assert.equal(height(grid(5), 300), 192 + 24);
  // A list that fits keeps the cap, and so does a first row taller than the cap (an open row's details).
  assert.equal(height(grid(3), 345), 345);
  assert.equal(height(grid(3, 400), 345), 345);
  assert.equal(height(grid(0), 345), 345);
  // An open second row running past the cap keeps the cap, rather than ending the list 24px into it (96 + 24).
  assert.equal(height(withOpen([90, 400, 90, 90], 1), 345), 345);
  // So does an open row ending under the cap when the next row's look does not fit, as the list would end 24px into it.
  assert.equal(height(withOpen([90, 240, 90, 90], 1), 345), 345);
  assert.equal(height(withOpen([90, 249, 90, 90], 1), 345), 345);
  // And so does a short open row, which would otherwise end the list a row sooner (252 + 24) than with it closed (288 + 24).
  assert.equal(height(withOpen([90, 150, 90, 90, 90], 1), 345), 345);
  // So does an open row further down, which is scrolled into view when opened: switching from the second row to the fifth
  // must not drop the list from the cap to the rounded height (192 + 24 at a 300px cap).
  assert.equal(height(withOpen([90, 200, 90, 90, 90], 1), 300), 300);
  assert.equal(height(withOpen([90, 90, 90, 90, 200], 4), 300), 300);
});

test("scrolling the quota list keeps a focused ring's tooltip with its ring only while the ring is in view", () => {
  const follow = app.slice(app.indexOf("function followQuotaTooltip("), app.indexOf('$("#quota-grid").addEventListener("scroll"'));
  assert.match(follow, /\(resized \|\| active\.anchor === document\.activeElement\) && quotaAnchorInList\(anchor, list\) && quotaAnchorInList\(anchor, \{ top: 0, bottom: window\.innerHeight \}\)\)\s*positionQuotaTooltip\(active\.anchor, active\.tooltip\)/);
  assert.match(follow, /else\s+closeActiveQuotaTooltip\(\)/);
  // The visible area starts below the sticky column titles when they show.
  assert.match(follow, /top: rect\.top \+ \(header && header\.offsetParent !== null \? header\.offsetHeight : 0\)/);
  // Both the list and the page scrolling move or close it.
  assert.match(app, /\$\("#quota-grid"\)\.addEventListener\("scroll", \(\) => \{\s*followQuotaTooltip\(false\);/);
  assert.match(app, /window\.addEventListener\("scroll", \(\) => followQuotaTooltip\(false\), \{ passive: true \}\)/);
  const inList = new Function(`${app.slice(app.indexOf("function quotaAnchorInList("), app.indexOf("function bindQuotaTooltipDismissal("))}; return quotaAnchorInList;`)();
  // A list whose top is 133 with 27px of column titles: the visible area starts at 160.
  const list = { top: 160, bottom: 460 };
  assert.equal(inList({ top: 200, bottom: 244 }, list), true);
  // Scrolled above the list or below it (over the "more" control): the tooltip closes.
  assert.equal(inList({ top: 22, bottom: 66 }, list), false);
  // Under the column titles, as in Opus's repro (ring 123-167, titles 133-160): closes too.
  assert.equal(inList({ top: 123, bottom: 167 }, list), false);
  assert.equal(inList({ top: 536, bottom: 580 }, list), false);
  // Half hidden at an edge: kept while its middle is inside.
  assert.equal(inList({ top: 150, bottom: 194 }, list), true);
  assert.equal(inList({ top: 130, bottom: 174 }, list), false);
});

test("a resize keeps a hovered ring's tooltip while the ring is in view, and a scroll closes it", () => {
  const source = app.slice(app.indexOf("function followQuotaTooltip("), app.indexOf('$("#quota-grid").addEventListener("scroll"'));
  const inList = app.slice(app.indexOf("function quotaAnchorInList("), app.indexOf("function bindQuotaTooltipDismissal("));
  const outcome = (resized: boolean, top: number) => {
    const steps: string[] = [];
    const anchor = { closest: () => ({}), getBoundingClientRect: () => ({ top, bottom: top + 44 }) };
    const grid = { getBoundingClientRect: () => ({ top: 133, bottom: 460 }), querySelector: () => null };
    new Function("activeQuotaTooltip", "window", "document", "$", "positionQuotaTooltip", "closeActiveQuotaTooltip", "resized", `${inList}\n${source}\nfollowQuotaTooltip(resized);`)(
      { anchor }, { innerHeight: 568 }, { activeElement: null }, () => grid, () => steps.push("placed"), () => steps.push("closed"), resized);
    return steps.join();
  };
  assert.equal(outcome(true, 200), "placed");
  assert.equal(outcome(true, 500), "closed", "the smaller list no longer shows the ring");
  assert.equal(outcome(false, 200), "closed");
});

test("a tooltip outside the quota list closes once its control leaves the window or goes under the top bar", () => {
  const source = app.slice(app.indexOf("function followQuotaTooltip("), app.indexOf('$("#quota-grid").addEventListener("scroll"'));
  const inList = app.slice(app.indexOf("function quotaAnchorInList("), app.indexOf("function bindQuotaTooltipDismissal("));
  const closes = (rect: { top: number; bottom: number }, seen = true, { barBottom = 76, inBar = false } = {}) => {
    let closed = 0;
    const anchor = { closest: (selector: string) => (inBar && selector === ".topbar" ? {} : null), getBoundingClientRect: () => rect };
    const document = { querySelector: () => ({ getBoundingClientRect: () => ({ bottom: barBottom }) }) };
    new Function("activeQuotaTooltip", "window", "document", "closeActiveQuotaTooltip", `${inList}\n${source}\nfollowQuotaTooltip(false);`)({ anchor, seen }, { innerHeight: 568 }, document, () => { closed += 1; });
    return closed === 1;
  };
  assert.equal(closes({ top: 540, bottom: 556 }), false);
  assert.equal(closes({ top: 600, bottom: 616 }), true);
  assert.equal(closes({ top: -40, bottom: -24 }), true);
  // The sticky top bar covers the control; "Refresh all" sits in the bar itself, and on phones the bar scrolls away.
  assert.equal(closes({ top: 13, bottom: 53 }), true);
  assert.equal(closes({ top: 13, bottom: 53 }, true, { inBar: true }), false);
  assert.equal(closes({ top: 13, bottom: 53 }, true, { barBottom: -300 }), false);
  assert.equal(closes({ top: -40, bottom: -24 }, true, { barBottom: -300 }), true);
  // Shrinking the window can take the control out of it too.
  assert.match(app, /addEventListener\("resize", \(\) => \{[^}]*followQuotaTooltip\(true\);/);
  // Keyboard focus opened it off-screen, and the page is still scrolling to its control.
  assert.equal(closes({ top: 1609, bottom: 1625 }, false), false);
});

test("placing an open tooltip records that its control has been in view, and keeps it clear of the update notice", () => {
  const source = app.slice(app.indexOf("function positionQuotaTooltip("), app.indexOf("function clearQuotaTooltip("));
  const inList = app.slice(app.indexOf("function quotaAnchorInList("), app.indexOf("function bindQuotaTooltipDismissal("));
  const style: Record<string, unknown> = { removeProperty() {} };
  const tooltip = { style, classList: { add() {} }, getBoundingClientRect: () => ({ width: 120, height: 50 }) };
  let rect = { top: 1609, bottom: 1625, left: 16, width: 80, height: 16 };
  const notice = { hidden: true, getBoundingClientRect: () => ({ left: 17, right: 343, top: 658, bottom: 716 }) };
  const active: { tooltip: unknown; seen?: boolean } = { tooltip };
  const place = runInNewContext(`${inList}\n${source}; positionQuotaTooltip;`, {
    document: { getElementById: () => notice, querySelector: () => ({ getBoundingClientRect: () => ({ bottom: 76 }) }) }, activeQuotaTooltip: active, window: { innerWidth: 360, innerHeight: 740 }, getComputedStyle: () => ({ getPropertyValue: () => "" }),
  }) as (anchor: unknown, tooltip: unknown) => void;
  const anchor = { closest: () => null, getBoundingClientRect: () => rect };
  place(anchor, tooltip);
  assert.equal(active.seen, undefined);
  rect = { ...rect, top: 13, bottom: 53 };
  place(anchor, tooltip);
  assert.equal(active.seen, undefined, "still under the top bar");
  rect = { ...rect, top: 628, bottom: 644 };
  place(anchor, tooltip);
  assert.equal(active.seen, true);
  // A control under the update notice: the tooltip goes over the notice while that shows.
  rect = { ...rect, top: 722, bottom: 738 };
  place(anchor, tooltip);
  assert.equal(style.top, "662px");
  notice.hidden = false;
  place(anchor, tooltip);
  assert.equal(style.top, "598px");
});

test("a tooltip whose control sits under the update notice opens over the notice", () => {
  const source = app.slice(app.indexOf("function clearOfUpdateNotice("), app.indexOf("function clearQuotaTooltip("));
  const top = (anchorTop: number, box: { left: number; top: number; width: number; height: number }, hidden = false) =>
    new Function("document", `${source}; return clearOfUpdateNotice;`)({ getElementById: () => ({ hidden, getBoundingClientRect: () => ({ left: 17, right: 343, top: 658, bottom: 716 }) }) })({ top: anchorTop }, box);
  const box = { left: 8, top: 662, width: 200, height: 50 };
  assert.equal(top(722, box), 598);
  assert.equal(top(722, box, true), 662, "no notice");
  assert.equal(top(722, { ...box, left: 400 }), 662, "beside the notice");
  assert.equal(top(624, box), 662, "the control is above the notice, so moving up could cover it");
  assert.equal(top(640, box), 662, "a control partly under the notice would be covered too");
});

test("focus keeps a quota tooltip open: the pointer leaving does not close it, and focus scrolling stops below the titles", () => {
  const bind = app.slice(app.indexOf("function bindQuotaTooltipTrigger("), app.indexOf("function bindQuotaTooltipDismissal("));
  assert.equal(bind.match(/addEventListener\("pointerleave",[^;]*?event\.pointerType !== "touch" && !holdsOpen\(\)\)\s*hideSoon\(\)/g)?.length, 2);
  // Focus holds it open; for a control that opens it only on keyboard focus (Refresh all), only keyboard focus does.
  assert.match(bind, /const holdsOpen = \(\) => document\.activeElement === anchor && \(!focusVisibleOnly \|\| anchor\.matches\(":focus-visible"\)\)/);
  // A close already scheduled when the anchor takes focus does not apply, and closing a hover-opened tooltip brings back
  // the focused control's own.
  assert.match(bind, /if \(holdsOpen\(\) \|\| activeQuotaTooltip\?\.tooltip !== tooltip\)\s*return;/);
  assert.match(bind, /if \(replaced && replaced === document\.activeElement\)\s*quotaTooltipOpeners\.get\(replaced\)\?\.\(\)/);
  assert.match(bind, /if \(previous\?\.tooltip !== tooltip\)\s*replacedQuotaTooltipAnchor =/);
  // Shift+Tab onto a ring above the view stops below the sticky column titles, so the ring stays visible.
  assert.match(styles, /\.quota-grid \{[^}]*scroll-padding-top:\s*28px/);
  assert.match(styles, /@media \(max-width: 720px\)[\s\S]*?\.quota-grid \{[^}]*scroll-padding-top:\s*0/);
});

test("a scrolling tooltip too tall for either side of its anchor is cut to the larger side and never covers the anchor", () => {
  const position = app.slice(app.indexOf("function positionQuotaTooltip("), app.indexOf("function closeActiveQuotaTooltip("));
  const style: Record<string, unknown> = { setProperty() {}, removeProperty() {} };
  let natural = 500;
  let overflowY = "auto";
  // The tooltip measures at its natural height, or at its cap once one is set. Clearing the cap scrolls it to the top,
  // as a browser does once it no longer overflows.
  const tooltip = {
    style, scrollTop: 0, classList: { add() {}, remove() {} },
    getBoundingClientRect: () => { if (!style.maxHeight) tooltip.scrollTop = 0; return { width: 200, height: style.maxHeight ? Math.min(natural, parseFloat(String(style.maxHeight))) : natural }; },
  };
  let rect = { top: 120, bottom: 150, left: 100, width: 80, height: 30 };
  const anchor = { getBoundingClientRect: () => rect };
  const run = runInNewContext(`${position}; ({ position: positionQuotaTooltip, clear: clearQuotaTooltip });`, {
    document: { getElementById: () => null }, activeQuotaTooltip: null, window: { innerWidth: 850, innerHeight: 353 }, getComputedStyle: (element: unknown) => ({ getPropertyValue: () => "", overflowY: element === tooltip ? overflowY : "visible" }),
  });
  // 102px above and 185px below a button near the top of a 353px screen: a 500px popup goes below, cut to 185px.
  run.position(anchor, tooltip);
  assert.equal(style.maxHeight, "185px");
  assert.equal(style.top, "160px");
  // Near the bottom there is more room above, so it goes above, ending a gap clear of the button.
  rect = { top: 250, bottom: 280, left: 100, width: 80, height: 30 };
  run.position(anchor, tooltip);
  assert.equal(style.maxHeight, "232px");
  assert.equal(style.top, "8px");
  // Placing it again (the periodic redraw) keeps where it was scrolled to.
  tooltip.scrollTop = 200;
  run.position(anchor, tooltip);
  assert.equal(tooltip.scrollTop, 200);
  // A tooltip that cannot scroll, such as a ring's reset details, is never cut: it keeps every line on the screen.
  overflowY = "visible";
  run.position(anchor, tooltip);
  assert.equal(style.maxHeight, "");
  assert.equal(style.top, "8px", "as before: pinned to the top of the screen");
  overflowY = "auto";
  // A tooltip that fits keeps its own height, even after a cut one; closing it clears the cut.
  natural = 90;
  run.position(anchor, tooltip);
  assert.equal(style.maxHeight, "");
  assert.equal(style.top, "150px");
  natural = 500;
  run.position(anchor, tooltip);
  run.clear(tooltip);
  assert.equal(style.maxHeight, "");
});

test("a ring tooltip's bar keeps the provider's colour once moved to <body>, and the global span reset cannot hide it", () => {
  const position = app.slice(app.indexOf("function positionQuotaTooltip("), app.indexOf("function closeActiveQuotaTooltip("));
  const props = new Map<string, string>();
  const style = { setProperty(name: string, value: string) { props.set(name, value); }, removeProperty(name: string) { props.delete(name); } };
  const rect = { top: 300, bottom: 344, left: 100, width: 44, height: 44 };
  const tooltip = { style, classList: { add() {}, remove() {} }, getBoundingClientRect: () => ({ ...rect, width: 200, height: 90 }) };
  const anchor = { getBoundingClientRect: () => rect };
  let accent = " #c96442";
  const run = runInNewContext(`${position}; ({ position: positionQuotaTooltip, clear: clearQuotaTooltip });`, {
    document: { getElementById: () => null }, activeQuotaTooltip: null, window: { innerWidth: 320, innerHeight: 640 }, getComputedStyle: (element: unknown) => ({ getPropertyValue: (name: string) => (element === anchor && name === "--accent" ? accent : "") }),
  });
  // Opening copies the ring's row colour onto the tooltip, which no longer sits inside the row.
  run.position(anchor, tooltip);
  assert.equal(props.get("--accent"), "#c96442");
  // A colour changed in settings is picked up the next time it opens; an anchor outside a row leaves none behind.
  accent = "#3b82f6";
  run.position(anchor, tooltip);
  assert.equal(props.get("--accent"), "#3b82f6");
  accent = "";
  run.position(anchor, tooltip);
  assert.equal(props.has("--accent"), false);
  accent = "#3b82f6";
  run.position(anchor, tooltip);
  run.clear(tooltip);
  assert.equal(props.has("--accent"), false);
  // The bar uses <b> and <i>, which the tooltip's span reset does not touch, and fills with the copied colour.
  assert.match(styles, /\.quota-now-tooltip span \{[^}]*background: transparent !important/);
  assert.match(styles, /\.quota-tip-bar-fill \{[^}]*background: var\(--accent, var\(--neutral\)\)/);
  assert.match(styles, /\.quota-ring-tip\.is-positioned \{[^}]*width: min\(200px, calc\(100vw - 16px\)\)/);
});
