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
});

test("summary rings open the quota tooltip, draw exact arcs, and drop their text under the ring when a cell is narrow", () => {
  const bind = app.slice(app.indexOf("function bindQuotaTooltips("), app.indexOf("function positionHostStatusPopover("));
  assert.match(bind, /\.quota-ring/);
  // Round caps would add half the stroke at each end, closing a 96% ring and inflating a 1% one.
  assert.match(styles, /\.quota-ring-arc\s*\{[^}]*stroke-linecap:\s*butt/);
  // A ring's text drops under the ring whenever the cell cannot give it 72px beside it, at any screen width.
  assert.match(styles, /\.quota-cell\.has-ring\s*\{[^}]*flex-wrap:\s*wrap/);
  assert.match(styles, /\.quota-ring-text\s*\{[^}]*flex:\s*1 1 72px/);
  // Ring text wraps instead of cutting a warning; a label may take three lines, enough for a long key limit.
  assert.match(styles, /\.quota-cell\.has-ring \.quota-cell-label\s*\{[^}]*-webkit-line-clamp:\s*3/);
  assert.match(styles, /\.quota-cell\.has-ring \.quota-cell-label, \.quota-cell\.has-ring \.quota-cell-sub\s*\{[^}]*-webkit-line-clamp:\s*2[^}]*white-space:\s*normal/);
});

test("scrolling the quota list keeps a focused ring's tooltip with its ring only while the ring is in view", () => {
  const follow = app.slice(app.indexOf("function followQuotaTooltipOnScroll("), app.indexOf('$("#quota-grid").addEventListener("scroll"'));
  assert.match(follow, /anchor === document\.activeElement && quotaAnchorInList\(anchor, list\) && quotaAnchorInList\(anchor, \{ top: 0, bottom: window\.innerHeight \}\)\)\s*positionQuotaTooltip\(active\.anchor, active\.tooltip\)/);
  assert.match(follow, /else\s+closeActiveQuotaTooltip\(\)/);
  // The visible area starts below the sticky column titles when they show.
  assert.match(follow, /top: rect\.top \+ \(header && header\.offsetParent !== null \? header\.offsetHeight : 0\)/);
  // Both the list and the page scrolling move or close it.
  assert.match(app, /\$\("#quota-grid"\)\.addEventListener\("scroll", \(\) => \{\s*followQuotaTooltipOnScroll\(\);/);
  assert.match(app, /window\.addEventListener\("scroll", followQuotaTooltipOnScroll, \{ passive: true \}\)/);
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

test("focus keeps a quota tooltip open: the pointer leaving does not close it, and focus scrolling stops below the titles", () => {
  const bind = app.slice(app.indexOf("function bindQuotaTooltipTrigger("), app.indexOf("function bindQuotaTooltipDismissal("));
  assert.equal(bind.match(/addEventListener\("pointerleave",[^;]*?event\.pointerType !== "touch" && document\.activeElement !== anchor\)\s*hideSoon\(\)/g)?.length, 2);
  // A close already scheduled when the anchor takes focus does not apply, and closing a hover-opened tooltip brings back
  // the focused control's own.
  assert.match(bind, /if \(document\.activeElement === anchor \|\| activeQuotaTooltip\?\.tooltip !== tooltip\)\s*return;/);
  assert.match(bind, /if \(replaced && replaced === document\.activeElement\)\s*quotaTooltipOpeners\.get\(replaced\)\?\.\(\)/);
  assert.match(bind, /if \(previous\?\.tooltip !== tooltip\)\s*replacedQuotaTooltipAnchor =/);
  // Shift+Tab onto a ring above the view stops below the sticky column titles, so the ring stays visible.
  assert.match(styles, /\.quota-grid \{[^}]*scroll-padding-top:\s*28px/);
  assert.match(styles, /@media \(max-width: 720px\)[\s\S]*?\.quota-grid \{[^}]*scroll-padding-top:\s*0/);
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
    window: { innerWidth: 320, innerHeight: 640 }, getComputedStyle: (element: unknown) => ({ getPropertyValue: (name: string) => (element === anchor && name === "--accent" ? accent : "") }),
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
