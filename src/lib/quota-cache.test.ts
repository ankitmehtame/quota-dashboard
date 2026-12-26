import test from "node:test";
import assert from "node:assert/strict";
import { createQuotaCache, type QuotaAttempt } from "./quota-cache.js";
import { type ProviderResult, usageWindow } from "./core.js";

const start = Date.parse("2026-10-16T12:00:00Z");
const success = (): ProviderResult => ({ configured: true, status: "ok", error: null, fetchedAt: new Date(start).toISOString(), windows: [usageWindow({ name: "5-hour", usedPercent: 12.5 })] });
const failure = (errorKind: ProviderResult["errorKind"], cooldownUntil?: number): ProviderResult => ({
  configured: errorKind !== "configuration", status: "error", error: "safe error", errorKind, cooldownUntil, fetchedAt: new Date(start + 1000).toISOString(), windows: [],
});
function harness() {
  let time = start;
  let identity = "source-A:private-token-hash-A";
  let value = success();
  let calls = 0;
  let changes = 0;
  const cache = createQuotaCache({ now: () => time, onChange: () => changes++, prepare: async () => ({ configured: value.configured, identity, fetch: async () => { calls++; return value; } }) });
  return { cache, setTime: (next: number) => { time = next; }, setIdentity: (next: string) => { identity = next; }, setValue: (next: ProviderResult) => { value = next; },
    calls: () => calls, changes: () => changes };
}

test("Claude TTL is 300 seconds, existing defaults and configured TTLs remain independent", async () => {
  const h = harness();
  await h.cache.get("claude");
  assert.equal(h.cache.expiresAt("claude"), start + 300_000);
  h.setTime(start + 299_999);
  assert.equal((await h.cache.get("claude")).cached, true);
  assert.equal(h.calls(), 1);
  h.setTime(start + 300_000);
  assert.equal((await h.cache.get("claude")).cached, undefined);
  assert.equal(h.calls(), 2);
  await h.cache.get("codex");
  h.setTime(start + 420_000);
  await h.cache.get("codex");
  assert.equal(h.calls(), 4);
  let calls = 0;
  let now = start;
  const custom = createQuotaCache({ now: () => now, ttl: (id) => id === "claude" ? 300_000 : 42_000,
    prepare: async () => ({ configured: true, fetch: async () => { calls++; return success(); } }) });
  await custom.get("ollama");
  now += 41_999;
  await custom.get("ollama");
  assert.equal(calls, 1);
  now++;
  await custom.get("ollama");
  assert.equal(calls, 2);
  const uncached = createQuotaCache({ ttl: () => 0, prepare: async () => ({ configured: true, fetch: async () => { calls++; return success(); } }) });
  await uncached.get("ollama");
  await uncached.get("ollama");
  assert.equal(calls, 4);
});

test("concurrent requests share the whole pipeline, including forced and provider-test requests", async () => {
  let calls = 0;
  let release!: (value: ProviderResult) => void;
  const deferred = new Promise<ProviderResult>((resolve) => { release = resolve; });
  const cache = createQuotaCache({ prepare: async () => ({ configured: true, fetch: () => { calls++; return deferred; } }) });
  const a = cache.get("claude");
  const b = cache.get("claude", true);
  const c = cache.get("claude");
  assert.equal(a, b);
  assert.equal(a, c);
  release(success());
  const values = await Promise.all([a, b, c]);
  assert.equal(calls, 1);
  assert.equal(values[0], values[1]);
  assert.equal(values[1], values[2]);
});

test("synchronous throws and rejected promises are safe, clean up, and allow later retry", async () => {
  for (const sync of [true, false]) {
    let shouldFail = true;
    let calls = 0;
    const cache = createQuotaCache({ prepare: async () => ({ configured: false, fetch: () => {
      calls++;
      if (shouldFail) { if (sync) throw new Error("RAW_TOKEN_SECRET"); return Promise.reject(new Error("RAW_TOKEN_SECRET")); }
      return Promise.resolve(success());
    } }) });
    const results = await Promise.all([cache.get("claude"), cache.get("claude", true)]);
    assert.equal(calls, 1);
    assert.equal(results[0].configured, false);
    assert.equal(results[0].errorKind, "internal");
    assert.doesNotMatch(JSON.stringify(results), /RAW_TOKEN_SECRET/);
    shouldFail = false;
    assert.equal((await cache.get("claude", true)).status, "ok");
    assert.equal(calls, 2);
  }
  const resolverError = createQuotaCache({ prepare: async () => { throw new Error("PRIVATE_PATH"); } });
  assert.equal((await resolverError.get("claude")).configured, false);
  assert.doesNotMatch(JSON.stringify(await resolverError.get("claude")), /PRIVATE_PATH/);
});

test("repeated transient failures retain original measurement time, never an old error or cooldown", async () => {
  const h = harness();
  await h.cache.get("claude");
  for (const kind of ["network", "server", "rate_limit"] as const) {
    h.setValue(failure(kind));
    const result = await h.cache.get("claude", true);
    assert.equal(result.status, "error");
    assert.equal(result.errorKind, kind);
    assert.equal(result.error, "safe error");
    assert.equal(result.stale, true);
    assert.equal(result.fetchedAt, new Date(start).toISOString());
    assert.equal(result.windows[0].usedPercent, 12.5);
    if (kind === "rate_limit") assert.equal(result.cooldownUntil, start + 300_000);
  }
});

test("auth, configuration, schema, and internal errors clear retained success", async () => {
  for (const kind of ["authentication", "configuration", "response", "internal"] as const) {
    const h = harness();
    await h.cache.get("claude");
    h.setValue(failure(kind));
    const rejected = await h.cache.get("claude", true);
    assert.deepEqual(rejected.windows, []);
    assert.equal(rejected.configured, kind !== "configuration");
    h.setValue(failure("network"));
    const network = await h.cache.get("claude", true);
    assert.deepEqual(network.windows, []);
    assert.notEqual(network.stale, true);
  }
});

test("429 fallback backoff caps at one hour, force cannot bypass it, expiry does not add a TTL", async () => {
  const h = harness();
  h.setValue(failure("rate_limit"));
  let time = start;
  for (const delay of [300_000, 600_000, 1_200_000, 2_400_000, 3_600_000, 3_600_000]) {
    h.setTime(time);
    const result = await h.cache.get("claude", true);
    assert.equal(result.cooldownUntil, time + delay);
    assert.equal(h.cache.expiresAt("claude"), time + delay);
    const calls = h.calls();
    h.setTime(time + delay - 1);
    assert.equal((await h.cache.get("claude", true)).cached, true);
    await h.cache.get("claude");
    assert.equal(h.calls(), calls);
    time += delay;
  }
  h.setTime(time);
  h.setValue(success());
  assert.equal((await h.cache.get("claude")).status, "ok");
  h.setValue(failure("rate_limit"));
  assert.equal((await h.cache.get("claude", true)).cooldownUntil, time + 300_000);
});

test("server Retry-After longer than fallback is honored, including auth and success responses", async () => {
  for (const kind of ["rate_limit", "authentication", "server", undefined] as const) {
    const h = harness();
    h.setValue(kind ? failure(kind, start + 7_200_000) : { ...success(), cooldownUntil: start + 7_200_000 });
    const first = await h.cache.get("claude");
    assert.equal(first.cooldownUntil, start + 7_200_000);
    if (kind) assert.equal(first.errorKind, kind);
    h.setTime(start + 7_199_999);
    assert.equal((await h.cache.get("claude", true)).cached, true);
    assert.equal(h.calls(), 1);
    h.setTime(start + 7_200_000);
    h.setValue(success());
    assert.equal((await h.cache.get("claude")).status, "ok");
    assert.equal(h.calls(), 2);
  }
});

test("zero and past cooldowns use 429 fallback, but do not impose a cooldown for other failures", async () => {
  for (const deadline of [undefined, start, start - 1000]) {
    const h = harness();
    h.setValue(failure("rate_limit", deadline));
    assert.equal((await h.cache.get("claude")).cooldownUntil, start + 300_000);
    const other = harness();
    other.setValue(failure("server", deadline));
    await other.cache.get("claude");
    await other.cache.get("claude", true);
    assert.equal(other.calls(), 2);
  }
});

test("credential changes clear quota and invalidate aggregate snapshots without exposing identity", async () => {
  for (const identity of ["source-B:private-token-hash-A", "source-A:private-token-hash-B"]) {
    const h = harness();
    await h.cache.get("claude");
    const oldChanges = h.changes();
    h.setIdentity(identity);
    h.setValue(failure("network"));
    const result = await h.cache.get("claude", true);
    assert.deepEqual(result.windows, []);
    assert.notEqual(result.stale, true);
    assert.ok(h.changes() > oldChanges);
    assert.doesNotMatch(JSON.stringify(result), /source-|private-token-hash|identity/);
  }
});

test("late invalidated requests cannot restore quota or delete a newer in-flight request", async () => {
  const releases: Array<(value: ProviderResult) => void> = [];
  let identity = "old";
  const cache = createQuotaCache({ prepare: async (): Promise<QuotaAttempt> => ({ configured: true, identity,
    fetch: () => new Promise((resolve) => releases.push(resolve)) }) });
  const old = cache.get("claude");
  // Drain the prepare and fetch microtasks without any wall-clock sleeps.
  await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
  cache.invalidate("claude");
  identity = "new";
  const newer = cache.get("claude", true);
  await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
  assert.equal(releases.length, 2);
  releases[0](success());
  assert.deepEqual((await old).windows, []);
  assert.equal(cache.get("claude", true), newer);
  releases[1]({ ...success(), windows: [usageWindow({ name: "Weekly", usedPercent: 80 })] });
  await newer;
  assert.equal((await cache.get("claude")).windows[0].usedPercent, 80);
});

test("changing credentials or toggling a provider cannot erase a cooldown", async () => {
  const h = harness();
  await h.cache.get("claude");
  h.setValue(failure("rate_limit"));
  await h.cache.get("claude", true);
  h.setIdentity("new-source:new-hash");
  h.cache.invalidate("claude");
  const result = await h.cache.get("claude", true);
  assert.equal(h.calls(), 2);
  assert.deepEqual(result.windows, []);
  assert.equal(result.cooldownUntil, start + 300_000);
  h.setTime(start + 300_000);
  h.setValue(failure("network"));
  assert.deepEqual((await h.cache.get("claude")).windows, []);
  assert.equal(h.calls(), 3);
});

test("settings credential observations invalidate old snapshots and preserve cooldown diagnostics", async () => {
  const h = harness();
  const live = await h.cache.get("claude");
  const cached = await h.cache.get("claude");
  assert.equal(h.cache.isCurrent("claude", live), true);
  assert.equal(h.cache.isCurrent("claude", cached), true);
  const changes = h.changes();
  h.setIdentity("source-B:private-token-hash-B");
  h.cache.observe("claude", "source-B:private-token-hash-B");
  assert.equal(h.cache.isCurrent("claude", live), false);
  assert.equal(h.cache.isCurrent("claude", cached), false);
  assert.ok(h.changes() > changes);
  h.setValue(failure("network"));
  assert.deepEqual((await h.cache.get("claude")).windows, []);
  h.setValue(success());
  await h.cache.get("claude", true);
  h.setValue(failure("rate_limit"));
  await h.cache.get("claude", true);
  h.cache.observe("claude", "source-B:private-token-hash-B", failure("authentication"));
  const auth = await h.cache.get("claude", true);
  assert.equal(auth.errorKind, "authentication");
  assert.deepEqual(auth.windows, []);
  assert.equal(auth.cooldownUntil, start + 300_000);
  assert.equal(auth.cached, true);
});

test("invalidating a successful response with Retry-After cannot report cached success for another account", async () => {
  const h = harness();
  h.setValue({ ...success(), cooldownUntil: start + 600_000 });
  await h.cache.get("claude");
  h.cache.observe("claude", "new-source:new-token");
  const paused = await h.cache.get("claude", true);
  assert.equal(paused.status, "error");
  assert.deepEqual(paused.windows, []);
  assert.equal(paused.cooldownUntil, start + 600_000);
  assert.equal(h.calls(), 1);
});

test("cached and stale results drop reset grants that expired while being served", async () => {
  const h = harness();
  const grant = (id: string, expiresAt: string | null) => ({ id, title: id, description: null, expiresAt });
  h.setValue({ ...success(), resetCredits: [grant("soon", new Date(start + 60_000).toISOString()), grant("later", new Date(start + 3_600_000).toISOString()), grant("unknown", null)] });
  assert.equal((await h.cache.get("claude")).resetCredits?.length, 3);
  h.setTime(start + 120_000);
  assert.deepEqual((await h.cache.get("claude")).resetCredits?.map((credit) => credit.id), ["later", "unknown"]);
  h.setTime(start + 301_000);
  h.setValue(failure("server"));
  const stale = await h.cache.get("claude");
  assert.equal(stale.stale, true);
  assert.deepEqual(stale.resetCredits?.map((credit) => credit.id), ["later", "unknown"]);
  h.setTime(start + 3_700_000);
  assert.deepEqual((await h.cache.get("claude", true)).resetCredits?.map((credit) => credit.id), ["unknown"]);
});

test("settings observations during a slow request never fail it and never serve another account", async () => {
  let identity = "source:renewed-token";
  let calls = 0;
  let changes = 0;
  let value = success();
  const gate = () => { let release!: () => void; const promise = new Promise<void>((resolve) => { release = resolve; }); return { promise, release }; };
  let prepareGate = gate();
  let fetchGate = gate();
  // prepare stands in for a credential renewal that takes a while before the request reads its credentials.
  const cache = createQuotaCache({ onChange: () => changes++, prepare: async () => {
    await prepareGate.promise;
    return { configured: true, identity, fetch: async () => { calls++; await fetchGate.promise; return value; } };
  } });
  // Cold cache: settings reads the expired token before the renewal; a fresh read confirms the request's credentials.
  const first = cache.get("grok");
  cache.observe("grok", "source:expired-token");
  prepareGate.release();
  fetchGate.release();
  const kept = await first;
  assert.equal(kept.status, "ok");
  assert.equal(cache.isCurrent("grok", kept), true);
  assert.equal(calls, 1);
  // Settings reads the renewed token before the request finishes: same credentials, so the result is kept.
  prepareGate = gate();
  fetchGate = gate();
  const second = cache.get("grok", true);
  prepareGate.release();
  await new Promise((resolve) => setImmediate(resolve));
  cache.observe("grok", "source:renewed-token");
  fetchGate.release();
  assert.equal((await second).status, "ok");
  // Another account is seen after the request read its credentials: the old snapshot is cleared at once, and the
  // request's result is dropped instead of being served or cached for the new account.
  prepareGate = gate();
  fetchGate = gate();
  const snapshot = await cache.get("grok");
  const third = cache.get("grok", true);
  prepareGate.release();
  await new Promise((resolve) => setImmediate(resolve));
  const before = changes;
  identity = "source:other-account";
  cache.observe("grok", "source:other-account");
  assert.equal(cache.isCurrent("grok", snapshot), false);
  assert.ok(changes > before);
  fetchGate.release();
  const dropped = await third;
  assert.equal(dropped.status, "error");
  assert.equal(cache.isCurrent("grok", dropped), false);
  // The request read account A while settings saw B in the meantime: a fresh read shows B, so A's result is dropped.
  identity = "source:account-a";
  prepareGate = gate();
  fetchGate = gate();
  const fifth = cache.get("grok", true);
  cache.observe("grok", "source:account-b");
  prepareGate.release();
  await new Promise((resolve) => setImmediate(resolve));
  identity = "source:account-b";
  fetchGate.release();
  const replaced = await fifth;
  assert.equal(replaced.status, "error");
  assert.equal(cache.isCurrent("grok", replaced), false);
  const fetched = calls;
  assert.equal((await cache.get("grok")).status, "ok");
  assert.equal(calls, fetched + 1);
  // A credential failure seen by settings for the request's own credentials is superseded by the request's own result,
  // which used those credentials.
  prepareGate = gate();
  fetchGate = gate();
  const fourth = cache.get("grok", true);
  prepareGate.release();
  await new Promise((resolve) => setImmediate(resolve));
  cache.observe("grok", "source:account-b", failure("authentication"));
  fetchGate.release();
  const own = await fourth;
  assert.equal(own.status, "ok");
  assert.equal(cache.isCurrent("grok", own), true);
});

test("a fresh credential read decides conflicts, even over a late settings read, and never renews", async () => {
  let identity = "source:account-a";
  let prepares = 0;
  let releaseFetch!: () => void;
  const fetchGate = new Promise<void>((resolve) => { releaseFetch = resolve; });
  let releaseIdentify!: () => void;
  const identifyGate = new Promise<void>((resolve) => { releaseIdentify = resolve; });
  let identifying!: () => void;
  const identifyStarted = new Promise<void>((resolve) => { identifying = resolve; });
  const cache = createQuotaCache({
    prepare: async () => { prepares++; return { configured: true, identity, fetch: async () => { await fetchGate; return success(); } }; },
    // Stands in for a plain credential read: it must be used instead of prepare(), which may renew.
    identify: async () => { identifying(); await identifyGate; return identity; },
  });
  const request = cache.get("grok");
  await new Promise((resolve) => setImmediate(resolve));
  // The file switches to B and settings sees it; then a delayed settings read of A lands during the confirmation.
  identity = "source:account-b";
  cache.observe("grok", "source:account-b");
  releaseFetch();
  await identifyStarted;
  cache.observe("grok", "source:account-a");
  releaseIdentify();
  const result = await request;
  assert.equal(result.status, "error");
  assert.equal(cache.isCurrent("grok", result), false);
  assert.equal(prepares, 1);
});

test("a credential failure observed for other credentials before the request read valid ones is not kept", async () => {
  let identity = "source:missing";
  let releasePrepare!: () => void;
  const prepareGate = new Promise<void>((resolve) => { releasePrepare = resolve; });
  const cache = createQuotaCache({
    prepare: async () => { await prepareGate; return { configured: true, identity, fetch: async () => success() }; },
    identify: async () => identity,
  });
  const request = cache.get("grok");
  cache.observe("grok", "source:missing", failure("configuration"));
  identity = "source:valid-token";
  releasePrepare();
  const result = await request;
  assert.equal(result.status, "ok");
  assert.equal(cache.isCurrent("grok", result), true);
  assert.equal((await cache.get("grok")).status, "ok");
});

test("only a fresh read decides: delayed old-account reads and transient failures cannot win", async () => {
  let identity = "source:account-a";
  let releaseFetch!: () => void;
  let fetchGate = new Promise<void>((resolve) => { releaseFetch = resolve; });
  let identifyHook: () => void = () => {};
  const cache = createQuotaCache({
    prepare: async () => ({ configured: true, identity, fetch: async () => { await fetchGate; return success(); } }),
    identify: async () => { identifyHook(); return identity; },
  });
  // Settings sees B, then a delayed read of the old file reports A before confirmation starts: the fresh read shows B.
  const request = cache.get("grok");
  await new Promise((resolve) => setImmediate(resolve));
  identity = "source:account-b";
  cache.observe("grok", "source:account-b");
  cache.observe("grok", "source:account-a");
  releaseFetch();
  const dropped = await request;
  assert.equal(dropped.status, "error");
  assert.equal(cache.isCurrent("grok", dropped), false);
  // A transient missing-file failure observed during confirmation drops the result but is not cached: the next
  // request reads B again and succeeds.
  fetchGate = new Promise<void>((resolve) => { releaseFetch = resolve; });
  const next = cache.get("grok", true);
  await new Promise((resolve) => setImmediate(resolve));
  cache.observe("grok", "source:account-b");
  identifyHook = () => { identifyHook = () => {}; cache.observe("grok", "source:missing", failure("configuration")); };
  releaseFetch();
  const interrupted = await next;
  assert.notEqual(interrupted.errorKind, "configuration");
  assert.equal(cache.isCurrent("grok", interrupted), false);
  const healthy = await cache.get("grok");
  assert.equal(healthy.status, "ok");
  assert.equal(cache.isCurrent("grok", healthy), true);
  // The confirmation read A just before an atomic swap, and settings saw B while it ran: A's result is dropped.
  identity = "source:account-a";
  fetchGate = new Promise<void>((resolve) => { releaseFetch = resolve; });
  const swapped = cache.get("grok", true);
  await new Promise((resolve) => setImmediate(resolve));
  cache.observe("grok", "source:account-a-renewed");
  identifyHook = () => { identifyHook = () => {}; cache.observe("grok", "source:account-b"); };
  releaseFetch();
  const restored = await swapped;
  assert.equal(restored.status, "error");
  assert.equal(cache.isCurrent("grok", restored), false);
});

test("a delayed read of the old account cannot hide a newer observation from the decision", async () => {
  let identity = "source:account-a";
  let releaseFetch!: () => void;
  const fetchGate = new Promise<void>((resolve) => { releaseFetch = resolve; });
  let fetches = 0;
  const cache = createQuotaCache({
    prepare: async () => ({ configured: true, identity, fetch: async () => { fetches++; await fetchGate; return success(); } }),
    // The confirming read opened A's file before the swap, like a delayed settings read in another tab.
    identify: async () => "source:account-a",
  });
  const request = cache.get("grok");
  await new Promise((resolve) => setImmediate(resolve));
  identity = "source:account-b";
  cache.observe("grok", "source:account-b");
  cache.observe("grok", "source:account-a");
  releaseFetch();
  const result = await request;
  assert.equal(result.status, "error");
  assert.equal(cache.isCurrent("grok", result), false);
  // Nothing of A's was cached: the next request fetches again instead of serving A.
  await cache.get("grok");
  assert.equal(fetches, 2);
});

test("a repaired login seen after a failure for the same credentials keeps the result", async () => {
  let releaseFetch!: () => void;
  const fetchGate = new Promise<void>((resolve) => { releaseFetch = resolve; });
  const cache = createQuotaCache({
    prepare: async () => ({ configured: true, identity: "source:token", fetch: async () => { await fetchGate; return success(); } }),
    identify: async () => "source:token",
  });
  const request = cache.get("grok");
  await new Promise((resolve) => setImmediate(resolve));
  cache.observe("grok", "source:token", failure("configuration"));
  cache.observe("grok", "source:token");
  releaseFetch();
  const result = await request;
  assert.equal(result.status, "ok");
  assert.equal(cache.isCurrent("grok", result), true);
  assert.equal((await cache.get("grok")).status, "ok");
});

test("clearing a Codex snapshot during a cooldown also clears what it says about OpenCode's account", async () => {
  const h = harness();
  h.setValue({ ...failure("rate_limit", start + 600_000), codexAccounts: [], openCodeAccountUnlisted: true });
  assert.equal((await h.cache.get("codex")).openCodeAccountUnlisted, true);
  h.cache.invalidate("codex");
  const cleared = await h.cache.get("codex");
  assert.deepEqual([cleared.codexAccounts, cleared.openCodeAccountUnlisted], [undefined, undefined]);
});

test("each Codex account's reset credits are dropped once they expire, without changing the cached result", async () => {
  const h = harness();
  const resetCredits = [{ id: "soon", title: "Soon", description: null, expiresAt: new Date(start + 60_000).toISOString() }, { id: "open", title: "Open", description: null, expiresAt: null }];
  const { configured, status, error, fetchedAt, windows } = success();
  const value = { ...success(), codexAccounts: [{ id: "default", label: "Default", configured, status, error, fetchedAt, windows, resetCredits }] };
  h.setValue(value);
  await h.cache.get("codex");
  const ids = async () => (await h.cache.get("codex")).codexAccounts?.[0].resetCredits?.map((credit) => credit.id);
  assert.deepEqual(await ids(), ["soon", "open"]);
  h.setTime(start + 60_000);
  assert.deepEqual(await ids(), ["open"]);
  assert.equal(value.codexAccounts[0].resetCredits.length, 2);
  assert.equal(h.calls(), 1);
});

test("onResult receives each live result once, and never a cached or dropped one", async () => {
  let release!: () => void;
  let wait = Promise.resolve();
  const seen: ProviderResult[] = [];
  const cache = createQuotaCache({ now: () => start, onResult: (_id, value) => seen.push(value),
    prepare: async () => ({ configured: true, identity: "A", fetch: async () => { await wait; return success(); } }) });
  const [value] = await Promise.all([cache.get("claude"), cache.get("claude", true)]);
  await cache.get("claude");
  assert.deepEqual(seen, [value]);
  wait = new Promise((resolve) => { release = resolve; });
  const dropped = cache.get("claude", true);
  await new Promise((resolve) => setImmediate(resolve));
  cache.invalidate("claude");
  release();
  await dropped;
  assert.equal(seen.length, 1);
  // An account change seen during a request drops its result.
  wait = new Promise((resolve) => { release = resolve; });
  const conflicted = cache.get("claude", true);
  await new Promise((resolve) => setImmediate(resolve));
  cache.observe("claude", "B");
  release();
  await conflicted;
  assert.equal(seen.length, 1);
});

test("a throwing onResult does not fail the request", async () => {
  const cache = createQuotaCache({ onResult: () => { throw new Error("observer"); }, prepare: async () => ({ configured: true, fetch: async () => success() }) });
  assert.equal((await cache.get("claude")).status, "ok");
});
