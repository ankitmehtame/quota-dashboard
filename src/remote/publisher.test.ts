import test from "node:test";
import assert from "node:assert/strict";

import { readRemotePublisherConfig, RemoteHttpPublisher, type PublisherDependencies, type RemotePublisherConfig } from "./publisher.js";
import type { IngestRequest, RemoteCommand } from "./protocol.js";

const config: RemotePublisherConfig = {
  controllerUrl: "https://quota.example",
  token: "secret-token-value",
  headers: [{ name: "CF-Access-Client-Secret", value: "cf-secret-value" }],
  hostId: "workstation",
  timezone: "UTC",
  ccusageBinary: "ccusage",
  rollingDays: 370,
  publishIntervalMs: 60 * 60 * 1000,
  hotTimeoutMs: 10 * 60 * 1000,
  coldTimeoutMs: 30 * 60 * 1000,
  coldIntervalMs: 24 * 60 * 60 * 1000,
  ccusageMaxBuffer: 1024,
  coldRetryDelaysMs: [1, 1, 1],
};

type Sent = { method: string; path: string; query: URLSearchParams; headers: Record<string, string>; body: IngestRequest | null; redirect?: RequestInit["redirect"] };

/** A fake controller: records every request and answers from a script, defaulting to an empty command list. */
class FakeController {
  sent: Sent[] = [];
  queue: Array<(request: Sent) => Response | Promise<Response>> = [];
  commandsFor: (request: Sent) => RemoteCommand[] = () => [];

  fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const headers = Object.fromEntries(Object.entries((init.headers ?? {}) as Record<string, string>).map(([name, value]) => [name.toLowerCase(), value]));
    const request: Sent = { method: init.method ?? "GET", path: url.pathname, query: url.searchParams, headers, body: init.body ? JSON.parse(String(init.body)) as IngestRequest : null, redirect: init.redirect };
    this.sent.push(request);
    const scripted = this.queue.shift();
    if (scripted) return scripted(request);
    const commands = this.commandsFor(request);
    if (request.method === "GET" && commands.length === 0) return new Response(null, { status: 204 });
    return Response.json({ ok: true, commands });
  }) as typeof fetch;

  ingests(): IngestRequest[] {
    return this.sent.filter((request) => request.path === "/api/v1/remote/ingest").map((request) => request.body!);
  }

  runs(category?: string) {
    return this.ingests().map((body) => body.run).filter((run) => run && (!category || run.category === category));
  }
}

async function flush(times = 6): Promise<void> {
  for (let index = 0; index < times; index += 1) await new Promise((resolve) => setImmediate(resolve));
}

function makePublisher(dependencies: PublisherDependencies = {}, overrides: Partial<RemotePublisherConfig> = {}) {
  const controller = new FakeController();
  const logs: string[] = [];
  const infoLogs: string[] = [];
  const ccusageCalls: Array<{ from: string; to: string; timeoutMs?: number; offline?: boolean; retry?: boolean }> = [];
  const publisher = new RemoteHttpPublisher({ ...config, ...overrides }, {
    fetch: controller.fetch,
    now: () => new Date("2026-09-13T12:00:00.000Z"),
    runCcusage: (async ({ range, timeoutMs, offline, retry }: { range: { from: string; to: string }; timeoutMs?: number; offline?: boolean; retry?: boolean }) => {
      ccusageCalls.push({ from: range.from, to: range.to, timeoutMs, offline, ...(retry === false ? { retry } : {}) });
      return { document: { daily: [{ date: "2026-09-12", totalCost: 2 }, { date: "2026-09-13", totalCost: 3 }] }, stdout: "{}", stderr: "" };
    }) as never,
    log: (message) => logs.push(message),
    infoLog: (message) => infoLogs.push(message),
    sleep: async () => undefined,
    ...dependencies,
  });
  return { publisher, controller, logs, infoLogs, ccusageCalls };
}

test("a hot run goes up as one request with both dates, auth headers and no redirects", async () => {
  const { publisher, controller, ccusageCalls } = makePublisher();
  assert.equal(await publisher.publishHot(true), true);
  // The online attempt fails fast, without retries, so a cached-pricing fallback can start promptly.
  assert.deepEqual(ccusageCalls, [{ from: "2026-09-12", to: "2026-09-13", timeoutMs: 2 * 60 * 1000, offline: false, retry: false }]);
  assert.equal(controller.sent.length, 1);
  const [request] = controller.sent;
  assert.equal(request.method, "POST");
  assert.equal(request.path, "/api/v1/remote/ingest");
  assert.equal(request.redirect, "manual");
  assert.equal(request.headers.authorization, "Bearer secret-token-value");
  assert.equal(request.headers["cf-access-client-secret"], "cf-secret-value");
  const body = request.body!;
  assert.equal(body.schemaVersion, 3);
  assert.equal(body.hostId, "workstation");
  assert.equal(body.status, "ok");
  assert.equal(body.error, null);
  assert.equal(body.warning, null, "an online success clears any pricing warning");
  assert.equal(body.triggerUrl, null);
  assert.equal(body.run?.category, "hot");
  assert.deepEqual(body.run?.range, { from: "2026-09-12", to: "2026-09-13" });
  assert.deepEqual(body.run?.days, [
    { date: "2026-09-12", data: { daily: [{ date: "2026-09-12", totalCost: 2 }] } },
    { date: "2026-09-13", data: { daily: [{ date: "2026-09-13", totalCost: 3 }] } },
  ]);
});

test("a failed hot collection reports the error instead of a run", async () => {
  const { publisher, controller } = makePublisher({ runCcusage: (async () => { throw new Error("ccusage exploded"); }) as never });
  assert.equal(await publisher.publishHot(true), false);
  const [body] = controller.ingests();
  assert.equal(body.status, "error");
  assert.match(body.error ?? "", /ccusage exploded/);
  assert.equal(body.run, undefined);
});

const PRICING_WARNING = "Pricing fetch failed; using cached pricing";
const hotDocument = { document: { daily: [{ date: "2026-09-13", totalCost: 3 }] }, stdout: "{}", stderr: "" };

test("a failed online hot run falls back to cached pricing and reports ok with a warning", async () => {
  const calls: Array<{ offline?: boolean; timeoutMs?: number; retry?: boolean }> = [];
  const { publisher, controller, infoLogs } = makePublisher({
    runCcusage: (async ({ offline, timeoutMs, retry }: { offline?: boolean; timeoutMs?: number; retry?: boolean }) => {
      calls.push({ offline, timeoutMs, retry });
      if (!offline) throw Object.assign(new Error("Command failed"), { code: 1, stderr: "fetch failed" });
      return hotDocument;
    }) as never,
  });
  assert.equal(await publisher.publishHot(true), true);
  assert.deepEqual(calls, [{ offline: false, timeoutMs: 2 * 60 * 1000, retry: false }, { offline: true, timeoutMs: 10 * 60 * 1000, retry: undefined }]);
  const [body] = controller.ingests();
  assert.equal(body.status, "ok");
  assert.equal(body.error, null);
  assert.equal(body.warning, PRICING_WARNING);
  assert.equal(body.run?.days.length, 2);
  assert.ok(infoLogs.some((line) => /mode=online->offline reason=/.test(line)));
});

test("a missing ccusage binary fails the hot run without a cached-pricing fallback", async () => {
  const calls: boolean[] = [];
  const { publisher, controller } = makePublisher({
    runCcusage: (async ({ offline }: { offline?: boolean }) => { calls.push(Boolean(offline)); throw Object.assign(new Error("spawn ccusage ENOENT"), { code: "ENOENT" }); }) as never,
  });
  assert.equal(await publisher.publishHot(true), false);
  assert.deepEqual(calls, [false]);
  const [body] = controller.ingests();
  assert.equal(body.status, "error");
  assert.equal(body.warning, undefined);
});

test("an explicit offline hot command runs offline once and leaves the stored warning alone", async () => {
  const calls: Array<{ offline?: boolean; timeoutMs?: number }> = [];
  const { publisher, controller } = makePublisher({
    runCcusage: (async ({ offline, timeoutMs }: { offline?: boolean; timeoutMs?: number }) => { calls.push({ offline, timeoutMs }); return hotDocument; }) as never,
  });
  publisher.processCommand({ requestId: "offline-hot", category: "hot", from: "2026-09-12", to: "2026-09-13", mode: "offline" });
  await flush(20);
  assert.deepEqual(calls, [{ offline: true, timeoutMs: 10 * 60 * 1000 }]);
  const body = controller.ingests().find((entry) => entry.run?.category === "hot")!;
  assert.equal(body.status, "ok");
  assert.equal("warning" in body, false, "an offline run says nothing about whether pricing can be fetched");
});

test("cold runs use offline mode and the cold timeout, and go up newest-first in 31-day chunks", async () => {
  const { publisher, controller, ccusageCalls } = makePublisher();
  assert.equal(publisher.requestCold("2026-08-01", "2026-09-09"), true);
  await flush(20);
  assert.deepEqual(ccusageCalls, [{ from: "2026-08-01", to: "2026-09-09", timeoutMs: 30 * 60 * 1000, offline: true }]);
  const runs = controller.runs("cold");
  assert.deepEqual(runs.map((run) => run!.days.length), [31, 9]);
  assert.equal(runs[0]!.days[0].date, "2026-09-09");
  assert.equal(runs[0]!.days.at(-1)!.date, "2026-08-10");
  assert.equal(runs[1]!.days.at(-1)!.date, "2026-08-01");
  assert.equal(runs[0]!.range, undefined);
  // A day with no usage still goes up, so the server knows it was collected.
  assert.deepEqual(runs[1]!.days.at(-1)!.data, { daily: [] });
});

test("every cold chunk carries the time the range was collected, however late it is sent", async () => {
  let clock = Date.parse("2026-09-13T12:00:00.000Z");
  const { publisher, controller } = makePublisher({ now: () => new Date(clock += 60_000) });
  publisher.requestCold("2026-08-01", "2026-09-09");
  await flush(20);
  const runs = controller.runs("cold");
  assert.equal(runs.length, 2);
  assert.equal(runs[0]!.generatedAt, runs[1]!.generatedAt);
});

test("a cold chunk is retried after network or server failures, then the job carries on", async () => {
  const sleeps: number[] = [];
  const { publisher, controller } = makePublisher({ sleep: async (milliseconds) => { sleeps.push(milliseconds); } }, { coldRetryDelaysMs: [5, 10, 20] });
  controller.queue.push(
    () => { throw new TypeError("fetch failed"); },
    () => Response.json({ error: "Usage could not be stored" }, { status: 500 }),
  );
  publisher.requestCold("2026-09-01", "2026-09-02");
  await flush(20);
  assert.deepEqual(sleeps, [5, 10]);
  assert.equal(controller.runs("cold").length, 3);
});

test("a cold chunk is not retried after a redirect, and its command is not acknowledged", async () => {
  const { publisher, controller, logs } = makePublisher();
  controller.queue.push(() => new Response(null, { status: 302, headers: { Location: "https://team.cloudflareaccess.com/cdn-cgi/access/login?x=1" } }));
  publisher.processCommand({ requestId: "cold-1", category: "cold", from: "2026-09-01", to: "2026-09-02", mode: "offline" });
  await flush(20);
  assert.equal(controller.runs("cold").length, 1);
  assert.ok(controller.ingests().every((body) => !body.completed?.includes("cold-1")));
  assert.ok(logs.some((line) => /auth\/gateway error at https:\/\/quota\.example: .*HTTP 302 to team\.cloudflareaccess\.com/.test(line)), logs.join("\n"));
});

test("commands returned by the controller run, and are acknowledged once done", async () => {
  const { publisher, controller } = makePublisher();
  const command: RemoteCommand = { requestId: "refresh-1", category: "hot", from: "2026-09-12", to: "2026-09-13", mode: "online" };
  let delivered = false;
  controller.commandsFor = (request) => {
    if (request.method === "POST" && !delivered) { delivered = true; return [command]; }
    return [];
  };
  assert.equal(await publisher.checkIn("online"), true);
  await flush(20);
  const hotRuns = controller.runs("hot");
  assert.equal(hotRuns.length, 1);
  assert.match(hotRuns[0]!.runId, /^refresh-1:/);
  const acks = controller.ingests().filter((body) => body.completed?.includes("refresh-1"));
  assert.equal(acks.length, 1);
  // Delivered again (a lost acknowledgement): acknowledged again with the next request, without another run.
  publisher.processCommands([command]);
  await flush(20);
  assert.equal(controller.ingests().filter((body) => body.completed?.includes("refresh-1")).length, 1);
  await publisher.checkIn();
  assert.equal(controller.runs("hot").length, 1);
  assert.equal(controller.ingests().filter((body) => body.completed?.includes("refresh-1")).length, 2);
});

test("a failed command is not acknowledged, so the controller offers it again", async () => {
  const { publisher, controller } = makePublisher({ runCcusage: (async () => { throw new Error("no ccusage"); }) as never });
  publisher.processCommand({ requestId: "refresh-2", category: "hot", from: "2026-09-12", to: "2026-09-13", mode: "online" });
  await flush(20);
  assert.ok(controller.ingests().every((body) => !body.completed?.includes("refresh-2")));
  // It is no longer active, so a redelivery runs it again.
  assert.equal(publisher.processCommand({ requestId: "refresh-2", category: "hot", from: "2026-09-12", to: "2026-09-13", mode: "online" }), true);
});

test("a command still running is not started twice", async () => {
  let release!: () => void;
  const { publisher } = makePublisher({ runCcusage: (() => new Promise((resolve) => { release = () => resolve({ document: { daily: [] }, stdout: "", stderr: "" }); })) as never });
  const command: RemoteCommand = { requestId: "cold-9", category: "cold", from: "2026-09-01", to: "2026-09-01", mode: "offline" };
  assert.equal(publisher.processCommand(command), true);
  assert.equal(publisher.processCommand(command), false);
  await flush();
  release();
  await flush(20);
});

test("polling fetches commands with the host ID and treats 204 as none", async () => {
  const seen: RemoteCommand[] = [];
  const { publisher, controller } = makePublisher({ onCommand: (command) => seen.push(command) });
  await publisher.pollCommands("poll");
  assert.equal(controller.sent[0].method, "GET");
  assert.equal(controller.sent[0].path, "/api/v1/remote/commands");
  assert.equal(controller.sent[0].query.get("hostId"), "workstation");
  assert.match(controller.sent[0].query.get("publisherId") ?? "", /.+/, "the poll names its agent process");
  assert.equal(seen.length, 0);
  let offered = false;
  controller.commandsFor = (request) => {
    if (offered || request.method !== "GET") return [];
    offered = true;
    return [{ requestId: "cold-2", category: "cold", from: "2026-09-01", to: "2026-09-01", mode: "offline" }];
  };
  await publisher.pollCommands("trigger");
  assert.deepEqual(seen.map((command) => command.requestId), ["cold-2"]);
  await flush(20);
});

test("a command fetch answered by something other than the controller is a failure, not an empty queue", async () => {
  const { publisher, controller, logs, infoLogs } = makePublisher();
  controller.queue.push(() => Response.json({}), () => new Response(null, { status: 200 }));
  await publisher.pollCommands("poll");
  await publisher.pollCommands("poll");
  assert.equal([...logs, ...infoLogs].filter((line) => /http commands failed .*without "ok": true/.test(line)).length, 2);
});

test("losing the controller is logged once, and its return once", async () => {
  const { publisher, controller, logs } = makePublisher();
  controller.queue.push(
    () => { throw new TypeError("fetch failed"); },
    () => { throw new TypeError("fetch failed"); },
    () => { throw new TypeError("fetch failed"); },
  );
  assert.equal(await publisher.checkIn(), false);
  assert.equal(await publisher.checkIn(), false);
  assert.equal(await publisher.publishHot(), false);
  assert.equal(await publisher.checkIn(), true);
  assert.equal(logs.filter((line) => line.includes("controller unreachable")).length, 1, logs.join("\n"));
  assert.equal(logs.filter((line) => line.includes("controller reachable again")).length, 1, logs.join("\n"));
});

test("an error report sent to the controller has the agent's secrets taken out", async () => {
  const { publisher, controller } = makePublisher({ runCcusage: (async () => { throw new Error("failed with secret-token-value and cf-secret-value"); }) as never });
  await publisher.publishHot(true);
  const [body] = controller.ingests();
  assert.equal(body.status, "error");
  assert.doesNotMatch(body.error ?? "", /secret-token-value|cf-secret-value/);
  assert.match(body.error ?? "", /\[redacted\]/);
});

test("stopping during a cold retry delay ends the wait at once and checks in offline", async () => {
  let sleeping: (() => void) | null = null;
  const { publisher, controller, logs } = makePublisher({ sleep: () => new Promise<void>((resolve) => { sleeping = resolve; }) }, { coldRetryDelaysMs: [120_000] });
  await publisher.start();
  await flush(30);
  controller.queue.push(() => { throw new TypeError("fetch failed"); });
  publisher.requestCold("2026-08-01", "2026-08-02");
  await flush(30);
  assert.ok(sleeping, "the chunk is waiting to retry");
  const coldSends = controller.runs("cold").length;
  await publisher.stop();
  assert.equal(controller.runs("cold").length, coldSends, "the chunk is not sent again after stopping");
  assert.equal(controller.ingests().at(-1)!.status, "offline");
  assert.ok(logs.some((line) => /abandoned reason=stopping/.test(line)));
});

test("a 200 without ok: true is not taken as accepted, so acknowledgements are kept for the next request", async () => {
  const { publisher, controller } = makePublisher();
  (publisher as unknown as { pendingAcks: Set<string> }).pendingAcks.add("done-1");
  controller.queue.push(() => Response.json({ ok: false }));
  assert.equal(await publisher.checkIn(), false);
  assert.equal(await publisher.checkIn(), true);
  assert.deepEqual(controller.ingests().map((body) => body.completed), [["done-1"], ["done-1"]]);
});

test("logs never contain the token or custom header values", async () => {
  const { publisher, controller, logs, infoLogs } = makePublisher({
    runCcusage: (async () => { throw new Error("failed with secret-token-value and cf-secret-value"); }) as never,
  });
  controller.queue.push(() => Response.json({ error: "echo secret-token-value" }, { status: 400 }));
  await publisher.publishHot(true);
  await publisher.checkIn();
  const all = [...logs, ...infoLogs].join("\n");
  assert.ok(all.length > 0);
  assert.doesNotMatch(all, /secret-token-value|cf-secret-value/);
});

test("start checks in online, runs hot then queues the newest stale cold date; stop checks in offline", async () => {
  const { publisher, controller, ccusageCalls } = makePublisher();
  await publisher.start();
  await flush(30);
  const bodies = controller.ingests();
  assert.equal(bodies[0].status, "online");
  assert.equal(bodies[0].run, undefined);
  assert.equal(bodies[1].run?.category, "hot");
  assert.deepEqual(ccusageCalls.map((call) => `${call.from}..${call.to}`), ["2026-09-12..2026-09-13", "2026-09-11..2026-09-11"]);
  await publisher.stop();
  assert.equal(controller.ingests().at(-1)!.status, "offline");
});

test("scheduled cold collection runs only the newest stale date and deduplicates while active", async () => {
  let release!: () => void;
  const { publisher, ccusageCalls } = makePublisher({ runCcusage: ((options: { range: { from: string; to: string } }) => {
    ccusageCalls.push({ from: options.range.from, to: options.range.to });
    return new Promise((resolve) => { release = () => resolve({ document: { daily: [] }, stdout: "", stderr: "" }); });
  }) as never });
  assert.equal(publisher.scheduleColdHistory(), true);
  assert.equal(publisher.scheduleColdHistory(), false);
  await flush();
  assert.deepEqual(ccusageCalls, [{ from: "2026-09-11", to: "2026-09-11" }]);
  release();
  await flush(20);
});

test("rejects impossible calendar dates for cold jobs", () => {
  const { publisher } = makePublisher();
  assert.equal(publisher.requestCold("2026-02-30", "2026-03-01"), false);
  assert.equal(publisher.requestCold("2026-03-02", "2026-03-01"), false);
});

test("the trigger listener wakes the agent to fetch its commands", async () => {
  const { publisher, controller } = makePublisher({}, { triggerBind: { host: "127.0.0.1", port: 0 } });
  await publisher.start();
  await flush(30);
  const address = publisher.triggerAddress;
  assert.ok(address);
  const before = controller.sent.filter((request) => request.method === "GET").length;
  const response = await fetch(`http://127.0.0.1:${address.port}/trigger`, { method: "POST", headers: { Origin: "https://quota.example" } });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("access-control-allow-origin"), "https://quota.example");
  await flush(20);
  assert.equal(controller.sent.filter((request) => request.method === "GET").length, before + 1);
  await publisher.stop();
});

test("reads the agent's settings and refuses incomplete ones", () => {
  const base = { QUOTA_DASHBOARD_URL: "https://quota.example", REMOTE_API_TOKEN: "t", HOST_ID: "Mac Book", CCUSAGE_TIMEZONE: "UTC" };
  const read = readRemotePublisherConfig(base);
  assert.equal(read.hostId, "Mac-Book");
  assert.equal(read.publishIntervalMs, 10 * 60 * 1000);
  assert.equal(read.commandPollIntervalMs, 0);
  assert.equal(read.hotTimeoutMs, 10 * 60 * 1000);
  assert.equal(read.hotOnlineTimeoutMs, 2 * 60 * 1000);
  assert.equal(readRemotePublisherConfig({ ...base, CCUSAGE_HOT_ONLINE_TIMEOUT_MS: "300000" }).hotOnlineTimeoutMs, 5 * 60 * 1000);
  assert.equal(read.coldTimeoutMs, 30 * 60 * 1000);
  assert.equal(read.triggerBind, null);
  assert.deepEqual(read.headers, []);
  assert.throws(() => readRemotePublisherConfig({ ...base, REMOTE_API_TOKEN: "tok\u2019en" }), /printable ASCII/);
  assert.throws(() => readRemotePublisherConfig({ ...base, QUOTA_DASHBOARD_URL: "quota.example.com" }), /QUOTA_DASHBOARD_URL is not a URL/);
  assert.equal(readRemotePublisherConfig({ ...base, REMOTE_COMMAND_POLL_INTERVAL_MS: "15000", REMOTE_HOT_INTERVAL_MS: "300000" }).commandPollIntervalMs, 15_000);
  assert.deepEqual(readRemotePublisherConfig({ ...base, REMOTE_TRIGGER_BIND: "4174" }).triggerBind, { host: "127.0.0.1", port: 4174 });
  assert.deepEqual(readRemotePublisherConfig({ ...base, REMOTE_TRIGGER_BIND: "0.0.0.0:4180", REMOTE_TRIGGER_URL: "http://192.168.1.5:4180/trigger" }).triggerBind, { host: "0.0.0.0", port: 4180 });
  assert.deepEqual(readRemotePublisherConfig({ ...base, REMOTE_TRIGGER_ALLOWED_ORIGINS: "http://192.168.1.2:4173, https://quota.lan/" }).triggerAllowedOrigins, ["http://192.168.1.2:4173", "https://quota.lan"]);
  assert.throws(() => readRemotePublisherConfig({ ...base, QUOTA_DASHBOARD_URL: "" }), /QUOTA_DASHBOARD_URL/);
  assert.throws(() => readRemotePublisherConfig({ ...base, REMOTE_API_TOKEN: " " }), /REMOTE_API_TOKEN/);
  assert.throws(() => readRemotePublisherConfig({ ...base, REMOTE_TRIGGER_URL: "http://192.168.1.5:4174/trigger" }), /REMOTE_TRIGGER_BIND/);
  assert.throws(() => readRemotePublisherConfig({ ...base, REMOTE_TRIGGER_BIND: "4174", REMOTE_TRIGGER_URL: "ftp://x/trigger" }), /REMOTE_TRIGGER_URL/);
  assert.throws(() => readRemotePublisherConfig({ ...base, REMOTE_TRIGGER_BIND: "host:99999" }), /REMOTE_TRIGGER_BIND/);
  assert.throws(() => readRemotePublisherConfig({ ...base, REMOTE_HEADER_KEY_1: "X-A" }), /REMOTE_HEADER_VALUE_1/);
});
