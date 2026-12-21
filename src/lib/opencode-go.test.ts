import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock, type TestContext } from "node:test";

import {
  fetchOpenCodeGo,
  parseOpenCodeGoConsoleStatus,
  parseOpenCodeGoUsage,
  resolveOpenCodeGoCredentials,
} from "./opencode-go.js";
import { createQuotaCache } from "./quota-cache.js";

const CONSOLE_URL = "https://opencode.ai/console/api/go/status";
const USAGE_URL = "https://opencode.ai/inference/go/v1/usage";
const IMPORT_MIGRATION = "20260805200742_import_legacy_credentials";
const RESET_AT = "2026-12-21T05:00:00Z";

// Node.js releases before 22.13 cannot load node:sqlite, so tests that need a database are skipped there.
const sqlite = await import("node:sqlite").catch(() => null);
const needsSqlite = { skip: sqlite ? false : "requires node:sqlite" };

type Row = { integration: string; value: unknown; active?: number | null; created?: number };
type Reply = { status?: number; body?: unknown } | Error;

async function temporaryDirectory(t: TestContext): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "quota-dashboard-opencode-go-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

/** Writes the parts of OpenCode v2's database that the provider reads. */
function writeDatabase(path: string, rows: Row[], migrations = [IMPORT_MIGRATION]): void {
  assert.ok(sqlite);
  const database = new sqlite.DatabaseSync(path);
  database.exec(`
    DROP TABLE IF EXISTS migration; DROP TABLE IF EXISTS credential;
    CREATE TABLE migration (id TEXT PRIMARY KEY, time_completed INTEGER NOT NULL);
    CREATE TABLE credential (id text PRIMARY KEY, integration_id text, label text NOT NULL, value text NOT NULL,
      connector_id text, method_id text, active integer, time_created integer NOT NULL, time_updated integer NOT NULL);`);
  for (const id of migrations) database.prepare("INSERT INTO migration VALUES (?, 1)").run(id);
  rows.forEach((row, index) => database.prepare("INSERT INTO credential VALUES (?, ?, 'default', ?, NULL, NULL, ?, ?, 1)")
    .run(`cred_${index}`, row.integration, JSON.stringify(row.value), row.active ?? null, row.created ?? index));
  database.close();
}

function signIn(options: { access?: string; orgID?: string; server?: string; expires?: number; accountID?: string } = {}) {
  return { type: "oauth", methodID: "device", refresh: "refresh", access: options.access ?? "oauth-access", expires: options.expires ?? Date.now() + 60_000,
    metadata: { server: options.server ?? "https://opencode.ai/console", accountID: options.accountID ?? "acc_1", orgID: options.orgID ?? "org_01ABC" } };
}

function consoleBody(used = 150, limit = 1000) {
  return { product: "go", access: { meters: { fiveHour: { usedMicroCents: used, limitMicroCents: limit, resetsAt: RESET_AT } } } };
}

/** Answers each request from "<url> <token>" and records it; an unexpected request fails the test. */
function mockFetch(t: TestContext, replies: Record<string, Reply>) {
  const requests: Array<{ url: string; token: string; headers: Headers }> = [];
  mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    const token = (headers.get("authorization") ?? "").replace("Bearer ", "");
    requests.push({ url: String(input), token, headers });
    const reply = replies[`${String(input)} ${token}`];
    if (!reply) return new Response(JSON.stringify({ unexpected: true }), { status: 418 });
    if (reply instanceof Error) throw reply;
    return new Response(JSON.stringify(reply.body ?? null), { status: reply.status ?? 200 });
  });
  t.after(() => mock.restoreAll());
  return requests;
}

test("parses OpenCode Console Go status meters", () => {
  const windows = parseOpenCodeGoConsoleStatus({
    product: "go",
    access: {
      meters: {
        fiveHour: { usedMicroCents: 25_000_000, limitMicroCents: 100_000_000, resetsAt: "2026-12-21T05:00:00Z" },
        week: { usedMicroCents: 1, limitMicroCents: 3, resetsAt: "2026-12-27T00:00:00Z" },
        month: { usedMicroCents: 120, limitMicroCents: 100, resetsAt: 1798761600 },
      },
    },
  });
  assert.deepEqual(
    windows.map((window) => ({
      name: window.name,
      usedPercent: window.usedPercent,
      resetAt: window.resetAt,
      windowSeconds: window.windowSeconds,
    })),
    [
      { name: "5h", usedPercent: 25, resetAt: "2026-12-21T05:00:00.000Z", windowSeconds: 18_000 },
      { name: "weekly", usedPercent: 33.33, resetAt: "2026-12-27T00:00:00.000Z", windowSeconds: 604_800 },
      { name: "monthly", usedPercent: 100, resetAt: "2027-01-01T00:00:00.000Z", windowSeconds: 2_592_000 },
    ],
  );
});

test("ignores malformed OpenCode Console Go meters", () => {
  assert.deepEqual(parseOpenCodeGoConsoleStatus(null), []);
  assert.deepEqual(parseOpenCodeGoConsoleStatus({ access: { meters: { fiveHour: { usedMicroCents: 10, limitMicroCents: 0, resetsAt: "2026-12-21T05:00:00Z" } } } }), []);
  assert.deepEqual(parseOpenCodeGoConsoleStatus({ access: { meters: { fiveHour: { usedMicroCents: -1, limitMicroCents: 100, resetsAt: "2026-12-21T05:00:00Z" } } } }), []);
  assert.deepEqual(parseOpenCodeGoConsoleStatus({ access: { meters: { fiveHour: { usedMicroCents: 10, limitMicroCents: 100, resetsAt: "invalid" } } } }), []);
});

test("parses OpenCode Go usage API windows", () => {
  const windows = parseOpenCodeGoUsage({
    usage: {
      rolling: { percent: 42, resetsAt: "2026-12-21T05:00:00Z" },
      weekly: { percent: 18, resetsAt: "2026-12-27T00:00:00Z" },
      monthly: { percent: 9, resetsAt: "2027-01-01T00:00:00Z" },
    },
  });
  assert.deepEqual(
    windows.map((window) => ({
      name: window.name,
      usedPercent: window.usedPercent,
      resetAt: window.resetAt,
      windowSeconds: window.windowSeconds,
    })),
    [
      { name: "5h", usedPercent: 42, resetAt: "2026-12-21T05:00:00.000Z", windowSeconds: 18_000 },
      { name: "weekly", usedPercent: 18, resetAt: "2026-12-27T00:00:00.000Z", windowSeconds: 604_800 },
      { name: "monthly", usedPercent: 9, resetAt: "2027-01-01T00:00:00.000Z", windowSeconds: 2_592_000 },
    ],
  );
  assert.deepEqual(parseOpenCodeGoUsage({ usage: { rolling: { percent: "unknown", resetsAt: "2026-12-21T05:00:00Z" } } }), []);
});

test("a monthly window starts one calendar month before its reset", () => {
  for (const [resetsAt, windowStart] of [
    ["2027-01-20T15:18:07.000Z", "2026-12-20T15:18:07.000Z"],
    ["2026-12-20T15:18:07.000Z", "2026-11-20T15:18:07.000Z"],
    ["2027-03-20T15:18:07.000Z", "2027-02-20T15:18:07.000Z"],
    ["2027-03-31T15:18:07.000Z", "2027-02-28T15:18:07.000Z"],
    ["2028-03-31T15:18:07.000Z", "2028-02-29T15:18:07.000Z"],
  ] as const) {
    const [usage] = parseOpenCodeGoUsage({ usage: { monthly: { percent: 9, resetsAt } } });
    const [status] = parseOpenCodeGoConsoleStatus({ access: { meters: { month: { usedMicroCents: 9, limitMicroCents: 100, resetsAt } } } });
    for (const window of [usage, status]) {
      assert.equal(window.windowStart, windowStart);
    }
  }
});

test("a Console monthly window starts when its access period does, if that period ends at the reset", () => {
  const resetsAt = "2027-02-28T15:18:07.000Z";
  const month = { usedMicroCents: 9, limitMicroCents: 100, resetsAt };
  const parse = (period: Record<string, unknown>) => parseOpenCodeGoConsoleStatus({ access: { ...period, meters: { month } } })[0];
  const reported = parse({ startsAt: "2027-01-31T15:18:07.000Z", endsAt: resetsAt });
  assert.equal(reported.windowStart, "2027-01-31T15:18:07.000Z");
  // A prorated period can be a week long. The nominal length keeps the browser from taking it for the weekly window.
  const prorated = parse({ startsAt: "2027-02-21T15:18:07.000Z", endsAt: resetsAt });
  assert.equal(prorated.windowStart, "2027-02-21T15:18:07.000Z");
  assert.equal(prorated.windowSeconds, 2_592_000);
  for (const period of [
    { startsAt: "2027-01-31T15:18:07.000Z" },
    { startsAt: "2026-11-30T15:18:07.000Z", endsAt: "2027-11-30T15:18:07.000Z" },
    { startsAt: "2026-02-28T15:18:07.000Z", endsAt: resetsAt },
    { startsAt: resetsAt, endsAt: resetsAt },
    { startsAt: "invalid", endsAt: resetsAt },
  ]) {
    assert.equal(parse(period).windowStart, "2027-01-28T15:18:07.000Z");
  }
});

test("a monthly reset too early to have a start does not discard the other windows", () => {
  const resetsAt = "-271821-04-20T00:00:00.000Z";
  const usage = parseOpenCodeGoUsage({ usage: { weekly: { percent: 2, resetsAt: RESET_AT }, monthly: { percent: 1, resetsAt } } });
  const status = parseOpenCodeGoConsoleStatus({ access: { meters: {
    week: { usedMicroCents: 1, limitMicroCents: 2, resetsAt: RESET_AT }, month: { usedMicroCents: 1, limitMicroCents: 2, resetsAt } } } });
  for (const windows of [usage, status]) {
    assert.deepEqual(windows.map((window) => window.name), ["weekly", "monthly"]);
    assert.equal(windows[1].windowStart, null);
  }
});

test("one out-of-range reset time does not discard the other windows", () => {
  const usage = parseOpenCodeGoUsage({ usage: { rolling: { percent: 1, resetsAt: 1e300 }, weekly: { percent: 2, resetsAt: RESET_AT } } });
  assert.deepEqual(usage.map((window) => window.name), ["weekly"]);
  const status = parseOpenCodeGoConsoleStatus({ access: { meters: {
    fiveHour: { usedMicroCents: 1, limitMicroCents: 2, resetsAt: 1e300 }, week: { usedMicroCents: 1, limitMicroCents: 2, resetsAt: RESET_AT } } } });
  assert.deepEqual(status.map((window) => window.name), ["weekly"]);
});

test("reads the active Console sign-in from OpenCode's database instead of a stale auth.json", needsSqlite, async (t) => {
  const directory = await temporaryDirectory(t);
  const env = { OPENCODE_AUTH_PATH: join(directory, "auth.json") };
  await writeFile(env.OPENCODE_AUTH_PATH, JSON.stringify({ "opencode-go": { type: "api", key: "stale-key" } }));
  writeDatabase(join(directory, "opencode.db"), [
    { integration: "opencode", value: signIn({ access: "selected", orgID: "wrk_01XYZ" }), active: 1, created: 1 },
    { integration: "opencode", value: signIn({ access: "newer-but-inactive" }), active: 0, created: 2 },
    { integration: "openrouter", value: { type: "key", key: "unrelated" }, active: 1 },
  ]);
  const requests = mockFetch(t, { [`${CONSOLE_URL} selected`]: { body: consoleBody() } });

  const credentials = await resolveOpenCodeGoCredentials(env);
  assert.equal(credentials.configured, true);
  assert.equal(credentials.goApiKey, null);
  const fetched = await fetchOpenCodeGo(credentials);
  assert.equal(fetched.status, "ok");
  assert.equal(fetched.windows[0].usedPercent, 15);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].headers.get("x-org-id"), "wrk_01XYZ");
});

test("uses the newest imported credential when OpenCode has not marked one active", needsSqlite, async (t) => {
  const directory = await temporaryDirectory(t);
  writeDatabase(join(directory, "opencode.db"), [
    { integration: "opencode-go", value: { type: "key", key: "newest" }, created: 2 },
    { integration: "opencode-go", value: { type: "key", key: "oldest" }, created: 1 },
  ]);
  const credentials = await resolveOpenCodeGoCredentials({ OPENCODE_AUTH_PATH: join(directory, "auth.json") });
  assert.equal(credentials.goApiKey, "newest");
});

test("does not use auth.json again after the credentials are removed from OpenCode's database", needsSqlite, async (t) => {
  const directory = await temporaryDirectory(t);
  const env = { OPENCODE_AUTH_PATH: join(directory, "auth.json") };
  await writeFile(env.OPENCODE_AUTH_PATH, JSON.stringify({ "opencode-go": { type: "api", key: "stale-key" } }));
  writeDatabase(join(directory, "opencode.db"), []);
  assert.equal((await resolveOpenCodeGoCredentials(env)).configured, false);
});

test("reads API keys from auth.json until OpenCode has imported it, and follows OPENCODE_DB", needsSqlite, async (t) => {
  const directory = await temporaryDirectory(t);
  const env = { OPENCODE_AUTH_PATH: join(directory, "auth.json") };
  assert.equal((await resolveOpenCodeGoCredentials(env)).configured, false);

  await writeFile(env.OPENCODE_AUTH_PATH, JSON.stringify({
    openrouter: { type: "api", key: "unrelated" }, "opencode-go": { type: "api", key: "file-key" },
  }));
  writeDatabase(join(directory, "opencode.db"), [{ integration: "opencode-go", value: { type: "key", key: "not-imported" } }], []);
  const legacy = await resolveOpenCodeGoCredentials(env);
  assert.equal(legacy.goApiKey, "file-key");
  assert.equal(legacy.consoleOAuth, null);

  writeDatabase(join(directory, "other.db"), [{ integration: "opencode-go", value: { type: "key", key: "other-key" } }]);
  assert.equal((await resolveOpenCodeGoCredentials({ ...env, OPENCODE_DB: "other.db" })).goApiKey, "other-key");
});

test("looks in XDG_DATA_HOME unless OPENCODE_AUTH_PATH is set", async (t) => {
  const directory = await temporaryDirectory(t);
  await mkdir(join(directory, "opencode"));
  await writeFile(join(directory, "opencode", "auth.json"), JSON.stringify({ "opencode-go": { type: "api", key: "xdg-key" } }));
  assert.equal((await resolveOpenCodeGoCredentials({ XDG_DATA_HOME: directory })).goApiKey, "xdg-key");
  assert.equal((await resolveOpenCodeGoCredentials({ XDG_DATA_HOME: directory, OPENCODE_AUTH_PATH: join(directory, "auth.json") })).configured, false);
});

test("reports an unreadable OpenCode database instead of using a stale auth.json", async (t) => {
  const directory = await temporaryDirectory(t);
  const env = { OPENCODE_AUTH_PATH: join(directory, "auth.json") };
  await writeFile(env.OPENCODE_AUTH_PATH, JSON.stringify({ "opencode-go": { type: "api", key: "stale-key" } }));
  await writeFile(join(directory, "opencode.db"), "this is not a SQLite database, and is long enough to be checked".repeat(20));
  const requests = mockFetch(t, {});
  const fetched = await fetchOpenCodeGo(await resolveOpenCodeGoCredentials(env));
  assert.equal(fetched.configured, true);
  assert.match(fetched.error ?? "", sqlite ? /database could not be read/ : /requires Node\.js 22\.13/);
  assert.equal(requests.length, 0);
});

test("never sends a credential for another Console server to opencode.ai", needsSqlite, async (t) => {
  const directory = await temporaryDirectory(t);
  const env = { OPENCODE_AUTH_PATH: join(directory, "auth.json") };
  for (const [server, accepted] of [["https://console.example.com", false], ["https://opencode.ai/console/", true], ["https://console.opencode.ai", true]] as const) {
    const key = { type: "key", key: "scoped", metadata: { server } };
    for (const [integration, value] of [["opencode", signIn({ server })], ["opencode", key], ["opencode-go", key]] as const) {
      writeDatabase(join(directory, "opencode.db"), [{ integration, value, active: 1 }]);
      const { consoleOAuth, consoleApiKey, goApiKey } = await resolveOpenCodeGoCredentials(env);
      assert.equal(Boolean(consoleOAuth || consoleApiKey || goApiKey), accepted, `${integration} ${value.type} ${server}`);
    }
  }
  const legacy = { type: "api", key: "scoped", metadata: { server: "https://console.example.com" } };
  await writeFile(env.OPENCODE_AUTH_PATH, JSON.stringify({ opencode: legacy, "opencode-go": legacy }));
  const { consoleApiKey, goApiKey } = await resolveOpenCodeGoCredentials({ ...env, OPENCODE_DB: "absent.db" });
  assert.deepEqual([consoleApiKey, goApiKey], [null, null]);
});

test("does not replace a selected account it cannot use with the separate OpenCode Go key", needsSqlite, async (t) => {
  const directory = await temporaryDirectory(t);
  const env = { OPENCODE_AUTH_PATH: join(directory, "auth.json") };
  const requests = mockFetch(t, { [`${CONSOLE_URL} go-key`]: { body: consoleBody(900) } });
  const go = { integration: "opencode-go", value: { type: "key", key: "go-key" }, active: 1 };
  const server = "https://console.example.com";
  const unusable = [signIn({ server }), { type: "key", key: "scoped", metadata: { server } }, signIn({ orgID: "" }), signIn({ access: "" }), { type: "external" }];
  for (const value of unusable) {
    writeDatabase(join(directory, "opencode.db"), [{ integration: "opencode", value, active: 1 }, go]);
    const fetched = await fetchOpenCodeGo(await resolveOpenCodeGoCredentials(env));
    assert.equal(fetched.configured, true);
    assert.match(fetched.error ?? "", /account selected in OpenCode cannot be used/, JSON.stringify(value));
  }
  await writeFile(env.OPENCODE_AUTH_PATH, JSON.stringify({ opencode: { type: "oauth", access: "no-workspace" }, "opencode-go": { type: "api", key: "go-key" } }));
  assert.match((await fetchOpenCodeGo(await resolveOpenCodeGoCredentials({ ...env, OPENCODE_DB: "absent.db" }))).error ?? "", /cannot be used/);
  assert.equal(requests.length, 0);

  writeDatabase(join(directory, "opencode.db"), [go]);
  assert.equal((await fetchOpenCodeGo(await resolveOpenCodeGoCredentials(env))).windows[0].usedPercent, 90, "a Go key on its own is used");
});

test("prefers OPENCODE_GO_API_KEY over stored credentials and reports when nothing is configured", needsSqlite, async (t) => {
  const directory = await temporaryDirectory(t);
  const env = { OPENCODE_AUTH_PATH: join(directory, "auth.json") };
  writeDatabase(join(directory, "opencode.db"), [{ integration: "opencode", value: signIn(), active: 1 }]);
  const requests = mockFetch(t, { [`${CONSOLE_URL} env-key`]: { body: consoleBody() } });
  assert.equal((await fetchOpenCodeGo(await resolveOpenCodeGoCredentials({ ...env, OPENCODE_GO_API_KEY: "env-key" }))).status, "ok");
  assert.deepEqual(requests.map((request) => request.token), ["env-key"]);

  const missing = await fetchOpenCodeGo(await resolveOpenCodeGoCredentials({ OPENCODE_AUTH_PATH: join(directory, "absent", "auth.json") }));
  assert.equal(missing.configured, false);
  assert.equal(missing.status, "error");
});

test("API keys use Console status first and fall back to the usage API", async (t) => {
  const usage = { usage: { rolling: { status: "ok", percent: 24, resetsAt: RESET_AT } } };
  const requests = mockFetch(t, {
    [`${CONSOLE_URL} precise`]: { body: consoleBody(245) },
    [`${CONSOLE_URL} fallback`]: { status: 401, body: { _tag: "Unauthorized" } }, [`${USAGE_URL} fallback`]: { body: usage },
  });
  const read = async (key: string) => fetchOpenCodeGo(await resolveOpenCodeGoCredentials({ OPENCODE_GO_API_KEY: key }));
  assert.equal((await read("precise")).windows[0].usedPercent, 24.5);
  assert.deepEqual(requests.map((request) => request.url), [CONSOLE_URL]);
  requests.length = 0;
  assert.equal((await read("fallback")).windows[0].usedPercent, 24);
  assert.deepEqual(requests.map((request) => request.url), [CONSOLE_URL, USAGE_URL]);
});

test("explains why an API key was refused", async (t) => {
  const refused = (status: number, body: unknown) => ({ status, body });
  mockFetch(t, {
    [`${USAGE_URL} expired`]: refused(401, { error: { code: "api_key_expired" } }),
    [`${USAGE_URL} invalid`]: refused(401, { error: { type: "AuthError" } }),
    [`${USAGE_URL} uncovered`]: refused(403, { type: "error", error: { type: "EntitlementError", message: "OpenCode Go subscription required." } }),
    [`${USAGE_URL} broken`]: refused(500, null),
  });
  const read = async (key: string) => (await fetchOpenCodeGo(await resolveOpenCodeGoCredentials({ OPENCODE_GO_API_KEY: key }))).error ?? "";
  assert.match(await read("expired"), /API key expired/);
  assert.match(await read("invalid"), /authentication failed/);
  assert.match(await read("uncovered"), /No active OpenCode Go subscription/);
  assert.match(await read("broken"), /HTTP 500/);
});

test("explains why a Console sign-in could not be used", needsSqlite, async (t) => {
  const directory = await temporaryDirectory(t);
  const env = { OPENCODE_AUTH_PATH: join(directory, "auth.json") };
  const read = async (reply: Reply, expires?: number) => {
    writeDatabase(join(directory, "opencode.db"), [{ integration: "opencode", value: signIn({ expires }), active: 1 }]);
    mock.restoreAll();
    const requests = mockFetch(t, { [`${CONSOLE_URL} oauth-access`]: reply });
    const { configured, error } = await fetchOpenCodeGo(await resolveOpenCodeGoCredentials(env));
    assert.equal(configured, true);
    return { error: error ?? "", requests: requests.length };
  };
  const expired = await read({ body: consoleBody() }, 1);
  assert.match(expired.error, /sign-in expired/);
  assert.equal(expired.requests, 0);
  assert.equal((await read({ body: consoleBody() }, 0)).error, "", "0 means the token has no expiry");
  assert.match((await read({ status: 401 })).error, /sign-in expired/);
  assert.match((await read({ status: 502 })).error, /HTTP 502/);
  assert.match((await read({ body: null })).error, /unreadable response/);
  for (const body of [{ product: "free", access: null }, { product: "zen", access: { meters: {} } }, { product: null }, { product: "go", access: null }]) {
    assert.match((await read({ body })).error, /No active OpenCode Go subscription/, JSON.stringify(body));
  }
  for (const body of [{}, [], { access: null }, { product: 1, access: null }, { product: "go" }, { product: "go", access: false }, { product: "go", access: {} }]) {
    assert.match((await read({ body })).error, /unreadable response/, JSON.stringify(body));
  }
  assert.match((await read({ body: { product: "go", access: { meters: {} } } })).error, /could not be parsed/);
});

test("uses the separate OpenCode Go key only when the selected account has no Go subscription", needsSqlite, async (t) => {
  const directory = await temporaryDirectory(t);
  const env = { OPENCODE_AUTH_PATH: join(directory, "auth.json") };
  const go = { integration: "opencode-go", value: { type: "key", key: "go-key" } };
  const read = async (opencode: unknown, replies: Record<string, Reply>) => {
    writeDatabase(join(directory, "opencode.db"), [{ integration: "opencode", value: opencode, active: 1 }, go]);
    mock.restoreAll();
    mockFetch(t, { [`${CONSOLE_URL} go-key`]: { body: consoleBody(500) }, ...replies });
    return fetchOpenCodeGo(await resolveOpenCodeGoCredentials(env));
  };
  const consoleKey = { type: "key", key: "console-key" };
  const uncovered = await read(signIn(), { [`${CONSOLE_URL} oauth-access`]: { body: { product: "free", access: null } } });
  assert.equal(uncovered.windows[0].usedPercent, 50);
  assert.equal((await read(consoleKey, { [`${USAGE_URL} console-key`]: { status: 403 } })).windows[0].usedPercent, 50);

  // Any other failure is reported, because the Go key may show a different account's usage.
  assert.match((await read(signIn({ expires: 1 }), {})).error ?? "", /sign-in expired/);
  assert.match((await read(signIn(), { [`${CONSOLE_URL} oauth-access`]: { status: 401 } })).error ?? "", /sign-in expired/);
  assert.match((await read(signIn(), { [`${CONSOLE_URL} oauth-access`]: { status: 502 } })).error ?? "", /HTTP 502/);
  assert.match((await read(signIn(), { [`${CONSOLE_URL} oauth-access`]: { body: { product: "go" } } })).error ?? "", /unreadable response/);
  assert.match((await read(consoleKey, { [`${USAGE_URL} console-key`]: { status: 401 } })).error ?? "", /authentication failed/);
  assert.match((await read(consoleKey, { [`${USAGE_URL} console-key`]: { status: 500 } })).error ?? "", /HTTP 500/);
});

test("reports a timeout while reading the response as a timeout", needsSqlite, async (t) => {
  const directory = await temporaryDirectory(t);
  const env = { OPENCODE_AUTH_PATH: join(directory, "auth.json") };
  writeDatabase(join(directory, "opencode.db"), [{ integration: "opencode", value: signIn(), active: 1 }]);
  mock.method(globalThis, "fetch", async () => new Response(new ReadableStream({ pull: () => { throw new DOMException("secret marker", "TimeoutError"); } })));
  t.after(() => mock.restoreAll());
  assert.equal((await fetchOpenCodeGo(await resolveOpenCodeGoCredentials(env))).error, "OpenCode Go request timed out");
  assert.equal((await fetchOpenCodeGo(await resolveOpenCodeGoCredentials({ OPENCODE_GO_API_KEY: "slow" }))).error, "OpenCode Go request timed out");
});

test("credentials never appear in the reported error", async (t) => {
  const malformed = await fetchOpenCodeGo(await resolveOpenCodeGoCredentials({ OPENCODE_GO_API_KEY: "secret\nmarker" }));
  assert.equal(malformed.error, "OpenCode Go request failed");

  const timeout = Object.assign(new Error("secret marker"), { name: "TimeoutError" });
  mockFetch(t, { [`${CONSOLE_URL} slow`]: timeout, [`${USAGE_URL} slow`]: timeout });
  assert.equal((await fetchOpenCodeGo(await resolveOpenCodeGoCredentials({ OPENCODE_GO_API_KEY: "slow" }))).error, "OpenCode Go request timed out");
});

test("identity follows the account, so a switched sign-in drops the previous account's cached quota", needsSqlite, async (t) => {
  const directory = await temporaryDirectory(t);
  const env = { OPENCODE_AUTH_PATH: join(directory, "auth.json") };
  const store = (value: unknown) => writeDatabase(join(directory, "opencode.db"), [{ integration: "opencode", value, active: 1 }]);
  mockFetch(t, { [`${CONSOLE_URL} first`]: { body: consoleBody(170) }, [`${CONSOLE_URL} second`]: { body: consoleBody(900) } });
  const cache = createQuotaCache({ prepare: async () => {
    const credentials = await resolveOpenCodeGoCredentials(env);
    return { configured: credentials.configured, identity: credentials.identity, fetch: () => fetchOpenCodeGo(credentials) };
  } });

  store(signIn({ access: "first" }));
  const first = (await resolveOpenCodeGoCredentials(env)).identity;
  assert.equal((await cache.get("opencode-go")).windows[0].usedPercent, 17);

  store(signIn({ access: "renewed" }));
  assert.equal((await resolveOpenCodeGoCredentials(env)).identity, first, "a renewed token is the same account");

  store(signIn({ access: "second", orgID: "org_02DEF" }));
  cache.observe("opencode-go", (await resolveOpenCodeGoCredentials(env)).identity);
  assert.equal((await cache.get("opencode-go")).windows[0].usedPercent, 90);
});
