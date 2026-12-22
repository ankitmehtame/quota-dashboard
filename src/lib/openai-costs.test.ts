import test, { mock } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { environmentWithAdminKeys, fetchApiSpend, holdAdminKeys, parseCostsPage, resolveApiSpend } from "./openai-costs.js";

const now = Date.UTC(2026, 11, 22, 15);
const day = (date: string, ...values: unknown[]) => ({ object: "bucket", start_time: Date.parse(date) / 1000, results: values.map((value) => ({ amount: { value, currency: "usd" } })) });
const config = { adminKey: "sk-admin-SECRET", budgetUsd: 50, budgetName: "CODEX_API_MONTHLY_BUDGET_USD" };

test("the API budget is per account, defaults to $50, and is never guessed from an invalid value", () => {
  const budget = (value?: string) => resolveApiSpend({ CODEX_API_ADMIN_KEY: "key", ...(value === undefined ? {} : { CODEX_API_MONTHLY_BUDGET_USD: value }) }, "CODEX_")?.budgetUsd;
  assert.deepEqual([budget(), budget(" "), budget("120.5")], [50, 50, 120.5]);
  for (const value of ["0", "-5", "$50", "1e3", "abc"]) assert.equal(budget(value), null, value);
  assert.equal(resolveApiSpend({ CODEX_API_MONTHLY_BUDGET_USD: "50", CODEX_API_ADMIN_KEY: " " }, "CODEX_"), null);
});

test("API spend adds up the UTC month and the past year across pages", async (t) => {
  t.after(() => mock.restoreAll());
  const urls: URL[] = [];
  mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    urls.push(new URL(String(input)));
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer sk-admin-SECRET");
    return Response.json(urls.length === 1
      ? { data: [day("2026-01-05", 100), day("2026-11-30", 7)], has_more: true, next_page: "page-2" }
      : { data: [day("2026-12-01", 1.5, "0.5"), day("2026-12-22")], has_more: false, next_page: null });
  });
  const spend = await fetchApiSpend(config, now);
  assert.deepEqual([spend.monthUsd, spend.pastYearUsd, spend.budgetUsd, spend.error], [2, 109, 50, null]);
  assert.deepEqual(urls.map((url) => url.searchParams.get("page")), [null, "page-2"]);
  assert.deepEqual(range(urls[1]), ["2025-12-23", "2026-12-23"]);
});

const range = (url: URL) => ["start_time", "end_time"].map((name) => new Date(Number(url.searchParams.get(name)) * 1000).toISOString().slice(0, 10));

test("API spend covers 365 days, also around a leap day", async (t) => {
  t.after(() => mock.restoreAll());
  let asked: string[] = [];
  mock.method(globalThis, "fetch", async (input: string | URL | Request) => { asked = range(new URL(String(input))); return Response.json({ data: [], has_more: false }); });
  for (const [today, start, end] of [["2028-02-28", "2027-03-01", "2028-02-29"], ["2028-02-29", "2027-03-02", "2028-03-01"], ["2028-03-01", "2027-03-03", "2028-03-02"], ["2029-03-01", "2028-03-02", "2029-03-02"]]) {
    await fetchApiSpend(config, Date.parse(`${today}T23:59:59Z`));
    assert.deepEqual(asked, [start, end], today);
  }
});

test("API spend of exactly the budget is not a float error below it", async (t) => {
  t.after(() => mock.restoreAll());
  // A larger sum has a larger error, and a tiny one is still not zero.
  for (const [costs, total] of [[[12.11, 19.99, 17.9], 50], [[...Array<number>(29).fill(33_333.34), 33_333.14], 1_000_000], [[0.00000001, 0.00000002], 0.00000003]] as Array<[number[], number]>) {
    assert.notEqual(costs.reduce((sum, usd) => sum + usd, 0), total);
    mock.method(globalThis, "fetch", async () => Response.json({ data: costs.map((usd, index) => day(`2026-12-${String(index + 1).padStart(2, "0")}`, usd)), has_more: false }));
    const spend = await fetchApiSpend(config, Date.UTC(2026, 11, 31));
    assert.deepEqual([spend.monthUsd, spend.pastYearUsd], [total, total]);
  }
});

test("API spend read across the end of a month leaves out the next month", async (t) => {
  t.after(() => mock.restoreAll());
  mock.method(globalThis, "fetch", async () => Response.json({ data: [day("2026-12-31", 5), day("2027-01-01", 7)], has_more: false }));
  const spend = await fetchApiSpend(config, Date.parse("2026-12-31T23:59:59.900Z"));
  assert.deepEqual([spend.monthUsd, spend.pastYearUsd], [5, 5]);
});

test("the key and the budget each come from the first prefix that sets them", () => {
  const env = { CODEX_API_ADMIN_KEY: "shared", CODEX_API_MONTHLY_BUDGET_USD: "30" };
  const resolve = (extra: Record<string, string>) => resolveApiSpend({ ...env, ...extra }, "CODEX_ACCOUNT_1_", "CODEX_");
  assert.deepEqual(resolve({}), { adminKey: "shared", budgetUsd: 30, budgetName: "CODEX_API_MONTHLY_BUDGET_USD" });
  assert.deepEqual(resolve({ CODEX_ACCOUNT_1_API_MONTHLY_BUDGET_USD: "80" }), { adminKey: "shared", budgetUsd: 80, budgetName: "CODEX_ACCOUNT_1_API_MONTHLY_BUDGET_USD" });
  assert.deepEqual(resolve({ CODEX_ACCOUNT_1_API_MONTHLY_BUDGET_USD: "oops" }), { adminKey: "shared", budgetUsd: null, budgetName: "CODEX_ACCOUNT_1_API_MONTHLY_BUDGET_USD" });
  assert.equal(resolve({ CODEX_ACCOUNT_1_API_ADMIN_KEY: "own" })?.adminKey, "own");
});

test("held admin keys stay usable but are not in a child process's environment", (t) => {
  const names = ["CODEX_API_ADMIN_KEY", "CODEX_ACCOUNT_12_API_ADMIN_KEY", "CODEX_API_MONTHLY_BUDGET_USD"];
  t.after(() => { for (const name of names) delete process.env[name]; });
  for (const name of names) process.env[name] = "40";
  holdAdminKeys();
  const child = spawnSync(process.execPath, ["-p", "Object.keys(process.env).filter((name) => /^CODEX_.*API_/.test(name)).join()"], { encoding: "utf8" });
  assert.equal(child.stdout.trim(), "CODEX_API_MONTHLY_BUDGET_USD");
  assert.deepEqual(names.map((name) => environmentWithAdminKeys()[name]), ["40", "40", "40"]);
});

test("API spend that cannot be read in full is an error, not a smaller amount", () => {
  assert.equal(parseCostsPage({ data: [day("2026-12-01", 1, null)] }), null);
  assert.equal(parseCostsPage({ data: [{ start_time: 1, results: [{ amount: { value: 1, currency: "eur" } }] }] }), null);
  assert.equal(parseCostsPage({ data: [], has_more: true, next_page: null }), null);
  assert.equal(parseCostsPage({ error: {} }), null);
  for (const has_more of ["true", undefined, null, 1]) assert.equal(parseCostsPage({ data: [day("2026-12-01", 5)], has_more, next_page: "page-2" }), null, String(has_more));
});

test("API spend errors never quote the key, and an invalid budget still shows the spend", async (t) => {
  t.after(() => mock.restoreAll());
  let respond: () => Response = () => new Response("sk-admin-SECRET", { status: 403 });
  mock.method(globalThis, "fetch", async () => respond());
  const read = () => fetchApiSpend(config, now);
  assert.match((await read()).error!, /refused the admin key \(HTTP 403\)/);
  respond = () => new Response("sk-admin-SECRET", { status: 500 });
  assert.equal((await read()).error, "OpenAI costs returned HTTP 500");
  respond = () => { throw new Error("sk-admin-SECRET"); };
  const failed = await read();
  assert.deepEqual([failed.monthUsd, failed.error], [null, "OpenAI costs request failed or timed out"]);
  // A body that stops arriving is a failed request, and one that is not JSON an invalid response.
  respond = () => new Response(new ReadableStream({ start(controller) { controller.error(new DOMException("sk-admin-SECRET", "TimeoutError")); } }));
  assert.equal((await read()).error, "OpenAI costs request failed or timed out");
  respond = () => new Response("<html>");
  assert.equal((await read()).error, "OpenAI costs response was not valid");
  // A cursor that repeats must not loop.
  respond = () => Response.json({ data: [], has_more: true, next_page: "same" });
  assert.equal((await read()).error, "OpenAI costs response was not valid");
  respond = () => Response.json({ data: [day("2026-12-01", 3)], has_more: false });
  const unbudgeted = await fetchApiSpend({ ...config, budgetUsd: null }, now);
  assert.deepEqual([unbudgeted.monthUsd, unbudgeted.error], [3, "CODEX_API_MONTHLY_BUDGET_USD must be an amount above 0"]);
});
