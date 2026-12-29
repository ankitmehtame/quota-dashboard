import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { parseClaudeQuota, parseClaudeResetCredits, parseCodexQuota, parseCodexRenewalDate, parseGrokQuota, parseOllamaBalance, parseOllamaCreditBalance } from "./providers.js";
import { parseOpenRouterUsage } from "./openrouter.js";
import { parseAntigravityQuota } from "./antigravity.js";

const app = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
const icons = app.slice(app.indexOf("const usageSourceNames ="), app.indexOf("const HOT_USAGE_POLL_INTERVAL_MS"));
const renderer = app.slice(app.indexOf("function formatDay("), app.indexOf("function renderQuotas("));

test("OpenRouter renders labeled independent cards, UTC USD usage, limits and separate BYOK with escaped labels", () => {
  const usage = parseOpenRouterUsage({ data: { usage: 100, usage_daily: 0, usage_weekly: 4, usage_monthly: 8,
    limit: 20, limit_remaining: 9, limit_reset: "monthly", include_byok_in_limit: true, byok_usage: 10 } });
  const html = runInNewContext(`${icons}\n${renderer}\nquotaRows("openrouter", provider, quota);`, {
    provider: { id: "openrouter", shortName: "OpenRouter", description: "Per-key usage", configured: true, status: "partial" },
    quota: { openrouterKeys: [
      { id: "key-1", label: "Home <Assistant>", configured: true, status: "ok", ...usage },
      { id: "key-2", label: "Automations", configured: true, status: "error", windows: [], error: "OpenRouter authentication failed (HTTP 401)" },
      { id: "key-3", label: "Key 3", configured: false, status: "error", windows: [], error: "OPENROUTER_KEY_3_LABEL is missing or empty" },
    ] },
    state: { hour12: false },
    money: (value: number) => `$${value.toFixed(2)}`,
    escapeHtml: (value: unknown) => String(value ?? "").replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;"),
  });
  // Several keys share one row, each headed by its label.
  assert.equal([...html.matchAll(/<article/g)].length, 1);
  assert.equal([...html.matchAll(/class="quota-cell-heading"/g)].length, 3);
  // A key's monthly spending limit is its quota bar: $11 of $20 used.
  assert.match(html, /quota-cell-value">55%<\/span>(?:<\/span>)?<span class="quota-cell-label" title="\$11\.00 of \$20\.00 used · resets [A-Z][a-z]+, [^"]* to go\)">\$9\.00 left of \$20\.00<span class="quota-cell-inline-reset"> · resets /);
  for (const text of ["Home &lt;Assistant&gt;", "Automations", "Error · 2 keys", "total",
    "$100.00 spent", "$20.00", "$9.00 remaining", "includes BYOK", "BYOK usage · separate from credits", "$10.00 spent", "HTTP 401", "OPENROUTER_KEY_3_LABEL is missing"]) {
    assert.ok(html.includes(text), `Missing ${text}`);
  }
  assert.doesNotMatch(html, /Home <Assistant>|500%|No balance reported|type="password"|type="text"/);
  assert.doesNotMatch(html, /daily \(UTC\)|weekly \(UTC\)|\$4\.00 spent|\$8\.00 spent/);
  assert.equal([...html.matchAll(/\$100\.00 spent/g)].length, 1);
});

test("OpenRouter shows unavailable periods and no reported limit without invented zeros or BYOK totals", () => {
  const html = runInNewContext(`${icons}\n${renderer}\nquotaRows("openrouter", provider, quota);`, {
    provider: { id: "openrouter", shortName: "OpenRouter", description: "Per-key usage", configured: true, status: "ok" },
    quota: parseOpenRouterUsage({ data: { usage: 1 } }), state: { hour12: false }, escapeHtml: String,
  });
  assert.equal([...html.matchAll(/Not reported/g)].length, 0);
  assert.match(html, /No key spending limit reported/);
  assert.doesNotMatch(html, /BYOK usage|\$0\.00|class="bar"/);
});

test("OpenRouter renders effective budget and sub-cent credit and BYOK usage", () => {
  const html = runInNewContext(`${icons}\n${renderer}\nquotaRows("openrouter", provider, quota);`, {
    provider: { id: "openrouter", shortName: "OpenRouter", description: "Per-key usage", configured: true, status: "ok" },
    quota: parseOpenRouterUsage({ data: { usage: 0.004, byok_usage: 0.001, limit: null,
      effective_budget: { scope: "member", limit_usd: 50, remaining_usd: 0 } } }),
    state: { hour12: false }, money: (value: number) => `$${value.toFixed(2)}`, escapeHtml: String,
  });
  // Lifetime spend is the collapsed row's reading when nothing else is reported, and is repeated with BYOK when expanded.
  assert.equal([...html.matchAll(/<\$0\.01 spent/g)].length, 3);
  assert.match(html, /quota-cell-value"><\$0\.01 spent<\/span><span class="quota-cell-label">all time</);
  assert.match(html, /Effective budget/);
  assert.match(html, /member · \$50\.00 · \$0\.00 remaining/);
  assert.match(html, /No key spending limit reported/);
});

test("OpenRouter distinguishes sub-cent remaining balances from zero", () => {
  const html = runInNewContext(`${icons}\n${renderer}\nquotaRows("openrouter", provider, quota);`, {
    provider: { id: "openrouter", shortName: "OpenRouter", configured: true, status: "ok" },
    quota: parseOpenRouterUsage({ data: { usage: 0, limit: 20, limit_remaining: 0.004,
      effective_budget: { scope: "member", limit_usd: 50, remaining_usd: -0.004 } } }),
    state: { hour12: false }, money: (value: number) => `$${value.toFixed(2)}`, escapeHtml: String,
  });
  assert.match(html, /<\$0\.01 remaining/);
  assert.match(html, /−<\$0\.01 remaining/);
});

test("OpenRouter shows account balance separately from key spending", () => {
  const usage = parseOpenRouterUsage({ data: { usage: 9.84 } });
  for (const [balance, expected] of [[7.5, "$7.50"], [0, "$0.00"], [0.004, "<$0.01"]] as const) {
    const html = runInNewContext(`${icons}\n${renderer}\nquotaRows("openrouter", provider, quota);`, {
      provider: { id: "openrouter", shortName: "OpenRouter", configured: true, status: "ok" },
      quota: { openrouterKeys: [{ id: "default", label: "Default", configured: true, status: "ok", ...usage, accountBalanceUsd: balance }] },
      state: { hour12: false }, money: (value: number) => `$${value.toFixed(2)}`, escapeHtml: String,
    });
    // The balance sits under the key's name, not in a window column.
    assert.ok(html.includes(`<span class="quota-row-note">${expected} balance</span>`));
    assert.ok(html.includes("$9.84 spent (key, all time)"));
    assert.ok(html.includes("No key spending limit reported"));
  }
});

function renderOllama(payload: unknown): string {
  return runInNewContext(`${icons}\n${renderer}\nquotaRows("ollama", provider, quota);`, {
    provider: { id: "ollama", shortName: "Ollama", description: "Monthly cloud credits and balance", accent: "orange", configured: true, status: "ok" },
    quota: { windows: parseOllamaBalance(payload), creditBalance: parseOllamaCreditBalance(payload) },
    state: { hour12: false },
    money: (value: number) => `$${value.toFixed(2)}`,
    escapeHtml: (value: string) => String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;"),
  });
}

test("Ollama balance row shows 17.3 percent used, credits, and the actual reset date", () => {
  const until = new Date(Date.now() + 15 * 86_400_000);
  // Month names are English whatever the locale the tests run in.
  const day = `${until.getDate()} ${new Intl.DateTimeFormat("en-US", { month: "short" }).format(until)}`;
  const html = renderOllama({ included: { balance_usd: 2.06662, allowance_usd: 2.5,
    period: { from: new Date(Date.now() - 15 * 86_400_000).toISOString().replace(/\.\d{3}Z$/, "Z"), until: until.toISOString().replace(/\.\d{3}Z$/, "Z") } }, purchased: { balance_usd: 0 } });
  for (const text of ["monthly", "17.3%", "$2.07 remaining", "$0.43 used", "limit $2.50", "to go)", day]) {
    assert.ok(html.includes(text), `Missing ${text}`);
  }
  assert.match(html, /class="bar"/);
  assert.match(html, /quota-balance-primary">\$2\.07 balance/);
  assert.match(html, /quota-balance-secondary">\$0\.00 purchased/);
  assert.match(html, /quota-credit-balance-inline/);
  assert.doesNotMatch(html, /\$2\.07 included/);
  assert.ok(html.indexOf("quota-row-summary") < html.indexOf("quota-credit-balance"));
  assert.ok(html.indexOf("quota-detail-window") < html.indexOf("quota-credit-balance"));
  assert.match(html, /class="quota-reset-label">Resets [A-Z][a-z]{2}, [^<]+ \(1[45]d to go\)</);
  assert.match(html, /<div class="quota-foot"><span>\$2\.07 remaining · \$0\.43 used · limit \$2\.50<\/span><\/div>/);
  assert.doesNotMatch(html, /reset not reported|No balance reported|Not available|quota-error|approx|inferred/);
});

test("Ollama purchased balance does not introduce a second quota percentage", () => {
  const html = renderOllama({ included: { balance_usd: 2.06662, allowance_usd: 2.5 }, purchased: { balance_usd: 25 } });
  assert.match(html, /17.3%/);
  assert.match(html, /\$27.07 balance/);
  assert.match(html, /\$2.07 included · \$25.00 purchased/);
  assert.doesNotMatch(html, /quota-credit-balance-inline/);
  assert.equal([...html.matchAll(/class="bar"/g)].length, 1);
});

test("elapsed position uses the reported billing period and never a calendar approximation", () => {
  const from = "2026-09-19T00:50:25Z";
  const until = "2026-10-19T00:50:25Z";
  const position = runInNewContext(`${renderer}\nquotaNowPosition(window);`, {
    window: { windowStart: from, resetAt: until },
    Date: class extends Date { static now() { return Date.parse(from) + 15 * 86400 * 1000; } },
  });
  assert.equal(position, 50);
  assert.equal(runInNewContext(`${renderer}\nquotaNowPosition(window);`, { window: { name: "monthly" } }), null);
});

test("quota pacing labels consumption and elapsed time separately without a ratio", () => {
  const from = new Date(Date.now() - 15 * 86_400_000).toISOString();
  const until = new Date(Date.now() + 15 * 86_400_000).toISOString();
  const html = renderOllama({ included: { balance_usd: 5, allowance_usd: 10,
    period: { from, until } } });
  assert.match(html, /class="quota-pacing(?: has-pace)?">(?:<button class="quota-pace[^]*?<\/button>)?<span>50% used<\/span><span>[\d.]+% of window elapsed<\/span>/);
  assert.doesNotMatch(html, /quota-expected-percent|\/ [\d.]+% elapsed/);
});

test("known window times do not turn missing utilization into zero", () => {
  const html = renderClaude({ windows: [{ name: "weekly", usedPercent: null,
    windowStart: new Date(Date.now() - 86_400_000).toISOString(), resetAt: new Date(Date.now() + 86_400_000).toISOString() }] });
  assert.match(html, /Not available/);
  assert.doesNotMatch(html, /class="bar"|quota-pacing|0% used/);
});

function renderCodex(quota: Record<string, unknown>, hour12 = false, timeZone = "America/Los_Angeles"): string {
  return runInNewContext(`${icons}\n${renderer}\nquotaRows("codex", provider, quota);`, {
    provider: { id: "codex", shortName: "Codex", description: "Subscription quota", accent: "mint", configured: true, status: "ok" },
    quota, state: { hour12 }, escapeHtml: String,
    Intl: { DateTimeFormat: class extends Intl.DateTimeFormat {
      constructor(_locales: Intl.LocalesArgument, options: Intl.DateTimeFormatOptions) {
        super("en-US", { ...options, timeZone });
      }
    } },
  });
}

/** A time as the dashboard prints it: "Mon, 24 Aug, 18:45", "Today, 18:45" within a day of `now`, and the year when it
 * is not `now`'s. Each part comes from a formatter of its own, so this does not share the app's code. No zone means the
 * zone the tests run in. */
function dashboardTime(time: string | number, hour12 = false, timeZone?: string, now = Date.now()): string {
  const part = (options: Intl.DateTimeFormatOptions, at: string | number = time) => new Intl.DateTimeFormat("en-US", { ...options, timeZone }).format(new Date(at));
  const clock = part({ hour: "2-digit", minute: "2-digit", hour12 });
  const day = (at: string | number) => Date.parse(`${part({ year: "numeric" }, at)}-${part({ month: "2-digit" }, at)}-${part({ day: "2-digit" }, at)}T00:00:00Z`) / 86_400_000;
  const days = day(time) - day(now);
  if (Math.abs(days) <= 1) return `${["Yesterday", "Today", "Tomorrow"][days + 1]}, ${clock}`;
  const year = part({ year: "numeric" });
  return `${part({ weekday: "short" })}, ${part({ day: "numeric" })} ${part({ month: "short" })}${year === part({ year: "numeric" }, now) ? "" : ` ${year}`}, ${clock}`;
}

test("Codex renewal shows browser-local date and time in the preferred hour format", () => {
  const renewal = "2026-08-25T01:45:22.000Z";
  for (const timeZone of ["America/Los_Angeles", "Asia/Kolkata", "UTC"]) {
    for (const hour12 of [true, false]) {
      const expected = dashboardTime(renewal, hour12, timeZone);
      const html = renderCodex({ planType: "plus", subscriptionActiveUntil: renewal }, hour12, timeZone);
      assert.ok(html.includes(`Renews ${expected}`), html);
      assert.match(html, /plus subscription/);
      assert.equal((html.match(/plus subscription/g) || []).length, 1);
      assert.doesNotMatch(html, /plus plan/);
    }
  }
});

test("Codex hides unavailable renewal data without empty plan rows", () => {
  for (const value of [undefined, null, "invalid", "2026-08-25", "2026-02-29T00:00:00Z"]) {
    const quota = { subscriptionActiveUntil: parseCodexRenewalDate(value) };
    assert.doesNotMatch(renderCodex(quota), /Renews|quota-plan|quota-renewal|Invalid Date/);
    const html = renderCodex({ ...quota, planType: "plus" });
    assert.match(html, /plus subscription/);
    assert.doesNotMatch(html, /Renews|quota-plan|quota-renewal|Invalid Date/);
  }
  assert.doesNotMatch(renderCodex({ subscriptionActiveUntil: "invalid" }), /Renews|quota-plan|Invalid Date/);
});

test("Codex renewal preserves stale data, quota resets, and credit expiration date and time", () => {
  const quota = {
    windows: parseCodexQuota({ rate_limit: {
      primary_window: { used_percent: 12, limit_window_seconds: 18_000, reset_at: Math.floor(Date.now() / 1000) + 3_600 },
      secondary_window: { used_percent: 34, limit_window_seconds: 604_800, reset_at: Math.floor(Date.now() / 1000) + 86_400 },
    } }),
    resetCredits: [{ title: "Full reset", expiresAt: "2099-09-21T13:34:22Z" }],
    stale: true, fetchedAt: "2026-08-15T13:04:00Z",
  };
  for (const hour12 of [true, false]) {
    const withoutRenewal = renderCodex(quota, hour12);
    const html = renderCodex({ ...quota, subscriptionActiveUntil: parseCodexRenewalDate("2024-02-29T01:45:00") }, hour12);
    assert.match(html, /Renews Wed, 28 Feb 2024, (05:45 PM|17:45)</);
    assert.match(html, /Stale · last known quota measured/);
    assert.match(html, /5-hour/);
    assert.match(html, /weekly/);
    assert.match(html, /Resets [^<]+ \((?:1h 00m|59m) to go\)/);
    const expiry = hour12 ? "Mon, 21 Sep 2099, 06:34 AM" : "Mon, 21 Sep 2099, 06:34";
    assert.match(html, new RegExp(`quota-reset-expiry">Expires ${expiry} \\(\\d+d to go\\)</span>`));
    // The renewal date only adds a line to the details; the summary and everything after it are unchanged.
    // Tick positions move between the two renders, so they are left out of the comparison.
    const withoutTicks = (value: string) => value.replace(/left:[\d.]+%|[xy][12]="[\d.]+"|[\d.]+% of window elapsed/g, "");
    const summary = (value: string) => withoutTicks(value.slice(0, value.indexOf('<div class="quota-row-details"')));
    const afterPlan = (value: string) => withoutTicks(value.slice(value.indexOf('<div class="quota-error">')));
    assert.equal(summary(html), summary(withoutRenewal));
    assert.equal(afterPlan(html), afterPlan(withoutRenewal));
  }
});

test("reset expiry time follows browser timezone and 12/24-hour preference", () => {
  const expiresAt = "2099-09-21T01:34:22Z";
  for (const timeZone of ["America/Los_Angeles", "Asia/Kolkata", "UTC"]) {
    for (const hour12 of [true, false]) {
      const expected = dashboardTime(expiresAt, hour12, timeZone);
      const html = renderCodex({ resetCredits: [{ title: "Full reset", expiresAt }] }, hour12, timeZone);
      assert.ok(html.includes(`Expires ${expected} (`), html);
    }
  }
});

function renderClaude(quota: Record<string, unknown>, status = "ok", now?: number): string {
  return runInNewContext(`${icons}\n${renderer}\nquotaRows("claude", provider, quota);`, {
    provider: { id: "claude", shortName: "Claude", description: "Subscription quota", accent: "orange", configured: true, status },
    quota, state: { hour12: false },
    escapeHtml: (value: unknown) => String(value).replaceAll("<", "&lt;").replaceAll(">", "&gt;"),
    ...(now === undefined ? {} : { Date: class extends Date { static now() { return now!; } } }),
  });
}

test("Claude cards label even one window and do not invent a balance", () => {
  const html = renderClaude({ windows: parseClaudeQuota({ five_hour: { utilization: 12.5, resets_at: new Date(Date.now() + 3_600_000).toISOString() } }) });
  assert.match(html, /5-hour/);
  assert.match(html, /12\.5%/);
  assert.match(html, /Resets [^<]+ \((?:1h 00m|59m) to go\)/);
  assert.doesNotMatch(html, /No balance reported|quota-credit-balance|limit /);
});

test("Claude cards render available reset grants in the existing usage limit resets block", () => {
  const quota = { windows: parseClaudeQuota({ five_hour: { utilization: 12.5 } }),
    resetCredits: parseClaudeResetCredits({ cedar_ember: { eligible: true, grants: [
      { id: "launch", label: "Launch <reset>", resets_left: 2, ends_at: "2099-11-17T07:59:00+00:00" },
    ] } }, Date.parse("2099-11-12T00:00:00Z")) };
  for (const stale of [false, true]) {
    const html = renderClaude({ ...quota, stale }, stale ? "error" : "ok");
    assert.match(html, /Usage limit resets/);
    assert.match(html, /Launch &lt;reset&gt; \(2 resets remaining\)/);
    assert.match(html, /quota-reset-expiry">Expires /);
    assert.match(html, /1[67] Nov 2099/);
    assert.match(html, /12\.5%/);
    // The only extra buttons are the reset chip and the ring, which show details on hover; nothing offers to redeem a reset.
    assert.doesNotMatch(html, /<button(?! class="quota-(refresh|toggle|reset-chip|ring))|redeem|quota-credit-balance/);
  }
  for (const resetCredits of [undefined, []]) assert.doesNotMatch(renderClaude({ resetCredits }), /Usage limit resets/);
});

test("Grok cards name the weekly pool, show the product split, and do not invent a balance", () => {
  const html = runInNewContext(`${icons}\n${renderer}\nquotaRows("grok", provider, quota);`, {
    provider: { id: "grok", shortName: "Grok", description: "Weekly usage pool shared by Grok and Cursor", accent: "grok", configured: true, status: "ok" },
    quota: { windows: parseGrokQuota({ config: { creditUsagePercent: 3, productUsage: [{ product: "Cursor", usagePercent: 2 }, { product: "GrokBuild", usagePercent: 1 }],
      currentPeriod: { type: "USAGE_PERIOD_TYPE_WEEKLY", start: new Date(Date.now() - 3 * 86_400_000).toISOString(), end: new Date(Date.now() + 4 * 86_400_000).toISOString() } } }) },
    state: { hour12: false }, escapeHtml: String,
  });
  for (const text of ["Grok", "Weekly", "3%", "to go)", "Cursor 2% · Grok Build 1%", 'data-icon="grok"', "var(--grok)"]) assert.ok(html.includes(text), `Missing ${text}`);
  assert.match(html, /class="bar"/);
  // The product split is a detail: the collapsed summary shows only the weekly window.
  const summary = html.slice(0, html.indexOf('<div class="quota-row-details"'));
  assert.doesNotMatch(summary, /Cursor 2%/);
  assert.match(ringReadings(summary).join("\n"), /^3% weekly · \d+d \d+h/);
  assert.doesNotMatch(html, /No balance reported|quota-credit-balance|limit /);
});

test("Antigravity cards name every agy bucket and show no reset that is unknown or has passed", () => {
  const hour = 3_600_000;
  const iso = (offset: number) => new Date(Date.now() + offset).toISOString().replace(/\.\d{3}Z$/, "Z");
  const windows = parseAntigravityQuota({ command: { data: { groups: [
    { name: "Gemini Models", buckets: [
      { id: "gemini-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 0.77, reset_time: iso(100 * hour) },
      { id: "gemini-5h", name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: 0.5, reset_time: iso(hour / 2) },
    ] },
    { name: "Claude and GPT models", buckets: [
      { id: "3p-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 1, reset_time: "1970-01-01T00:00:00Z" },
    ] },
  ] } } });
  const render = (quota: unknown) => runInNewContext(`${icons}\n${renderer}\nquotaRows("antigravity", provider, quota);`, {
    provider: { id: "antigravity", shortName: "Antigravity", description: "Weekly and 5-hour limits per model group", accent: "antigravity", configured: true, status: "ok" },
    quota, state: { hour12: false }, escapeHtml: String,
  });
  const html = render({ windows });
  const summary = html.slice(0, html.indexOf('<div class="quota-row-details"'));
  // Collapsed, Gemini's windows take the first two columns and Claude and GPT's weekly window takes Other.
  assert.deepEqual(ringReadings(summary), ["50% 5h · Gemini Models", "23% weekly · Gemini Models", "0% weekly · Claude and GPT models"]);
  // The group survives a narrow label: it is in the title, and on the ring's second line where the countdown goes.
  assert.match(summary, /class="quota-cell-label" title="Gemini Models · resets [^"]* to go\)">5h</);
  assert.equal(summary.match(/<span class="quota-cell-sub-text">Gemini Models<\/span>/g)?.length, 2);
  // Expanded, every group gets its own row with the same columns.
  const groups = [...html.matchAll(/class="quota-subrow-name">([^<]*)</g)].map((match) => match[1]);
  assert.deepEqual(groups, ["Gemini Models", "Claude and GPT models"]);
  // Group rows' ticks have their own focus keys.
  assert.ok(html.includes('data-focus-key="tick:antigravity:group:Gemini_20_Models:Gemini_20_Models_20__b7__20_Five_20_Hour_20_Limit~short~0"'));
  for (const text of ['data-icon="antigravity"', "var(--antigravity)"]) assert.ok(html.includes(text), `Missing ${text}`);
  // A 1970 date renders with its year followed by a comma; the bare digits can appear in the marker's raw position.
  assert.doesNotMatch(html, /Remaining|No balance reported|1970,/);
  // Countdowns appear in the group rows; the collapsed summary names the group instead.
  assert.equal(html.match(/class="quota-cell-inline-reset"/g)?.length, 2);
  // The 5-hour cell comes before the weekly one in each group row.
  const gemini = html.slice(html.indexOf('quota-subrow-name">Gemini Models'));
  assert.ok(gemini.indexOf(">5h<") < gemini.indexOf(">weekly<"));
  // Claude and GPT's 5-hour window stays out of the summary however much of it is used, and Gemini keeps its columns.
  const busy = [...windows, { ...windows[0], name: "Claude and GPT models · Five Hour Limit", group: "Claude and GPT models", usedPercent: 90 }];
  const busyHtml = render({ windows: busy });
  const busySummary = busyHtml.slice(0, busyHtml.indexOf('<div class="quota-row-details"'));
  assert.deepEqual(ringReadings(busySummary), ["50% 5h · Gemini Models", "23% weekly · Gemini Models", "0% weekly · Claude and GPT models"]);
  // Any other shape of groups falls back to the most-used group per column, so no window the fixed places cannot show
  // is hidden from the collapsed row.
  const collapsed = (list: unknown[]) => { const out = render({ windows: list }); return ringReadings(out.slice(0, out.indexOf('<div class="quota-row-details"'))); };
  const regroup = (window: any, group: string) => ({ ...window, group, name: window.name.replace(window.group, group) });
  // No group names Gemini.
  assert.deepEqual(collapsed(busy.map((window) => window.group === "Gemini Models" ? regroup(window, "Other Models") : window)),
    ["90% 5h max · Claude and GPT models", "23% weekly max · Other Models"]);
  // A third group, even one more used than Claude and GPT, does not take Other.
  assert.deepEqual(collapsed([...busy, regroup({ ...busy[1], usedPercent: 95 }, "Image Models")]),
    ["90% 5h max · Claude and GPT models", "95% weekly max · Image Models"]);
  // Two Gemini groups.
  assert.deepEqual(collapsed([...busy, regroup({ ...busy[1], usedPercent: 99 }, "Gemini Pro")]),
    ["90% 5h max · Claude and GPT models", "99% weekly max · Gemini Pro"]);
  // A window without a group, which shows its countdown instead of a group.
  const ungrouped = collapsed([...busy, { ...busy[1], group: undefined, name: "Weekly", usedPercent: 60 }]);
  assert.equal(ungrouped[0], "90% 5h max · Claude and GPT models");
  assert.match(ungrouped[1], /^60% weekly · \d+d \d+h$/);
  // A Gemini window outside the 5-hour and weekly columns.
  assert.deepEqual(collapsed([...busy, { ...busy[1], name: "Gemini Models · Monthly Limit", windowSeconds: 30 * 86_400, usedPercent: 70 }]),
    ["90% 5h max · Claude and GPT models", "23% weekly max · Gemini Models", "70% monthly max · Gemini Models"]);
  // A Gemini daily bucket in place of the 5-hour one: agy's "daily" window has no length the parser knows, so it is short
  // only by name.
  const daily = parseAntigravityQuota({ command: { data: { groups: [
    { name: "Gemini Models", buckets: [
      { id: "gemini-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 0.77, reset_time: iso(100 * hour) },
      { id: "gemini-daily", name: "Daily Limit Remaining", window: "daily", remaining_fraction: 0.4, reset_time: iso(hour) },
    ] },
    { name: "Claude and GPT models", buckets: [
      { id: "3p-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 1, reset_time: "1970-01-01T00:00:00Z" },
    ] },
  ] } } });
  assert.deepEqual(collapsed(daily), ["60% daily max · Gemini Models", "23% weekly max · Gemini Models"]);
  // One group missing.
  assert.deepEqual(collapsed(busy.filter((window) => window.group === "Gemini Models")), ["50% 5h max · Gemini Models", "23% weekly max · Gemini Models"]);
  assert.deepEqual(collapsed(busy.filter((window) => window.group !== "Gemini Models")), ["90% 5h max · Claude and GPT models", "0% weekly max · Claude and GPT models"]);
  // Both groups present but one shown window missing: Gemini's 5-hour, Gemini's weekly, or Claude and GPT's weekly.
  const without = (name: string) => collapsed(busy.filter((window) => window.name !== name));
  assert.deepEqual(without("Gemini Models · Five Hour Limit"), ["90% 5h max · Claude and GPT models", "23% weekly max · Gemini Models"]);
  assert.deepEqual(without("Gemini Models · Weekly Limit"), ["90% 5h max · Claude and GPT models", "0% weekly max · Claude and GPT models"]);
  assert.deepEqual(without("Claude and GPT models · Weekly Limit"), ["90% 5h max · Claude and GPT models", "23% weekly max · Gemini Models"]);
  // A cached reading whose 5-hour reset has since passed keeps its bar but not its countdown.
  const cached = render({ windows: windows.map((window) => window.windowSeconds === 18_000 ? { ...window, resetAt: iso(-hour), windowEnd: iso(-hour) } : window) });
  assert.ok(cached.includes("50%"));
  assert.equal(cached.match(/class="quota-cell-inline-reset"/g)?.length, 1);
  assert.doesNotMatch(cached, /resets 0m/);
});

test("quota cards use 20px decorative icons for every provider, including Go", () => {
  for (const [id, icon] of Object.entries({ claude: "claude", codex: "openai", openrouter: "openrouter", ollama: "ollama", "opencode-go": "opencode", grok: "grok", antigravity: "antigravity" })) {
    const html = runInNewContext(`${icons}\n${renderer}\nquotaRows(id, provider, { windows: [] });`, {
      id, provider: { shortName: id === "opencode-go" ? "Go" : id, accent: "mint", description: "", configured: false, status: "unconfigured" },
      state: { hour12: false }, escapeHtml: String,
    });
    assert.match(html, new RegExp(`data-icon="${icon}"[^>]*width="20" height="20" alt=""`));
    assert.match(html, /source-icon-large" aria-hidden="true"/);
  }
});

test("Claude stale quota keeps measurement time and error; auth errors have no quota bars", () => {
  // A fixed clock two months on, so the measurement never reads as today or yesterday.
  const now = Date.parse("2026-12-14T12:00:00Z");
  const html = renderClaude({ windows: parseClaudeQuota({ seven_day: { utilization: 44 } }), stale: true,
    error: "Claude returned HTTP 429", fetchedAt: "2026-10-15T03:04:00Z", cooldownUntil: now + 300_000 }, "error", now);
  assert.match(html, /Stale · last known quota measured (Wed, 14|Thu, 15) Oct, \d\d:\d\d</);
  assert.match(html, /44%/);
  assert.match(html, /Weekly/);
  assert.match(html, /HTTP 429/);
  assert.match(html, /Retry after/);
  assert.match(html, /aria-label="Retry Claude quota \(error\)\. Paused until/);
  assert.match(html, /quota-row-status is-warning" title="[^"]*">Paused until/);
  const auth = renderClaude({ windows: [], error: "Sign in again" }, "error");
  assert.doesNotMatch(auth, /class="bar"|Stale|0%/);
  // With no windows to show, the error takes the place of the bars.
  assert.match(auth, /<div class="quota-row-message is-danger">Sign in again<\/div>/);
  assert.match(auth, /quota-row-status is-danger" title="[^"]*">Error/);
  assert.match(renderClaude({ windows: [], error: "<script>" }, "error"), /&lt;script&gt;/);
});

test("date formatters follow a time zone change within a minute, even to a zone with the same offset today", () => {
  // Denver and Phoenix are both UTC-7 in January, but only Denver moves to UTC-6 in summer, so a July time tells
  // their formatters apart where today's offset cannot.
  const zone = process.env.TZ;
  let now = Date.parse("2027-01-10T12:00:00Z");
  const context = { state: { hour12: false }, Date: class extends Date { static now() { return now; } } };
  const july = 'formatDateTime(Date.parse("2027-07-10T02:00:00Z"), Date.parse("2027-01-10T12:00:00Z"));';
  try {
    process.env.TZ = "America/Denver";
    runInNewContext(renderer, context);
    assert.equal(runInNewContext(july, context), "Fri, 9 Jul, 20:00");
    process.env.TZ = "America/Phoenix";
    // The zone is read again at most once a minute, as often as the page redraws.
    now += 61_000;
    assert.equal(runInNewContext(july, context), "Fri, 9 Jul, 19:00");
    // A formatter first made while briefly in another zone does not stay cached in it once the zone changes back.
    process.env.TZ = "Asia/Tokyo";
    context.state.hour12 = true;
    assert.equal(runInNewContext(july, context), "Sat, 10 Jul, 11:00 AM");
    process.env.TZ = "America/Phoenix";
    now += 61_000;
    assert.equal(runInNewContext(july, context), "Fri, 9 Jul, 07:00 PM");
    // A change noticed partway through one time does not pair one zone's clock with another's day: here the clock is
    // cached in Phoenix by a time today, and the weekday formatter is first made after the switch to Tokyo.
    const fresh = { state: { hour12: false }, Date: class extends Date { static now() { return now; } } };
    runInNewContext(renderer, fresh);
    runInNewContext('formatDateTime(Date.parse("2027-01-10T18:00:00Z"), Date.parse("2027-01-10T19:00:00Z"));', fresh);
    process.env.TZ = "Asia/Tokyo";
    assert.equal(runInNewContext(july, fresh), "Sat, 10 Jul, 11:00");
  } finally {
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
  }
});

test("server clock estimate drives markers and countdowns despite wall-clock skew and jumps", () => {
  for (const skew of [-3_600_000, 3_600_000]) {
    let wall = Date.parse("2026-10-16T12:00:00Z") + skew;
    let monotonic = 100;
    const context = {
      state: { hour12: false }, performance: { now: () => monotonic },
      Date: class extends Date { static now() { return wall; } },
      window: { windowStart: "2026-10-16T10:00:00Z", resetAt: "2026-10-16T15:00:00Z" },
    };
    const run = (code: string) => runInNewContext(`${renderer}\n${code}`, context);
    run('sampleServerClock("2026-10-16T12:00:00Z");');
    assert.equal(run("quotaNowPosition(window, estimatedServerNow());"), 40);
    assert.match(run("timeUntil(window.resetAt);"), /^resets (Today|Tomorrow), \d\d:\d\d \(3h 00m to go\)$/);
    monotonic += 60_000;
    wall += 86_400_000;
    assert.equal(run("estimatedServerNow();"), Date.parse("2026-10-16T12:01:00Z"));
    assert.match(run("timeUntil(window.resetAt);"), /\(2h 59m to go\)$/);
    run('sampleServerClock("2026-10-16T13:00:00Z");');
    assert.equal(run("quotaNowPosition(window, estimatedServerNow());"), 60);
    for (const sample of ["undefined", '"invalid"', '"1"', '"2026-10-16"', "null"]) {
      run(`sampleServerClock(${sample});`);
      assert.equal(run("estimatedServerNow();"), wall);
    }
  }
});

test("a sleep that stalls the monotonic clock asks the server for its time again until it answers", async () => {
  const clock = app.slice(app.indexOf("function sampleServerClock("), app.indexOf("function timeUntil("));
  let wall = Date.parse("2026-10-16T12:00:00Z");
  let monotonic = 100;
  type Answer = { ok: boolean; serverNow?: unknown } | Error;
  const asks: Array<{ url: string; signal: unknown; answer: (answer: Answer) => void }> = [];
  let renders = 0;
  const shown: unknown[] = [];
  const versions: unknown[] = [];
  const context = {
    state: { dashboard: {} as object | null } as Record<string, unknown>, performance: { now: () => monotonic },
    Date: class extends Date { static now() { return wall; } },
    hotUsagePoller: null as object | null, activeRefreshes: 0, USAGE_REQUEST_TIMEOUT_MS: 20_000,
    AbortSignal: { timeout: (ms: number) => ({ timeout: ms }) },
    usageQuery: () => "range=today",
    renderRefreshFreshness: () => { renders += 1; }, askServerVersion: () => (version: unknown) => { versions.push(version); },
    showUsageResponse: (data: unknown) => { shown.push(data); },
    fetch: (url: string, init: { signal: unknown }) => new Promise((resolve, reject) => asks.push({ url, signal: init.signal, answer: (answer) => {
      if (answer instanceof Error) reject(answer);
      else resolve({ ok: answer.ok, json: async () => ({ version: `for ${url}`, serverNow: answer.serverNow }) });
    } })),
  };
  const run = (code: string) => runInNewContext(`${clock}\n${code}`, context);
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  run('sampleServerClock("2026-10-16T12:00:00Z");');
  // Both clocks moving together is no drift.
  wall += 30_000; monotonic += 30_000;
  run("resyncServerClock();");
  assert.equal(asks.length, 0);
  // Eight hours asleep: the browser's clock moved on and the monotonic one barely did. The estimate is stale, and the
  // server is asked for only its time, which it answers at once, within the usual deadline.
  wall += 8 * 3_600_000; monotonic += 30_000;
  assert.equal(run("serverClockDrifted();"), true);
  assert.equal(run("estimatedServerNow();"), Date.parse("2026-10-16T12:01:00Z"));
  run("resyncServerClock();");
  assert.equal(asks.length, 1);
  assert.equal(asks[0].url, "/api/v1/time");
  assert.deepEqual(asks[0].signal, { timeout: 20_000 });
  // One ask at a time: the next tick, before an answer, does not ask again.
  wall += 30_000; monotonic += 30_000;
  run("resyncServerClock();");
  assert.equal(asks.length, 1);
  // A failed ask (an error, or a bad status) leaves the stalled sample, so the next tick asks again.
  asks[0].answer(new Error("offline"));
  await settle();
  assert.equal(run("serverClockDrifted();"), true);
  run("resyncServerClock();");
  assert.equal(asks.length, 2);
  asks[1].answer({ ok: false });
  await settle();
  // A refresh in progress, or no dashboard yet, leaves it alone; the refresh samples the clock itself.
  context.activeRefreshes = 1;
  run("resyncServerClock();");
  context.activeRefreshes = 0;
  context.hotUsagePoller = {};
  run("resyncServerClock();");
  context.hotUsagePoller = null;
  context.state.dashboard = null;
  run("resyncServerClock();");
  assert.equal(asks.length, 2);
  context.state.dashboard = {};
  // The answer sets the clock and redraws the refresh popups at once, then the usage is loaded again for the same
  // period, so a run made during the sleep shows.
  run("resyncServerClock();");
  asks[2].answer({ ok: true, serverNow: "2026-10-16T20:02:00Z" });
  await settle();
  assert.equal(run("estimatedServerNow();"), Date.parse("2026-10-16T20:02:00Z"));
  assert.equal(run("serverClockDrifted();"), false);
  assert.equal(renders, 1);
  assert.equal(asks.length, 4);
  assert.equal(asks[3].url, "/api/v1/usage?range=today");
  assert.deepEqual(asks[3].signal, { timeout: 20_000 });
  asks[3].answer({ ok: true, serverNow: "2026-10-16T20:02:05Z" });
  await settle();
  assert.deepEqual(shown, [{ version: "for /api/v1/usage?range=today", serverNow: "2026-10-16T20:02:05Z" }]);
  assert.deepEqual(versions, ["for /api/v1/time", "for /api/v1/usage?range=today"], "both replies also check the server's version");
  // The reload is written only if nothing changed meanwhile. Each case starts from a fresh sleep.
  const sleepAndAskAgain = async () => {
    wall += 3_600_000;
    run("resyncServerClock();");
    const time = asks.at(-1)!;
    assert.equal(time.url, "/api/v1/time");
    time.answer({ ok: true, serverNow: new Date(wall).toISOString() });
    await settle();
    const reload = asks.at(-1)!;
    assert.equal(reload.url, "/api/v1/usage?range=today");
    return reload;
  };
  // Another period chosen since.
  let reload = await sleepAndAskAgain();
  context.usageQuery = () => "range=30d";
  reload.answer({ ok: true, serverNow: new Date(wall).toISOString() });
  await settle();
  context.usageQuery = () => "range=today";
  // Another load sampled the clock since (it also wrote its own usage).
  reload = await sleepAndAskAgain();
  run(`sampleServerClock(${JSON.stringify(new Date(wall).toISOString())});`);
  reload.answer({ ok: true, serverNow: new Date(wall).toISOString() });
  await settle();
  // A refresh began, or a refresh still waits on its hosts.
  for (const busy of [() => { context.activeRefreshes = 1; }, () => { context.hotUsagePoller = {}; }]) {
    reload = await sleepAndAskAgain();
    busy();
    reload.answer({ ok: true, serverNow: new Date(wall).toISOString() });
    await settle();
    context.activeRefreshes = 0;
    context.hotUsagePoller = null;
  }
  // A failed reload is left to the next refresh: the clock is right, so nothing asks again.
  reload = await sleepAndAskAgain();
  const before = asks.length;
  reload.answer(new Error("pricing timed out"));
  await settle();
  run("resyncServerClock();");
  assert.equal(asks.length, before);
  assert.equal(shown.length, 1);
  // A sample taken meanwhile (another load) is newer than a late time answer, which is then dropped.
  wall += 3_600_000;
  run("resyncServerClock();");
  const late = asks.at(-1)!;
  assert.equal(late.url, "/api/v1/time");
  run('sampleServerClock("2026-10-17T03:03:00Z");');
  late.answer({ ok: true, serverNow: "2026-10-17T03:02:00Z" });
  await settle();
  assert.equal(run("estimatedServerNow();"), Date.parse("2026-10-17T03:03:00Z"));
  assert.equal(asks.at(-1), late);
});

test("the time endpoint answers with only the server's time, apart from slow usage", () => {
  const server = readFileSync(new URL("../../server.ts", import.meta.url), "utf8");
  assert.match(server, /url\.pathname === "\/api\/v1\/time"\) return json\(response, 200, \{ version: buildInfo\.version, apiVersion: 1, serverNow: new Date\(\)\.toISOString\(\) \}\);/);
  assert.ok(server.indexOf('"/api/v1/time"') < server.indexOf('url.pathname === "/api/v1/usage")'));
});

test("the clock tick and a page coming back into view check for a stalled clock", () => {
  assert.match(app, /function renderClock\(\) \{\s*resyncServerClock\(\);/);
  assert.match(app, /addEventListener\("visibilitychange", \(\) => \{ if \(document\.visibilityState === "visible"\) \{\s*void checkProviderIcons\(\);\s*resyncServerClock\(\);/);
});

function renderBadge(refresh: Record<string, unknown>, quota: Record<string, unknown>, status: string, configured = true, id = "claude"): string {
  return runInNewContext(`${icons}\n${renderer}\nquotaRows(id, provider, quota);`, {
    id, quota, provider: { id, shortName: id === "openrouter" ? "OpenRouter" : "Claude", description: "", accent: "orange", configured, status },
    state: { hour12: false, ...refresh }, money: (value: number) => `$${value.toFixed(2)}`, escapeHtml: (value: unknown) => String(value ?? "").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;"),
  });
}

test("connected and error rows have a refresh button; setup needed shows a note instead", () => {
  const connected = renderBadge({}, { windows: [] }, "ok");
  assert.match(connected, /<button class="quota-refresh" type="button" data-refresh-provider="claude" data-focus-key="refresh:claude" title="Refresh" aria-label="Refresh Claude quota \(connected\)" aria-busy="false" aria-disabled="false"><svg class="refresh-icon"[^]*?<\/svg><\/button>/);
  // A healthy row has no status text.
  assert.doesNotMatch(connected, /quota-row-status|connected</);
  const failed = renderBadge({}, { windows: [], error: "boom" }, "error");
  assert.match(failed, /class="quota-refresh is-error"[^>]*title="Retry" aria-label="Retry Claude quota \(error\)"/);
  const setup = renderBadge({}, { windows: [] }, "unconfigured", false);
  assert.match(setup, /quota-row-status is-muted" title="[^"]*">Setup needed</);
  assert.match(setup, /quota-row-message">Configure credentials on server</);
  assert.doesNotMatch(setup, /data-refresh-provider/);
});

test("refresh button shows refreshing, updated, paused and full-refresh states", () => {
  const refreshing = renderBadge({ quotaRefreshing: new Set(["claude"]) }, { windows: [] }, "ok");
  assert.match(refreshing, /class="quota-refresh is-refreshing"[^>]*title="Refreshing…"[^>]*aria-busy="true" aria-disabled="true"/);
  const refreshed = renderBadge({ quotaRefreshed: new Set(["claude"]) }, { windows: [] }, "ok");
  assert.match(refreshed, /class="quota-refresh is-refreshed"[^>]*title="Updated"[^>]*aria-disabled="false"/);
  assert.match(refreshed, /quota-row-status is-ok" title="[^"]*">Updated</);
  assert.doesNotMatch(renderBadge({ quotaRefreshed: new Set(["claude"]) }, { windows: [], error: "HTTP 401" }, "error"), /is-refreshed|>Updated</);
  const paused = renderBadge({}, { windows: [], cooldownUntil: Date.now() + 600_000 }, "ok");
  assert.match(paused, /class="quota-refresh is-paused"[^>]*title="Paused until [^"]+"[^>]*aria-disabled="true"/);
  assert.match(paused, /quota-row-status is-warning" title="[^"]*">Paused until /);
  assert.doesNotMatch(renderBadge({}, { windows: [], cooldownUntil: Date.now() - 1_000 }, "ok"), /is-paused|Paused/);
  const grid = renderBadge({ quotaGridRefreshing: true }, { windows: [] }, "ok");
  assert.match(grid, /title="Refreshing all quotas…"[^>]*aria-disabled="true"/);
});

test("several OpenRouter keys share one row that refreshes the whole provider and shows its cooldown", () => {
  const html = renderBadge({}, { cooldownUntil: Date.now() + 600_000, openrouterKeys: [
    { id: "key-1", label: "Default", configured: true, status: "ok", windows: [] },
    { id: "key-2", label: "Second", configured: true, status: "error", windows: [], error: "HTTP 401" },
  ] }, "partial", true, "openrouter");
  assert.equal([...html.matchAll(/<article class="quota-row has-key-strip"/g)].length, 1);
  assert.equal([...html.matchAll(/data-refresh-provider="openrouter"/g)].length, 1);
  assert.equal([...html.matchAll(/class="quota-refresh is-paused/g)].length, 1);
  // A key in error keeps its place in the strip: a word there, the message in its title and in the details.
  assert.match(html, /class="quota-cell is-key-message is-danger" title="Second · HTTP 401"><span class="quota-cell-heading">Second<\/span>[^]*quota-cell-label">Error</);
  assert.match(html, /quota-error">HTTP 401</);
  assert.match(html, /aria-label="Retry OpenRouter quota \(error\)\. Paused until/);
  // Each key's details show when the provider's pause ends.
  assert.equal(html.match(/<div class="quota-foot">Retry after /g)?.length, 2);
});

test("each Codex account has its own row, status and open state, and the default one keeps the provider's row key", () => {
  const account = (id: string, label: string, extra: Record<string, unknown> = {}) => ({ id, label, configured: true, status: "ok", error: null, planType: `${id} plan`,
    windows: parseCodexQuota({ rate_limit: { primary_window: { used_percent: 12, limit_window_seconds: 18_000 } } }), ...extra });
  const quota = { codexAccounts: [account("default", "Personal"), account("account-1", "Work <1>"),
    account("account-2", "Broken", { status: "error", error: "Codex quota returned HTTP 503", windows: [] })] };
  const html = renderBadge({ quotaExpanded: "codex:account-1" }, quota, "partial", true, "codex");
  assert.deepEqual([...html.matchAll(/data-row-key="([^"]+)"/g)].map(([, key]) => key), ["codex", "codex:account-1", "codex:account-2"]);
  assert.deepEqual([...html.matchAll(/class="quota-row-title">([^<]*(?:&lt;[^<]*)?)</g)].map(([, title]) => title.replace(/^.* · /, "")), ["Personal", "Work &lt;1&gt;", "Broken"]);
  assert.equal(html.match(/aria-expanded="true"/g)?.length, 1);
  assert.match(html, /data-toggle-row="codex:account-1"[^>]*aria-expanded="true"/);
  assert.match(html, /account-1 plan subscription/);
  // One account's failure marks its own row only, and every row refreshes the provider.
  assert.equal(html.match(/quota-row-status is-danger/g)?.length, 1);
  assert.match(html, /quota-row-message is-danger">Codex quota returned HTTP 503</);
  assert.equal(html.match(/data-refresh-provider="codex"/g)?.length, 3);
});

test("the Codex account OpenCode uses has a mark with a tooltip, and an unlisted one has a note under the rows", () => {
  const account = (id: string, extra: Record<string, unknown> = {}) => ({ id, label: id, configured: true, status: "ok", error: null, windows: [], ...extra });
  const render = (quota: Record<string, unknown>) => renderBadge({}, quota, "ok", true, "codex");
  const marked = render({ codexAccounts: [account("default"), account("account-1", { inUseByOpenCode: true })] });
  assert.equal(marked.match(/class="quota-in-use"/g)?.length, 1);
  assert.ok(marked.indexOf('class="quota-in-use"') > marked.indexOf('data-row-key="codex:account-1"'));
  assert.match(marked, /<button class="quota-in-use"[^>]*aria-label="In use by OpenCode"[^>]*aria-describedby="quota-in-use-tip-codex_account-1-more"/);
  assert.match(marked, /id="quota-in-use-tip-codex_account-1" role="tooltip" hidden>/);
  assert.doesNotMatch(marked, /quota-provider-note/);
  const unlisted = render({ codexAccounts: [account("default"), account("account-1")], openCodeAccountUnlisted: true });
  assert.doesNotMatch(unlisted, /quota-in-use/);
  assert.match(unlisted, /<\/article><p class="quota-provider-note">.*OpenCode is using a Codex account not listed here\.<\/span><\/p>$/);
  assert.doesNotMatch(render({ codexAccounts: [account("default"), account("account-1")] }), /quota-in-use|quota-provider-note/);
});

const refresher = app.slice(app.indexOf("const refreshedQuotaTimers ="), app.indexOf('$("#quota-grid").addEventListener('));

function setupRefresh(result: Record<string, unknown>, options: { disableDuringFetch?: boolean; status?: number } = {}) {
  const renders: Array<{ refreshing: boolean; refreshed: boolean }> = [];
  const toasts: string[] = [];
  const versions: string[] = [];
  const timers: Array<() => void> = [];
  const delays: number[] = [];
  const state = {
    quotaRefreshing: new Set<string>(), quotaRefreshed: new Set<string>(), quotaGridRefreshing: false,
    dashboard: { providers: { claude: { id: "claude", shortName: "Claude", enabled: true, status: "ok" } }, quotas: { claude: { windows: [], fetchedAt: "old" } } } as any,
  };
  const context = {
    state, Error, Promise,
    renderQuotas: () => renders.push({ refreshing: state.quotaRefreshing.has("claude"), refreshed: state.quotaRefreshed.has("claude") }),
    renderStatus() {}, sampleServerClock() {}, askServerVersion: () => (version: string) => versions.push(version), estimatedServerNow: () => Date.now(), showToast: (message: string) => toasts.push(message),
    window: { setTimeout: (callback: () => void, delay: number) => { delays.push(delay); return timers.push(callback); }, clearTimeout() {} },
    fetch: async () => {
      if (options.disableDuringFetch) state.dashboard = { ...state.dashboard, providers: { claude: { ...state.dashboard.providers.claude, enabled: false } } };
      if (options.status === 0) throw new TypeError("Failed to fetch");
      return { ok: (options.status ?? 200) < 400, status: options.status ?? 200, json: async () => ({ version: "1.3.0", serverNow: "now", provider: { id: "claude", shortName: "Claude", enabled: true, status: "ok" }, quota: result }) };
    },
  };
  const { refresh, scheduleCooldownRender } = runInNewContext(`${refresher}\n({ refresh: refreshProviderQuota, scheduleCooldownRender });`, context) as { refresh: (id: string) => Promise<void>; scheduleCooldownRender: (data: unknown) => void };
  return { refresh, scheduleCooldownRender, state, renders, toasts, versions, timers, delays };
}

test("card refresh shows the checkmark only for a fresh successful result", async () => {
  const ok = setupRefresh({ status: "ok", windows: [], fetchedAt: "new" });
  await ok.refresh("claude");
  assert.deepEqual(ok.versions, ["1.3.0"], "one card's refresh also checks the server's version");
  assert.deepEqual(ok.renders[0], { refreshing: true, refreshed: false });
  assert.equal(ok.state.dashboard.quotas.claude.fetchedAt, "new");
  assert.equal(ok.state.quotaRefreshed.has("claude"), true);
  ok.timers[0]();
  assert.equal(ok.state.quotaRefreshed.has("claude"), false);
  for (const result of [{ status: "error", error: "HTTP 401", windows: [] }, { status: "ok", cached: true, windows: [] }, { status: "error", stale: true, windows: [] }, { status: "ok", windows: [], cooldownUntil: Date.now() + 60_000 }]) {
    const failed = setupRefresh(result);
    await failed.refresh("claude");
    assert.equal(failed.state.dashboard.quotas.claude, result);
    assert.equal(failed.state.quotaRefreshed.has("claude"), false, JSON.stringify(result));
    assert.equal(failed.state.quotaRefreshing.has("claude"), false);
  }
  const http = setupRefresh({}, { status: 500 });
  await http.refresh("claude");
  assert.deepEqual(http.toasts, ["Claude quota refresh failed"]);
  assert.equal(http.state.quotaRefreshed.has("claude"), false);
  const network = setupRefresh({}, { status: 0 });
  await network.refresh("claude");
  assert.deepEqual(network.toasts, ["Claude quota refresh failed"]);
  assert.equal(network.state.quotaRefreshing.has("claude"), false);
});

test("a late card refresh does not bring back a provider disabled meanwhile", async () => {
  const late = setupRefresh({ status: "ok", windows: [], fetchedAt: "new" }, { disableDuringFetch: true });
  await late.refresh("claude");
  assert.equal(late.state.dashboard.providers.claude.enabled, false);
  assert.equal(late.state.dashboard.quotas.claude.fetchedAt, "old");
  assert.equal(late.state.quotaRefreshed.has("claude"), false);
  assert.equal(late.state.quotaRefreshing.has("claude"), false);
});

test("paused badges re-render when the earliest cooldown ends", () => {
  const { scheduleCooldownRender, renders, timers, delays } = setupRefresh({});
  scheduleCooldownRender({ quotas: { claude: { cooldownUntil: Date.now() + 90_000 }, codex: { cooldownUntil: Date.now() + 30_000 }, grok: { cooldownUntil: Date.now() - 1 }, ollama: {} } });
  assert.equal(timers.length, 1);
  assert.ok(delays[0] > 29_000 && delays[0] <= 30_250, String(delays[0]));
  timers[0]();
  assert.equal(renders.length, 1);
  scheduleCooldownRender({ quotas: { claude: { cooldownUntil: Date.now() - 1 } } });
  assert.equal(timers.length, 1);
});

function renderRow(id: string, quota: Record<string, unknown>, extraState: Record<string, unknown> = {}, now?: number): string {
  return runInNewContext(`${icons}\n${renderer}\nquotaRows(id, provider, quota);`, {
    id, quota, provider: { id, shortName: id, description: "", accent: "mint", configured: true, status: "ok" },
    state: { hour12: false, ...extraState }, escapeHtml: String, money: (value: number) => `$${value.toFixed(2)}`,
    ...(now === undefined ? {} : { Date: class extends Date { static now() { return now!; } } }),
  });
}

const summaryOf = (html: string) => html.slice(0, html.indexOf('<div class="quota-row-details"'));
/** Each summary ring's reading as "<share>% <label>", with " · <second line>" when it has one. The pace pill before the
 * second line is left out; `ringPaces` reads it. */
const ringReadings = (summary: string) => [...summary.matchAll(/quota-ring-value" aria-hidden="true">([^<]*)<\/span>.*?<span class="quota-cell-label"(?: title="[^"]*")?>(.*?)<\/span>(?:<span class="quota-cell-sub[^"]*">(?:<button class="quota-pace[^"]*".*?<\/button>)?(?:<span class="quota-cell-sub-text">([^<]*)<\/span>)?<\/span>)?/g)]
  .map((match) => `${match[1]}% ${match[2]}${match[3] ? ` · ${match[3]}` : ""}`);
/** Each summary ring's pace ("ahead", "on" or "under"), or "none" when it shows no pace pill. */
const ringPaces = (summary: string) => summary.split('<button class="quota-ring"').slice(1)
  .map((cell) => cell.match(/<button class="quota-pace is-(\w+)"/)?.[1] ?? "none");
/** A time as a pace tooltip prints it, in the local time zone the tests run in (state.hour12 is false). */
const windowTime = (time: string | number, now = Date.parse("2026-12-03T12:00:00Z")) => dashboardTime(time, false, undefined, now);

test("collapsed rows draw rings with a tick and tooltip, and the expanded row adds a bar for each window", () => {
  const now = Date.parse("2026-12-03T12:00:00Z");
  const html = renderRow("codex", { windows: [
    { name: "5-hour", usedPercent: 42, windowSeconds: 18_000, resetAt: "2026-12-03T15:00:00Z" },
    { name: "weekly", usedPercent: 91, windowSeconds: 604_800, resetAt: "2026-12-05T12:00:00Z" },
  ] }, {}, now);
  const summary = summaryOf(html);
  const details = html.slice(summary.length);
  assert.doesNotMatch(summary, /class="bar/);
  // The second line is the countdown alone, after the pace pill.
  assert.deepEqual(ringReadings(summary), ["42% 5h · 3h 00m", "91% weekly · 2d 00h"]);
  assert.doesNotMatch(summary, /quota-cell-inline-reset|resets 3h/);
  // 42% used with 40% elapsed is on pace; 91% used with 71.4% elapsed is ahead.
  assert.deepEqual(ringPaces(summary), ["on", "ahead"]);
  // 2 of 5 hours and 5 of 7 days have passed.
  assert.match(summary, /quota-now-tooltip quota-ring-tip" id="quota-ring-tip-codex_3a_5-hour_7e_short_7e_0" role="tooltip" hidden><strong>5-hour<\/strong><span>42% used<\/span><b class="quota-tip-bar" aria-hidden="true"><i class="quota-tip-bar-fill" style="width:42%"><\/i><i class="quota-tip-bar-tick" style="left:40%"><\/i><\/b><span class="quota-tip-more" id="quota-ring-tip-codex_3a_5-hour_7e_short_7e_0-more"><span>40% of window elapsed<\/span><span>Window ends: [^<]+<\/span>/);
  // Each ring has a focus key, so focus and an open tooltip survive the minute redraw. Its name is the tooltip's reading
  // and its description the tooltip's other lines, linked by id because the tooltip moves to <body> while shown, so a
  // screen reader hears each once.
  assert.match(summary, /<button class="quota-ring" type="button" data-focus-key="ring:codex:weekly~weekly~0" aria-label="weekly: 91% used" aria-describedby="quota-ring-tip-codex_3a_weekly_7e_weekly_7e_0-more">/);
  assert.match(summary, /id="quota-ring-tip-codex_3a_weekly_7e_weekly_7e_0-more"><span>71\.4% of window elapsed<\/span>/);
  assert.equal(summary.match(/<line class="quota-ring-tick"/g)?.length, 2);
  // Each ring's tooltip also shows its window's bar: the share used and the elapsed tick, display-only and hidden from
  // screen readers, which hear the same reading from the tooltip's text. No button sits inside the ring's button.
  assert.match(summary, /<b class="quota-tip-bar" aria-hidden="true"><i class="quota-tip-bar-fill" style="width:91%"><\/i><i class="quota-tip-bar-tick" style="left:71\.4[^"]*%"><\/i><\/b>/);
  assert.equal(summary.match(/class="quota-tip-bar"/g)?.length, 2);
  for (const ring of summary.split('<button class="quota-ring"').slice(1)) assert.doesNotMatch(ring.slice(0, ring.indexOf("</button>")), /<button/);
  // Expanded, the rings stay and each window also gets a bar with the same tick. Neither changes colour however full.
  assert.equal(details.match(/<div class="bar/g)?.length, 2);
  assert.match(details, /<div class="bar"><span style="width:42%"><\/span><button class="quota-now-marker" style="left:40%/);
  // Each tick names its window, keeps focus across the redraw, and is described by its tooltip's lines.
  assert.match(details, /<button class="quota-now-marker" style="left:40%" type="button" data-focus-key="tick:codex:detail:5-hour~short~0" aria-label="Time elapsed in 5-hour" aria-describedby="quota-tick-tip-codex_3a_detail_3a_5-hour_7e_short_7e_0-more"><span class="quota-now-tooltip" id="quota-tick-tip-codex_3a_detail_3a_5-hour_7e_short_7e_0" role="tooltip" hidden><strong>Time elapsed<\/strong><span class="quota-tip-more" id="quota-tick-tip-codex_3a_detail_3a_5-hour_7e_short_7e_0-more"><span>40% of window elapsed/);
  assert.match(details, /data-focus-key="tick:codex:detail:weekly~weekly~0" aria-label="Time elapsed in weekly"/);
  assert.match(details, /<div class="bar"><span style="width:91%">/);
  // A window without its length or start has a ring but no tick.
  const untimed = summaryOf(renderRow("codex", { windows: [{ name: "5-hour", usedPercent: 0, resetAt: "2026-12-03T15:00:00Z" }] }, {}, now));
  assert.match(untimed, /quota-ring-track/);
  assert.doesNotMatch(untimed, /quota-ring-tick|quota-ring-arc|of window elapsed|quota-tip-bar-tick/);
  assert.match(untimed, /<b class="quota-tip-bar" aria-hidden="true"><i class="quota-tip-bar-fill" style="width:0%"><\/i><\/b>/);
});

test("each ring shows its pace as a pill with a tooltip, within five points of the elapsed share counting as on pace", () => {
  const now = Date.parse("2026-12-03T12:00:00Z");
  // Two of five hours (40%) have passed in each window.
  const ring = (usedPercent: number) => ({ name: "5-hour", usedPercent, windowSeconds: 18_000, resetAt: "2026-12-03T15:00:00Z" });
  const paceOf = (usedPercent: number) => ringPaces(summaryOf(renderRow("codex", { windows: [ring(usedPercent)] }, {}, now)))[0];
  assert.deepEqual([46, 45.5, 45, 40, 35, 34.5, 34].map(paceOf), ["ahead", "ahead", "on", "on", "on", "under", "under"]);
  const summary = summaryOf(renderRow("codex", { windows: [ring(63)] }, {}, now));
  // The pill is a button of its own beside the ring, named for its window and pace, with a focus key that keeps focus
  // and an open tooltip across the minute redraw. It is described by the tooltip's lines after the title, which say
  // what the pace means and what it is read from, so a screen reader hears the title once.
  assert.match(summary, /<span class="quota-cell-sub has-pace"><button class="quota-pace is-ahead" type="button" data-focus-key="pace:codex:5-hour~short~0" aria-label="5-hour: Ahead of pace" aria-describedby="quota-pace-tip-codex_3a_5-hour_7e_short_7e_0-more"><svg [^>]*aria-hidden="true">/);
  // The tooltip's title repeats the pill's icon, in the pill's colour, which the tooltip carries as it moves to <body>.
  assert.match(summary, /<span class="quota-now-tooltip quota-pace-tip is-ahead" id="quota-pace-tip-codex_3a_5-hour_7e_short_7e_0" role="tooltip" hidden><strong><i class="quota-pace-tip-icon"><svg [^>]*aria-hidden="true"><path d="M16 7h6v6"\/><path d="m22 7-8\.5 8\.5-5-5L2 17"\/><\/svg><\/i>Ahead of pace<\/strong><span class="quota-tip-more" id="quota-pace-tip-codex_3a_5-hour_7e_short_7e_0-more"><span>Spending faster than the window elapses<\/span><span>63% used · 40% of window elapsed<\/span><span>Reaches the limit ~1h 50m before the reset \(~[^<)]+\)<\/span><span>Window ends: [^<]+<\/span><\/span><\/span><\/button><span class="quota-cell-sub-text">3h 00m<\/span><\/span>/);
  assert.match(summaryOf(renderRow("codex", { windows: [ring(20)] }, {}, now)), /quota-pace-tip is-under"[^>]*><strong><i class="quota-pace-tip-icon"><svg [^>]*><path d="M16 17h6v-6"\/>.*?<\/i>Under pace<\/strong><span class="quota-tip-more" id="[^"]*"><span>Headroom left for the rest of the window<\/span><span>20% used · 40% of window elapsed<\/span>/);
  // The pace uses the readings the tooltip prints: 45.04% used rounds to 45%, exactly 5 points over 40%, so on pace.
  assert.deepEqual([45.04, 45.06].map(paceOf), ["on", "ahead"]);
  // A gap of exactly five points stays on pace even where float subtraction gives 5.000000000000004: 401 of 1,000
  // seconds is 40.1% elapsed, and 45.1% used is five points over it.
  const tenths = { name: "5-hour", usedPercent: 45.1, windowSeconds: 1_000, resetAt: new Date(now + 599_000).toISOString() };
  assert.deepEqual(ringPaces(summaryOf(renderRow("codex", { windows: [tenths] }, {}, now))), ["on"]);
  // An elapsed share that is a whole tenth shows as that tenth, though floating point gives 59 of 1,000 seconds as
  // 5.8999…%: 10.9% used is then exactly five points over, so on pace, in the pill, the ring and the tick alike.
  const whole = summaryOf(renderRow("codex", { windows: [{ name: "5-hour", usedPercent: 10.9, windowSeconds: 1_000, resetAt: new Date(now + 941_000).toISOString() }] }, {}, now));
  assert.deepEqual(ringPaces(whole), ["on"]);
  assert.match(whole, /<span>10\.9% used · 5\.9% of window elapsed<\/span>/);
  assert.match(whole, /quota-ring-tip[^>]*>.*?<span>5\.9% of window elapsed<\/span>/);
  // A pill that goes with its window's reset hands focus to the ring after the redraw; other controls have no fallback.
  const fallback = (key: string) => runInNewContext(`${renderer}\nquotaFocusFallbackKey(key);`, { key });
  assert.equal(fallback("pace:codex:5-hour~short~0"), "ring:codex:5-hour~short~0");
  assert.equal(fallback("ring:codex:5-hour~short~0"), null);
  // The share used is set against the share elapsed when it was read. Read at 11:45, 35% of the window had passed, so
  // 41% used is ahead of pace though only a point over the 40% elapsed by noon. The tooltip gives the reading's time.
  const old = summaryOf(renderRow("codex", { fetchedAt: "2026-12-03T11:45:00Z", windows: [ring(41)] }, {}, now));
  assert.deepEqual(ringPaces(old), ["ahead"]);
  // The readings say they are the snapshot's, since the ring's own tooltip gives the share elapsed now.
  assert.match(old, /<span>41% used · 35% of window elapsed at the snapshot<\/span><span>Reaches the limit ~44m before the reset \(~[^<]+\)<\/span><span>Window ends: [^<]+<\/span><span>Snapshot: [^<]+<\/span><\/span><\/span><\/button>/);
  assert.match(old, /quota-ring-tip[^>]*>.*?<span>40% of window elapsed<\/span>/);
  // A window whose length or start is unknown, or whose reset has passed, has no pace.
  assert.deepEqual(ringPaces(summaryOf(renderRow("codex", { windows: [{ name: "5-hour", usedPercent: 63, resetAt: "2026-12-03T15:00:00Z" }] }, {}, now))), ["none"]);
  assert.deepEqual(ringPaces(summaryOf(renderRow("codex", { windows: [{ ...ring(63), resetAt: "2026-12-03T11:00:00Z" }] }, {}, now))), ["none"]);
});

test("a pace pill's tooltip gives where the window is heading and when it ends", () => {
  const now = Date.parse("2026-12-03T12:00:00Z");
  // Two of five hours (40%) have passed.
  const ring = (usedPercent: number) => ({ name: "5-hour", usedPercent, windowSeconds: 18_000, resetAt: "2026-12-03T15:00:00Z" });
  const tip = (usedPercent: number) => {
    const summary = summaryOf(renderRow("codex", { windows: [ring(usedPercent)] }, {}, now));
    return summary.match(/<span class="quota-tip-more" id="quota-pace-tip-[^"]*-more">(.*?)<\/span><\/span><\/button>/)![1];
  };
  // Ahead: on a straight line from the window's start, 63% at 40% reaches 100% at 63.5% of the window, 13:10:29 UTC,
  // which is 1h 50m before the reset. The time is local, with its weekday, as is the window's end.
  assert.ok(tip(63).includes(`<span>Reaches the limit ~1h 50m before the reset (~${windowTime("2026-12-03T13:10:29Z")})</span><span>Window ends: ${windowTime("2026-12-03T15:00:00Z")} (3h 00m to go)</span>`));
  assert.match(tip(63), /<span>Reaches the limit ~1h 50m before the reset \(~[^<)]+\)<\/span><span>Window ends: [^<]+<\/span>$/);
  // A limit already reached has no time to project.
  assert.match(tip(100), /<span>Limit reached at the snapshot<\/span><span>Window ends: /);
  assert.doesNotMatch(tip(100), /Reaches the limit/);
  // Under: 20% at 40% ends the window at 50%, leaving 50 points; 22% at 40% ends at 55%, leaving 45.
  assert.match(tip(20), /<span>20% used · 40% of window elapsed<\/span><span>~50 points unused at the reset<\/span><span>Window ends: /);
  assert.match(tip(22), /<span>~45 points unused at the reset<\/span>/);
  // An old snapshot's projected time that has passed by now is told in the past: read at 12:00 with 90% used of a window
  // ending 15:00 (40% elapsed) and drawn at 14:30, the limit was reached at 12:13:20 UTC at that pace.
  const stale = summaryOf(renderRow("codex", { fetchedAt: "2026-12-03T12:00:00Z", windows: [ring(90)] }, {}, Date.parse("2026-12-03T14:30:00Z")));
  assert.ok(stale.includes(`<span>Reached the limit ~2h 47m before the reset (~${windowTime("2026-12-03T12:13:20Z", Date.parse("2026-12-03T14:30:00Z"))}), at the snapshot's pace</span>`));
  // On pace has no projection, only the window's end.
  assert.match(tip(42), /<span>42% used · 40% of window elapsed<\/span><span>Window ends: [^<]+<\/span>$/);
  // The end time is the window's own reset, and the ring's tooltip words it the same way.
  const summary = summaryOf(renderRow("codex", { windows: [ring(42)] }, {}, now));
  const ends = [...summary.matchAll(/<span>Window ends: ([^<]+)<\/span>/g)].map((match) => match[1]);
  assert.equal(ends.length, 2);
  assert.equal(new Set(ends).size, 1);
});

test("each bar shows its pace as a pill with ids of its own, before a cell's value or leading a detail line's pacing", () => {
  const now = Date.parse("2026-12-03T12:00:00Z");
  const html = renderRow("codex", { windows: [{ name: "5-hour", usedPercent: 63, windowSeconds: 18_000, resetAt: "2026-12-03T15:00:00Z" }] }, {}, now);
  const details = html.slice(summaryOf(html).length);
  // A detail line's pacing row is led by the pill, which keeps the readings beside it.
  assert.match(details, /<div class="quota-pacing has-pace"><button class="quota-pace is-ahead" type="button" data-focus-key="bar-pace:codex:detail:5-hour~short~0" aria-label="5-hour: Ahead of pace" aria-describedby="quota-bar-pace-tip-codex_3a_detail_3a_5-hour_7e_short_7e_0-more">[^]*?<\/button><span>63% used<\/span><span>40% of window elapsed<\/span><\/div>/);
  assert.match(details, /id="quota-bar-pace-tip-codex_3a_detail_3a_5-hour_7e_short_7e_0-more"><span>Spending faster than the window elapses<\/span><span>63% used · 40% of window elapsed<\/span><span>Reaches the limit ~1h 50m before the reset/);
  // A bar's pill and tick go together at the reset, so either hands focus to its row's details toggle.
  const fallback = (key: string, row?: string) => runInNewContext(`${renderer}\nquotaFocusFallbackKey(key, row);`, { key, row });
  assert.equal(fallback("in-use:codex:account-1", "codex:account-1"), "toggle:codex:account-1");
  assert.equal(fallback("bar-pace:codex:detail:5-hour~short~0", "codex"), "toggle:codex");
  // Drawn after the reset, the bar's pill and tick are gone and the toggle the fallback names is there.
  const reset = renderRow("codex", { windows: [{ name: "5-hour", usedPercent: 63, windowSeconds: 18_000, resetAt: "2026-12-03T15:00:00Z" }] }, {}, Date.parse("2026-12-03T15:00:30Z"));
  assert.doesNotMatch(reset, /data-focus-key="(?:bar-pace|tick):codex:detail:5-hour~short~0"/);
  assert.match(reset, /data-focus-key="toggle:codex"/);
  assert.equal(fallback("tick:openrouter:a:month", "openrouter"), "toggle:openrouter");
  // A ring that became text, as a month's spend does when the month ends, does the same.
  assert.equal(fallback("ring:codex:api-spend", "codex"), "toggle:codex");
  assert.equal(fallback("bar-pace:codex:detail:5-hour~short~0"), null);
  // A grouped row's bar cells carry the pill just before the value, the two kept together for a narrow screen's
  // reversed reading.
  const grouped = renderRow("antigravity", { windows: [{ name: "A · Five Hour", group: "A", usedPercent: 10, windowSeconds: 18_000, resetAt: "2026-12-03T15:00:00Z" }] }, {}, now);
  const subrow = grouped.slice(grouped.indexOf('<div class="quota-subrow"'));
  assert.match(subrow, /<div class="quota-cell-reading has-pace"><span class="quota-cell-paced"><button class="quota-pace is-under" type="button" data-focus-key="bar-pace:antigravity:group:A:A_20__b7__20_Five_20_Hour~short~0"[^]*?<\/button><span class="quota-cell-value">10%<\/span><\/span><span class="quota-cell-label"/);
  assert.match(subrow, /<span>~75 points unused at the reset<\/span>/);
  // A bar with no timing, or whose reset has passed, has no pill and no wrapper.
  const untimed = renderRow("codex", { windows: [{ name: "5-hour", usedPercent: 63, resetAt: "2026-12-03T15:00:00Z" }] }, {}, now);
  assert.doesNotMatch(untimed, /quota-pace|has-pace|quota-cell-paced/);
});

test("OpenRouter's bars show pace pills apart from their rings, and the month's projection is its run-out date", () => {
  // A weekly limit, half used halfway through the week: on pace, in the ring and the bar, each with its own ids.
  const thursday = Date.parse("2026-12-03T12:00:00Z");
  const limited = renderRow("openrouter", { openrouterKeys: [{ id: "default", label: "Default", configured: true, status: "ok", fetchedAt: new Date(thursday).toISOString(),
    ...parseOpenRouterUsage({ data: { usage: 30, usage_monthly: 12, limit: 20, limit_remaining: 10, limit_reset: "weekly" } }) }] }, {}, thursday);
  assert.match(summaryOf(limited), /data-focus-key="pace:openrouter:default:limit"/);
  const limitDetails = limited.slice(summaryOf(limited).length);
  assert.match(limitDetails, /<div class="quota-cell-reading has-pace"><span class="quota-cell-paced"><button class="quota-pace is-on" type="button" data-focus-key="bar-pace:openrouter:default:limit" aria-label="Key limit · weekly \(UTC\): On pace" aria-describedby="quota-bar-pace-tip-openrouter_3a_default_3a_limit-more">/);
  const ids = [...limited.matchAll(/ id="([^"]+)"/g)].map((match) => match[1]);
  assert.equal(new Set(ids).size, ids.length);
  // Halfway through December with $54 spent and $46 left, the balance runs out before the month ends: the ring's and the
  // bar's pills both give that run-out, so they agree with the cell's "out ~" date.
  const now = Date.parse("2026-12-16T12:00:00Z");
  const quota = { openrouterKeys: [{ id: "a", label: "a", configured: true, status: "ok", fetchedAt: new Date(now).toISOString(),
    ...parseOpenRouterUsage({ data: { usage: 54, usage_monthly: 54 } }), accountBalanceUsd: 46 }] };
  const html = renderRow("openrouter", quota, {}, now);
  const lines = [...html.matchAll(/<span>(Balance runs out ~[^<]+)<\/span><span>Window ends: /g)].map((match) => match[1]);
  assert.equal(lines.length, 2);
  assert.equal(new Set(lines).size, 1);
  // $54 at 15.5 days is $3.48 a day, so the $46 left lasts 13.2 more days, to about 16:53 UTC on Dec 29: 2d 7h before the reset.
  assert.match(lines[0], /^Balance runs out ~2d 07h before the reset \(~[A-Z][a-z]{2}, \d+ Dec, \d\d:\d\d\)$/);
  assert.doesNotMatch(html, /Reaches the limit/);
  // Drawn after that run-out from the same snapshot, both lines say it in the past.
  const after = renderRow("openrouter", quota, {}, Date.parse("2026-12-30T12:00:00Z"));
  assert.equal(after.match(/<span>At the snapshot's rate the balance ran out before the reset<\/span><span>54% used · [\d.]+% of window elapsed at the snapshot<\/span><span>Balance ran out ~2d 07h before the reset \(~[^<]+\), at the snapshot's pace<\/span>/g)?.length, 2);
  assert.doesNotMatch(after, /balance runs out before the reset|Balance runs out ~/);
  // An empty balance has already run out, which the pill says instead of projecting a run-out at the snapshot.
  const empty = renderRow("openrouter", { openrouterKeys: [{ ...quota.openrouterKeys[0], accountBalanceUsd: 0 }] }, {}, now);
  assert.equal(empty.match(/<span>The balance is used up<\/span><span>100% used · [\d.]+% of window elapsed at the snapshot<\/span><span>Balance used up at the snapshot<\/span><span>Window ends: /g)?.length, 2);
  assert.doesNotMatch(empty, /Balance runs out ~|Balance ran out|runs out before the reset<\/span>|points unused/);
  // A used-up balance is a reading, not a projection, so it is said in the month's first days too.
  const third = Date.parse("2026-12-03T12:00:00Z");
  const emptyEarly = renderRow("openrouter", { openrouterKeys: [{ ...quota.openrouterKeys[0], fetchedAt: new Date(third).toISOString(), ...parseOpenRouterUsage({ data: { usage: 1, usage_monthly: 1 } }), accountBalanceUsd: 0 }] }, {}, third);
  assert.deepEqual(ringPaces(summaryOf(emptyEarly)), ["ahead"]);
  assert.equal(emptyEarly.match(/<span>Balance used up at the snapshot<\/span>/g)?.length, 2);
  // A month with no spend and no balance has nothing to pace, so it has no pill.
  const nothing = renderRow("openrouter", { openrouterKeys: [{ ...quota.openrouterKeys[0], ...parseOpenRouterUsage({ data: { usage: 0, usage_monthly: 0 } }), accountBalanceUsd: 0 }] }, {}, now);
  assert.doesNotMatch(nothing, /quota-pace|points unused/);
  // A run-out in the month's last half-minute reads as a minute before the reset, not "~0m": $500.01 spent with $499.99
  // left halfway through December runs out under a minute before it.
  const close = renderRow("openrouter", { openrouterKeys: [{ ...quota.openrouterKeys[0], ...parseOpenRouterUsage({ data: { usage: 500.01, usage_monthly: 500.01 } }), accountBalanceUsd: 499.99 }] }, {}, now);
  assert.equal(close.match(/<span>Balance runs out ~1m before the reset \(~[^<]+\)<\/span>/g)?.length, 2);
  // Early in the month the cell does not project a run-out, so a month ahead of pace gives no projection either.
  const early = Date.parse("2026-12-02T12:00:00Z");
  const young = renderRow("openrouter", { openrouterKeys: [{ ...quota.openrouterKeys[0], fetchedAt: new Date(early).toISOString(), ...parseOpenRouterUsage({ data: { usage: 50, usage_monthly: 50 } }), accountBalanceUsd: 10 }] }, {}, early);
  assert.deepEqual(ringPaces(summaryOf(young)), ["ahead"]);
  assert.doesNotMatch(young, /Balance runs out|Reaches the limit|out ~/);
  assert.match(young, /<span>Spending faster than the window elapses<\/span><span>83\.3% used · [\d.]+% of window elapsed at the snapshot<\/span><span>Window ends: /);
  // An under-paced young month gives no projection either: $1 spent with $99 left by Dec 3 noon (8.1% of the month) is
  // under pace, but the spend rate is as noisy to project points unused from as a run-out.
  const quiet = renderRow("openrouter", { openrouterKeys: [{ ...quota.openrouterKeys[0], fetchedAt: new Date(third).toISOString(), ...parseOpenRouterUsage({ data: { usage: 1, usage_monthly: 1 } }), accountBalanceUsd: 99 }] }, {}, third);
  assert.deepEqual(ringPaces(summaryOf(quiet)), ["under"]);
  assert.equal(quiet.match(/quota-pace is-under/g)?.length, 2);
  assert.doesNotMatch(quiet, /points unused/);
  // Once the month is old enough, an under-paced one says how much will be left: $10 spent with $90 left by Dec 16 noon
  // ends the month at about 20% of the $100, leaving 80 points.
  const later = renderRow("openrouter", { openrouterKeys: [{ ...quota.openrouterKeys[0], ...parseOpenRouterUsage({ data: { usage: 10, usage_monthly: 10 } }), accountBalanceUsd: 90 }] }, {}, now);
  assert.equal(later.match(/<span>~80 points unused at the reset<\/span>/g)?.length, 2);
});

test("a ring's tooltip and label follow its countdown and never read as full while anything is left", () => {
  const now = Date.parse("2026-12-03T12:00:00Z");
  // A cached reading whose window reset an hour ago: no countdown, no tick, and no past reset time in the tooltip.
  const cached = summaryOf(renderRow("codex", { windows: [{ name: "5-hour", usedPercent: 42, windowSeconds: 18_000, resetAt: "2026-12-03T11:00:00Z" }] }, {}, now));
  assert.deepEqual(ringReadings(cached), ["42% 5h"]);
  assert.doesNotMatch(cached, /Window ends:|quota-ring-tick/);
  // 99.96% shows 99 in the ring and must not say 100% in the label or tooltip.
  const nearly = summaryOf(renderRow("codex", { windows: [{ name: "5-hour", usedPercent: 99.96, windowSeconds: 18_000, resetAt: "2026-12-03T15:00:00Z" }] }, {}, now));
  assert.match(nearly, /quota-ring-value" aria-hidden="true">99</);
  assert.match(nearly, /aria-label="5-hour: 99\.9% used/);
  assert.match(nearly, /<span>99\.9% used<\/span>/);
  assert.doesNotMatch(nearly, /100% used/);
  // Expanded, the details and the bars agree with the ring.
  const nearlyRow = renderRow("codex", { windows: [{ name: "5-hour", usedPercent: 99.96, windowSeconds: 18_000, resetAt: "2026-12-03T15:00:00Z" }] }, {}, now);
  assert.match(nearlyRow, /class="quota-pacing has-pace"><button class="quota-pace is-\w+"[^]*?<\/button><span>99\.9% used<\/span>/);
  assert.doesNotMatch(nearlyRow, /100%/);
  const nearlyGrouped = renderRow("antigravity", { windows: [{ name: "A · Five Hour", group: "A", usedPercent: 99.96, windowSeconds: 18_000 }] }, {}, now);
  assert.match(nearlyGrouped, /quota-cell-value">99\.9%<\/span>/);
  assert.doesNotMatch(nearlyGrouped, /100%/);
  const full = summaryOf(renderRow("codex", { windows: [{ name: "5-hour", usedPercent: 100, windowSeconds: 18_000, resetAt: "2026-12-03T15:00:00Z" }] }, {}, now));
  assert.match(full, /aria-label="5-hour: 100% used/);
  // A grouped ring names its group once, and grouped rings have their own focus keys.
  const grouped = summaryOf(renderRow("antigravity", { windows: [
    { name: "Gemini Models · Five Hour Limit", group: "Gemini Models", usedPercent: 50, windowSeconds: 18_000 },
    { name: "Gemini Models · Weekly Limit", group: "Gemini Models", usedPercent: 20, windowSeconds: 604_800 },
  ] }, {}, now));
  assert.match(grouped, /aria-label="Gemini Models · Five Hour Limit: 50% used"/);
  assert.doesNotMatch(grouped, /Gemini Models · Gemini Models/);
  assert.deepEqual([...grouped.matchAll(/data-focus-key="(ring:[^"]*)"/g)].map((match) => match[1]), ["ring:antigravity:short", "ring:antigravity:weekly"]);
  // A group missing from the window's name is still named.
  const unnamed = summaryOf(renderRow("antigravity", { windows: [{ name: "Five Hour Limit", group: "Gemini Models", usedPercent: 50, windowSeconds: 18_000 }] }, {}, now));
  assert.match(unnamed, /aria-label="Gemini Models · Five Hour Limit: 50% used"/);
});

test("rings and ticks keep distinct focus keys and tooltip ids when windows share a name", () => {
  const now = Date.parse("2026-12-03T12:00:00Z");
  // Two buckets in one group with the same display name, and names that differ only in punctuation.
  const html = renderRow("antigravity", { windows: [
    { name: "Model A", group: "G", usedPercent: 20, windowSeconds: 18_000, resetAt: "2026-12-03T15:00:00Z" },
    { name: "Model A", group: "G", usedPercent: 40, windowSeconds: 604_800, resetAt: "2026-12-06T12:00:00Z" },
    { name: "Model_A", group: "G", usedPercent: 60, windowSeconds: 2_592_000, resetAt: "2026-12-20T12:00:00Z" },
  ] }, {}, now);
  const keys = [...html.matchAll(/data-focus-key="((?:ring|tick):[^"]*)"/g)].map((match) => match[1]);
  const tips = [...html.matchAll(/class="quota-now-tooltip(?: quota-ring-tip)?" id="([^"]*)"/g)].map((match) => match[1]);
  assert.ok(keys.filter((key) => key.startsWith("tick:")).length >= 3);
  assert.equal(new Set(keys).size, keys.length, keys.join(", "));
  assert.equal(new Set(tips).size, tips.length, tips.join(", "));
  // Every description points at lines inside its own tooltip.
  for (const [, tip, more] of html.matchAll(/class="quota-now-tooltip(?: quota-ring-tip)?" id="([^"]*)"[^>]*>.*?id="([^"]*)"/g)) assert.equal(more, `${tip}-more`);
  // A group named like a meter id's fixed part does not collide with the detail lines.
  const detailNamed = renderRow("antigravity", { windows: [
    { name: "detail · Five Hour", group: "detail", usedPercent: 20, windowSeconds: 18_000, resetAt: "2026-12-03T15:00:00Z" },
    { name: "detail · Daily", group: "detail", usedPercent: 40, windowSeconds: 86_400, resetAt: "2026-12-04T00:00:00Z" },
    { name: "detail · Hourly", group: "detail", usedPercent: 60, windowSeconds: 3_600, resetAt: "2026-12-03T12:30:00Z" },
  ] }, {}, now);
  const detailKeys = [...detailNamed.matchAll(/data-focus-key="(tick:[^"]*)"/g)].map((match) => match[1]);
  assert.ok(detailKeys.some((key) => key.includes(":detail:")), detailKeys.join(", "));
  assert.equal(new Set(detailKeys).size, detailKeys.length, detailKeys.join(", "));
  // Keys follow each group and window, so a refresh that reorders them keeps focus on the same tick.
  const groupA = [{ name: "A · Five Hour", group: "A", usedPercent: 20, windowSeconds: 18_000, resetAt: "2026-12-03T15:00:00Z" },
    { name: "A · Weekly", group: "A", usedPercent: 30, windowSeconds: 604_800, resetAt: "2026-12-06T12:00:00Z" }];
  const groupB = [{ name: "B · Five Hour", group: "B", usedPercent: 60, windowSeconds: 18_000, resetAt: "2026-12-03T15:00:00Z" }];
  const keysOf = (windows: unknown[]) => [...renderRow("antigravity", { windows }, {}, now).matchAll(/data-focus-key="(tick:[^"]*)" aria-label="([^"]*)"/g)]
    .map((match) => `${match[2]} = ${match[1]}`).sort();
  assert.deepEqual(keysOf([...groupB, ...groupA]), keysOf([...groupA, ...groupB]));
  assert.deepEqual(keysOf([...groupA].reverse()), keysOf(groupA));
  // A lone surrogate in a label renders instead of throwing.
  const surrogate = renderRow("claude", { windows: [{ name: "Model \ud800", usedPercent: 10, windowSeconds: 604_800, resetAt: "2026-12-06T12:00:00Z" }] }, {}, now);
  assert.match(surrogate, /data-focus-key="ring:claude:Model_20__d800_~weekly~0"/);
  // Same-named windows of different lengths, such as two Antigravity buckets, keep their keys when they swap places.
  const sameName = [{ name: "G · Model A", group: "G", usedPercent: 20, windowSeconds: 18_000, resetAt: "2026-12-03T15:00:00Z" },
    { name: "G · Model A", group: "G", usedPercent: 60, windowSeconds: 604_800, resetAt: "2026-12-06T12:00:00Z" }];
  const tickKeys = (windows: unknown[]) => [...renderRow("antigravity", { windows }, {}, now).matchAll(/data-focus-key="(tick:[^"]*)"[^>]*><span class="quota-now-tooltip"[^>]*><strong>Time elapsed<\/strong><span class="quota-tip-more"[^>]*><span>([\d.]+)% of window elapsed/g)]
    .map((match) => `${match[2]} = ${match[1]}`).sort();
  assert.deepEqual(tickKeys([...sameName].reverse()), tickKeys(sameName));
  assert.equal(tickKeys(sameName).length, 2);
  // A billing month that runs 30 days and then 31 keeps its ring's key.
  const monthKey = (days: number) => renderRow("ollama", { windows: [{ name: "monthly", usedPercent: 36, windowSeconds: days * 86_400,
    resetAt: "2026-12-20T00:00:00Z" }] }, {}, now).match(/data-focus-key="(ring:[^"]*)"/)?.[1];
  assert.equal(monthKey(31), monthKey(30));
  assert.equal(monthKey(30), "ring:ollama:monthly~other~0");
  // Escaping never maps two ids to one.
  const ids = runInNewContext(`${renderer}\n[quotaTipId("tick", "Model A"), quotaTipId("tick", "Model_A"), quotaTipId("tick", "Model:A")];`, {});
  assert.equal(new Set(ids).size, 3);
});

test("rows place windows in the short, weekly and other columns and keep extra windows for the details", () => {
  const html = renderRow("claude", { windows: parseClaudeQuota({ five_hour: { utilization: 14 }, seven_day: { utilization: 16 },
    seven_day_sonnet: { utilization: 3 }, limits: [{ kind: "weekly_scoped", scope: { model: { display_name: "Fable" } }, percent: 0 }] }) });
  // The second weekly window goes to Other; a third has no free column and is listed only when expanded.
  assert.deepEqual(ringReadings(summaryOf(html)).map((reading) => reading.split(" · ")[0]), ["14% 5h", "16% weekly", "3% Sonnet wk"]);
  assert.match(html, /quota-window-name">Fable \(Weekly\)</);
  // The most-used window wins Other: a fully used Fable limit takes it from Sonnet at 3%.
  const full = renderRow("claude", { windows: parseClaudeQuota({ five_hour: { utilization: 14 }, seven_day: { utilization: 16 },
    seven_day_sonnet: { utilization: 3 }, limits: [{ kind: "weekly_scoped", scope: { model: { display_name: "Fable" } }, percent: 100 }] }) });
  assert.ok(ringReadings(summaryOf(full)).includes("100% Fable wk"));
  assert.doesNotMatch(summaryOf(full), /Sonnet wk/);
  assert.match(full, /quota-window-name">Sonnet \(Weekly\)</);
  // The account-wide weekly limit, reported first, keeps Weekly however full the model limits are.
  const busy = summaryOf(renderRow("claude", { windows: parseClaudeQuota({ five_hour: { utilization: 14 }, seven_day: { utilization: 40 },
    seven_day_sonnet: { utilization: 50 }, limits: [{ kind: "weekly_scoped", scope: { model: { display_name: "Fable" } }, percent: 100 }] }) }));
  assert.deepEqual(ringReadings(busy).slice(1), ["40% weekly", "100% Fable wk"]);
  // Equal use goes to the window reported first, including one displaced from another column.
  const tie = summaryOf(renderRow("codex", { windows: [
    { name: "A", usedPercent: 50, windowSeconds: 18_000 }, { name: "B", usedPercent: 25, windowSeconds: 18_000 }, { name: "C", usedPercent: 25, windowSeconds: 2_592_000 },
  ] }));
  assert.match(tie, />B</);
  assert.doesNotMatch(tie, />C</);
  assert.equal(renderRow("grok", { windows: [{ name: "Weekly", usedPercent: 5, windowSeconds: 604_800 }] }).match(/quota-cell is-empty/g)?.length, 2);
  // A weekly length worked out from period timestamps can be a little short of seven days.
  const nearlyWeekly = summaryOf(renderRow("grok", { windows: [{ name: "Weekly", usedPercent: 5, windowSeconds: 604_799.983 }] }));
  assert.match(nearlyWeekly, /<div class="quota-cell is-empty" aria-hidden="true"><\/div><div class="quota-cell has-ring">.*?>weekly</);
});

test("rows show their details only when expanded", () => {
  const quota = { windows: [{ name: "weekly", usedPercent: 10, windowSeconds: 604_800 }] };
  assert.match(renderRow("codex", quota), /class="quota-row-details" id="quota-details-codex" hidden>/);
  assert.match(renderRow("codex", quota), /aria-expanded="false" aria-controls="quota-details-codex" aria-label="Show codex details"/);
  const open = renderRow("codex", quota, { quotaExpanded: "codex" });
  assert.match(open, /<article class="quota-row is-expanded"/);
  assert.match(open, /class="quota-row-details" id="quota-details-codex">/);
  assert.match(open, /aria-expanded="true"[^>]*aria-label="Hide codex details"/);
  // Another row being open does not open this one.
  assert.match(renderRow("codex", quota, { quotaExpanded: "claude" }), /quota-details-codex" hidden>/);
});

test("a usage limit reset that expires within 72 hours is highlighted; later and expired ones are not", () => {
  const hour = 3_600_000;
  const at = (offset: number) => new Date(Date.now() + offset).toISOString();
  const soon = renderRow("codex", { resetCredits: [{ id: "a", title: "Full reset", expiresAt: at(30 * hour + 60_000) }, { id: "b", title: "Later reset", expiresAt: at(400 * hour) }] });
  assert.match(soon, /<article class="quota-row has-expiring-reset"/);
  assert.match(soon, /<button class="quota-reset-chip is-expiring" type="button"[^>]*>⏳ <span class="quota-chip-long">Reset expires in <\/span>1d 06h<span class="quota-now-tooltip quota-reset-tooltip" id="quota-resets-tip-codex" role="tooltip" hidden>/);
  // Hovering the chip lists every reset, soonest first, with the expiring one marked.
  const tip = soon.match(/<span class="quota-now-tooltip quota-reset-tooltip"[\s\S]*?<\/button>/)![0];
  assert.match(tip, /quota-reset-tip-item is-expiring"><strong>Full reset<\/strong><span class="quota-reset-tip-expiry">Expires [^<]+ \(1d 06h to go\)<\/span><\/span><span class="quota-reset-tip-item"><strong>Later reset<\/strong>/);
  assert.doesNotMatch(soon, /1 of 2|2 resets/);
  // The details list both, with the soon one highlighted and counted down.
  assert.match(soon, /class="quota-reset is-expiring"><span class="quota-reset-title">Full reset<\/span><span class="quota-reset-expiry">Expires [^<]+ \(1d 06h to go\)</);
  assert.match(soon, /class="quota-reset"><span class="quota-reset-title">Later reset/);
  const later = renderRow("codex", { resetCredits: [{ id: "b", title: "Later reset", expiresAt: at(73 * hour) }, { id: "c", title: "No date", expiresAt: null }] });
  assert.doesNotMatch(later, /is-expiring|has-expiring-reset/);
  assert.match(later, /<button class="quota-reset-chip" type="button" data-focus-key="resets:codex" aria-describedby="quota-resets-tip-codex" aria-label="2 resets\. Show details">2 resets<span class="quota-now-tooltip quota-reset-tooltip" id="quota-resets-tip-codex" role="tooltip" hidden>/);
  assert.match(later, /<strong>Later reset<\/strong>[\s\S]*<strong>No date<\/strong><span class="quota-reset-tip-expiry">Expiration not reported/);
  const expired = renderRow("codex", { resetCredits: [{ id: "d", title: "Gone", expiresAt: at(-hour) }] });
  assert.doesNotMatch(expired, /quota-reset-chip|Gone|Usage limit resets/);
});

test("OpenRouter without a spending limit shows this month's spend against what was available, with a month tick", () => {
  const now = Date.parse("2026-12-03T12:00:00Z");
  const key = (monthly: number, balance: number) => ({ openrouterKeys: [{ id: "default", label: "Default", configured: true, status: "ok",
    ...parseOpenRouterUsage({ data: { usage: 9.84, usage_monthly: monthly } }), accountBalanceUsd: balance }] });
  const summary = summaryOf(renderRow("openrouter", key(0.6, 8.1), {}, now));
  assert.match(summary, /quota-row-note">\$8\.10 balance</);
  // $0.60 of $8.70 is 6.9%; Dec 3 12:00 is 8.06% of December.
  assert.deepEqual(ringReadings(summary), ["6% $0.60 this month · $8.10 left"]);
  assert.match(summary, /data-focus-key="ring:openrouter:default:month"/);
  // The ring's name gives the share it shows and names the month once.
  assert.match(summary, /aria-label="Monthly spend: 6\.9% used · \$0\.60 spent this UTC month · \$8\.10 left"/);
  assert.equal(summary.match(/aria-label="[^"]*"/g)?.filter((label) => label.includes("UTC month")).every((label) => label.split("UTC month").length === 2), true);
  assert.match(summary, /class="quota-ring-arc"[^>]*stroke-dasharray="6\.9/);
  assert.match(summary, /<span>8\% of window elapsed<\/span>|<span>8% of window elapsed<\/span>/);
  // Its tooltip shows the month's bar too.
  assert.match(summary, /<i class="quota-tip-bar-fill" style="width:6\.89[^"]*%"><\/i><i class="quota-tip-bar-tick" style="left:8\.06[^"]*%"><\/i>/);
  // Expanded, the same reading is a bar with the month's tick.
  const details = renderRow("openrouter", key(0.6, 8.1), {}, now).slice(summary.length);
  assert.match(details, /<div class="quota-detail-meters"><div class="quota-cell"><div class="quota-cell-reading has-pace"><span class="quota-cell-paced"><button class="quota-pace is-on"[^]*?<\/button><span class="quota-cell-value">\$0\.60<\/span><\/span><span class="quota-cell-label" title="\$0\.60 spent this UTC month · \$8\.10 left">this month · \$8\.10 left<\/span><\/div><div class="bar"><span style="width:6\.89/);
  assert.match(details, /class="quota-now-marker" style="left:8\.06[^"]*%" type="button" data-focus-key="tick:openrouter:default:month"/);
  // Spending past the tick after the first three days projects a run-out date in warning text; the ring and bar keep
  // their colour.
  const hotRow = renderRow("openrouter", key(14.6, 3.4), {}, Date.parse("2026-12-17T00:00:00Z"));
  const hot = summaryOf(hotRow);
  assert.match(hot, /<div class="quota-cell has-ring is-warning"><button class="quota-ring"/);
  assert.match(ringReadings(hot)[0], /^81% \$14\.60 this month · out ~2[01] Dec$/);
  const hotDetails = hotRow.slice(hot.length);
  assert.match(hotDetails, /<div class="quota-cell is-warning"><div class="quota-cell-reading has-pace"><span class="quota-cell-paced"><button class="quota-pace is-ahead"[^]*?<\/button><span class="quota-cell-value">\$14\.60<\/span><\/span><span class="quota-cell-label" title="[^"]*runs out around 2[01] Dec"><span class="quota-cell-inline-reset">out ~2[01] Dec · <\/span>\$3\.40 left</); // Dec 20 17:30 UTC, shown in local time
  // Below 900px the date moves under the bar, so a narrow label cannot cut it.
  assert.match(hotDetails, /<span class="quota-cell-sub">out ~2[01] Dec<\/span>/);
  assert.match(hotDetails, /<div class="bar"><span style="width:[\d.]+%"><\/span>/);
  // Too early in the month to project.
  assert.doesNotMatch(renderRow("openrouter", key(5, 1), {}, Date.parse("2026-12-02T00:00:00Z")), /is-warning|out ~/);
  // Without an account balance there is no budget to fill, so only the amount is shown.
  const noBalance = renderRow("openrouter", { openrouterKeys: [{ id: "default", label: "Default", configured: true, status: "ok", ...parseOpenRouterUsage({ data: { usage: 1, usage_monthly: 0.5 } }) }] }, {}, now);
  assert.match(summaryOf(noBalance), /quota-cell-value">\$0\.50<\/span><span class="quota-cell-label">this month</);
  assert.doesNotMatch(noBalance, /class="bar|quota-ring/);
});

test("an OpenRouter spending limit with a reset is a quota window in its period's column", () => {
  const now = Date.parse("2026-12-03T12:00:00Z"); // A Thursday.
  const html = summaryOf(renderRow("openrouter", { openrouterKeys: [{ id: "default", label: "Default", configured: true, status: "ok",
    ...parseOpenRouterUsage({ data: { usage: 30, usage_monthly: 12, limit: 25, limit_remaining: 15, limit_reset: "weekly" } }), accountBalanceUsd: 8.1 }] }, {}, now));
  const cells = html.split(/<div class="quota-cell(?=["\s])/).slice(1);
  assert.match(cells[0], /is-empty/);
  // Weeks start on Monday (UTC), so Thursday noon is 3.5 of 7 days in.
  assert.deepEqual(ringReadings(cells[1]), ["40% $15.00 left of $25.00 · 3d 12h"]);
  assert.match(cells[1], /<span>50% of window elapsed<\/span>/);
  assert.match(cells[1], /<b class="quota-tip-bar" aria-hidden="true"><i class="quota-tip-bar-fill" style="width:40%"><\/i><i class="quota-tip-bar-tick" style="left:50%"><\/i><\/b>/);
  // The reset is the tooltip's own line, so the reading does not repeat it.
  assert.match(cells[1], /aria-label="Key limit · weekly \(UTC\): 40% used · \$10\.00 of \$25\.00 used · \$15\.00 left"/);
  const tooltip = cells[1].slice(cells[1].indexOf("quota-now-tooltip"), cells[1].indexOf("</button>"));
  assert.equal(tooltip.match(/<span>Window ends: /g)?.length, 1);
  assert.doesNotMatch(tooltip, /resets in/);
  assert.doesNotMatch(html, /this month/);
});

test("OpenRouter keys sharing an account balance project the run-out date from their combined spend", () => {
  const now = Date.parse("2026-12-16T00:00:00Z"); // Halfway through December.
  const key = (id: string, monthly: number) => ({ id, label: id, configured: true, status: "ok", ...parseOpenRouterUsage({ data: { usage: monthly, usage_monthly: monthly } }), accountBalanceUsd: 40 });
  const html = renderRow("openrouter", { openrouterKeys: [key("a", 30), key("b", 30)] }, {}, now);
  // Alone, each key is $30 of $70 (42.9%, behind the 48% tick); together the account is $60 of $100 and runs out early.
  assert.equal(html.match(/<div class="quota-cell is-warning">/g)?.length, 2);
  assert.match(html, /quota-cell-value">\$30\.00<\/span><\/span><span class="quota-cell-label" title="\$30\.00 spent this UTC month \(\$60\.00 across the keys sharing the balance\)/);
  assert.match(html, /<div class="bar"><span style="width:60%">/);
});

test("OpenRouter period readings from before the current period ask for a refresh instead of showing old spend", () => {
  const key = (data: Record<string, unknown>, fetchedAt: string) => ({ openrouterKeys: [{ id: "default", label: "Default", configured: true, status: "ok", fetchedAt, ...parseOpenRouterUsage({ data }), accountBalanceUsd: 5 }] });
  const now = Date.parse("2026-12-01T00:30:00Z");
  const month = summaryOf(renderRow("openrouter", key({ usage: 9, usage_monthly: 9 }, "2026-11-30T23:50:00Z"), {}, now));
  assert.match(month, /title="This reading is from the previous month \(UTC\); refresh to update"><div class="quota-cell-reading"><span class="quota-cell-value">Refresh<\/span><\/div>/);
  // The expanded row says so too.
  assert.match(renderRow("openrouter", key({ usage: 9, usage_monthly: 9 }, "2026-11-30T23:50:00Z"), {}, now), /the last reading is from the previous month · refresh to update/);
  assert.doesNotMatch(month, /class="bar|quota-ring/);
  const day = summaryOf(renderRow("openrouter", key({ usage: 9, usage_daily: 4, limit: 5, limit_remaining: 1, limit_reset: "daily" }, "2026-11-30T23:50:00Z"), {}, now));
  assert.match(day, /This reading is from the previous day \(UTC\); refresh to update/);
  // The expanded limit line says its remaining amount is from the previous period.
  const dayDetails = renderRow("openrouter", key({ usage: 9, usage_daily: 4, limit: 5, limit_remaining: 1, limit_reset: "daily" }, "2026-11-30T23:50:00Z"), {}, now);
  assert.match(dayDetails, /\$1\.00 remaining in the previous period · refresh to update/);
  // Also when the limit reports no remaining amount.
  const monthDetails = renderRow("openrouter", key({ usage: 9, usage_monthly: 4, limit: 5, limit_reset: "monthly" }, "2026-11-30T23:50:00Z"), {}, now);
  assert.match(monthDetails, /remaining not reported · the last reading is from the previous period, refresh to update/);
  // A reading from this period is used as is.
  assert.match(summaryOf(renderRow("openrouter", key({ usage: 9, usage_monthly: 9 }, "2026-12-01T00:10:00Z"), {}, now)), /quota-cell-label"[^>]*>\$9\.00 this month</);
});

test("an OpenRouter limit without a remaining amount uses its period's spend and never falls back to the balance", () => {
  const now = Date.parse("2026-12-03T12:00:00Z");
  const render = (data: Record<string, unknown>) => summaryOf(renderRow("openrouter", { openrouterKeys: [{ id: "default", label: "Default", configured: true, status: "ok", ...parseOpenRouterUsage({ data }), accountBalanceUsd: 100 }] }, {}, now));
  const monthly = render({ usage: 50, usage_monthly: 5, limit: 20, limit_reset: "monthly" });
  assert.match(ringReadings(monthly)[0], /^25% \$15\.00 left of \$20\.00/);
  assert.doesNotMatch(monthly, /this month/);
  const unknown = render({ usage: 50, usage_monthly: 5, limit: 20, limit_reset: "fortnightly" });
  assert.match(unknown, /quota-cell-value">\$20\.00<\/span><span class="quota-cell-label">key limit</);
  assert.doesNotMatch(unknown, /class="bar|quota-ring|this month/);
  // Anything left keeps the reading under 100%.
  const nearly = render({ usage: 50, limit: 20, limit_remaining: 0.004 });
  assert.deepEqual(ringReadings(nearly), ["99% <$0.01 left of $20.00"]);
  assert.match(nearly, /<span>99\.9% used · >\$19\.99 of \$20\.00 used · <\$0\.01 left<\/span>/);
});

test("grouped windows with no free column are listed in the expanded row", () => {
  const windows = [
    { name: "A · Five Hour", group: "A", usedPercent: 10, windowSeconds: 18_000 },
    { name: "A · Daily", group: "A", usedPercent: 20, windowSeconds: 86_400 },
    { name: "A · Hourly", group: "A", usedPercent: 30, windowSeconds: 3_600 },
  ];
  const html = renderRow("antigravity", { windows });
  const details = html.slice(html.indexOf('<div class="quota-row-details"'));
  // Five Hour, reported first, keeps Short; of the windows pushed out, Hourly (30%) takes Other and Daily (20%) has none.
  assert.match(details, /quota-window-name">A · Daily</);
  assert.doesNotMatch(details, /quota-window-name">A · (Hourly|Five Hour)</);
});

test("the shared OpenRouter total counts a repeated key once and leaves out readings from an earlier month", () => {
  const now = Date.parse("2026-12-16T00:00:00Z");
  const key = (id: string, monthly: number, extra: Record<string, unknown> = {}) => ({ id, label: id, configured: true, status: "ok", fetchedAt: "2026-12-15T23:00:00Z",
    ...parseOpenRouterUsage({ data: { usage: monthly, usage_monthly: monthly } }), accountBalanceUsd: 40, ...extra });
  // The same key under two entries: $30 of $70, not $60 of $100.
  const repeated = renderRow("openrouter", { openrouterKeys: [key("default", 30), key("key-1", 30, { duplicateOf: "default" })] }, {}, now);
  assert.doesNotMatch(repeated, /across the keys|is-warning/);
  assert.equal(repeated.match(/<div class="bar"><span style="width:42\.857/g)?.length, 2);
  // When the first entry for a key has no balance, the repeat that has it still counts, once.
  const firstWithout = renderRow("openrouter", { openrouterKeys: [{ ...key("default", 30), accountBalanceUsd: undefined },
    key("key-1", 30, { duplicateOf: "default" }), key("key-2", 30, { duplicateOf: "default" }), key("key-3", 5)] }, {}, now);
  assert.match(firstWithout, /title="\$5\.00 spent this UTC month \(\$35\.00 across the keys sharing the balance\)/);
  // An entry with a balance but no monthly amount does not take its key's place in the total.
  const noMonthly = renderRow("openrouter", { openrouterKeys: [{ ...key("default", 30), windows: [] },
    key("key-1", 30, { duplicateOf: "default" }), key("key-3", 5)] }, {}, now);
  assert.match(noMonthly, /title="\$5\.00 spent this UTC month \(\$35\.00 across the keys sharing the balance\)/);
  // A key last read in November adds nothing to December's total.
  const stale = renderRow("openrouter", { openrouterKeys: [key("a", 100, { fetchedAt: "2026-11-30T23:00:00Z" }), key("b", 10)] }, {}, now);
  assert.match(stale, /title="\$10\.00 spent this UTC month · \$40\.00 left"/);
  assert.match(stale, /<div class="bar"><span style="width:20%">/);
});

test("an inferred OpenRouter limit counts BYOK spend when the limit includes it, and a $0 limit has no bar", () => {
  const now = Date.parse("2026-12-03T12:00:00Z");
  const render = (data: Record<string, unknown>) => summaryOf(renderRow("openrouter", { openrouterKeys: [{ id: "default", label: "Default", configured: true, status: "ok", ...parseOpenRouterUsage({ data }) }] }, {}, now));
  const base = { usage: 50, usage_monthly: 4, byok_usage: 20, byok_usage_monthly: 12, limit: 20, limit_reset: "monthly" };
  assert.match(ringReadings(render({ ...base, include_byok_in_limit: true }))[0], /^80% \$4\.00 left of \$20\.00/);
  assert.match(ringReadings(render({ ...base, include_byok_in_limit: false }))[0], /^20% \$16\.00 left of \$20\.00/);
  // Unknown BYOK spend in the period leaves the use unknown, so only the limit is shown.
  const unknownByok = render({ usage: 50, usage_monthly: 4, byok_usage: 20, limit: 20, limit_reset: "monthly", include_byok_in_limit: true });
  assert.match(unknownByok, /quota-cell-value">\$20\.00<\/span><span class="quota-cell-label">key limit</);
  assert.doesNotMatch(unknownByok, /left of/);
  const zero = render({ usage: 5, usage_monthly: 5, limit: 0, limit_reset: "monthly" });
  assert.match(zero, /quota-cell-value">\$0\.00<\/span><span class="quota-cell-label">key limit</);
  assert.doesNotMatch(zero, /class="bar|quota-ring|this month/);
});

test("a nearly used OpenRouter limit's tooltip does not round up to the whole limit", () => {
  const html = summaryOf(renderRow("openrouter", { openrouterKeys: [{ id: "default", label: "Default", configured: true, status: "ok", ...parseOpenRouterUsage({ data: { usage: 50, limit: 20, limit_remaining: 0.004 } }) }] }));
  assert.match(html, /title=">\$19\.99 of \$20\.00 used/);
  assert.doesNotMatch(html, /\$20\.00 of \$20\.00/);
  // A limit under a cent has no "less a cent" to show.
  const tiny = summaryOf(renderRow("openrouter", { openrouterKeys: [{ id: "default", label: "Default", configured: true, status: "ok", ...parseOpenRouterUsage({ data: { usage: 1, limit: 0.004, limit_remaining: 0.002 } }) }] }));
  assert.match(tiny, /title="<\$0\.01 of <\$0\.01 used/);
  assert.match(tiny, /<\$0\.01 left of <\$0\.01/);
  assert.doesNotMatch(tiny, /\$0\.00/);
  assert.doesNotMatch(tiny, /-\$/);
});

test("the OpenRouter run-out date is measured from the reading, so later re-renders do not move it", () => {
  const quota = { openrouterKeys: [{ id: "default", label: "Default", configured: true, status: "ok", fetchedAt: "2026-12-10T00:00:00Z",
    ...parseOpenRouterUsage({ data: { usage: 20, usage_monthly: 18 } }), accountBalanceUsd: 2 }] };
  // $18 in 9 days is $2/day, so the $2 left runs out on Dec 11 whenever the row is drawn.
  const dates = ["2026-12-10T06:00:00Z", "2026-12-15T00:00:00Z", "2026-12-25T00:00:00Z"].map((at) => summaryOf(renderRow("openrouter", quota, {}, Date.parse(at))).match(/out ~(\d+ [A-Za-z]+)/)?.[1]);
  assert.equal(new Set(dates).size, 1, String(dates));
  assert.match(dates[0] ?? "", /1[01] Dec/);
});

test("OpenRouter rows sharing a balance use the same total, even when a repeated key's reading differs", () => {
  const now = Date.parse("2026-12-16T00:00:00Z");
  const key = (id: string, monthly: number, extra: Record<string, unknown> = {}) => ({ id, label: id, configured: true, status: "ok", fetchedAt: "2026-12-15T23:00:00Z",
    ...parseOpenRouterUsage({ data: { usage: monthly, usage_monthly: monthly } }), accountBalanceUsd: 40, ...extra });
  const html = renderRow("openrouter", { openrouterKeys: [key("default", 20), key("key-1", 35, { duplicateOf: "default" }), key("key-2", 5)] }, {}, now);
  // $20 (first reading of the repeated key) + $5 = $25 on every row, in the summary and the details alike.
  const totals = html.match(/\(\$[\d.]+ across the keys sharing the balance\)/g) ?? [];
  assert.ok(totals.length >= 6);
  assert.deepEqual(new Set(totals), new Set(["($25.00 across the keys sharing the balance)"]));
  assert.doesNotMatch(html, /\$40\.00 across|\$60\.00 across/);
});

test("several OpenRouter keys are named on their cells, rings and detail sections", () => {
  const now = Date.parse("2026-12-16T12:00:00Z");
  const entry = (id: string, label: string, data: Record<string, unknown> = { usage: 1 }) => ({ id, label, configured: true, status: "ok", fetchedAt: "2026-12-16T06:00:00Z", ...parseOpenRouterUsage({ data }), accountBalanceUsd: 8 });
  const html = renderRow("openrouter", { openrouterKeys: [entry("key-1", "Production analytics", { usage: 9, usage_daily: 1, limit: 5, limit_remaining: 4, limit_reset: "daily" }), entry("key-2", "Production backend", { usage: 3, usage_monthly: 3 })] }, {}, now);
  assert.match(html, /class="quota-row-name" title="openrouter · Production analytics, Production backend · credit usage in USD"/);
  assert.match(html, /<span class="quota-row-title">openrouter<\/span><span class="quota-row-note" title="\$8\.00 balance">\$8\.00 balance<\/span>/);
  assert.match(html, /<div class="quota-key-strip"><div class="quota-cell has-ring">[^]*<span class="quota-cell-heading">Production analytics<\/span>[^]*<span class="quota-cell-heading">Production backend<\/span>/);
  assert.match(html, /aria-label="Production analytics · Key limit · daily \(UTC\): 20% used/);
  assert.match(html, /data-focus-key="ring:openrouter:key-2:month"/);
  assert.match(html, /<section class="quota-key-section" aria-label="Key Production backend"><div class="quota-key-section-title">Production backend<\/div>/);
  assert.match(html, /data-toggle-row="openrouter"/);
  // A lone key keeps its own row with the provider in its name.
  assert.match(renderRow("openrouter", { openrouterKeys: [entry("default", "Default")] }), /<span class="quota-row-title">OpenRouter · Default<\/span>/);
});

test("several OpenRouter keys name the keys a partial balance covers, stay quiet while refreshing and keep their open details", () => {
  const entry = (id: string, label: string, extra: Record<string, unknown> = {}) => ({ id, label, configured: true, status: "ok", ...parseOpenRouterUsage({ data: { usage: 1 } }), ...extra });
  const keys = [entry("default", "Default", { accountBalanceUsd: 8 }), entry("key-1", "Home", { status: "error", error: "HTTP 401" })];
  const html = renderRow("openrouter", { openrouterKeys: keys });
  // A failed key has no balance whether or not it is on the account, so it does not make the balance partial.
  assert.match(html, /quota-row-note" title="\$8\.00 balance">\$8\.00 balance</);
  assert.match(renderRow("openrouter", { openrouterKeys: [...keys, entry("key-2", "Guest")] }), /quota-row-note" title="\$8\.00 balance · Default">\$8\.00 balance · Default</);
  // Once the server marks the keys on the account, a failed key's place is known either way.
  const marked = (homeOnAccount: boolean) => renderRow("openrouter", { openrouterKeys: [{ ...keys[0], creditAccount: true }, { ...keys[1], ...(homeOnAccount ? { creditAccount: true } : {}) }] });
  assert.match(marked(true), /quota-row-note" title="\$8\.00 balance">/);
  assert.match(marked(false), /quota-row-note" title="\$8\.00 balance · Default">/);
  assert.match(html, /quota-row-status is-danger" title="Error · Home"/);
  // A refresh in flight silences the error note, as on every other row.
  assert.doesNotMatch(renderRow("openrouter", { openrouterKeys: keys }, { quotaRefreshing: new Set(["openrouter"]) }), /quota-row-status/);
  // Details opened while OpenRouter showed one key stay open once it shows several, and the other way round.
  assert.match(renderRow("openrouter", { openrouterKeys: keys }, { quotaExpanded: "openrouter:default" }), /data-toggle-row="openrouter"[^>]*aria-expanded="true"/);
  assert.match(renderRow("openrouter", { openrouterKeys: [keys[0]] }, { quotaExpanded: "openrouter" }), /aria-expanded="true"/);
});

test("a row's name and icon sit in its summary with no control or ring, so a tap on them opens the row", () => {
  const entry = (id: string, label: string) => ({ id, label, configured: true, status: "ok", ...parseOpenRouterUsage({ data: { usage: 1 } }) });
  const rows = [
    renderRow("claude", { windows: [{ name: "Session", usedPercent: 40, windowSeconds: 18_000, resetsAt: Date.now() + 3_600_000 }] }),
    renderRow("openrouter", { openrouterKeys: [entry("default", "Default"), entry("key-1", "Home")] }),
  ];
  for (const html of rows) {
    const summary = summaryOf(html);
    const start = summary.indexOf('<div class="quota-row-name"');
    assert.ok(start > summary.indexOf('<div class="quota-row-summary">'));
    // The click handler skips buttons, links and ring cells; the name holds none of them.
    const name = summary.slice(start, summary.indexOf('<span class="quota-row-titles">', start));
    assert.match(name, /source-icon|legend-key/);
    assert.doesNotMatch(summary.slice(start, summary.indexOf("</div>", start)), /<button|<a |has-ring/);
  }
});

test("an OpenRouter limit that may include BYOK is unknown while BYOK spend exists", () => {
  const render = (data: Record<string, unknown>) => summaryOf(renderRow("openrouter", { openrouterKeys: [{ id: "default", label: "Default", configured: true, status: "ok", ...parseOpenRouterUsage({ data }) }] }, {}, Date.parse("2026-12-03T12:00:00Z")));
  assert.match(render({ usage: 50, usage_monthly: 4, byok_usage: 20, byok_usage_monthly: 12, limit: 20, limit_reset: "monthly" }), /quota-cell-value">\$20\.00<\/span><span class="quota-cell-label">key limit</);
  // No BYOK spend leaves no doubt.
  assert.match(render({ usage: 50, usage_monthly: 4, byok_usage: 0, byok_usage_monthly: 0, limit: 20, limit_reset: "monthly" }), /\$16\.00 left of \$20\.00/);
  assert.match(render({ usage: 50, usage_monthly: 4, limit: 20, limit_reset: "monthly" }), /\$16\.00 left of \$20\.00/);
});

test("an OpenRouter balance projected to run out before the month ends is ahead of pace within five points", () => {
  // Halfway through December with $54 spent and $46 left: 54% used against 50% elapsed is within five points, but at
  // this rate the balance runs out before the month ends, so the pill agrees with the cell's run-out warning.
  const now = Date.parse("2026-12-16T12:00:00Z");
  const quota = { openrouterKeys: [{ id: "a", label: "a", configured: true, status: "ok", fetchedAt: new Date(now).toISOString(),
    ...parseOpenRouterUsage({ data: { usage: 54, usage_monthly: 54 } }), accountBalanceUsd: 46 }] };
  const summary = summaryOf(renderRow("openrouter", quota, {}, now));
  assert.match(summary, /quota-cell has-ring is-warning/);
  assert.match(summary, /out ~\d+ Dec/);
  assert.deepEqual(ringPaces(summary), ["ahead"]);
  // The tooltip says the projection set the pace, which the readings alone need not show.
  assert.match(summary, /<strong>[^]*?Ahead of pace<\/strong><span class="quota-tip-more" id="[^"]*"><span>At this rate the balance runs out before the reset<\/span><span>54% used · 50% of window elapsed at the snapshot<\/span>/);
  // The same balance just over halfway, with readings that round to an even 50%, is still ahead and still says why.
  const even = { openrouterKeys: [{ ...quota.openrouterKeys[0], ...parseOpenRouterUsage({ data: { usage: 50.04, usage_monthly: 50.04 } }), accountBalanceUsd: 49.96 }] };
  const evenSummary = summaryOf(renderRow("openrouter", even, {}, now));
  assert.deepEqual(ringPaces(evenSummary), ["ahead"]);
  assert.match(evenSummary, /<span>At this rate the balance runs out before the reset<\/span><span>50% used · 50% of window elapsed at the snapshot<\/span>/);
  // An exact share that float error puts a hair over the elapsed share projects a run-out on the reset itself, not before
  // it: a quarter through December with $2.68 spent and $8.04 left. The cell then gives no run-out date or warning, and
  // the pill follows the five-point rule.
  const quarter = Date.parse("2026-12-08T18:00:00Z");
  const exact = { openrouterKeys: [{ ...quota.openrouterKeys[0], fetchedAt: new Date(quarter).toISOString(), ...parseOpenRouterUsage({ data: { usage: 2.68, usage_monthly: 2.68 } }), accountBalanceUsd: 8.04 }] };
  const exactSummary = summaryOf(renderRow("openrouter", exact, {}, quarter));
  assert.deepEqual(ringPaces(exactSummary), ["on"]);
  assert.doesNotMatch(exactSummary, /runs out before the reset|out ~|runs out around|is-warning/);
  // A real run-out just before the reset still counts: halfway through December with $500.01 spent and $499.99 left,
  // the balance runs out under a minute before the month ends, as the cell's warning says (its date is local time).
  const close = { openrouterKeys: [{ ...quota.openrouterKeys[0], ...parseOpenRouterUsage({ data: { usage: 500.01, usage_monthly: 500.01 } }), accountBalanceUsd: 499.99 }] };
  const closeSummary = summaryOf(renderRow("openrouter", close, {}, now));
  assert.match(closeSummary, /quota-cell has-ring is-warning[^]*out ~/);
  assert.deepEqual(ringPaces(closeSummary), ["ahead"]);
});

test("OpenRouter rows sharing a balance project from one reading time", () => {
  const now = Date.parse("2026-12-16T00:00:00Z");
  const key = (id: string, fetchedAt: string) => ({ id, label: id, configured: true, status: "ok", fetchedAt,
    ...parseOpenRouterUsage({ data: { usage: 15, usage_monthly: 15 } }), accountBalanceUsd: 10 });
  const html = renderRow("openrouter", { openrouterKeys: [key("a", "2026-12-14T00:00:00Z"), key("b", "2026-12-15T12:00:00Z")] }, {}, now);
  // Each row has the date under its ring and under its bar.
  const dates = [...html.matchAll(/<span class="quota-cell-sub(?:-text)?">out ~(\d+ [A-Za-z]+)<\/span>/g)].map((match) => match[1]);
  assert.equal(dates.length, 4);
  assert.equal(new Set(dates).size, 1);
  // Their pace pills agree too, both set against the share of the month elapsed at the shared reading time.
  const elapsed = [...summaryOf(html).matchAll(/quota-pace-tip[^"]*"[^>]*>.*?<span>([\d.]+% used · [\d.]+% of window elapsed at the snapshot)<\/span>/g)].map((match) => match[1]);
  assert.equal(elapsed.length, 2);
  assert.equal(new Set(elapsed).size, 1);
  assert.equal(new Set(ringPaces(summaryOf(html))).size, 1);
});

test("OpenRouter use stays unknown when the limit may cover BYOK and only lifetime BYOK spend is reported", () => {
  const html = summaryOf(renderRow("openrouter", { openrouterKeys: [{ id: "default", label: "Default", configured: true, status: "ok",
    ...parseOpenRouterUsage({ data: { usage: 50, usage_monthly: 4, byok_usage: 20, limit: 20, limit_reset: "monthly" } }) }] }, {}, Date.parse("2026-12-03T12:00:00Z")));
  assert.match(html, /quota-cell-value">\$20\.00<\/span><span class="quota-cell-label">key limit</);
});

test("an OpenRouter key without a balance shows its month's spend in the expanded row", () => {
  const html = renderRow("openrouter", { openrouterKeys: [{ id: "default", label: "Default", configured: true, status: "ok",
    ...parseOpenRouterUsage({ data: { usage: 2000, usage_monthly: 1234.56 } }) }] }, {}, Date.parse("2026-12-03T12:00:00Z"));
  assert.match(html, /<div class="quota-foot"><span>\$1,?234\.56 spent this UTC month<\/span><\/div>/);
  // A key with a limit shows its limit instead, with or without a balance.
  for (const balance of [undefined, 5]) {
    const limited = renderRow("openrouter", { openrouterKeys: [{ id: "default", label: "Default", configured: true, status: "ok",
      ...parseOpenRouterUsage({ data: { usage: 300, usage_monthly: 42, limit: 5, limit_remaining: 2, limit_reset: "daily" } }),
      ...(balance === undefined ? {} : { accountBalanceUsd: balance }) }] }, {}, Date.parse("2026-12-03T12:00:00Z"));
    assert.doesNotMatch(limited, /spent this UTC month/);
  }
});

test("Ollama credits without a billing period say the reset is not reported", () => {
  const html = renderOllama({ included: { balance_usd: 2.06662, allowance_usd: 2.5 }, purchased: { balance_usd: 0 } });
  assert.match(html, /quota-reset-label">Reset not reported</);
});

test("a Codex row shows API spend as a third ring against its budget, with the past year in its details", () => {
  const render = (apiSpend: Record<string, unknown>, windows: unknown[] = parseCodexQuota({ rate_limit: { primary_window: { used_percent: 12, limit_window_seconds: 18_000 }, secondary_window: { used_percent: 30, limit_window_seconds: 604_800 } } })) =>
    renderBadge({}, { windows, apiSpend: { budgetUsd: 50, monthUsd: 12.3, pastYearUsd: 148.2, fetchedAt: new Date().toISOString(), error: null, ...apiSpend } }, "ok", true, "codex");
  const html = render({});
  assert.equal(html.match(/class="quota-ring"/g)?.length, 3);
  assert.match(html, /data-focus-key="ring:codex:api-spend" aria-label="API spend: 24\.6% used · \$12\.30 of \$50\.00 budget spent this UTC month"/);
  assert.match(html, /quota-cell-sub-text">\$12\.30</);
  assert.match(html, /\$148\.20 spent in the past year/);
  assert.match(render({ monthUsd: 60 }), /has-ring is-warning/);
  // The budget stops nothing, so the pace tooltips do not call it a limit.
  const pace = (monthUsd: number, now: string) => renderRow("codex", { windows: [], apiSpend: { budgetUsd: 50, monthUsd, pastYearUsd: 148.2, fetchedAt: now, error: null } }, {}, Date.parse(now));
  assert.equal(pace(60, "2026-12-16T00:00:00Z").match(/<span>Budget reached at the snapshot<\/span>/g)?.length, 2);
  assert.equal(pace(40, "2026-12-16T00:00:00Z").match(/<span>Reaches the budget ~/g)?.length, 2);
  assert.doesNotMatch(pace(60, "2026-12-16T00:00:00Z") + pace(40, "2026-12-16T00:00:00Z"), /the limit|Limit reached/);
  // Without a share to show, the cell is text and the plan's rings stay.
  const text = (html: string) => { assert.equal(html.match(/class="quota-ring"/g)?.length, 2); return html; };
  assert.match(text(render({ monthUsd: null, pastYearUsd: null, error: "OpenAI costs returned HTTP 500" })), /quota-error">OpenAI costs returned HTTP 500</);
  assert.match(text(render({ budgetUsd: null })), /quota-cell-value">\$12\.30</);
  assert.match(text(render({ fetchedAt: "2020-01-01T00:00:00Z" })), /refresh to update/);
  // A plan window in the Other column shares it with the spend, whichever is used more.
  for (const monthUsd of [1, 60]) {
    const shared = render({ monthUsd }, parseCodexQuota({ rate_limit: { primary_window: { used_percent: 12, limit_window_seconds: 18_000 }, secondary_window: { used_percent: 62, limit_window_seconds: 30 * 86_400 } } }));
    const summary = shared.slice(shared.indexOf("quota-row-summary"), shared.indexOf("quota-row-details"));
    assert.deepEqual([...summary.matchAll(/class="quota-ring" type="button" data-focus-key="ring:codex:([^"]+)"/g)].length, 3);
    assert.match(summary, /quota-cell-stack">.*62% used.*API spend/s);
  }
  // With no plan windows the row says why, beside the spend.
  const failed = renderBadge({}, { windows: [], error: "Codex quota returned HTTP 503", apiSpend: { budgetUsd: 50, monthUsd: 12.3, pastYearUsd: 148.2, fetchedAt: new Date().toISOString(), error: null } }, "error", true, "codex");
  assert.match(failed.slice(failed.indexOf("quota-row-summary"), failed.indexOf("quota-row-details")), /quota-row-message is-danger has-spend">Codex quota returned HTTP 503<\/div><div class="quota-cell has-ring">.*API spend/s);
});

test("a Claude row shows what is left of the API credit under its name, and the rest in its details", () => {
  const now = Date.parse("2026-12-25T04:30:00Z");
  const render = (apiCredit: Record<string, unknown>, quota: Record<string, unknown> = {}, at = now) => renderRow("claude", {
    windows: parseClaudeQuota({ five_hour: { utilization: 12, resets_at: "2026-12-25T08:00:00Z" }, seven_day: { utilization: 30, resets_at: "2026-12-27T18:00:00Z" } }), ...quota,
    apiCredit: { creditUsd: 100, spentUsd: 23.4, periodStart: "2026-12-01T03:07:00Z", resetsAt: "2027-01-01T03:07:00Z", dataAt: "2026-12-25T02:57:00Z", fetchedAt: "2026-12-25T04:00:00Z", error: null, ...apiCredit } }, {}, at);
  const rings = (html: string) => summaryOf(html).match(/class="quota-ring"/g)?.length ?? 0;
  const html = render({});
  assert.equal(rings(html), 2);
  assert.doesNotMatch(summaryOf(html), /quota-window-name">API credit|\$23\.40/);
  const note = (text: string) => summaryOf(text).match(/class="quota-row-note is-wrapping[^]*?<span title="([^"]*)">([^<]*)</)?.slice(1);
  assert.deepEqual(note(html), ["", "$76.60 API credit"]);
  // Both popups say when Anthropic's data is from and when a refresh reads it again; the page's time zone sets the time.
  assert.equal(html.match(/<span>About \$76\.60 of \$100\.00 left<\/span><span>Anthropic(?:'|&#39;|&#039;)s data as of: [^<]+<\/span><\/span><\/span><\/button>/g)?.length, 2);
  const nextUpdate = (nextReadAt: string) => render({ nextReadAt }).match(/<span>Next update: when you refresh after [^<]*\d:\d{2}[^<]*<\/span>/g);
  assert.equal(nextUpdate("2026-12-25T05:05:00Z")?.length, 2);
  // The time has no seconds, so it is rounded up: a refresh at 05:04:30 would be too early for 05:04:59.
  assert.deepEqual(nextUpdate("2026-12-25T05:04:59Z"), nextUpdate("2026-12-25T05:05:00Z"));
  assert.notDeepEqual(nextUpdate("2026-12-25T05:04:00Z"), nextUpdate("2026-12-25T05:05:00Z"));
  assert.equal(render({ nextReadAt: "2026-12-25T04:30:00Z" }).match(/<span>Next update: when you refresh<\/span>/g)?.length, 2);
  assert.equal(note(render({ spentUsd: 130 }))?.[1], "$0.00 API credit");
  assert.equal(note(render({ creditUsd: 200, spentUsd: 199.99 }))?.[1], "$0.01 API credit");
  assert.match(summaryOf(render({ spentUsd: 99.995 })), /quota-row-note[^]*?<span title="[^"]*"><\$0\.01 API credit</);
  // The name column is too narrow for the line on a mid-width page, so it wraps where other notes are cut.
  assert.match(summaryOf(html), /class="quota-row-note is-wrapping has-pace" title=""/);
  assert.match(readFileSync(new URL("../public/styles.css", import.meta.url), "utf8"), /\.quota-row-note\.is-wrapping \{ white-space: normal; \}/);
  assert.match(html, /quota-window-name">API credit<[^]*23\.4% used[^]*\$23\.40 of \$100\.00 used/);
  assert.match(html, /costs reported as Claude Code or a Claude app are not included/);
  // The pace is set against the data's time, not the read's or now, in the details and under the name alike.
  const credit = html.slice(html.indexOf('quota-window-name">API credit<'));
  assert.match(credit, /% of window elapsed/);
  assert.match(credit, /class="quota-pacing has-pace"><button class="quota-pace is-under"/);
  const notePill = /quota-row-note is-wrapping has-pace" title=""><button class="quota-pace is-(\w+)"[^>]*data-focus-key="bar-pace:claude:api-credit" aria-label="API credit: ([^"]+)"/;
  assert.deepEqual(notePill.exec(summaryOf(html))?.slice(1), ["under", "Under pace"]);
  assert.deepEqual(notePill.exec(summaryOf(render({ spentUsd: 77.4 })))?.slice(1), ["on", "On pace"]);
  assert.deepEqual(notePill.exec(summaryOf(render({ spentUsd: 95 })))?.slice(1), ["ahead", "Ahead of pace"]);
  // Ten days in: 34% used is on pace then, though it would be under pace by the read or now.
  const older = render({ spentUsd: 34, dataAt: "2026-12-11T03:07:00Z" });
  assert.equal(notePill.exec(summaryOf(older))?.[1], "on");
  assert.match(older, /class="quota-pace is-on"[^>]*data-focus-key="bar-pace:claude:detail:api-credit"/);
  // Spend can go past the credit, so neither pill calls it a limit.
  for (const [credit, line] of [
    [{ spentUsd: 95 }, /<span>Uses up the credit ~/g],
    [{ spentUsd: 130 }, /<span>Credit used up at the snapshot<\/span>/g],
    [{ spentUsd: 90, dataAt: "2026-12-11T03:07:00Z" }, /<span>Used up the credit ~[^<]*at the snapshot's pace<\/span>/g],
  ] as Array<[Record<string, unknown>, RegExp]>) {
    const text = render(credit);
    assert.equal(text.match(line)?.length, 2);
    assert.doesNotMatch(text, /the limit|Limit reached/);
  }
  const ids = [...html.matchAll(/ id="([^"]+)"/g)].map((match) => match[1]);
  assert.equal(new Set(ids).size, ids.length);
  assert.match(html, /About \$76\.60 left · unused credit does not roll over/);
  assert.match(html, /href="https:\/\/platform\.claude\.com\/spending\/billing" target="_blank" rel="noopener noreferrer"/);
  assert.match(render({ spentUsd: 0 }), /\$0\.00 of \$100\.00 used/);
  // Purchased credits can take the spend past the included credit.
  assert.match(render({ spentUsd: 130 }), /\$130\.00 of \$100\.00 used[^]*About \$0\.00 left/);
  // Without a share to show, the details say what is known.
  for (const [credit, expected] of [
    [{ spentUsd: null, dataAt: null, error: "Anthropic costs returned HTTP 500" }, /quota-error">Anthropic costs returned HTTP 500</],
    [{ spentUsd: null, dataAt: null }, /has not reported costs since the reset yet/],
    [{ creditUsd: null, error: "bad credit" }, /\$23\.40 used in the last reading</],
  ] as Array<[Record<string, unknown>, RegExp]>) {
    const text = render(credit);
    assert.equal(rings(text), 2);
    assert.equal(note(text), undefined);
    assert.match(text, expected);
  }
  // An amount kept from before the reads began to fail is not shown as current.
  const kept = render({ error: "Anthropic refused the admin key (HTTP 401); it may have expired", dataAt: "2026-12-05T02:00:00Z" });
  assert.match(kept, /\$23\.40 of \$100\.00 used at the last successful reading · later spend is not known[^]*data as of (?:Fri, 4|Sat, 5) Dec[^]*refused the admin key/);
  assert.doesNotMatch(kept, /About \$|23\.4% used/);
  assert.equal(note(kept), undefined);
  const reset = render({}, {}, Date.parse("2027-01-01T03:07:00Z"));
  assert.match(reset, /has reset since the last reading/);
  assert.equal(note(reset), undefined);
  // A quota that cannot be read does not hide the credit.
  const failed = render({}, { windows: [], error: "Claude quota returned HTTP 503" });
  assert.match(summaryOf(failed), /quota-row-message is-danger">Claude quota returned HTTP 503</);
  assert.equal(note(failed)?.[1], "$76.60 API credit");
  assert.match(failed.slice(failed.indexOf("quota-row-details")), /API credit[^]*\$23\.40 of \$100\.00 used/);
});
