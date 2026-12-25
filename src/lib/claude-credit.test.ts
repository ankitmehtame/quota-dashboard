import test, { mock } from "node:test";
import assert from "node:assert/strict";
import { createApiCreditReader, creditPeriod, fetchApiCredit, parseCreditCostPage, resolveApiCredit } from "./claude-credit.js";

const RESET = "2027-01-01T03:07:00Z";
const now = Date.parse("2026-12-25T04:30:00Z");
const config = { adminKey: "sk-ant-admin01-SECRET", creditUsd: 100, resetsAt: Date.parse(RESET) };
const costs = (amounts: unknown[], extra: Record<string, unknown> = {}) => ({ data: amounts.map((amount) => ({ cost: { amount, currency: "USD" } })), has_more: false, next_page: null, data_refreshed_at: "2026-12-25T02:57:08Z", ...extra });

test("the credit defaults to $100, and neither setting is guessed from an invalid value", () => {
  const resolve = (extra: Record<string, string>) => resolveApiCredit({ CLAUDE_API_ADMIN_KEY: "key", CLAUDE_API_CREDIT_RESETS_AT: RESET, ...extra });
  assert.deepEqual(resolve({}), { adminKey: "key", creditUsd: 100, resetsAt: Date.parse(RESET) });
  assert.equal(resolve({ CLAUDE_API_MONTHLY_CREDIT_USD: "200" })?.creditUsd, 200);
  for (const value of ["0", "-5", "$100", "abc"]) assert.equal(resolve({ CLAUDE_API_MONTHLY_CREDIT_USD: value })?.creditUsd, null, value);
  assert.equal(resolve({ CLAUDE_API_CREDIT_RESETS_AT: "2027-01-01T08:37:00+05:30" })?.resetsAt, Date.parse(RESET));
  for (const value of ["", "2027-01-01", "2027-01-01T03:07:00", "2027-02-30T00:00:00Z", "2027-13-01T00:00:00Z", "2027-01-01T25:00:00Z", "Jan 1, 2027"]) assert.equal(resolve({ CLAUDE_API_CREDIT_RESETS_AT: value })?.resetsAt, null, value);
  assert.equal(resolveApiCredit({ CLAUDE_API_ADMIN_KEY: " ", CLAUDE_API_CREDIT_RESETS_AT: RESET }), null);
});

test("the period moves on monthly from the known reset, also from the end of a month", () => {
  const period = (reset: string, at: string) => { const { start, end } = creditPeriod(Date.parse(reset), Date.parse(at)); return [start, end].map((time) => new Date(time).toISOString().slice(0, 16)); };
  assert.deepEqual(period(RESET, "2026-12-25T00:00:00Z"), ["2026-12-01T03:07", "2027-01-01T03:07"]);
  assert.deepEqual(period(RESET, "2027-01-01T03:06:59Z"), ["2026-12-01T03:07", "2027-01-01T03:07"]);
  assert.deepEqual(period(RESET, RESET), ["2027-01-01T03:07", "2027-02-01T03:07"]);
  assert.deepEqual(period(RESET, "2028-06-01T00:00:00Z"), ["2028-05-01T03:07", "2028-06-01T03:07"]);
  assert.deepEqual(period("2027-01-31T10:00:00Z", "2027-02-10T00:00:00Z"), ["2027-01-31T10:00", "2027-02-28T10:00"]);
  assert.deepEqual(period("2027-01-31T10:00:00Z", "2027-03-01T00:00:00Z"), ["2027-02-28T10:00", "2027-03-31T10:00"]);
  assert.deepEqual(period("2028-01-31T10:00:00Z", "2028-02-29T10:00:00Z"), ["2028-02-29T10:00", "2028-03-31T10:00"]);
});

test("the spend adds up cents since the last reset across pages", async (t) => {
  t.after(() => mock.restoreAll());
  const urls: URL[] = [];
  mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    urls.push(new URL(String(input)));
    const headers = new Headers(init?.headers);
    assert.deepEqual([headers.get("x-api-key"), headers.get("anthropic-beta")], ["sk-ant-admin01-SECRET", "analytics-usage-cost-2026-08-24"]);
    return Response.json(urls.length === 1 ? costs(["1211.000000", "1999.000000"], { has_more: true, next_page: "page-2" }) : costs(["1790.000000"]));
  });
  const credit = await fetchApiCredit(config, now);
  assert.deepEqual(credit, { creditUsd: 100, spentUsd: 50, periodStart: "2026-12-01T03:07:00.000Z", resetsAt: "2027-01-01T03:07:00.000Z",
    dataAt: "2026-12-25T02:57:08.000Z", fetchedAt: "2026-12-25T04:30:00.000Z", error: null });
  assert.deepEqual(urls.map((url) => ["starting_at", "ending_at", "page"].map((name) => url.searchParams.get(name))),
    [["2026-12-01T03:00:00.000Z", "2026-12-25T04:00:00.000Z", null], ["2026-12-01T03:00:00.000Z", "2026-12-25T04:00:00.000Z", "page-2"]]);
});

test("no rows is zero spend only once data from after the reset has arrived", async (t) => {
  t.after(() => mock.restoreAll());
  let refreshed: string | null = "2026-12-25T02:57:08Z";
  const request = mock.method(globalThis, "fetch", async () => Response.json(costs([], { data_refreshed_at: refreshed })));
  const read = async (at = now) => { const { spentUsd, error } = await fetchApiCredit(config, at); return [spentUsd, error]; };
  assert.deepEqual(await read(), [0, null]);
  refreshed = null;
  assert.deepEqual(await read(), [null, null]);
  refreshed = "2026-12-01T01:00:00Z";
  assert.deepEqual(await read(Date.parse("2026-12-01T05:00:00Z")), [null, null]);
  // The reset's own hour rounds down to an empty range, which the API would refuse.
  const calls = request.mock.callCount();
  assert.deepEqual(await read(Date.parse("2026-12-01T03:30:00Z")), [null, null]);
  assert.equal(request.mock.callCount(), calls);
});

test("costs that cannot be read in full are an error, not a smaller amount", () => {
  for (const amount of [null, "", "abc", 12]) assert.equal(parseCreditCostPage(costs(["100", amount])), null, String(amount));
  assert.equal(parseCreditCostPage({ ...costs([]), data: [{ cost: { amount: "1", currency: "EUR" } }] }), null);
  assert.equal(parseCreditCostPage(costs([], { has_more: true })), null);
  assert.equal(parseCreditCostPage(costs([], { has_more: undefined })), null);
  assert.equal(parseCreditCostPage(costs([], { data_refreshed_at: undefined })), null);
  assert.equal(parseCreditCostPage({ error: {} }), null);
});

test("credit errors never quote the key, and an invalid setting says which one", async (t) => {
  t.after(() => mock.restoreAll());
  let respond: () => Response = () => new Response("sk-ant-admin01-SECRET", { status: 401 });
  const request = mock.method(globalThis, "fetch", async () => respond());
  const error = async (extra = {}) => (await fetchApiCredit({ ...config, ...extra }, now)).error;
  assert.match((await error())!, /refused the admin key \(HTTP 401\)/);
  respond = () => new Response("sk-ant-admin01-SECRET", { status: 500 });
  assert.equal(await error(), "Anthropic costs returned HTTP 500");
  respond = () => { throw new Error("sk-ant-admin01-SECRET"); };
  assert.equal(await error(), "Anthropic costs request failed or timed out");
  respond = () => new Response("<html>");
  assert.equal(await error(), "Anthropic costs response was not valid");
  respond = () => Response.json(costs([], { has_more: true, next_page: "same" }));
  assert.equal(await error(), "Anthropic costs response was not valid");
  respond = () => Response.json(costs(["300"]));
  const noCredit = await fetchApiCredit({ ...config, creditUsd: null }, now);
  assert.deepEqual([noCredit.spentUsd, noCredit.error], [3, "CLAUDE_API_MONTHLY_CREDIT_USD must be an amount above 0"]);
  const calls = request.mock.callCount();
  assert.match((await error({ resetsAt: null }))!, /^CLAUDE_API_CREDIT_RESETS_AT must be/);
  assert.equal(request.mock.callCount(), calls);
});

test("the credit is read hourly, sooner after a failure or a reset, and a failure keeps the period's amount", async (t) => {
  t.after(() => mock.restoreAll());
  let time = Date.parse("2027-01-01T01:00:00Z");
  let respond = () => Response.json(costs(["500"], { data_refreshed_at: "2027-01-01T00:00:00Z" }));
  const request = mock.method(globalThis, "fetch", async () => respond());
  const read = createApiCreditReader(() => config, () => time);
  const minutes = (count: number) => { time += count * 60_000; };
  const [first, second] = await Promise.all([read(), read()]);
  assert.deepEqual([first, request.mock.callCount()], [second, 1]);
  minutes(59); await read();
  assert.equal(request.mock.callCount(), 1);
  respond = () => new Response(null, { status: 500 });
  minutes(1);
  const failed = await read();
  assert.deepEqual([failed?.spentUsd, failed?.fetchedAt, failed?.error], [5, first?.fetchedAt, "Anthropic costs returned HTTP 500"]);
  minutes(4); await read();
  assert.equal(request.mock.callCount(), 2);
  minutes(1); await read();
  assert.equal(request.mock.callCount(), 3);
  // 03:05, two minutes before the reset: the next read does not wait the hour, nor keep the old period's amount.
  time = Date.parse("2027-01-01T03:05:00Z");
  respond = () => Response.json(costs(["700"], { data_refreshed_at: "2027-01-01T03:00:00Z" }));
  assert.equal((await read())?.spentUsd, 7);
  minutes(2);
  const next = await read();
  assert.deepEqual([next?.spentUsd, next?.periodStart], [null, "2027-01-01T03:07:00.000Z"]);
  assert.equal(await createApiCreditReader(() => null)(), undefined);
});
