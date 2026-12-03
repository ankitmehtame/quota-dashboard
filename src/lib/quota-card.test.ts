import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { parseClaudeQuota, parseClaudeResetCredits, parseCodexQuota, parseCodexRenewalDate, parseGrokQuota, parseOllamaBalance, parseOllamaCreditBalance } from "./providers.js";
import { parseOpenRouterUsage } from "./openrouter.js";
import { parseAntigravityQuota } from "./antigravity.js";

const app = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
const icons = app.slice(app.indexOf("const usageSourceNames ="), app.indexOf("const HOT_USAGE_POLL_INTERVAL_MS"));
const renderer = app.slice(app.indexOf("function formatTokens("), app.indexOf("function renderQuotas("));

test("OpenRouter renders labeled independent cards, UTC USD usage, limits and separate BYOK with escaped labels", () => {
  const usage = parseOpenRouterUsage({ data: { usage: 100, usage_daily: 0, usage_weekly: 4, usage_monthly: 8,
    limit: 20, limit_remaining: 9, limit_reset: "monthly", include_byok_in_limit: true, byok_usage: 10 } });
  const html = runInNewContext(`${icons}\n${renderer}\nquotaCard("openrouter", provider, quota);`, {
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
  assert.equal([...html.matchAll(/<article/g)].length, 3);
  for (const text of ["Home &lt;Assistant&gt;", "OpenRouter · Automations", "connected", "error", "total",
    "$100.00 spent", "$20.00", "$9.00 remaining", "includes BYOK", "BYOK usage · separate from credits", "$10.00 spent", "HTTP 401", "OPENROUTER_KEY_3_LABEL is missing"]) {
    assert.ok(html.includes(text), `Missing ${text}`);
  }
  assert.doesNotMatch(html, /Home <Assistant>|500%|No balance reported|type="password"|type="text"/);
  assert.doesNotMatch(html, /daily \(UTC\)|weekly \(UTC\)|\$4\.00 spent|\$8\.00 spent/);
  assert.equal([...html.matchAll(/\$100\.00 spent/g)].length, 1);
});

test("OpenRouter shows unavailable periods and no reported limit without invented zeros or BYOK totals", () => {
  const html = runInNewContext(`${icons}\n${renderer}\nquotaCard("openrouter", provider, quota);`, {
    provider: { id: "openrouter", shortName: "OpenRouter", description: "Per-key usage", configured: true, status: "ok" },
    quota: parseOpenRouterUsage({ data: { usage: 1 } }), state: { hour12: false }, escapeHtml: String,
  });
  assert.equal([...html.matchAll(/Not reported/g)].length, 0);
  assert.match(html, /No key spending limit reported/);
  assert.doesNotMatch(html, /BYOK usage|\$0\.00|class="bar"/);
});

test("OpenRouter renders effective budget and sub-cent credit and BYOK usage", () => {
  const html = runInNewContext(`${icons}\n${renderer}\nquotaCard("openrouter", provider, quota);`, {
    provider: { id: "openrouter", shortName: "OpenRouter", description: "Per-key usage", configured: true, status: "ok" },
    quota: parseOpenRouterUsage({ data: { usage: 0.004, byok_usage: 0.001, limit: null,
      effective_budget: { scope: "member", limit_usd: 50, remaining_usd: 0 } } }),
    state: { hour12: false }, money: (value: number) => `$${value.toFixed(2)}`, escapeHtml: String,
  });
  assert.equal([...html.matchAll(/<\$0\.01 spent/g)].length, 2);
  assert.match(html, /Effective budget/);
  assert.match(html, /member · \$50\.00 · \$0\.00 remaining/);
  assert.match(html, /No key spending limit reported/);
});

test("OpenRouter distinguishes sub-cent remaining balances from zero", () => {
  const html = runInNewContext(`${icons}\n${renderer}\nquotaCard("openrouter", provider, quota);`, {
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
    const html = runInNewContext(`${icons}\n${renderer}\nquotaCard("openrouter", provider, quota);`, {
      provider: { id: "openrouter", shortName: "OpenRouter", configured: true, status: "ok" },
      quota: { openrouterKeys: [{ id: "default", label: "Default", configured: true, status: "ok", ...usage, accountBalanceUsd: balance }] },
      state: { hour12: false }, money: (value: number) => `$${value.toFixed(2)}`, escapeHtml: String,
    });
    assert.ok(html.includes(`${expected} <small class="quota-balance-label">account balance</small>`));
    assert.ok(html.includes("$9.84 spent (key, all time)"));
    assert.ok(html.includes("No key spending limit reported"));
  }
});

function renderOllama(payload: unknown): string {
  return runInNewContext(`${icons}\n${renderer}\nquotaCard("ollama", provider, quota);`, {
    provider: { id: "ollama", shortName: "Ollama", description: "Monthly cloud credits and balance", accent: "orange", configured: true, status: "ok" },
    quota: { windows: parseOllamaBalance(payload), creditBalance: parseOllamaCreditBalance(payload) },
    state: { hour12: false },
    money: (value: number) => `$${value.toFixed(2)}`,
    escapeHtml: (value: string) => String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;"),
  });
}

test("Ollama balance card shows 17.3 percent used, credits, and the actual reset date", () => {
  const html = renderOllama({ included: { balance_usd: 2.06662, allowance_usd: 2.5,
    period: { from: "2026-09-19T00:50:25Z", until: "2026-10-19T00:50:25Z" } }, purchased: { balance_usd: 0 } });
  for (const text of ["connected", "monthly", "17.3%", "$2.07 remaining", "$0.43 used", "limit $2.50", "resets in", "Oct 19"]) {
    assert.ok(html.includes(text), `Missing ${text}`);
  }
  assert.match(html, /class="bar"/);
  assert.match(html, /quota-balance-primary">\$2\.07 balance/);
  assert.match(html, /quota-balance-secondary">\$0\.00 purchased/);
  assert.match(html, /quota-credit-balance-inline/);
  assert.doesNotMatch(html, /\$2\.07 included/);
  assert.ok(html.indexOf("provider-head") < html.indexOf("quota-credit-balance"));
  assert.ok(html.indexOf("quota-window") < html.indexOf("quota-credit-balance"));
  assert.match(html, /class="quota-reset-label" title="resets in [^"]*Oct 19[^"]*">Resets in/);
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
  assert.match(html, /class="quota-pacing"><span>50% used<\/span><span>[\d.]+% of window elapsed<\/span>/);
  assert.doesNotMatch(html, /quota-expected-percent|\/ [\d.]+% elapsed/);
});

test("known window times do not turn missing utilization into zero", () => {
  const html = renderClaude({ windows: [{ name: "weekly", usedPercent: null,
    windowStart: new Date(Date.now() - 86_400_000).toISOString(), resetAt: new Date(Date.now() + 86_400_000).toISOString() }] });
  assert.match(html, /Not available/);
  assert.doesNotMatch(html, /class="bar"|quota-pacing|0% used/);
});

function renderCodex(quota: Record<string, unknown>, hour12 = false, timeZone = "America/Los_Angeles"): string {
  return runInNewContext(`${icons}\n${renderer}\nquotaCard("codex", provider, quota);`, {
    provider: { id: "codex", shortName: "Codex", description: "Subscription quota", accent: "mint", configured: true, status: "ok" },
    quota, state: { hour12 }, escapeHtml: String,
    Intl: { DateTimeFormat: class extends Intl.DateTimeFormat {
      constructor(_locales: Intl.LocalesArgument, options: Intl.DateTimeFormatOptions) {
        super("en-US", { ...options, timeZone });
      }
    } },
  });
}

test("Codex renewal shows browser-local date and time in the preferred hour format", () => {
  const renewal = "2026-08-25T01:45:22.000Z";
  for (const timeZone of ["America/Los_Angeles", "Asia/Kolkata", "UTC"]) {
    for (const hour12 of [true, false]) {
      const expected = new Intl.DateTimeFormat("en-US", {
        year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hour12, timeZone,
      }).format(new Date(renewal));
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
      primary_window: { used_percent: 12, limit_window_seconds: 18_000, reset_at: 1787012669 },
      secondary_window: { used_percent: 34, limit_window_seconds: 604_800, reset_at: 1787617469 },
    } }),
    resetCredits: [{ title: "Full reset", expiresAt: "2026-09-21T13:34:22Z" }],
    stale: true, fetchedAt: "2026-08-15T13:04:00Z",
  };
  for (const hour12 of [true, false]) {
    const withoutRenewal = renderCodex(quota, hour12);
    const html = renderCodex({ ...quota, subscriptionActiveUntil: parseCodexRenewalDate("2024-02-29T01:45:00") }, hour12);
    assert.match(html, /Renews Feb 28, 2024/);
    assert.match(html, /Stale · last known quota measured/);
    assert.match(html, /5-hour/);
    assert.match(html, /weekly/);
    assert.match(html, /resets in/);
    const expiry = new Intl.DateTimeFormat("en-US", {
      year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hour12, timeZone: "America/Los_Angeles",
    }).format(new Date("2026-09-21T13:34:22Z"));
    assert.ok(html.includes(`quota-reset-expiry">Expires ${expiry}</span>`));
    assert.equal(html.slice(html.indexOf('<div class="quota-main">')), withoutRenewal.slice(withoutRenewal.indexOf('<div class="quota-main">')));
  }
});

test("reset expiry time follows browser timezone and 12/24-hour preference", () => {
  const expiresAt = "2026-09-21T01:34:22Z";
  for (const timeZone of ["America/Los_Angeles", "Asia/Kolkata", "UTC"]) {
    for (const hour12 of [true, false]) {
      const expected = new Intl.DateTimeFormat("en-US", {
        year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hour12, timeZone,
      }).format(new Date(expiresAt));
      const html = renderCodex({ resetCredits: [{ title: "Full reset", expiresAt }] }, hour12, timeZone);
      assert.ok(html.includes(`Expires ${expected}`), html);
    }
  }
});

function renderClaude(quota: Record<string, unknown>, status = "ok"): string {
  return runInNewContext(`${icons}\n${renderer}\nquotaCard("claude", provider, quota);`, {
    provider: { id: "claude", shortName: "Claude", description: "Subscription quota", accent: "orange", configured: true, status },
    quota, state: { hour12: false },
    escapeHtml: (value: unknown) => String(value).replaceAll("<", "&lt;").replaceAll(">", "&gt;"),
  });
}

test("Claude cards label even one window and do not invent a balance", () => {
  const html = renderClaude({ windows: parseClaudeQuota({ five_hour: { utilization: 12.5, resets_at: "2026-10-16T18:00:00Z" } }) });
  assert.match(html, /5-hour/);
  assert.match(html, /12\.5%/);
  assert.match(html, /resets in/);
  assert.doesNotMatch(html, /No balance reported|quota-credit-balance|limit /);
});

test("Claude cards render available reset grants in the existing usage limit resets block", () => {
  const quota = { windows: parseClaudeQuota({ five_hour: { utilization: 12.5 } }),
    resetCredits: parseClaudeResetCredits({ cedar_ember: { eligible: true, grants: [
      { id: "launch", label: "Launch <reset>", resets_left: 2, ends_at: "2026-11-17T07:59:00+00:00" },
    ] } }, Date.parse("2026-11-12T00:00:00Z")) };
  for (const stale of [false, true]) {
    const html = renderClaude({ ...quota, stale }, stale ? "error" : "ok");
    assert.match(html, /Usage limit resets/);
    assert.match(html, /Launch &lt;reset&gt; \(2 resets remaining\)/);
    assert.match(html, /quota-reset-expiry">Expires /);
    assert.match(html, /Nov 17, 2026/);
    assert.match(html, /12\.5%/);
    assert.doesNotMatch(html, /<button(?! class="provider-refresh)|redeem|quota-credit-balance/);
  }
  for (const resetCredits of [undefined, []]) assert.doesNotMatch(renderClaude({ resetCredits }), /Usage limit resets/);
});

test("Grok cards name the weekly pool, show the product split, and do not invent a balance", () => {
  const html = runInNewContext(`${icons}\n${renderer}\nquotaCard("grok", provider, quota);`, {
    provider: { id: "grok", shortName: "Grok", description: "Weekly usage pool shared by Grok and Cursor", accent: "grok", configured: true, status: "ok" },
    quota: { windows: parseGrokQuota({ config: { creditUsagePercent: 3, productUsage: [{ product: "Cursor", usagePercent: 2 }, { product: "GrokBuild", usagePercent: 1 }],
      currentPeriod: { type: "USAGE_PERIOD_TYPE_WEEKLY", start: "2026-11-27T01:20:13.017+00:00", end: "2026-12-04T01:20:13.017+00:00" } } }) },
    state: { hour12: false }, escapeHtml: String,
  });
  for (const text of ["Grok", "Weekly", "3%", "resets in", "Cursor 2% · Grok Build 1%", 'data-icon="grok"', "var(--grok)"]) assert.ok(html.includes(text), `Missing ${text}`);
  assert.match(html, /class="bar"/);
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
  const render = (quota: unknown) => runInNewContext(`${icons}\n${renderer}\nquotaCard("antigravity", provider, quota);`, {
    provider: { id: "antigravity", shortName: "Antigravity", description: "Weekly and 5-hour limits per model group", accent: "antigravity", configured: true, status: "ok" },
    quota, state: { hour12: false }, escapeHtml: String,
  });
  const html = render({ windows });
  for (const text of ["Gemini Models · Weekly Limit", "Gemini Models · Five Hour Limit", "Claude and GPT models · Weekly Limit", "23%", "50%", 'data-icon="antigravity"', "var(--antigravity)"]) {
    assert.ok(html.includes(text), `Missing ${text}`);
  }
  // A 1970 date renders with its year followed by a comma; the bare digits can appear in the marker's raw position.
  assert.doesNotMatch(html, /Remaining|No balance reported|1970,/);
  assert.equal(html.match(/class="quota-reset-label"/g)?.length, 2);
  // The 5-hour bar comes before the weekly one, as on the Claude and Codex cards.
  assert.ok(html.indexOf("Gemini Models · Five Hour Limit") < html.indexOf("Gemini Models · Weekly Limit"));
  // A cached reading whose 5-hour reset has since passed keeps its bar but not its countdown.
  const cached = render({ windows: windows.map((window) => window.windowSeconds === 18_000 ? { ...window, resetAt: iso(-hour), windowEnd: iso(-hour) } : window) });
  assert.ok(cached.includes("50%"));
  assert.equal(cached.match(/class="quota-reset-label"/g)?.length, 1);
  assert.doesNotMatch(cached, /Resets in 0m/);
});

test("quota cards use 20px decorative icons for every provider, including Go", () => {
  for (const [id, icon] of Object.entries({ claude: "claude", codex: "openai", openrouter: "openrouter", ollama: "ollama", "opencode-go": "opencode", grok: "grok", antigravity: "antigravity" })) {
    const html = runInNewContext(`${icons}\n${renderer}\nquotaCard(id, provider, { windows: [] });`, {
      id, provider: { shortName: id === "opencode-go" ? "Go" : id, accent: "mint", description: "", configured: false, status: "unconfigured" },
      state: { hour12: false }, escapeHtml: String,
    });
    assert.match(html, new RegExp(`data-icon="${icon}"[^>]*width="20" height="20" alt=""`));
    assert.match(html, /source-icon-large" aria-hidden="true"/);
  }
});

test("Claude stale quota keeps measurement time and error; auth errors have no quota bars", () => {
  const html = renderClaude({ windows: parseClaudeQuota({ seven_day: { utilization: 44 } }), stale: true,
    error: "Claude returned HTTP 429", fetchedAt: "2026-10-15T03:04:00Z", cooldownUntil: Date.now() + 300_000 }, "error");
  assert.match(html, /Stale · last known quota measured/);
  assert.match(html, /Oct 15/);
  assert.match(html, /44%/);
  assert.match(html, /Weekly/);
  assert.match(html, /HTTP 429/);
  assert.match(html, /Retry after/);
  assert.match(html, /provider-badge-label" aria-hidden="true">error/);
  const auth = renderClaude({ windows: [], error: "Sign in again" }, "error");
  assert.doesNotMatch(auth, /class="bar"|Stale|0%/);
  assert.match(auth, /Sign in again/);
  assert.match(renderClaude({ windows: [], error: "<script>" }, "error"), /&lt;script&gt;/);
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
    assert.match(run("timeUntil(window.resetAt);"), /resets in 3h 0m/);
    monotonic += 60_000;
    wall += 86_400_000;
    assert.equal(run("estimatedServerNow();"), Date.parse("2026-10-16T12:01:00Z"));
    assert.match(run("timeUntil(window.resetAt);"), /resets in 2h 59m/);
    run('sampleServerClock("2026-10-16T13:00:00Z");');
    assert.equal(run("quotaNowPosition(window, estimatedServerNow());"), 60);
    for (const sample of ["undefined", '"invalid"', '"1"', '"2026-10-16"', "null"]) {
      run(`sampleServerClock(${sample});`);
      assert.equal(run("estimatedServerNow();"), wall);
    }
  }
});

function renderBadge(refresh: Record<string, unknown>, quota: Record<string, unknown>, status: string, configured = true, id = "claude"): string {
  return runInNewContext(`${icons}\n${renderer}\nquotaCard(id, provider, quota);`, {
    id, quota, provider: { id, shortName: "Claude", description: "", accent: "orange", configured, status },
    state: { hour12: false, ...refresh }, escapeHtml: (value: unknown) => String(value ?? "").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;"),
  });
}

test("connected and error badges are per-provider refresh buttons; setup needed stays a label", () => {
  const connected = renderBadge({}, { windows: [] }, "ok");
  assert.match(connected, /<span class="provider-badge provider-refresh-wrap"><button class="provider-refresh" type="button" data-refresh-provider="claude" title="Refresh" aria-label="Refresh Claude quota \(connected\)" aria-busy="false" aria-disabled="false"><svg class="refresh-icon"[^]*?<\/svg><\/button><span class="provider-badge-label" aria-hidden="true">connected<\/span><\/span>/);
  const failed = renderBadge({}, { windows: [], error: "boom" }, "error");
  assert.match(failed, /title="Retry" aria-label="Retry Claude quota \(error\)"/);
  const setup = renderBadge({}, { windows: [] }, "unconfigured", false);
  assert.match(setup, /<span class="provider-badge">setup needed<\/span>/);
  assert.doesNotMatch(setup, /data-refresh-provider/);
});

test("refresh badge shows refreshing, updated, paused and full-refresh states", () => {
  const refreshing = renderBadge({ quotaRefreshing: new Set(["claude"]) }, { windows: [] }, "ok");
  assert.match(refreshing, /class="provider-refresh is-refreshing"[^>]*title="Refreshing…"[^>]*aria-busy="true" aria-disabled="true"/);
  const refreshed = renderBadge({ quotaRefreshed: new Set(["claude"]) }, { windows: [] }, "ok");
  assert.match(refreshed, /class="provider-refresh is-refreshed"[^>]*title="Updated"[^>]*aria-disabled="false"/);
  assert.doesNotMatch(renderBadge({ quotaRefreshed: new Set(["claude"]) }, { windows: [], error: "HTTP 401" }, "error"), /is-refreshed/);
  const paused = renderBadge({}, { windows: [], cooldownUntil: Date.now() + 600_000 }, "ok");
  assert.match(paused, /class="provider-refresh is-paused"[^>]*title="Paused until [^"]+"[^>]*aria-disabled="true"/);
  assert.doesNotMatch(renderBadge({}, { windows: [], cooldownUntil: Date.now() - 1_000 }, "ok"), /is-paused/);
  const grid = renderBadge({ quotaGridRefreshing: true }, { windows: [] }, "ok");
  assert.match(grid, /title="Refreshing all quotas…"[^>]*aria-disabled="true"/);
});

test("every OpenRouter key card refreshes the whole provider and shares its cooldown", () => {
  const html = renderBadge({}, { cooldownUntil: Date.now() + 600_000, openrouterKeys: [
    { id: "key-1", label: "Default", configured: true, status: "ok", windows: [] },
    { id: "key-2", label: "Second", configured: true, status: "error", windows: [], error: "HTTP 401" },
  ] }, "partial", true, "openrouter");
  assert.equal([...html.matchAll(/data-refresh-provider="openrouter"/g)].length, 2);
  assert.equal([...html.matchAll(/is-paused/g)].length, 2);
  assert.match(html, /aria-label="Retry OpenRouter · Second quota \(error\)\. Paused until/);
});

const refresher = app.slice(app.indexOf("const refreshedQuotaTimers ="), app.indexOf('$("#quota-grid").addEventListener('));

function setupRefresh(result: Record<string, unknown>, options: { disableDuringFetch?: boolean; status?: number } = {}) {
  const renders: Array<{ refreshing: boolean; refreshed: boolean }> = [];
  const toasts: string[] = [];
  const timers: Array<() => void> = [];
  const delays: number[] = [];
  const state = {
    quotaRefreshing: new Set<string>(), quotaRefreshed: new Set<string>(), quotaGridRefreshing: false,
    dashboard: { providers: { claude: { id: "claude", shortName: "Claude", enabled: true, status: "ok" } }, quotas: { claude: { windows: [], fetchedAt: "old" } } } as any,
  };
  const context = {
    state, Error, Promise,
    renderQuotas: () => renders.push({ refreshing: state.quotaRefreshing.has("claude"), refreshed: state.quotaRefreshed.has("claude") }),
    renderStatus() {}, sampleServerClock() {}, estimatedServerNow: () => Date.now(), showToast: (message: string) => toasts.push(message),
    window: { setTimeout: (callback: () => void, delay: number) => { delays.push(delay); return timers.push(callback); }, clearTimeout() {} },
    fetch: async () => {
      if (options.disableDuringFetch) state.dashboard = { ...state.dashboard, providers: { claude: { ...state.dashboard.providers.claude, enabled: false } } };
      if (options.status === 0) throw new TypeError("Failed to fetch");
      return { ok: (options.status ?? 200) < 400, status: options.status ?? 200, json: async () => ({ serverNow: "now", provider: { id: "claude", shortName: "Claude", enabled: true, status: "ok" }, quota: result }) };
    },
  };
  const { refresh, scheduleCooldownRender } = runInNewContext(`${refresher}\n({ refresh: refreshProviderQuota, scheduleCooldownRender });`, context) as { refresh: (id: string) => Promise<void>; scheduleCooldownRender: (data: unknown) => void };
  return { refresh, scheduleCooldownRender, state, renders, toasts, timers, delays };
}

test("card refresh shows the checkmark only for a fresh successful result", async () => {
  const ok = setupRefresh({ status: "ok", windows: [], fetchedAt: "new" });
  await ok.refresh("claude");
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
