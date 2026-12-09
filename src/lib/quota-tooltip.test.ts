import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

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

test("scrolling the quota list keeps a focused ring's tooltip with its ring and closes one opened by the pointer", () => {
  const start = app.indexOf('$("#quota-grid").addEventListener("scroll"');
  const scroll = app.slice(start, app.indexOf("updateQuotaMore()", start));
  assert.match(scroll, /anchor === document\.activeElement\)\s*positionQuotaTooltip\(active\.anchor, active\.tooltip\)/);
  assert.match(scroll, /else\s+closeActiveQuotaTooltip\(\)/);
});
