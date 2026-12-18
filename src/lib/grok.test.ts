import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createQuotaCache } from "./quota-cache.js";
import { createRenewingGrokResolver, type GrokCredentials, renewGrokLogin, runGrokCommand } from "./grok.js";
import { fetchGrok, isProviderConfigured, parseGrokQuota, resolveGrokCredentials } from "./providers.js";

const now = Date.parse("2026-11-27T12:00:00Z");
// Shape of a live https://cli-chat-proxy.grok.com/v1/billing?format=credits response, with fake values.
const billing = { config: {
  currentPeriod: { type: "USAGE_PERIOD_TYPE_WEEKLY", start: "2026-11-27T01:20:13.017+00:00", end: "2026-12-04T01:20:13.017+00:00" },
  creditUsagePercent: 3.0,
  productUsage: [{ product: "Cursor", usagePercent: 2.0 }, { product: "GrokBuild", usagePercent: 1.0 }],
  isUnifiedBillingUser: true,
  prepaidBalance: { val: 0 },
  topUpMethod: "TOP_UP_METHOD_SAVED_PAYMENT_METHOD",
  billingPeriodStart: "2026-11-27T01:20:13.017+00:00",
  billingPeriodEnd: "2026-12-04T01:20:13.017+00:00",
} };

async function home(t: TestContext): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "quota-grok-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, ".grok"));
  return root;
}

function login(key: string, expiresAt = "2026-11-27T17:32:12.547484870Z") {
  return { key, auth_mode: "oidc", expires_at: expiresAt, user_id: "user", email: "person@example.com", refresh_token: "FAKE_REFRESH_TOKEN" };
}

test("Grok weekly pool keeps fractions, period dates, and the per-product split", () => {
  const [window] = parseGrokQuota(billing);
  assert.equal(window.name, "Weekly");
  assert.equal(window.usedPercent, 3);
  assert.equal(window.windowStart, "2026-11-27T01:20:13.017Z");
  assert.equal(window.windowEnd, "2026-12-04T01:20:13.017Z");
  assert.equal(window.resetAt, "2026-12-04T01:20:13.017Z");
  assert.equal(window.windowSeconds, 604_800);
  assert.equal(window.valueLabel, "Cursor 2% · Grok Build 1%");
  const fractional = parseGrokQuota({ config: { ...billing.config, creditUsagePercent: 41.27, productUsage: [{ product: "NewSurface", usagePercent: 0.25 }] } });
  assert.equal(fractional[0].usedPercent, 41.27);
  assert.equal(fractional[0].valueLabel, "NewSurface 0.3%");
  assert.equal(parseGrokQuota({ config: { ...billing.config, creditUsagePercent: 0 } })[0].usedPercent, 0);
});

test("Grok reads a subscription period with no usage yet as 0%, since the endpoint leaves out zero numbers", () => {
  // Shape of a live response at the start of a period, before any usage: no creditUsagePercent and no productUsage.
  const { creditUsagePercent: _percent, productUsage: _products, ...fresh } = billing.config;
  const [window] = parseGrokQuota({ config: fresh });
  assert.equal(window.name, "Weekly");
  assert.equal(window.usedPercent, 0);
  assert.equal(window.resetAt, "2026-12-04T01:20:13.017Z");
  assert.equal(window.valueLabel, null);
  // Products listed with no usage, or with their zero usage left out, still mean an unused period.
  const [listed] = parseGrokQuota({ config: { ...fresh, productUsage: [{ product: "Cursor", usagePercent: 0 }, { product: "GrokBuild" }] } });
  assert.equal(listed.usedPercent, 0);
  assert.equal(listed.valueLabel, "Cursor 0%");
});

test("Grok periods without valid dates or a known type stay unknown instead of guessed", () => {
  const monthly = parseGrokQuota({ config: { creditUsagePercent: 10, currentPeriod: { type: "USAGE_PERIOD_TYPE_MONTHLY", start: "bad", end: "2026-12-01T00:00:00Z" } } });
  assert.equal(monthly[0].name, "Monthly");
  assert.equal(monthly[0].resetAt, null);
  assert.equal(monthly[0].windowSeconds, 2_592_000);
  const backwards = parseGrokQuota({ config: { creditUsagePercent: 10, currentPeriod: { type: "SOMETHING_ELSE", start: "2026-12-04T00:00:00Z", end: "2026-11-27T00:00:00Z" } } });
  assert.equal(backwards[0].name, "Usage");
  assert.equal(backwards[0].resetAt, null);
  assert.equal(backwards[0].windowSeconds, null);
  assert.equal(backwards[0].valueLabel, null);
});

test("Grok product names are trimmed and never read inherited object properties", () => {
  const [window] = parseGrokQuota({ config: { creditUsagePercent: 4, productUsage: [{ product: "toString", usagePercent: 1 }, { product: " GrokBuild ", usagePercent: 2 }, { product: "__proto__", usagePercent: 1 }] } });
  assert.equal(window.valueLabel, "toString 1% · Grok Build 2% · __proto__ 1%");
});

test("Grok rejects impossible calendar dates and offsets instead of rolling them over", () => {
  for (const [start, end] of [["2026-02-31T00:00:00Z", "2026-03-07T00:00:00Z"], ["2026-11-27T24:00:00Z", "2026-12-04T00:00:00Z"],
    ["2026-11-27T00:00:00+24:00", "2026-12-04T00:00:00Z"], ["2026-13-01T00:00:00Z", "2026-12-04T00:00:00Z"], ["2026-11-27T00:00:60Z", "2026-12-04T00:00:00Z"]]) {
    const [window] = parseGrokQuota({ config: { creditUsagePercent: 5, currentPeriod: { type: "USAGE_PERIOD_TYPE_WEEKLY", start, end } } });
    assert.equal(window.resetAt, null, start);
    assert.equal(window.windowStart, null, start);
  }
  const [leap] = parseGrokQuota({ config: { creditUsagePercent: 5, currentPeriod: { type: "USAGE_PERIOD_TYPE_WEEKLY", start: "2028-02-29T00:00:00.123456789+08:00", end: "2028-03-07T00:00:00Z" } } });
  assert.equal(leap.windowStart, "2028-02-28T16:00:00.123Z");
});

test("Grok null, absent, and malformed usage never becomes zero", () => {
  for (const payload of [null, {}, { config: {} }, { config: { creditUsagePercent: null } }, { config: { creditUsagePercent: "3" } }, { config: { creditUsagePercent: Number.NaN } }]) {
    assert.deepEqual(parseGrokQuota(payload), []);
  }
  // Without a subscription flag and a valid period, or with products that report usage, an absent percentage is not
  // read as an empty pool.
  const { currentPeriod } = billing.config;
  for (const config of [{ isUnifiedBillingUser: true }, { currentPeriod }, { isUnifiedBillingUser: "true", currentPeriod },
    { isUnifiedBillingUser: true, currentPeriod: { type: "USAGE_PERIOD_TYPE_WEEKLY" } },
    { isUnifiedBillingUser: true, currentPeriod: { ...currentPeriod, end: "bad" } },
    { isUnifiedBillingUser: true, currentPeriod: { ...currentPeriod, start: currentPeriod.end, end: currentPeriod.start } },
    { isUnifiedBillingUser: true, currentPeriod, productUsage: [{ product: "Cursor", usagePercent: 2 }] },
    { isUnifiedBillingUser: true, currentPeriod, productUsage: [{ product: "Cursor", usagePercent: "0" }] },
    { isUnifiedBillingUser: true, currentPeriod, productUsage: "none" },
    { isUnifiedBillingUser: true, currentPeriod, productUsage: [null] },
    { isUnifiedBillingUser: true, currentPeriod, productUsage: ["bad"] },
    { isUnifiedBillingUser: true, currentPeriod, productUsage: [[]] }]) {
    assert.deepEqual(parseGrokQuota({ config }), [], JSON.stringify(config));
  }
  const products = parseGrokQuota({ config: { creditUsagePercent: 5, productUsage: [{ product: "", usagePercent: 1 }, { product: "Cursor", usagePercent: "2" }, null] } });
  assert.equal(products[0].valueLabel, null);
});

test("Grok credentials come from the CLI login file, pick the newest login, and never expose secrets", async (t) => {
  const root = await home(t);
  const path = join(root, ".grok", "auth.json");
  assert.match((await resolveGrokCredentials({}, now, root)).error!, /missing, unreadable, or invalid/);
  await writeFile(path, JSON.stringify({ "https://auth.x.ai::a": login("FAKE_OLD_TOKEN", "2026-11-27T13:00:00Z"), "https://auth.x.ai::b": login("FAKE_NEW_TOKEN") }));
  const credentials = await resolveGrokCredentials({}, now, root);
  assert.equal(credentials.configured, true);
  assert.equal(credentials.accessToken, "FAKE_NEW_TOKEN");
  assert.doesNotMatch(credentials.identity, /FAKE_|person@example\.com/);
  // A rotated token for the same login is a new identity, so the quota cache never mixes measurements across tokens.
  await writeFile(path, JSON.stringify({ "https://auth.x.ai::b": login("FAKE_ROTATED_TOKEN") }));
  assert.notEqual((await resolveGrokCredentials({}, now, root)).identity, credentials.identity);
  const expired = await resolveGrokCredentials({}, Date.parse("2026-11-27T18:00:00Z"), root);
  assert.equal(expired.errorKind, "authentication");
  assert.equal(expired.configured, true);
  assert.equal(expired.accessToken, undefined);
  assert.match(expired.error!, /expired.*grok login/);
  await writeFile(path, JSON.stringify({ "https://auth.x.ai::b": login("FAKE_TOKEN", "tomorrow") }));
  assert.match((await resolveGrokCredentials({}, now, root)).error!, /expiry metadata is invalid/);
  await writeFile(path, JSON.stringify({ "https://auth.x.ai::b": login("bad token") }));
  assert.equal((await resolveGrokCredentials({}, now, root)).accessToken, undefined);
  await writeFile(path, JSON.stringify({ other: { refresh_token: "x" } }));
  assert.match((await resolveGrokCredentials({}, now, root)).error!, /no grok\.com login/);
  const custom = join(root, "custom.json");
  await writeFile(custom, JSON.stringify({ "https://auth.x.ai::c": login("FAKE_CUSTOM_TOKEN") }));
  assert.equal((await resolveGrokCredentials({ GROK_AUTH_PATH: custom }, now, root)).accessToken, "FAKE_CUSTOM_TOKEN");
  assert.equal((await resolveGrokCredentials({ GROK_AUTH_PATH: "" }, now, root)).errorKind, "configuration");
});

test("Grok requests use the CLI billing endpoint and safe structured failures without exposing secrets", async (t) => {
  const secret = "FAKE_GROK_SECRET";
  const credentials = { configured: true, identity: "private-fingerprint", accessToken: secret };
  let status = 200;
  let body = JSON.stringify(billing);
  let calls = 0;
  let throwNetwork = false;
  const originalVersion = process.env.GROK_CLIENT_VERSION;
  delete process.env.GROK_CLIENT_VERSION;
  t.after(() => { if (originalVersion === undefined) delete process.env.GROK_CLIENT_VERSION; else process.env.GROK_CLIENT_VERSION = originalVersion; });
  t.mock.method(globalThis, "fetch", async (url: string | URL | Request, init?: RequestInit) => {
    calls++;
    assert.equal(String(url), "https://cli-chat-proxy.grok.com/v1/billing?format=credits");
    assert.equal(init?.method ?? "GET", "GET");
    const headers = new Headers(init?.headers);
    assert.equal(headers.get("authorization"), `Bearer ${secret}`);
    assert.equal(headers.get("x-grok-client-version"), process.env.GROK_CLIENT_VERSION ?? "1.0.92");
    assert.equal(init?.redirect, "error");
    assert.ok(init?.signal);
    if (throwNetwork) throw new Error(secret);
    return new Response(body, { status, headers: { "retry-after": "7200" } });
  });
  const ok = await fetchGrok(credentials);
  assert.equal(ok.status, "ok");
  assert.equal(ok.windows[0].usedPercent, 3);
  for (const [code, kind] of [[401, "authentication"], [403, "authentication"], [429, "rate_limit"], [500, "server"], [400, "response"]] as const) {
    status = code;
    body = secret;
    const result = await fetchGrok(credentials);
    assert.equal(result.errorKind, kind);
    assert.ok(result.cooldownUntil! > Date.now() + 7_000_000);
    assert.doesNotMatch(JSON.stringify(result), /FAKE_GROK_SECRET|private-fingerprint|authorization/i);
  }
  status = 200;
  for (const badBody of ["not JSON", "{}", '{"config":{"creditUsagePercent":null}}']) {
    body = badBody;
    assert.equal((await fetchGrok(credentials)).errorKind, "response");
  }
  const { creditUsagePercent: _percent, productUsage: _products, ...fresh } = billing.config;
  body = JSON.stringify({ config: fresh });
  const unused = await fetchGrok(credentials);
  assert.equal(unused.status, "ok");
  assert.equal(unused.windows[0].usedPercent, 0);
  body = JSON.stringify({ config: { isUnifiedBillingUser: false, monthlyLimit: { val: 0 } } });
  assert.match((await fetchGrok(credentials)).error!, /not on The X Subscription/);
  // A response marked outside The X Subscription must not show a 0% pool, even with a usage percentage.
  body = JSON.stringify({ config: { ...billing.config, isUnifiedBillingUser: false, creditUsagePercent: 0 } });
  const outside = await fetchGrok(credentials);
  assert.equal(outside.errorKind, "response");
  assert.deepEqual(outside.windows, []);
  assert.match(outside.error!, /not on The X Subscription/);
  throwNetwork = true;
  const failed = await fetchGrok(credentials);
  assert.equal(failed.errorKind, "network");
  assert.doesNotMatch(JSON.stringify(failed), /FAKE_GROK_SECRET/);
  const before = calls;
  for (const version of ["", "1.0 beta", "x".repeat(65)]) {
    process.env.GROK_CLIENT_VERSION = version;
    assert.equal((await fetchGrok(credentials)).errorKind, "configuration");
  }
  assert.equal((await fetchGrok({ configured: true, identity: "expired", error: "Grok login token has expired", errorKind: "authentication" })).errorKind, "authentication");
  assert.equal(calls, before);
});

test("Grok results flow through the quota cache, keeping stale measurements only for transient failures", async (t) => {
  let status = 200;
  t.mock.method(globalThis, "fetch", async () => new Response(status === 200 ? JSON.stringify(billing) : "{}", { status }));
  const credentials = { configured: true, identity: "grok-identity", accessToken: "FAKE_TOKEN" };
  let time = now;
  const cache = createQuotaCache({ prepare: async () => ({ configured: true, identity: credentials.identity, fetch: () => fetchGrok(credentials) }), now: () => time, ttl: () => 0 });
  assert.equal((await cache.get("grok")).windows[0].usedPercent, 3);
  status = 503;
  time += 1;
  const stale = await cache.get("grok");
  assert.equal(stale.stale, true);
  assert.equal(stale.windows[0].usedPercent, 3);
  status = 401;
  time += 1;
  const rejected = await cache.get("grok");
  assert.equal(rejected.errorKind, "authentication");
  assert.deepEqual(rejected.windows, []);
});

test("an expired Grok login still counts as configured so settings point to renewal, not missing credentials", async (t) => {
  const root = await home(t);
  const path = join(root, "auth.json");
  const original = process.env.GROK_AUTH_PATH;
  t.after(() => { if (original === undefined) delete process.env.GROK_AUTH_PATH; else process.env.GROK_AUTH_PATH = original; });
  process.env.GROK_AUTH_PATH = path;
  assert.equal(await isProviderConfigured("grok"), false);
  await writeFile(path, JSON.stringify({ "https://auth.x.ai::a": login("FAKE_EXPIRED_TOKEN", "2020-01-01T00:00:00Z") }));
  assert.equal(await isProviderConfigured("grok"), true);
  const expired = await resolveGrokCredentials();
  assert.equal(expired.accessToken, undefined);
  assert.equal(expired.errorKind, "authentication");
  await writeFile(path, JSON.stringify({ "https://auth.x.ai::a": login("bad token") }));
  assert.equal(await isProviderConfigured("grok"), false);
});

test("Grok never sends a stored API key to the subscription endpoint and follows the CLI's GROK_HOME lookup", async (t) => {
  const root = await home(t);
  const path = join(root, ".grok", "auth.json");
  const apiKey = { key: "FAKE_API_KEY", auth_mode: "api_key", create_time: "2026-11-27T00:00:00Z" };
  // Alone, or listed first beside a login without a parseable expiry, the API key must not be picked.
  await writeFile(path, JSON.stringify({ "xai::api_key": apiKey }));
  const only = await resolveGrokCredentials({}, now, root);
  assert.equal(only.configured, false);
  assert.equal(only.accessToken, undefined);
  assert.match(only.error!, /no grok\.com login/);
  const { expires_at: _, ...noExpiry } = login("FAKE_OIDC_TOKEN");
  await writeFile(path, JSON.stringify({ "xai::api_key": apiKey, "https://auth.x.ai::a": noExpiry }));
  assert.equal((await resolveGrokCredentials({}, now, root)).accessToken, "FAKE_OIDC_TOKEN");
  // An entry without a refresh token is not an OIDC login either, whatever its auth_mode says.
  await writeFile(path, JSON.stringify({ "https://auth.x.ai::a": { ...login("FAKE_OIDC_TOKEN"), refresh_token: "" } }));
  assert.equal((await resolveGrokCredentials({}, now, root)).accessToken, undefined);
  const grokHome = join(root, "custom-grok-home");
  await mkdir(grokHome);
  await writeFile(join(grokHome, "auth.json"), JSON.stringify({ "https://auth.x.ai::h": login("FAKE_HOME_TOKEN") }));
  const fromHome = await resolveGrokCredentials({ GROK_HOME: grokHome }, now, root);
  assert.equal(fromHome.accessToken, "FAKE_HOME_TOKEN");
  assert.doesNotMatch(fromHome.identity, /FAKE_/);
  // GROK_AUTH_PATH still wins over GROK_HOME, and a blank GROK_HOME falls back to ~/.grok.
  const custom = join(root, "custom.json");
  await writeFile(custom, JSON.stringify({ "https://auth.x.ai::c": login("FAKE_CUSTOM_TOKEN") }));
  assert.equal((await resolveGrokCredentials({ GROK_HOME: grokHome, GROK_AUTH_PATH: custom }, now, root)).accessToken, "FAKE_CUSTOM_TOKEN");
  await writeFile(path, JSON.stringify({ "https://auth.x.ai::a": login("FAKE_DEFAULT_TOKEN") }));
  assert.equal((await resolveGrokCredentials({ GROK_HOME: " " }, now, root)).accessToken, "FAKE_DEFAULT_TOKEN");
});

test("Grok renews an expired login with the CLI on a best-effort basis", async () => {
  const calls: string[] = [];
  const missing = Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" });
  // Prefers $GROK_HOME/bin/grok, then falls back to PATH; a missing binary is not an error.
  assert.equal(await renewGrokLogin({ GROK_HOME: "/opt/grok" }, "/home/u", async (binary, args) => { calls.push(`${binary} ${args.join(" ")}`); throw missing; }), false);
  assert.deepEqual(calls, ["/opt/grok/bin/grok models", "grok models"]);
  calls.length = 0;
  assert.equal(await renewGrokLogin({}, "/home/u", async (binary) => { calls.push(binary); if (binary !== "grok") throw missing; }), true);
  assert.deepEqual(calls, ["/home/u/.grok/bin/grok", "grok"]);
  // Both locations share one deadline: a slow failure at the first leaves only the rest of the budget for the second.
  let clock = 0;
  const timeouts: number[] = [];
  assert.equal(await renewGrokLogin({}, "/home/u", async (_binary, _args, options) => { timeouts.push(options.timeout); clock += 6_000; throw missing; }, 15_000, () => clock), false);
  assert.deepEqual(timeouts, [15_000, 9_000]);
  clock = 0;
  timeouts.length = 0;
  assert.equal(await renewGrokLogin({}, "/home/u", async (_binary, _args, options) => { timeouts.push(options.timeout); clock += 15_000; throw missing; }, 15_000, () => clock), false);
  assert.deepEqual(timeouts, [15_000]);
  // The default budget is 30s.
  clock = 0;
  timeouts.length = 0;
  assert.equal(await renewGrokLogin({}, "/home/u", async (_binary, _args, options) => { timeouts.push(options.timeout); clock += 30_000; throw missing; }, undefined, () => clock), false);
  assert.deepEqual(timeouts, [30_000]);
  // The real runner tolerates a binary that does not exist.
  assert.equal(await renewGrokLogin({ GROK_HOME: "/nonexistent-grok-home", PATH: "/nonexistent-bin" }, "/nonexistent"), false);
});

test("Grok re-reads credentials after one shared, spaced-out renewal", async () => {
  const expired: GrokCredentials = { configured: true, identity: "a", error: "Grok login token has expired", errorKind: "authentication" };
  const fresh: GrokCredentials = { configured: true, identity: "b", accessToken: "FAKE_FRESH_TOKEN" };
  let current = expired;
  let renewals = 0;
  let clock = 0;
  let renewsTo = fresh;
  const resolver = createRenewingGrokResolver({
    resolve: async () => current,
    renew: async () => { renewals++; await new Promise((resolve) => setTimeout(resolve, 5)); current = renewsTo; },
    now: () => clock,
    minIntervalMs: 1_000,
  });
  // Concurrent callers share one renewal and both get the renewed token.
  const [first, second] = await Promise.all([resolver(), resolver()]);
  assert.equal(renewals, 1);
  assert.equal(first.accessToken, "FAKE_FRESH_TOKEN");
  assert.equal(second.accessToken, "FAKE_FRESH_TOKEN");
  // A valid login never renews.
  await resolver();
  assert.equal(renewals, 1);
  // A renewal that cannot help is not retried until the interval passes.
  current = expired;
  renewsTo = expired;
  clock = 2_000;
  assert.equal((await resolver()).errorKind, "authentication");
  assert.equal(renewals, 2);
  clock = 2_500;
  assert.equal((await resolver()).errorKind, "authentication");
  assert.equal(renewals, 2);
  clock = 3_000;
  await resolver();
  assert.equal(renewals, 3);
  // Non-expiry errors, such as a missing file, are returned without renewing.
  current = { configured: false, identity: "c", error: "missing", errorKind: "configuration" };
  clock = 10_000;
  await resolver();
  assert.equal(renewals, 3);
});

test("Grok's CLI runner falls back past a binary that cannot start and kills one that hangs", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "grok-runner-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const grokHome = join(root, "home");
  const pathDir = join(root, "bin");
  await mkdir(join(grokHome, "bin"), { recursive: true });
  await mkdir(pathDir);
  // Present but not executable: EACCES must not count as a run.
  await writeFile(join(grokHome, "bin", "grok"), "#!/bin/sh\nexit 0\n");
  await writeFile(join(pathDir, "grok"), `#!/bin/sh\necho "$@" > "${join(root, "ran")}"\nexit 3\n`);
  await chmod(join(pathDir, "grok"), 0o755);
  assert.equal(await renewGrokLogin({ GROK_HOME: grokHome, PATH: pathDir }, root), true);
  assert.equal((await readFile(join(root, "ran"), "utf8")).trim(), "models");
  // A file in the wrong format runs through glibc's /bin/sh fallback and exits 127; it must not count as a run.
  await writeFile(join(grokHome, "bin", "grok"), "\x7fELF-not-really\n");
  await chmod(join(grokHome, "bin", "grok"), 0o755);
  await rm(join(root, "ran"));
  assert.equal(await renewGrokLogin({ GROK_HOME: grokHome, PATH: pathDir }, root), true);
  assert.equal((await readFile(join(root, "ran"), "utf8")).trim(), "models");
  // A CLI that ignores SIGTERM does not keep the shared renewal pending: the caller stops waiting at the timeout, and
  // the process is killed after the grace period.
  const hang = join(root, "hang");
  const pidFile = join(root, "hang.pid");
  await writeFile(hang, `#!/bin/sh\necho $$ > "${pidFile}"\ntrap '' TERM\nwhile :; do sleep 0.1; done\n`);
  await chmod(hang, 0o755);
  const started = Date.now();
  await runGrokCommand(hang, [], { env: { PATH: process.env.PATH }, timeout: 200, killGraceMs: 200 });
  assert.ok(Date.now() - started < 2_000);
  const pid = Number((await readFile(pidFile, "utf8")).trim());
  let alive = true;
  for (let attempt = 0; attempt < 40 && alive; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    try { process.kill(pid, 0); } catch { alive = false; }
  }
  assert.equal(alive, false);
});
