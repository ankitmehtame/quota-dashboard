import test, { mock } from "node:test";
import assert from "node:assert/strict";
import { fetchApiSpend, parseCostsPage, resolveApiSpend } from "./openai-costs.js";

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
  // OpenAI refuses to look back more than a year.
  assert.equal(urls[0].searchParams.get("start_time"), String(Date.UTC(2025, 11, 23) / 1000));
});

test("API spend that cannot be read in full is an error, not a smaller amount", () => {
  assert.equal(parseCostsPage({ data: [day("2026-12-01", 1, null)] }), null);
  assert.equal(parseCostsPage({ data: [{ start_time: 1, results: [{ amount: { value: 1, currency: "eur" } }] }] }), null);
  assert.equal(parseCostsPage({ data: [], has_more: true, next_page: null }), null);
  assert.equal(parseCostsPage({ error: {} }), null);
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
  // A cursor that repeats must not loop.
  respond = () => Response.json({ data: [], has_more: true, next_page: "same" });
  assert.equal((await read()).error, "OpenAI costs response was not valid");
  respond = () => Response.json({ data: [day("2026-12-01", 3)], has_more: false });
  const unbudgeted = await fetchApiSpend({ ...config, budgetUsd: null }, now);
  assert.deepEqual([unbudgeted.monthUsd, unbudgeted.error], [3, "CODEX_API_MONTHLY_BUDGET_USD must be an amount above 0"]);
});
