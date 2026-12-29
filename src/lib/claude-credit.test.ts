import test, { mock } from "node:test";
import assert from "node:assert/strict";
import type { ApiCredit, ProviderResult } from "./core.js";
import { createApiCreditReader, creditCostRanges, creditPeriod, fetchApiCredit, liveQuotas, parseCreditCostPage, resolveApiCredit } from "./claude-credit.js";

const RESET = "2027-01-01T03:07:00Z";
const now = Date.parse("2026-12-25T04:30:00Z");
const config = { adminKey: "sk-ant-admin01-SECRET", creditUsd: 100, resetsAt: Date.parse(RESET) };
const costs = (amounts: unknown[], extra: Record<string, unknown> = {}) => ({ data: amounts.map((amount) => ({ group: { product: "messages_api" }, cost: { amount, currency: "USD" } })), has_more: false, next_page: null, data_refreshed_at: "2026-12-25T02:57:08Z", ...extra });

test("the credit defaults to $100, and neither setting is guessed from an invalid value", () => {
  const resolve = (extra: Record<string, string>) => resolveApiCredit({ CLAUDE_API_ADMIN_KEY: "key", CLAUDE_API_CREDIT_RESETS_AT: RESET, ...extra });
  assert.deepEqual(resolve({}), { adminKey: "key", creditUsd: 100, resetsAt: Date.parse(RESET) });
  assert.equal(resolve({ CLAUDE_API_MONTHLY_CREDIT_USD: "200" })?.creditUsd, 200);
  for (const value of ["0", "-5", "$100", "abc"]) assert.equal(resolve({ CLAUDE_API_MONTHLY_CREDIT_USD: value })?.creditUsd, null, value);
  assert.equal(resolve({ CLAUDE_API_CREDIT_RESETS_AT: "2027-01-01T08:37:00+05:30" })?.resetsAt, Date.parse(RESET));
  assert.equal(resolve({ CLAUDE_API_CREDIT_RESETS_AT: "2027-01-01T03:07:40.5Z" })?.resetsAt, Date.parse("2027-01-01T03:07:40.500Z"));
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
  // Rounding this reset up to the minute would make it the 31st, and move February's almost a day early.
  assert.deepEqual(period("2027-01-30T23:59:40Z", "2027-02-28T12:00:00Z"), ["2027-01-30T23:59", "2027-02-28T23:59"]);
  assert.deepEqual(period("2028-01-31T10:00:00Z", "2028-02-29T10:00:00Z"), ["2028-02-29T10:00", "2028-03-31T10:00"]);
});

/** The ranges asked for, answered with `answer`. */
function mockCosts(answer: (url: URL) => unknown): URL[] {
  const urls: URL[] = [];
  mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    urls.push(url);
    const headers = new Headers(init?.headers);
    assert.deepEqual([headers.get("x-api-key"), headers.get("anthropic-beta")], ["sk-ant-admin01-SECRET", "analytics-usage-cost-2026-08-24"]);
    return Response.json(answer(url));
  });
  return urls;
}
const byMinute = (url: URL) => url.searchParams.get("time_bucket_width") === "1m";

test("the spend adds up cents since the exact minute of the last reset, across pages and without what the credit does not cover", async (t) => {
  t.after(() => mock.restoreAll());
  const claudeCode = { group: { product: "claude_code" }, cost: { amount: "9900.000000", currency: "USD" } };
  const cowork = { group: { product: "cowork" }, cost: { amount: "700", currency: "USD" } };
  const unattributed = { group: { product: null }, cost: { amount: "790.000000", currency: "USD" } };
  // The older range is served from an older export, which still covers all of it.
  const urls = mockCosts((url) => byMinute(url) ? costs(["1000.000000"], { data_refreshed_at: "2026-12-24T09:05:22Z" })
    : url.searchParams.get("page") ? { ...costs([]), data: [unattributed, claudeCode, cowork] } : costs(["1211.000000", "1999.000000"], { has_more: true, next_page: "page-2" }));
  const credit = await fetchApiCredit(config, now);
  assert.deepEqual(credit, { creditUsd: 100, spentUsd: 50, periodStart: "2026-12-01T03:07:00.000Z", resetsAt: "2027-01-01T03:07:00.000Z",
    dataAt: "2026-12-25T02:57:08.000Z", fetchedAt: "2026-12-25T04:30:00.000Z", error: null });
  assert.deepEqual(urls.map((url) => ["starting_at", "ending_at", "time_bucket_width", "group_by[]", "page"].map((name) => url.searchParams.get(name))), [
    ["2026-12-01T03:07:00.000Z", "2026-12-01T04:00:00.000Z", "1m", "product", null],
    ["2026-12-01T04:00:00.000Z", "2026-12-25T04:00:00.000Z", null, "product", null],
    ["2026-12-01T04:00:00.000Z", "2026-12-25T04:00:00.000Z", null, "product", "page-2"]]);
});

test("the ranges never start before the reset, and a request has no empty range", () => {
  const ranges = (start: string, at: string) => creditCostRanges(Date.parse(start), Date.parse(at)).map((range) => [...[range.from, range.to].map((time) => new Date(time).toISOString().slice(11, 16)), range.byMinute]);
  assert.deepEqual(ranges("2026-12-01T03:07:00Z", "2026-12-01T03:07:40Z"), []);
  assert.deepEqual(ranges("2026-12-01T03:07:00Z", "2026-12-01T03:30:00Z"), [["03:07", "03:30", true]]);
  assert.deepEqual(ranges("2026-12-01T03:07:00Z", "2026-12-01T05:30:00Z"), [["03:07", "04:00", true], ["04:00", "05:00", false]]);
  assert.deepEqual(ranges("2026-12-01T03:07:40.5Z", "2026-12-01T05:30:00Z"), [["03:08", "04:00", true], ["04:00", "05:00", false]]);
  assert.deepEqual(ranges("2026-12-01T03:59:40Z", "2026-12-01T05:30:00Z"), [["04:00", "05:00", false]]);
  assert.deepEqual(ranges("2026-12-01T03:00:00Z", "2026-12-01T03:30:00Z"), []);
  assert.deepEqual(ranges("2026-12-01T03:00:00Z", "2026-12-01T05:30:00Z"), [["03:00", "05:00", false]]);
});

test("the total stops where the data does, when a range is incomplete or has no data yet", async (t) => {
  t.after(() => mock.restoreAll());
  mockCosts((url) => byMinute(url) ? costs(["100"], { data_refreshed_at: "2026-12-01T03:30:00Z" }) : costs(["8000"], { data_refreshed_at: "2026-12-01T06:00:00Z" }));
  const { spentUsd, dataAt } = await fetchApiCredit(config, Date.parse("2026-12-01T07:00:00Z"));
  assert.deepEqual([spentUsd, dataAt], [1, "2026-12-01T03:30:00.000Z"]);
  mock.restoreAll();
  mockCosts((url) => byMinute(url) ? costs(["100"], { data_refreshed_at: "2026-12-01T04:05:00Z" }) : costs(["500"], { data_refreshed_at: "2026-12-01T03:55:00Z" }));
  const later = await fetchApiCredit(config, Date.parse("2026-12-01T07:00:00Z"));
  assert.deepEqual([later.spentUsd, later.dataAt], [1, "2026-12-01T04:00:00.000Z"]);
});

test("pages from different exports are as recent as the older one", async (t) => {
  t.after(() => mock.restoreAll());
  mockCosts((url) => byMinute(url) || url.searchParams.get("page") ? costs(["100"], { data_refreshed_at: "2026-12-25T03:00:00Z" })
    : costs(["100"], { data_refreshed_at: "2026-12-25T01:00:00Z", has_more: true, next_page: "page-2" }));
  const { spentUsd, dataAt } = await fetchApiCredit(config, now);
  assert.deepEqual([spentUsd, dataAt], [3, "2026-12-25T01:00:00.000Z"]);
});

test("data that ends in the minute of a reset with seconds is not data for the new period", async (t) => {
  t.after(() => mock.restoreAll());
  mockCosts(() => costs([], { data_refreshed_at: "2027-01-30T23:59:50Z" }));
  const { spentUsd, periodStart, resetsAt } = await fetchApiCredit({ ...config, resetsAt: Date.parse("2027-01-30T23:59:40Z") }, Date.parse("2027-01-31T02:00:00Z"));
  assert.deepEqual([spentUsd, periodStart, resetsAt], [null, "2027-01-30T23:59:40.000Z", "2027-02-28T23:59:40.000Z"]);
});

test("no rows is zero spend only once data from after the reset has arrived", async (t) => {
  t.after(() => mock.restoreAll());
  let refreshed: string | null = "2026-12-25T02:57:08Z";
  const urls = mockCosts(() => costs([], { data_refreshed_at: refreshed }));
  const read = async (at: string) => { const { spentUsd, dataAt, error } = await fetchApiCredit(config, Date.parse(at)); return [spentUsd, dataAt, error]; };
  assert.deepEqual(await read("2026-12-25T04:30:00Z"), [0, "2026-12-25T02:57:08.000Z", null]);
  refreshed = null;
  assert.deepEqual(await read("2026-12-25T04:30:00Z"), [null, null, null]);
  refreshed = "2026-12-01T03:01:00Z";
  assert.deepEqual(await read("2026-12-01T05:00:00Z"), [null, null, null]);
  // Data that ends in the reset's hour is not claimed to reach further, nor past what was asked for.
  refreshed = "2026-12-01T03:40:00Z";
  assert.deepEqual(await read("2026-12-01T05:30:00Z"), [0, "2026-12-01T03:40:00.000Z", null]);
  refreshed = "2026-12-01T05:20:00Z";
  assert.deepEqual(await read("2026-12-01T05:30:00Z"), [0, "2026-12-01T05:00:00.000Z", null]);
  const calls = urls.length;
  assert.deepEqual(await read("2026-12-01T03:07:30Z"), [null, null, null]);
  assert.equal(urls.length, calls);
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
  const calls = request.mock.callCount();
  assert.match((await error({ resetsAt: null }))!, /^CLAUDE_API_CREDIT_RESETS_AT must be/);
  assert.equal(request.mock.callCount(), calls);
});

/** A reader on a clock at `at`, with how many cost reads it made. Each read of this period asks for two ranges. */
function clockedReader(at: string, settings = config) {
  const clock = { time: Date.parse(at), respond: () => Response.json(costs(["250"])), minutes(count: number) { this.time += count * 60_000; } };
  const request = mock.method(globalThis, "fetch", async () => clock.respond());
  return { clock, calls: () => request.mock.callCount(), read: createApiCreditReader(() => settings, () => clock.time) };
}

test("the credit is read hourly, and a failure keeps the period's amount and is retried sooner", async (t) => {
  t.after(() => mock.restoreAll());
  const { clock, calls, read } = clockedReader("2026-12-25T04:30:00Z");
  const [first, second] = await Promise.all([read(), read()]);
  assert.deepEqual([first, first?.spentUsd, calls()], [second, 5, 2]);
  assert.equal(first?.nextReadAt, "2026-12-25T05:30:00.000Z");
  clock.minutes(59); await read();
  assert.equal(calls(), 2);
  clock.respond = () => new Response(null, { status: 500 });
  clock.minutes(1);
  const failed = await read();
  assert.deepEqual([failed?.spentUsd, failed?.fetchedAt, failed?.error, calls()], [5, first?.fetchedAt, "Anthropic costs returned HTTP 500", 4]);
  assert.equal(failed?.nextReadAt, "2026-12-25T05:35:00.000Z");
  clock.minutes(4); await read();
  assert.equal(calls(), 4);
  clock.minutes(1); await read();
  assert.equal(calls(), 6);
  assert.equal(await createApiCreditReader(() => null)(), undefined);
});

test("a reset ends the hour early, and its unknown spend is read again after 15 minutes without keeping the old amount", async (t) => {
  t.after(() => mock.restoreAll());
  const { clock, calls, read } = clockedReader("2027-01-01T03:05:00Z");
  const before = await read();
  assert.deepEqual([before?.spentUsd, before?.nextReadAt], [5, "2027-01-01T03:07:00.000Z"]);
  clock.minutes(2);
  const next = await read();
  assert.deepEqual([next?.spentUsd, next?.periodStart, next?.error], [null, "2027-01-01T03:07:00.000Z", null]);
  assert.equal(calls(), 2, "there is no range to ask for yet");
  clock.respond = () => Response.json(costs(["100"], { data_refreshed_at: "2027-01-01T03:10:00Z" }));
  clock.minutes(14);
  assert.deepEqual([(await read())?.spentUsd, calls()], [null, 2]);
  clock.minutes(1);
  assert.equal((await read())?.spentUsd, 1);
});

test("an invalid credit amount shows the spend with its error, and is not a failed read", async (t) => {
  t.after(() => mock.restoreAll());
  const { clock, calls, read } = clockedReader("2026-12-25T04:30:00Z", { ...config, creditUsd: null as unknown as number });
  const credit = await read();
  assert.deepEqual([credit?.spentUsd, credit?.creditUsd, credit?.error], [5, null, "CLAUDE_API_MONTHLY_CREDIT_USD must be an amount above 0"]);
  clock.minutes(59); await read();
  assert.equal(calls(), 2);
  clock.respond = () => new Response(null, { status: 500 });
  clock.minutes(1);
  assert.equal((await read())?.error, "Anthropic costs returned HTTP 500 · CLAUDE_API_MONTHLY_CREDIT_USD must be an amount above 0");
});

test("a Codex reset that expires during the wait for the credit is not served", async () => {
  let time = Date.parse("2027-01-01T03:06:59Z");
  const codex = { resetCredits: [{ id: "old", title: "Reset", expiresAt: "2027-01-01T03:07:00Z" }, { id: "new", title: "Reset", expiresAt: "2027-01-02T00:00:00Z" }] } as unknown as ProviderResult;
  const apiCredit = { spentUsd: 5 } as ApiCredit;
  const readCredit = async () => { await Promise.resolve(); time += 2_000; return apiCredit; };
  const served = await liveQuotas({ codex, claude: {} as ProviderResult }, readCredit, () => time);
  assert.deepEqual(served.codex.resetCredits?.map((credit) => credit.id), ["new"]);
  assert.deepEqual([served.claude.apiCredit, served.codex.apiCredit], [apiCredit, undefined]);
  // Without Claude there is no credit to wait for.
  await liveQuotas({ codex }, () => assert.fail("the credit was read"), () => time);
});
