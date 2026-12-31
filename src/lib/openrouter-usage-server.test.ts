import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:net";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { openRouterKeyHash } from "./openrouter-analytics.js";
import { OpenRouterUsageStore } from "./openrouter-usage-store.js";
import type { UsageRecord } from "./usage.js";

const keyIdOf = (secret: string) => createHash("sha256").update(secret).digest("hex");
type Call = { path: string; authorization: string; body: any };
type UsageBody = { usageSources?: Record<string, { enabled: boolean }>; usageSourceLabels?: Record<string, string>;
  timezone: string; usage: { status: string; error: string | null; records: Array<UsageRecord & { hostId?: string }>; sources?: Array<{ provider: string; complete?: boolean; completeSinceStart?: boolean; lastDateComplete?: boolean; snapshotCoverage?: boolean; error?: string | null }>; sourceLabels: Record<string, string>; byProvider: Array<{ provider: string; costUsd: number }> } };

async function freePort(): Promise<number> {
  const socket = createServer();
  await new Promise<void>((resolve, reject) => socket.once("error", reject).listen(0, "127.0.0.1", resolve));
  const address = socket.address();
  assert.ok(address && typeof address !== "string");
  await new Promise<void>((resolve) => socket.close(() => resolve()));
  return address.port;
}

/** Spawn the real server against a fake OpenRouter analytics endpoint. */
async function harness(env: Record<string, string>, enabledSources: string[] = [], prepare?: (setup: { root: string; setRows: (rows: Record<string, unknown>) => Promise<void> }) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "quota-openrouter-usage-"));
  const home = join(root, "home");
  await mkdir(home);
  const configPath = join(root, "config.json");
  const callsPath = join(root, "calls");
  const rowsPath = join(root, "rows.json");
  const preload = join(root, "preload.mjs");
  await writeFile(callsPath, "");
  await writeFile(rowsPath, "{}");
  await writeFile(configPath, JSON.stringify({
    providers: Object.fromEntries(["claude", "codex", "openrouter", "opencode-go", "ollama"].map((id) => [id, { enabled: false }])),
    usageSources: Object.fromEntries(["codex", "opencode", "hermes", "antigravity"].map((id) => [id, { enabled: enabledSources.includes(id) }])),
  }));
  await writeFile(preload, `
import { appendFileSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
globalThis.fetch = async (url, init) => {
  const path = new URL(String(url)).pathname;
  const headers = new Headers(init?.headers);
  const authorization = headers.get("authorization") ?? "";
  const body = init?.body ? JSON.parse(String(init.body)) : null;
  appendFileSync(process.env.TEST_CALLS_PATH, JSON.stringify({ path, authorization, body }) + "\\n");
  if (new URL(String(url)).origin !== "https://openrouter.ai") throw new Error("Unexpected upstream");
  if (path === "/api/v1/key") return Response.json({ data: { label: "sk-or-v1-UPSTREAM_LABEL", usage: 1, hash: createHash("sha256").update("upstream:" + authorization.slice(7)).digest("hex") } });
  if (path === "/api/v1/analytics/query") {
    if (authorization !== "Bearer MANAGEMENT_SECRET") return new Response("RAW_MANAGEMENT_SECRET", { status: 403 });
    const plans = JSON.parse(readFileSync(process.env.TEST_ROWS_PATH, "utf8"));
    const plan = plans[body.filters[0].value + ":" + body.time_range.start.slice(0, 10)] ?? plans[body.filters[0].value] ?? { data: [] };
    if (plan.status) return new Response("RAW_UPSTREAM_SECRET", { status: plan.status });
    return Response.json({ data: { data: plan.data, metadata: { truncated: Boolean(plan.truncated) } } });
  }
  throw new Error("Unexpected upstream URL");
};
`);
  const setRows = (rows: Record<string, unknown>) => writeFile(rowsPath, JSON.stringify(rows));
  // Runs before the server process exists, so startup jobs always see this state.
  await prepare?.({ root, setRows });
  const port = await freePort();
  const child = spawn(process.execPath, ["--import", preload, fileURLToPath(new URL("../server.js", import.meta.url))], {
    env: { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("OPENROUTER_"))), HOME: home, HOST: "127.0.0.1", PORT: String(port),
      CONFIG_PATH: configPath, OPENCODE_AUTH_PATH: join(root, "missing-auth.json"), USAGE_DATA_DIR: join(root, "usage"), QUOTA_LOG_DIR: join(root, "logs"),
      CCUSAGE_BIN: join(root, "missing-ccusage"), TEST_CALLS_PATH: callsPath, TEST_ROWS_PATH: rowsPath,
      OPENROUTER_MANAGEMENT_API_KEY: "MANAGEMENT_SECRET", ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (chunk: Buffer) => { output += chunk.toString(); });
  child.stderr.on("data", (chunk: Buffer) => { output += chunk.toString(); });
  const responses: string[] = [];
  const api = async (path: string, method = "GET", body?: unknown) => {
    const response = await fetch(`http://127.0.0.1:${port}/api/v1/${path}`, { method,
      ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }) });
    const text = await response.text();
    responses.push(text);
    assert.ok(response.status < 300, `${path}: ${response.status} ${text}`);
    return JSON.parse(text);
  };
  const calls = async (): Promise<Call[]> => (await readFile(callsPath, "utf8")).split("\n").filter(Boolean).map((line) => JSON.parse(line));
  const queries = async () => (await calls()).filter((call) => call.path === "/api/v1/analytics/query");
  const waitFor = async (predicate: () => Promise<boolean>, what: string) => {
    for (let attempt = 0; attempt < 400; attempt++) {
      if (await predicate()) return;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error(`Timed out waiting for ${what}: ${output}`);
  };
  const start = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Server failed to start: ${output}`)), 8000);
    const check = () => { if (output.includes("Quota dashboard listening")) { clearTimeout(timer); resolve(); } };
    child.stdout.on("data", check);
    child.once("exit", (code) => { clearTimeout(timer); reject(new Error(`Server exited ${code}: ${output}`)); });
    check();
  });
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
      child.kill("SIGTERM");
      const timer = setTimeout(() => child.kill("SIGKILL"), 4000);
      await exited;
      clearTimeout(timer);
    }
  };
  const everything = async () => JSON.stringify([responses, output, await readFile(configPath, "utf8"),
    (await Promise.all((await readdir(join(root, "logs")).catch(() => [])).map((name) => readFile(join(root, "logs", name), "utf8")))).join("\n")]);
  return { root, api, calls, queries, waitFor, start, stop, setRows, everything, cleanup: async () => { await stop(); await rm(root, { recursive: true, force: true }); } };
}

const raw = (model: string, cost: number, prompt: number, cached: number, completion: number, reasoning: number) =>
  ({ model, total_usage: cost, tokens_prompt: String(prompt), cached_tokens: String(cached), tokens_completion: String(completion), reasoning_tokens: String(reasoning) });
const localDate = (daysAgo: number, timezone: string) => new Intl.DateTimeFormat("en-CA", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit" }).format(Date.now() - daysAgo * 86_400_000);

test("server collects hot and cold OpenRouter usage per key, groups by label and never exposes secrets or hashes", { timeout: 70_000 }, async () => {
  const timezone = "Asia/Singapore";
  const secrets = { alpha: "ALPHA_SECRET", beta: "BETA_SECRET", gamma: "GAMMA_SECRET", delta: "DELTA_SECRET" };
  const h = await harness({
    USAGE_TIMEZONE: timezone,
    OPENROUTER_KEY_1: secrets.alpha, OPENROUTER_KEY_1_LABEL: "Home",
    OPENROUTER_KEY_2: secrets.beta, OPENROUTER_KEY_2_LABEL: "Home",
    OPENROUTER_KEY_3: secrets.gamma, OPENROUTER_KEY_3_LABEL: "Work",
    OPENROUTER_KEY_4: secrets.delta, OPENROUTER_KEY_4_LABEL: "Idle",
    OPENROUTER_KEY_5: secrets.delta, OPENROUTER_KEY_5_LABEL: "Idle",
    OPENROUTER_INACTIVE_KEYS: "4",
  });
  const seedDate = localDate(5, timezone);
  await h.setRows({
    [keyIdOf(secrets.alpha)]: { data: [raw("model/a", 1, 100, 20, 50, 10)] },
    [keyIdOf(secrets.beta)]: { data: [raw("model/a", 2, 10, 0, 5, 0)] },
    [keyIdOf(secrets.gamma)]: { data: [raw("model/b", 4, 1000, 400, 600, 100)] },
    [keyIdOf(secrets.delta)]: { data: [raw("model/never", 99, 1, 0, 1, 0)] },
  });
  // History of a key that is now inactive, written by an earlier run.
  await new OpenRouterUsageStore(join(h.root, "openrouter-usage")).write(openRouterKeyHash(secrets.delta), seedDate, timezone, [
    { date: seedDate, provider: "openrouter", model: "model/old", inputTokens: 7, cachedInputTokens: 0, cacheCreationTokens: 0, outputTokens: 3, reasoningTokens: 0, costUsd: 0.5, missingPricing: false }]);
  try {
    await h.start;
    // Startup runs the hot collection (today and yesterday) and the cold scheduler's newest missing day, for the three active keys only.
    await h.waitFor(async () => (await h.queries()).length >= 9, "hot and scheduled cold queries");
    await new Promise((resolve) => setTimeout(resolve, 300));
    const startup = await h.queries();
    assert.equal(startup.length, 9);
    const newestFirst = [...new Set(startup.map((call) => call.body.time_range.start))].sort().reverse();
    assert.equal(newestFirst.length, 3);
    const hot = startup.filter((call) => call.body.time_range.start !== newestFirst[2]);
    assert.equal(hot.length, 6);
    assert.equal(startup.filter((call) => call.body.time_range.start === newestFirst[2]).length, 3);
    const wanted = new Set([keyIdOf(secrets.alpha), keyIdOf(secrets.beta), keyIdOf(secrets.gamma)]);
    assert.deepEqual(new Set(hot.map((call) => call.body.filters[0].value)), wanted);
    assert.ok(hot.every((call) => call.authorization === "Bearer MANAGEMENT_SECRET" && call.body.filters[0].field === "api_key_id" && call.body.dimensions[0] === "model"));
    // Singapore local days are 24h windows starting at 16:00Z, not UTC calendar days.
    for (const call of hot) {
      assert.match(call.body.time_range.start, /T16:00:00\.000Z$/);
      assert.equal(Date.parse(call.body.time_range.end) - Date.parse(call.body.time_range.start), 86_400_000);
    }
    const hotStarts = new Set(hot.map((call) => call.body.time_range.start));
    assert.equal(hotStarts.size, 2);
    assert.equal(Math.abs([...hotStarts].map(Date.parse).reduce((a, b) => a - b)), 86_400_000);
    // Analytics key identifiers are derived locally; no key lookup is needed.
    assert.equal((await h.calls()).filter((call) => call.path === "/api/v1/key").length, 0);

    const first = await h.api("usage?days=30") as UsageBody;
    assert.equal(first.timezone, timezone);
    const labels = first.usage.sourceLabels;
    assert.deepEqual(Object.values(labels).sort(), ["Home", "Idle", "Work"]);
    const idOf = (label: string) => Object.entries(labels).find(([, value]) => value === label)![0];
    assert.match(idOf("Home"), /^openrouter-[a-f0-9]{24}$/);
    const byProvider = (label: string) => first.usage.records.filter((record) => record.provider === idOf(label));
    // The two newest dates are the hot window; the third is the day filled by the scheduled cold backfill.
    const newestTwo = (records: UsageRecord[]) => [...records].sort((a, b) => b.date.localeCompare(a.date)).slice(0, 2);
    // Same label combines both keys per date and model; each hot day contributes once.
    const home = byProvider("Home");
    assert.equal(home.length, 3);
    assert.equal(new Set(home.map((record) => record.date)).size, 3);
    assert.ok(home.every((record) => record.model === "model/a" && record.costUsd === 3 && record.inputTokens === 90 && record.cachedInputTokens === 20 && record.outputTokens === 45 && record.reasoningTokens === 10));
    assert.deepEqual(byProvider("Work").map((record) => [record.inputTokens, record.cachedInputTokens, record.outputTokens, record.reasoningTokens]), Array(3).fill([600, 400, 500, 100]));
    // The inactive key's retained history is displayed and it is never queried.
    assert.deepEqual(byProvider("Idle").map((record) => [record.date, record.model, record.costUsd]), [[seedDate, "model/old", 0.5]]);
    assert.ok(!(await h.queries()).some((call) => call.body.filters[0].value === keyIdOf(secrets.delta)));
    // This harness has no ccusage, so the local host reports its own failure; OpenRouter adds none.
    assert.doesNotMatch(first.usage.error ?? "", /OpenRouter/);
    assert.ok(first.usage.records.every((record) => !("hash" in record)));
    const sourceOf = (body: UsageBody, id: string) => body.usage.sources?.find((source) => source.provider === id);
    assert.equal(sourceOf(first, idOf("Home"))?.snapshotCoverage, false);
    assert.equal(sourceOf(first, idOf("Home"))?.complete, false);
    assert.equal(sourceOf(first, idOf("Home"))?.lastDateComplete, true, "older missing dates do not affect the fetched last date");
    const coveredThree = await h.api("usage?days=3") as UsageBody;
    assert.equal(sourceOf(coveredThree, idOf("Home"))?.snapshotCoverage, false);
    assert.equal(sourceOf(coveredThree, idOf("Home"))?.complete, true);
    assert.equal(sourceOf(coveredThree, idOf("Work"))?.complete, true);

    // Repeated dashboard views use stored snapshots; they do not requery OpenRouter.
    const before = (await h.queries()).length;
    await h.api("usage?days=30");
    await h.api("usage?days=7");
    await h.api("dashboard");
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal((await h.queries()).length, before);

    // New sources are enabled by default and persist across config loads, keyed by current labels.
    const providers = await h.api("providers") as UsageBody;
    assert.deepEqual(Object.keys(providers.usageSources!).filter((id) => id.startsWith("openrouter-")).sort(), Object.keys(labels).sort());
    assert.deepEqual(providers.usageSourceLabels, labels);

    // An explicit refresh requeries the hot days. One key failing keeps its previous snapshot and reports a partial status.
    await h.setRows({
      [keyIdOf(secrets.alpha)]: { data: [raw("model/a", 10, 100, 20, 50, 10)] },
      [keyIdOf(secrets.beta)]: { data: [raw("model/a", 20, 10, 0, 5, 0)] },
      [keyIdOf(secrets.gamma)]: { status: 500 },
    });
    await h.api("usage/refresh", "POST");
    await h.waitFor(async () => (await h.queries()).length >= before + 6, "forced refresh");
    await h.waitFor(async () => /could not be refreshed/.test((await h.api("usage?days=30") as UsageBody).usage.error ?? ""), "partial error");
    const partial = await h.api("usage?days=30") as UsageBody;
    assert.equal(partial.usage.status, "partial");
    assert.match(partial.usage.error!, /One or more OpenRouter usage keys could not be refreshed$/);
    const partialThree = await h.api("usage?days=3") as UsageBody;
    assert.equal(sourceOf(partialThree, idOf("Home"))?.complete, true);
    assert.equal(sourceOf(partialThree, idOf("Work"))?.complete, false);
    assert.equal(sourceOf(partialThree, idOf("Home"))?.lastDateComplete, true);
    assert.equal(sourceOf(partialThree, idOf("Work"))?.lastDateComplete, false);
    const partialProvider = (label: string) => partial.usage.records.filter((record) => record.provider === idOf(label));
    assert.ok(newestTwo(partialProvider("Home")).every((record) => record.costUsd === 30));
    assert.ok(partialProvider("Work").length === 3 && partialProvider("Work").every((record) => record.costUsd === 4));

    // A later success of the same job clears the error; an empty successful day is stored as zero.
    await h.setRows({
      [keyIdOf(secrets.alpha)]: { data: [] }, [keyIdOf(secrets.beta)]: { data: [] }, [keyIdOf(secrets.gamma)]: { data: [raw("model/b", 5, 1, 0, 1, 0)] },
    });
    const beforeRecovery = (await h.queries()).length;
    await h.api("usage/refresh", "POST");
    await h.waitFor(async () => (await h.queries()).length >= beforeRecovery + 6, "recovery refresh");
    await h.waitFor(async () => !/OpenRouter/.test((await h.api("usage?days=30") as UsageBody).usage.error ?? ""), "recovered error");
    const recovered = await h.api("usage?days=30") as UsageBody;
    assert.ok(recovered.usage.sourceLabels[idOf("Home")]);
    const recoveredThree = await h.api("usage?days=3") as UsageBody;
    assert.equal(sourceOf(recoveredThree, idOf("Home"))?.complete, true);
    assert.equal(sourceOf(recoveredThree, idOf("Work"))?.complete, true);
    const recoveredHome = recovered.usage.records.filter((record) => record.provider === idOf("Home"));
    assert.equal(recoveredHome.length, 1, "hot days replaced by empty results; only the cold day remains");
    assert.deepEqual(newestTwo(recovered.usage.records.filter((record) => record.provider === idOf("Work"))).map((record) => record.costUsd), [5, 5]);

    // Cold backfill is newest first, covers the requested local days for active keys only, and is queued rather than dropped.
    await h.setRows({ [keyIdOf(secrets.alpha)]: { data: [raw("model/a", 1, 1, 0, 1, 0)] }, [keyIdOf(secrets.beta)]: { data: [] }, [keyIdOf(secrets.gamma)]: { status: 500 } });
    const beforeCold = (await h.queries()).length;
    const older = localDate(20, timezone);
    const oldest = localDate(21, timezone);
    await h.api("usage/cold", "POST", { from: oldest, to: older });
    await h.waitFor(async () => (await h.queries()).length >= beforeCold + 6, "cold queries");
    const cold = (await h.queries()).slice(beforeCold);
    assert.equal(cold.length, 6);
    const starts = [...new Set(cold.map((call) => call.body.time_range.start))];
    assert.equal(starts.length, 2);
    assert.ok(Date.parse(cold[0].body.time_range.start) > Date.parse(cold.at(-1)!.body.time_range.start), "newest day first");
    assert.ok(!cold.some((call) => call.body.filters[0].value === keyIdOf(secrets.delta)));
    await h.waitFor(async () => (await h.api(`usage?days=40`) as UsageBody).usage.records.some((record) => record.date === older && record.provider === idOf("Home")), "cold records");

    // Nothing sensitive crosses any API, log or the saved config: credentials, upstream ids, storage hashes or raw bodies.
    const dump = await h.everything();
    for (const secret of [...Object.values(secrets), "MANAGEMENT_SECRET", "UPSTREAM_LABEL", "RAW_UPSTREAM_SECRET", "RAW_MANAGEMENT_SECRET",
      ...Object.values(secrets).flatMap((value) => [keyIdOf(value), openRouterKeyHash(value)])]) assert.ok(!dump.includes(secret), `leaked ${secret}`);
    assert.doesNotMatch(dump, /sk-or-|Bearer/i);
    const stored = await readdir(join(h.root, "openrouter-usage"));
    assert.deepEqual(stored.sort(), [secrets.alpha, secrets.beta, secrets.gamma, secrets.delta].map(openRouterKeyHash).sort());
  } finally { await h.cleanup(); }
});

test("server does not poll OpenRouter without a management key, keeps retained history and exposes no empty sources", { timeout: 25_000 }, async () => {
  const h = await harness({ USAGE_TIMEZONE: "UTC", OPENROUTER_MANAGEMENT_API_KEY: "", OPENROUTER_KEY_1: "ONLY_SECRET", OPENROUTER_KEY_1_LABEL: "Home" }, ["codex"]);
  try {
    await h.start;
    const usage = await h.api("usage?days=7") as UsageBody;
    await h.api("usage/refresh", "POST");
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.deepEqual(await h.calls(), []);
    assert.deepEqual(usage.usage.sourceLabels, {});
    assert.ok(!JSON.stringify(await h.api("providers")).includes("openrouter-"));
  } finally { await h.cleanup(); }
});

test("cold scheduler advances past a persistently failing key and retries fairly", { timeout: 30_000 }, async () => {
  const h = await harness({ USAGE_TIMEZONE: "UTC", CCUSAGE_DAYS: "5", CCUSAGE_COLD_INTERVAL_MS: "200",
    OPENROUTER_KEY_1: "HEALTHY", OPENROUTER_KEY_1_LABEL: "Healthy", OPENROUTER_KEY_2: "BROKEN", OPENROUTER_KEY_2_LABEL: "Broken" }, ["codex"]);
  await h.setRows({ [keyIdOf("HEALTHY")]: { data: [raw("model", 1, 1, 0, 1, 0)] }, [keyIdOf("BROKEN")]: { status: 500 } });
  try {
    await h.start;
    const coldDates = async () => new Set((await h.queries()).filter((call) => call.body.time_range.start.slice(0, 10) <= localDate(2, "UTC")).map((call) => call.body.time_range.start.slice(0, 10)));
    await h.waitFor(async () => (await coldDates()).size >= 2, "scheduler progress past failing key");
    assert.ok((await coldDates()).size >= 2);
  } finally { await h.cleanup(); }
});

test("historical failures cannot monopolize rolling backfill", { timeout: 30_000 }, async () => {
  const key = keyIdOf("TEST_KEY");
  const h = await harness({ USAGE_TIMEZONE: "UTC", CCUSAGE_DAYS: "6", CCUSAGE_COLD_INTERVAL_MS: "200",
    OPENROUTER_KEY_1: "TEST_KEY", OPENROUTER_KEY_1_LABEL: "Test" }, ["codex"]);
  await h.setRows(Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`${key}:${localDate(10 + i, "UTC")}`, { status: 500 }])));
  try {
    await h.start;
    await h.api("usage/cold", "POST", { from: localDate(14, "UTC"), to: localDate(10, "UTC") });
    await h.waitFor(async () => (await h.queries()).some((call) => call.body.time_range.start.slice(0, 10) === localDate(14, "UTC")), "manual historical failures");
    const count = (await h.queries()).length;
    // One rolling job may already have been queued before the manual range.
    await h.waitFor(async () => (await h.queries()).length >= count + 3, "rolling and historical turns");
    const next = (await h.queries()).slice(count, count + 3).map((call) => call.body.time_range.start.slice(0, 10));
    assert.ok(next.some((date) => date >= localDate(5, "UTC") && date <= localDate(2, "UTC")), `no rolling turn: ${next}`);
    assert.ok(next.some((date) => date <= localDate(10, "UTC")), `no historical turn: ${next}`);
  } finally { await h.cleanup(); }
});

test("incomplete key warning remains visible without retrying settled cold dates", { timeout: 20_000 }, async () => {
  const h = await harness({ USAGE_TIMEZONE: "UTC", CCUSAGE_DAYS: "3", CCUSAGE_COLD_INTERVAL_MS: "200",
    OPENROUTER_KEY_1: "HEALTHY", OPENROUTER_KEY_1_LABEL: "Healthy", OPENROUTER_KEY_2: "INCOMPLETE" }, ["codex"]);
  const date = localDate(2, "UTC");
  try {
    await h.start;
    const coldCount = async () => (await h.queries()).filter((call) => call.body.time_range.start.slice(0, 10) === date).length;
    await h.waitFor(async () => await coldCount() === 1, "settled cold query");
    await new Promise((resolve) => setTimeout(resolve, 3500));
    assert.equal(await coldCount(), 1);
    assert.match((await h.api("usage?days=3") as UsageBody).usage.error ?? "", /OpenRouter usage keys are incomplete/);
  } finally { await h.cleanup(); }
});

test("scheduler retries failed manual dates outside the rolling window", { timeout: 25_000 }, async () => {
  const key = keyIdOf("TEST_KEY");
  const date = localDate(10, "UTC");
  const h = await harness({ USAGE_TIMEZONE: "UTC", CCUSAGE_DAYS: "2", CCUSAGE_COLD_INTERVAL_MS: "200",
    OPENROUTER_KEY_1: "TEST_KEY", OPENROUTER_KEY_1_LABEL: "Test" }, ["codex"]);
  try {
    await h.start;
    await h.setRows({ [`${key}:${date}`]: { status: 500 } });
    await h.api("usage/cold", "POST", { from: date, to: date });
    await h.waitFor(async () => /OpenRouter usage keys could not be refreshed/.test((await h.api("usage?days=15") as UsageBody).usage.error ?? ""), "manual failure");
    assert.doesNotMatch((await h.api("usage?days=3") as UsageBody).usage.error ?? "", /OpenRouter usage keys could not be refreshed/);
    await h.setRows({});
    const count = (await h.queries()).filter((call) => call.body.time_range.start.slice(0, 10) === date).length;
    await h.waitFor(async () => (await h.queries()).filter((call) => call.body.time_range.start.slice(0, 10) === date).length > count, "automatic historical retry");
    await h.waitFor(async () => !/OpenRouter/.test((await h.api("usage?days=15") as UsageBody).usage.error ?? ""), "historical recovery");
  } finally { await h.cleanup(); }
});

test("a full analytics queue reports local backpressure instead of accepting only ccusage", { timeout: 20_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "quota-fast-ccusage-"));
  const binary = join(root, "ccusage");
  await writeFile(binary, '#!/bin/sh\nprintf \'{"daily":[{"date":"%s","agent":"codex","modelBreakdowns":[{"modelName":"model","inputTokens":1,"cost":1}]}]}\\n\' "$(date -u +%F)"\n', { mode: 0o755 });
  const h = await harness({ USAGE_TIMEZONE: "UTC", CCUSAGE_DAYS: "2", CCUSAGE_BIN: binary,
    OPENROUTER_KEY_1: "TEST_KEY", OPENROUTER_KEY_1_LABEL: "Test" }, ["codex"]);
  try {
    await h.start;
    const results = [];
    for (let i = 10; i < 21; i++) {
      const date = localDate(i, "UTC");
      results.push(await h.api("usage/cold", "POST", { from: date, to: date }));
      await new Promise((resolve) => setTimeout(resolve, 80));
    }
    assert.ok(results.some((result) => result.localAccepted === true));
    assert.equal(results[10].localAccepted, false);
    const queued = localDate(10 + results.findIndex((result) => result.localAccepted), "UTC");
    assert.equal((await h.api("usage/cold", "POST", { from: queued, to: queued, mode: "online" })).localAccepted, true);
    assert.match(await h.everything(), /analytics enqueue skipped reason=full/);
  } finally { await h.cleanup(); await rm(root, { recursive: true, force: true }); }
});

test("manual duplicate of scheduled ccusage still queues settled analytics", { timeout: 25_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "quota-slow-ccusage-"));
  const binary = join(root, "ccusage");
  await writeFile(binary, '#!/bin/sh\nsleep 5\nprintf \'{"daily":[]}\\n\'\n', { mode: 0o755 });
  const date = localDate(2, "UTC");
  const h = await harness({ USAGE_TIMEZONE: "UTC", CCUSAGE_DAYS: "3", CCUSAGE_BIN: binary,
    OPENROUTER_KEY_1: "TEST_KEY", OPENROUTER_KEY_1_LABEL: "Test" }, ["codex"]);
  await new OpenRouterUsageStore(join(h.root, "openrouter-usage")).write(openRouterKeyHash("TEST_KEY"), date, "UTC", []);
  try {
    await h.start;
    await h.waitFor(async () => (await h.everything()).includes(`local enqueue range=${date}..${date}`), "scheduled ccusage");
    assert.equal((await h.api("usage/cold", "POST", { from: date, to: date, mode: "offline" })).localAccepted, true);
    await h.waitFor(async () => (await h.queries()).some((call) => call.body.time_range.start.slice(0, 10) === date), "manual analytics refresh");
  } finally { await h.cleanup(); await rm(root, { recursive: true, force: true }); }
});

test("cold failures survive unrelated successes and recover only when the affected date succeeds", { timeout: 35_000 }, async () => {
  const key = keyIdOf("TEST_KEY");
  const failed = localDate(10, "UTC");
  const other = localDate(11, "UTC");
  const h = await harness({ USAGE_TIMEZONE: "UTC", CCUSAGE_DAYS: "2", OPENROUTER_KEY_1: "TEST_KEY", OPENROUTER_KEY_1_LABEL: "Test" }, ["codex"]);
  try {
    await h.start;
    await h.waitFor(async () => (await h.queries()).length >= 2, "startup hot queries");
    await h.setRows({ [`${key}:${failed}`]: { status: 500 } });
    await h.api("usage/cold", "POST", { from: failed, to: failed });
    await h.waitFor(async () => /OpenRouter usage keys could not be refreshed/.test((await h.api("usage?days=15") as UsageBody).usage.error ?? ""), "cold failure");
    const before = (await h.queries()).length;
    await h.api("usage/cold", "POST", { from: other, to: other });
    await h.waitFor(async () => (await h.queries()).length > before, "unrelated cold success");
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.match((await h.api("usage?days=15") as UsageBody).usage.error ?? "", /OpenRouter usage keys could not be refreshed/);
    await h.setRows({});
    const retry = (await h.queries()).length;
    await h.api("usage/cold", "POST", { from: failed, to: failed });
    await h.waitFor(async () => (await h.queries()).length > retry, "same-day retry");
    await h.waitFor(async () => !/OpenRouter/.test((await h.api("usage?days=15") as UsageBody).usage.error ?? ""), "same-day recovery");
  } finally { await h.cleanup(); }
});

test("a successful hot refresh clears a cold failure for the same hot date", { timeout: 25_000 }, async () => {
  const key = keyIdOf("TEST_KEY");
  const today = localDate(0, "UTC");
  const h = await harness({ USAGE_TIMEZONE: "UTC", CCUSAGE_DAYS: "2", OPENROUTER_KEY_1: "TEST_KEY", OPENROUTER_KEY_1_LABEL: "Test" }, ["codex"]);
  try {
    await h.start;
    await h.waitFor(async () => (await h.queries()).length >= 2, "startup hot queries");
    await h.setRows({ [`${key}:${today}`]: { status: 500 } });
    await h.api("usage/cold", "POST", { from: today, to: today });
    await h.waitFor(async () => /OpenRouter usage keys could not be refreshed/.test((await h.api("usage?days=3") as UsageBody).usage.error ?? ""), "cold failure on today");
    await h.setRows({});
    await h.api("usage/refresh", "POST");
    await h.waitFor(async () => !/OpenRouter/.test((await h.api("usage?days=3") as UsageBody).usage.error ?? ""), "hot recovery of today");
  } finally { await h.cleanup(); }
});

test("usage sources say whether OpenRouter usage is complete since its history starts", { timeout: 25_000 }, async () => {
  const key = keyIdOf("TEST_KEY");
  const h = await harness({ USAGE_TIMEZONE: "UTC", OPENROUTER_KEY_1: "TEST_KEY", OPENROUTER_KEY_1_LABEL: "Test" }, ["codex"]);
  const sourceOf = async (days: number, openRouter = true) => (await h.api(`usage?days=${days}`) as UsageBody).usage.sources?.find((source) => source.provider.startsWith("openrouter-") === openRouter);
  try {
    await h.start;
    // Startup fetches today, yesterday and the day before, where the history then starts. The rolling window keeps its
    // default length, over a year, so the earlier days are still to be backfilled.
    await h.waitFor(async () => (await sourceOf(3))?.complete === true, "startup days");
    const longer = await sourceOf(10);
    assert.deepEqual([longer?.complete, longer?.completeSinceStart], [false, true]);
    const codex = await sourceOf(10, false);
    assert.equal(codex?.provider, "codex");
    assert.equal("completeSinceStart" in codex!, false);

    await h.setRows({ [key]: { status: 500 } });
    await h.api("usage/refresh", "POST");
    await h.waitFor(async () => /could not be refreshed/.test((await h.api("usage?days=10") as UsageBody).usage.error ?? ""), "failed refresh");
    assert.equal((await sourceOf(10))?.completeSinceStart, false);
    await h.setRows({});
    // The error shows once one date has failed. A request that comes while the other still runs starts no new refresh.
    await h.waitFor(async () => {
      await h.api("usage/refresh", "POST");
      return (await sourceOf(10))?.completeSinceStart === true;
    }, "recovered refresh");

    // Another day a week back starts the history there, and leaves a gap after it.
    const older = localDate(7, "UTC");
    await h.api("usage/cold", "POST", { from: older, to: older });
    await h.waitFor(async () => (await sourceOf(10))?.completeSinceStart === false, "gap after the start");
  } finally { await h.cleanup(); }
});

test("cold scheduler retries a failed refresh on an already settled cold date and restores label completeness", { timeout: 25_000 }, async () => {
  const workKey = keyIdOf("WORK_KEY");
  const settled = localDate(2, "UTC");
  const h = await harness({
    USAGE_TIMEZONE: "UTC", CCUSAGE_DAYS: "3", CCUSAGE_COLD_INTERVAL_MS: "200",
    OPENROUTER_KEY_1: "HOME_KEY", OPENROUTER_KEY_1_LABEL: "Home",
    OPENROUTER_KEY_2: "WORK_KEY", OPENROUTER_KEY_2_LABEL: "Work",
  }, ["codex"], async ({ root, setRows }) => {
    // Settled snapshots from an earlier run, so no startup cold job can absorb the manual refresh below.
    const store = new OpenRouterUsageStore(join(root, "openrouter-usage"));
    for (const secret of ["HOME_KEY", "WORK_KEY"]) await store.write(openRouterKeyHash(secret), settled, "UTC", []);
    await setRows({ [`${workKey}:${settled}`]: { status: 500 } });
  });
  const idOf = (body: UsageBody, label: string) => Object.entries(body.usage.sourceLabels).find(([, value]) => value === label)![0];
  const completeOf = (body: UsageBody, label: string) => body.usage.sources?.find((source) => source.provider === idOf(body, label))?.complete;
  const settledQueries = async () => (await h.queries()).filter((call) => call.body.time_range.start.slice(0, 10) === settled).length;
  try {
    await h.start;
    await h.waitFor(async () => (await h.queries()).length >= 4, "startup hot queries");
    assert.equal(await settledQueries(), 0, "seeded snapshots leave no startup cold job for the settled date");
    await h.api("usage/cold", "POST", { from: settled, to: settled });
    await h.waitFor(async () => {
      const body = await h.api("usage?days=3") as UsageBody;
      return /OpenRouter usage keys could not be refreshed/.test(body.usage.error ?? "")
        && completeOf(body, "Home") === true && completeOf(body, "Work") === false;
    }, "partial settled cold failure");
    const count = (await h.queries()).filter((call) => call.body.time_range.start.slice(0, 10) === settled).length;
    await h.setRows({});
    await h.waitFor(async () => (await h.queries()).filter((call) => call.body.time_range.start.slice(0, 10) === settled).length > count, "automatic settled cold retry");
    await h.waitFor(async () => {
      const body = await h.api("usage?days=3") as UsageBody;
      return !/OpenRouter/.test(body.usage.error ?? "")
        && completeOf(body, "Home") === true && completeOf(body, "Work") === true;
    }, "settled cold recovery");
  } finally { await h.cleanup(); }
});

test("disabled analytics does not invalidate a cached dashboard during usage polls", { timeout: 25_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "quota-healthy-ccusage-"));
  const binary = join(root, "ccusage");
  await writeFile(binary, '#!/bin/sh\nprintf \'{"daily":[{"date":"%s","agent":"codex","modelBreakdowns":[{"modelName":"model","inputTokens":1,"cost":1}]}]}\\n\' "$(date -u +%F)"\n', { mode: 0o755 });
  const h = await harness({ USAGE_TIMEZONE: "UTC", CCUSAGE_DAYS: "2", CCUSAGE_BIN: binary, OPENROUTER_MANAGEMENT_API_KEY: "", OPENROUTER_KEY_1: "TEST_KEY", OPENROUTER_KEY_1_LABEL: "Test" }, ["codex"]);
  try {
    await h.start;
    await h.waitFor(async () => (await h.api("usage?days=2") as UsageBody).usage.status === "ok", "healthy ccusage");
    await new Promise((resolve) => setTimeout(resolve, 200));
    const first = await h.api("dashboard?days=2");
    await h.api("usage?days=2");
    await new Promise((resolve) => setTimeout(resolve, 200));
    const second = await h.api("dashboard?days=2");
    assert.equal(second.cache.fetchedAt, first.cache.fetchedAt);
    assert.deepEqual(await h.calls(), []);
  } finally { await h.cleanup(); await rm(root, { recursive: true, force: true }); }
});

test("server reports conflicting duplicate labels and invalid selectors as configuration errors without querying", { timeout: 25_000 }, async () => {
  for (const env of <Array<Record<string, string>>>[
    { OPENROUTER_KEY_1: "SAME_SECRET", OPENROUTER_KEY_1_LABEL: "Home", OPENROUTER_KEY_2: "SAME_SECRET", OPENROUTER_KEY_2_LABEL: "Work" },
    { OPENROUTER_KEY_1: "ONE_SECRET", OPENROUTER_KEY_1_LABEL: "Home", OPENROUTER_USAGE_KEYS: "9" },
    { OPENROUTER_KEY_1: "ONE_SECRET", OPENROUTER_KEY_1_LABEL: "Home", OPENROUTER_INACTIVE_KEYS: "nope" },
  ]) {
    const h = await harness({ USAGE_TIMEZONE: "UTC", ...env }, ["codex"]);
    try {
      await h.start;
      const usage = await h.api("usage?days=7") as UsageBody;
      await h.api("usage/refresh", "POST");
      await new Promise((resolve) => setTimeout(resolve, 500));
      assert.deepEqual(await h.calls(), []);
      assert.deepEqual(usage.usage.sourceLabels, {});
      assert.ok(!JSON.stringify(usage).includes("SECRET"));
      assert.doesNotMatch(await h.everything(), /ONE_SECRET|SAME_SECRET/);
    } finally { await h.cleanup(); }
  }
});
