import test from "node:test";
import assert from "node:assert/strict";
import { createServer as createTcpServer } from "node:net";
import { createServer as createHttpServer, request as httpRequest, type IncomingMessage } from "node:http";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdtemp, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { FilesystemUsageStore } from "./usage-store.js";

const serverPath = fileURLToPath(new URL("../server.js", import.meta.url));
const TOKEN = "remote-test-token";

async function freePort(): Promise<number> {
  const server = createTcpServer();
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const port = address.port;
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return port;
}

async function startServer(root: string, env: Record<string, string>, nodeArgs: string[] = []): Promise<{ base: string; child: ChildProcess; output: () => string }> {
  const port = await freePort();
  const binary = join(root, "ccusage-stub.sh");
  await mkdir(join(root, "home"), { recursive: true });
  await writeFile(join(root, "config.json"), JSON.stringify({ usageSources: { codex: { enabled: true } } }));
  await writeFile(binary, "#!/bin/sh\nprintf '{\"daily\":[]}\\n'\n");
  await chmod(binary, 0o700);
  const child = spawn(process.execPath, [...nodeArgs, serverPath], {
    env: {
      ...process.env,
      HOME: join(root, "home"),
      HOST: "127.0.0.1",
      PORT: String(port),
      CONFIG_PATH: join(root, "config.json"),
      USAGE_DATA_DIR: join(root, "data", "usage"),
      USAGE_TIMEZONE: "UTC",
      LOCAL_HOST_ID: "local-box",
      QUOTA_LOG_DIR: join(root, "logs"),
      CCUSAGE_BIN: binary,
      CCUSAGE_HOT_INTERVAL_MS: "600000",
      CCUSAGE_COLD_INTERVAL_MS: "600000",
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout!.on("data", (chunk: Buffer) => { output += chunk.toString(); });
  child.stderr!.on("data", (chunk: Buffer) => { output += chunk.toString(); });
  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    try {
      if ((await fetch(`${base}/api/v1/providers`)).ok) return { base, child, output: () => output };
    } catch { /* not listening yet */ }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`server did not start: ${output}`);
}

async function stopServer(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGTERM");
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => { child.kill("SIGKILL"); resolve(); }, 5000);
    child.once("exit", () => { clearTimeout(timer); resolve(); });
  });
}

function ingestBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { schemaVersion: 3, hostId: "laptop", publisherId: "agent-1", sequence: 1, sentAt: new Date().toISOString(), timezone: "UTC", ...overrides };
}

async function post(base: string, body: unknown, token = TOKEN): Promise<Response> {
  return fetch(`${base}/api/v1/remote/ingest`, { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify(body) });
}

type UsageHost = { hostId: string; status: string; generatedAt: string | null; active: boolean; error: string | null };

async function usageHosts(base: string): Promise<{ hosts: UsageHost[]; usage: Record<string, unknown> }> {
  const usage = ((await (await fetch(`${base}/api/v1/usage`)).json()) as { usage: Record<string, unknown> & { hosts: UsageHost[] } }).usage;
  return { hosts: usage.hosts, usage };
}

test("remote agents push usage, receive queued commands and acknowledge them over HTTP", { timeout: 60_000 }, async () => {
  await clearOfMidnight();
  const root = await mkdtemp(join(tmpdir(), "quota-remote-ingest-"));
  const triggers: Array<{ authorization: string | undefined; body: string }> = [];
  const triggerServer = createHttpServer((request: IncomingMessage, response) => {
    let body = "";
    request.on("data", (chunk: Buffer) => { body += chunk; });
    request.on("end", () => { triggers.push({ authorization: request.headers.authorization, body }); response.writeHead(200, { "Content-Type": "application/json" }); response.end("{\"ok\":true}"); });
  });
  await new Promise<void>((resolve) => triggerServer.listen(0, "127.0.0.1", resolve));
  const triggerAddress = triggerServer.address();
  assert.ok(triggerAddress && typeof triggerAddress !== "string");
  const { base, child, output } = await startServer(root, { REMOTE_API_TOKEN: TOKEN });
  try {
    // Every remote call needs the token.
    assert.equal((await fetch(`${base}/api/v1/remote/commands?hostId=laptop`)).status, 401);
    assert.equal((await post(base, ingestBody(), "wrong-token")).status, 401);
    assert.equal((await post(base, { schemaVersion: 2 })).status, 400);
    assert.equal((await post(base, ingestBody({ hostId: "local-box" }))).status, 409);

    // One request carries a whole hot run.
    const now = Date.now();
    const today = new Date(now).toISOString().slice(0, 10);
    const yesterday = new Date(now - 86_400_000).toISOString().slice(0, 10);
    const run = {
      category: "hot", runId: "hot-run-1", generatedAt: new Date(now).toISOString(), range: { from: yesterday, to: today },
      days: [
        { date: yesterday, data: { daily: [{ date: yesterday, agent: "codex", modelBreakdowns: [{ modelName: "model-a", inputTokens: 10, outputTokens: 20, cost: 1.5 }] }] } },
        { date: today, data: { daily: [] } },
      ],
    };
    const triggerUrl = `http://127.0.0.1:${triggerAddress.port}/trigger`;
    const first = await post(base, ingestBody({ status: "ok", error: null, triggerUrl, run }));
    assert.equal(first.status, 200, output());
    // A new host is asked for its older history once its first hot run is stored, and only once.
    const welcome = await first.json() as { ok: boolean; commands: Array<{ requestId: string; category: string; from: string; to: string; mode: string }> };
    assert.equal(welcome.ok, true);
    const daysAgo = (days: number) => new Date(Date.parse(today) - days * 86_400_000).toISOString().slice(0, 10);
    assert.deepEqual(welcome.commands.map(({ category, from, to, mode }) => ({ category, from, to, mode })), [{ category: "cold", from: daysAgo(369), to: daysAgo(2), mode: "offline" }]);
    const welcomed = await post(base, ingestBody({ sequence: 1, completed: [welcome.commands[0].requestId] }));
    assert.deepEqual(await welcomed.json(), { ok: true, commands: [] });
    let { hosts, usage } = await usageHosts(base);
    const laptop = hosts.find((host) => host.hostId === "laptop");
    assert.ok(laptop, JSON.stringify(hosts));
    assert.equal(laptop.status, "ok");
    assert.equal(laptop.active, true);
    assert.equal(laptop.generatedAt, run.generatedAt, "the hot run is recorded once both dates are stored");
    assert.equal(usage.mqtt, undefined);

    // A late upload from the same agent process, older than the run already stored, is answered but not stored.
    const late = await post(base, ingestBody({ sequence: 0, run: { ...run, runId: "hot-run-0", generatedAt: new Date(now - 60_000).toISOString() } }));
    assert.equal(late.status, 200);
    ({ hosts } = await usageHosts(base));
    assert.equal(hosts.find((host) => host.hostId === "laptop")?.generatedAt, run.generatedAt, "the newer run stays");
    // So is one from the agent's previous process, sent before it restarted.
    const previousProcess = await post(base, ingestBody({ publisherId: "agent-0", sequence: 50, run: { ...run, runId: "hot-run-old", generatedAt: new Date(now - 120_000).toISOString() } }));
    assert.equal(previousProcess.status, 200);
    ({ hosts } = await usageHosts(base));
    assert.equal(hosts.find((host) => host.hostId === "laptop")?.generatedAt, run.generatedAt, "a restart does not let an older run in");

    // A cold chunk generated before the hot run, arriving after it, leaves the hot run's usage for that date alone.
    const lateCold = { category: "cold", runId: "cold-late", generatedAt: new Date(now - 60_000).toISOString(), days: [
      { date: yesterday, data: { daily: [{ date: yesterday, agent: "codex", modelBreakdowns: [{ modelName: "model-a", inputTokens: 999_999, outputTokens: 1, cost: 9 }] }] } },
    ] };
    assert.equal((await post(base, ingestBody({ sequence: 1, run: lateCold }))).status, 200);
    const yesterdayRaw = await readFile(join(root, "data", "usage", "laptop", yesterday.slice(0, 4), yesterday.slice(5, 7), yesterday.slice(8, 10), "raw.json"), "utf8");
    assert.doesNotMatch(yesterdayRaw, /999999/);

    // Likewise a hot run older than a newer cold chunk leaves that date alone, and still stores the dates it is newest for.
    const newerCold = { category: "cold", runId: "cold-newer", generatedAt: new Date(now + 30_000).toISOString(), days: [
      { date: yesterday, data: { daily: [{ date: yesterday, agent: "codex", modelBreakdowns: [{ modelName: "model-a", inputTokens: 777_777, outputTokens: 20, cost: 7 }] }] } },
    ] };
    assert.equal((await post(base, ingestBody({ sequence: 1, run: newerCold }))).status, 200);
    const olderHot = { ...run, runId: "hot-older", generatedAt: new Date(now + 10_000).toISOString() };
    assert.equal((await post(base, ingestBody({ publisherId: "agent-2", sequence: 1, run: olderHot }))).status, 200);
    const keptRaw = await readFile(join(root, "data", "usage", "laptop", yesterday.slice(0, 4), yesterday.slice(5, 7), yesterday.slice(8, 10), "raw.json"), "utf8");
    assert.match(keptRaw, /777777/);
    assert.deepEqual(hosts.map((host) => host.hostId).filter((id) => id.includes("remote-hosts")), [], "the queue directory is not a host");

    // A refresh is queued before the 202, so a fetch right after it finds the command; the agent is woken.
    const refresh = await fetch(`${base}/api/v1/usage/refresh`, { method: "POST" });
    assert.equal(refresh.status, 202);
    const leased = await fetch(`${base}/api/v1/remote/commands?hostId=laptop`, { headers: { Authorization: `Bearer ${TOKEN}` } });
    assert.equal(leased.status, 200);
    const { commands } = await leased.json() as { commands: Array<{ requestId: string; category: string; from: string; to: string; mode: string }> };
    assert.equal(commands.length, 1);
    assert.equal(commands[0].category, "hot");
    assert.deepEqual([commands[0].from, commands[0].to], [yesterday, today]);
    // Leased: not handed out again on the next check-in.
    assert.equal((await fetch(`${base}/api/v1/remote/commands?hostId=laptop`, { headers: { Authorization: `Bearer ${TOKEN}` } })).status, 204);
    const triggerDeadline = Date.now() + 5_000;
    while (!triggers.length && Date.now() < triggerDeadline) await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(triggers.length, 1);
    assert.equal(triggers[0].authorization, `Bearer ${TOKEN}`);
    assert.deepEqual(JSON.parse(triggers[0].body), { hostId: "laptop" });

    // Acknowledged: removed from the saved queue.
    const ack = await post(base, ingestBody({ sequence: 2, completed: [commands[0].requestId] }));
    assert.equal(ack.status, 200);
    const saved = JSON.parse(await readFile(join(root, "data", "usage", ".remote-hosts", "laptop.json"), "utf8")) as { commands: unknown[]; triggerUrl: string };
    assert.deepEqual(saved.commands, []);
    assert.equal(saved.triggerUrl, triggerUrl);

    // A refresh that cannot be written to a host's queue is not accepted.
    const hostFile = join(root, "data", "usage", ".remote-hosts", "laptop.json");
    await rm(hostFile);
    await mkdir(hostFile);
    const unwritable = await fetch(`${base}/api/v1/usage/refresh`, { method: "POST" });
    assert.equal(unwritable.status, 500);
    assert.deepEqual(((await unwritable.json()) as { failedHosts: string[] }).failedHosts, ["laptop"]);
    await rm(hostFile, { recursive: true });

    // A second refresh before the first is delivered merges into it, and still wakes the agent.
    const wakesBefore = triggers.length;
    assert.equal((await fetch(`${base}/api/v1/usage/refresh`, { method: "POST" })).status, 202);
    assert.equal((await fetch(`${base}/api/v1/usage/refresh`, { method: "POST" })).status, 202);
    const wakeDeadline = Date.now() + 5_000;
    while (triggers.length < wakesBefore + 2 && Date.now() < wakeDeadline) await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(triggers.length, wakesBefore + 2);
    const merged = await fetch(`${base}/api/v1/remote/commands?hostId=laptop`, { headers: { Authorization: `Bearer ${TOKEN}` } });
    assert.equal(((await merged.json()) as { commands: unknown[] }).commands.length, 1);

    // A cold backfill for one host is queued for that host only.
    const cold = await fetch(`${base}/api/v1/usage/cold`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ hostId: "laptop", from: yesterday, to: today, requestId: "cold-req-1" }) });
    assert.equal(cold.status, 202);
    // A backfill for a host that never checked in is refused, not reported as queued.
    const ghost = await fetch(`${base}/api/v1/usage/cold`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ hostId: "ghost", from: yesterday, to: today }) });
    assert.equal(ghost.status, 404);
    // A late request from a replaced agent process is not handed the queued command.
    const stale = await post(base, ingestBody({ publisherId: "agent-replaced", sequence: 99, sentAt: new Date(Date.now() - 3_600_000).toISOString() }));
    assert.deepEqual(((await stale.json()) as { commands: unknown[] }).commands, []);
    // Nor is a command poll from that process.
    const stalePoll = await fetch(`${base}/api/v1/remote/commands?hostId=laptop&publisherId=agent-replaced`, { headers: { Authorization: `Bearer ${TOKEN}` } });
    assert.equal(stalePoll.status, 204);
    const coldDelivery = await post(base, ingestBody({ sequence: 3 }));
    assert.deepEqual(((await coldDelivery.json()) as { commands: Array<{ requestId: string }> }).commands.map((command) => command.requestId), ["cold-req-1"]);

    // A run in another timezone is refused and shown as the host's error.
    const wrongZone = await post(base, ingestBody({ sequence: 4, timezone: "Asia/Tokyo", run: { ...run, runId: "hot-run-2" } }));
    assert.equal(wrongZone.status, 422);
    ({ hosts } = await usageHosts(base));
    assert.match(hosts.find((host) => host.hostId === "laptop")?.error ?? "", /Timezone Asia\/Tokyo/);

    // A graceful shutdown marks the host offline at once.
    assert.equal((await post(base, ingestBody({ sequence: 5, status: "offline" }))).status, 200);
    ({ hosts } = await usageHosts(base));
    assert.equal(hosts.find((host) => host.hostId === "laptop")?.status, "offline");

    // A refresh that finds a host's queue full is not accepted either.
    for (let day = 1; day <= 64; day += 1) {
      const date = new Date(Date.UTC(2025, 0, day)).toISOString().slice(0, 10);
      const filler = await fetch(`${base}/api/v1/usage/cold`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ hostId: "laptop", from: date, to: date }) });
      if (filler.status === 429) break;
    }
    const full = await fetch(`${base}/api/v1/usage/refresh`, { method: "POST" });
    assert.equal(full.status, 429);
    assert.deepEqual(((await full.json()) as { fullHosts: string[] }).fullHosts, ["laptop"]);

    // The PWA learns the loopback trigger port from the controller.
    const providers = await (await fetch(`${base}/api/v1/providers`)).json() as { remoteTriggerPort: number };
    assert.equal(providers.remoteTriggerPort, 4174);
  } finally {
    await stopServer(child);
    await new Promise<void>((resolve) => triggerServer.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});

test("without REMOTE_API_TOKEN the remote endpoints do not exist, and saved queues take no part", { timeout: 30_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "quota-remote-disabled-"));
  // A host saved while remote transport was on, with a full queue it can no longer drain.
  const hostsDir = join(root, "data", "usage", ".remote-hosts");
  await mkdir(hostsDir, { recursive: true });
  const queued = Array.from({ length: 64 }, (_, index) => ({ requestId: `old-${index}`, category: "cold", from: "2025-01-01", to: "2025-01-01", mode: "offline", queuedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 86_400_000).toISOString(), leasedUntil: null, deliveries: 0 }));
  await writeFile(join(hostsDir, "laptop.json"), JSON.stringify({ hostId: "laptop", lastSeen: new Date().toISOString(), commands: queued }));
  const { base, child } = await startServer(root, { REMOTE_API_TOKEN: "" });
  try {
    assert.equal((await fetch(`${base}/api/v1/usage/refresh`, { method: "POST" })).status, 202);
    assert.equal((await post(base, ingestBody(), "anything")).status, 404);
    assert.equal((await fetch(`${base}/api/v1/remote/commands?hostId=laptop`, { headers: { Authorization: "Bearer anything" } })).status, 404);
  } finally {
    await stopServer(child);
    await rm(root, { recursive: true, force: true });
  }
});

test("a cold upload stores its other dates when one is being reverted, then fails so the agent retries", { timeout: 60_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "quota-remote-busy-"));
  const dayDir = (date: string) => join(root, "data", "usage", "laptop", date.slice(0, 4), date.slice(5, 7), date.slice(8, 10));
  const busy = "2026-03-01";
  const free = "2026-03-02";
  await mkdir(dayDir(busy), { recursive: true });
  await writeFile(join(dayDir(busy), ".pending"), JSON.stringify({ kind: "revert", runId: "cold-old" }));
  const { base, child } = await startServer(root, { REMOTE_API_TOKEN: TOKEN });
  try {
    const day = (date: string) => ({ date, data: { daily: [{ date, agent: "codex", modelBreakdowns: [{ modelName: "model-a", inputTokens: 1, outputTokens: 1, cost: 1 }] }] } });
    const cold = { category: "cold", runId: "cold-busy", generatedAt: new Date().toISOString(), days: [day(busy), day(free)] };
    assert.equal((await post(base, ingestBody({ sequence: 1, run: cold }))).status, 500);
    assert.ok(!(await readdir(dayDir(busy))).includes("raw.json"), "the date being reverted is left alone");
    assert.equal(JSON.parse(await readFile(join(dayDir(free), "raw.json"), "utf8")).runId, "cold-busy", "the date after it is stored");
  } finally {
    await stopServer(child);
    await rm(root, { recursive: true, force: true });
  }
});

test("a remote scheduled run takes no snapshot of an empty date, a manual run does, and a caller cannot claim a scheduled ID", { timeout: 60_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "quota-remote-capture-"));
  const usage = join(root, "data", "usage");
  const entry = (runId: string, date = "2026-03-01") => join(usage, ".snapshots", createHash("sha256").update(Buffer.from(runId, "utf16le")).digest("hex"), "hosts", "laptop", date, "entry.json");
  // A manual command a caller named scheduled-<date> before the prefix was refused, still leased at the upgrade.
  await mkdir(join(usage, ".remote-hosts"), { recursive: true });
  const legacy = { requestId: "scheduled-2026-03-07", category: "cold", from: "2026-03-07", to: "2026-03-07", mode: "offline", queuedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 86_400_000).toISOString(), leasedUntil: new Date(Date.now() + 3_600_000).toISOString(), deliveries: 1 };
  await writeFile(join(usage, ".remote-hosts", "laptop.json"), JSON.stringify({ hostId: "laptop", lastSeen: new Date().toISOString(), commands: [legacy] }));
  const { base, child, output } = await startServer(root, { REMOTE_API_TOKEN: TOKEN });
  try {
    const day = { date: "2026-03-01", data: { daily: [{ date: "2026-03-01", agent: "codex", modelBreakdowns: [{ modelName: "model-a", inputTokens: 1, outputTokens: 1, cost: 1 }] }] } };
    // Each later run has more tokens, so its cold merge writes the date.
    const dayAt = (minutes: number) => ({ ...day, data: { daily: [{ ...day.data.daily[0], modelBreakdowns: [{ ...day.data.daily[0].modelBreakdowns[0], outputTokens: 1 + minutes }] }] } });
    const run = (runId: string, minutes: number) => ({ category: "cold", runId, generatedAt: new Date(Date.parse("2026-03-02T00:00:00.000Z") + minutes * 60_000).toISOString(), days: [dayAt(minutes)] });
    assert.equal((await post(base, ingestBody({ sequence: 1, run: run("scheduled-2026-03-01", 0) }))).status, 200, output());
    assert.ok(!(await readdir(usage)).includes(".snapshots"), "a scheduled backfill of an empty date is not captured");
    assert.equal((await post(base, ingestBody({ sequence: 2, run: run("manual-1", 1) }))).status, 200);
    assert.equal(JSON.parse(await readFile(entry("manual-1"), "utf8")).before.runId, "scheduled-2026-03-01");
    // The next scheduled run overwrites data another run wrote, so it is captured.
    assert.equal((await post(base, ingestBody({ sequence: 3, run: run("scheduled-2026-03-01", 2) }))).status, 200);
    assert.equal(JSON.parse(await readFile(entry("scheduled-2026-03-01"), "utf8")).before.runId, "manual-1");

    // A run named scheduled- in another shape is a manual run (a caller could pick such a name before the prefix was
    // refused): an empty date is captured.
    const other = { ...run("scheduled-custom", 3), days: [{ ...day, date: "2026-03-05", data: { daily: [{ ...day.data.daily[0], date: "2026-03-05" }] } }] };
    assert.equal((await post(base, ingestBody({ sequence: 4, run: other }))).status, 200);
    assert.deepEqual(JSON.parse(await readFile(entry("scheduled-custom", "2026-03-05"), "utf8")).files, []);
    const onDate = (runId: string, minutes: number, date: string) => ({ ...run(runId, minutes), days: [{ ...day, date, data: { daily: [{ ...day.data.daily[0], date }] } }] });
    // So is one writing a date other than the one its ID names: the agent's scheduled runs send only that date.
    assert.equal((await post(base, ingestBody({ sequence: 5, run: onDate("scheduled-2026-03-01", 4, "2026-03-06") }))).status, 200);
    assert.deepEqual(JSON.parse(await readFile(entry("scheduled-2026-03-01", "2026-03-06"), "utf8")).files, []);
    // And one this dashboard holds a command for, even on the date its ID names: a scheduled run never comes from one.
    assert.equal((await post(base, ingestBody({ sequence: 6, run: onDate("scheduled-2026-03-07", 5, "2026-03-07") }))).status, 200);
    assert.deepEqual(JSON.parse(await readFile(entry("scheduled-2026-03-07", "2026-03-07"), "utf8")).files, []);
    // And one whose upload holds more than one date, once its command has left the queue: the scheduler sends one date.
    const twoDays = { ...onDate("scheduled-2026-03-08", 6, "2026-03-08"), days: [onDate("x", 0, "2026-03-08").days[0], onDate("x", 0, "2026-03-09").days[0]] };
    assert.equal((await post(base, ingestBody({ sequence: 7, run: twoDays }))).status, 200);
    for (const date of ["2026-03-08", "2026-03-09"]) assert.deepEqual(JSON.parse(await readFile(entry("scheduled-2026-03-08", date), "utf8")).files, [], date);
    // And a one-date upload whose range spans more dates.
    assert.equal((await post(base, ingestBody({ sequence: 8, run: { ...onDate("scheduled-2026-03-10", 7, "2026-03-10"), range: { from: "2026-03-10", to: "2026-03-11" } } }))).status, 200);
    assert.deepEqual(JSON.parse(await readFile(entry("scheduled-2026-03-10", "2026-03-10"), "utf8")).files, []);
    // And the named date alone in the last upload of a longer run, which sent its newer dates first.
    assert.equal((await post(base, ingestBody({ sequence: 9, run: onDate("scheduled-2026-03-12", 8, "2026-03-13") }))).status, 200);
    assert.equal((await post(base, ingestBody({ sequence: 10, run: onDate("scheduled-2026-03-12", 8, "2026-03-12") }))).status, 200);
    assert.deepEqual(JSON.parse(await readFile(entry("scheduled-2026-03-12", "2026-03-12"), "utf8")).files, []);
    // A hot upload never looks for snapshots: an unreadable snapshot folder under its ID does not fail it.
    await mkdir(join(usage, ".snapshots"), { recursive: true });
    await writeFile(join(usage, ".snapshots", createHash("sha256").update(Buffer.from("scheduled-2026-03-14", "utf16le")).digest("hex")), "not a folder");
    assert.equal((await post(base, ingestBody({ sequence: 11, run: { ...onDate("scheduled-2026-03-14", 9, "2026-03-14"), category: "hot", range: { from: "2026-03-14", to: "2026-03-14" } } }))).status, 200, output());

    const claimed = await fetch(`${base}/api/v1/usage/cold`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ hostId: "laptop", from: "2026-03-01", to: "2026-03-01", requestId: "scheduled-2026-03-01" }) });
    assert.equal(claimed.status, 400);
    assert.match(((await claimed.json()) as { error: string }).error, /scheduled-/);
  } finally {
    await stopServer(child);
    await rm(root, { recursive: true, force: true });
  }
});

test("a stopped run's upload and a scheduled upload of a held date are skipped with their reason, and a manual run ends the hold", { timeout: 60_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "quota-remote-revert-"));
  const usage = join(root, "data", "usage");
  const dayDir = (date: string) => join(usage, "laptop", date.slice(0, 4), date.slice(5, 7), date.slice(8, 10));
  const held = "2026-04-01";
  const stoppedHost = join(usage, ".snapshots", createHash("sha256").update(Buffer.from("stopped-run", "utf16le")).digest("hex"), "hosts", "laptop");
  await mkdir(stoppedHost, { recursive: true });
  await writeFile(join(stoppedHost, "reverted.json"), JSON.stringify({ revertedAt: "2026-04-02T00:00:00.000Z" }));
  await mkdir(join(usage, ".snapshots", "holds"), { recursive: true });
  await writeFile(join(usage, ".snapshots", "holds", "laptop.json"), JSON.stringify({ dates: [held] }));
  const { base, child, output } = await startServer(root, { REMOTE_API_TOKEN: TOKEN });
  try {
    const day = (date: string) => ({ date, data: { daily: [{ date, agent: "codex", modelBreakdowns: [{ modelName: "model-a", inputTokens: 1, outputTokens: 1, cost: 1 }] }] } });
    const run = (runId: string, date: string) => ({ category: "cold", runId, generatedAt: new Date().toISOString(), days: [day(date)] });

    assert.equal((await post(base, ingestBody({ sequence: 1, run: run(`scheduled-${held}`, held) }))).status, 200, output());
    assert.equal((await post(base, ingestBody({ sequence: 2, run: run("stopped-run", "2026-04-03") }))).status, 200, output());
    for (const date of [held, "2026-04-03"]) assert.equal(await readdir(dayDir(date)).then(() => true, () => false), false, date);
    await logged(root, `runId=scheduled-${held} reason=refill-hold`);
    await logged(root, "runId=stopped-run reason=run-stopped");
    const text = await readLogs(root);
    assert.match(text, new RegExp(`remote ingest skipped .*date=${held} runId=scheduled-${held} reason=refill-hold`));
    assert.match(text, /remote ingest skipped .*date=2026-04-03 runId=stopped-run reason=run-stopped/);

    assert.equal((await post(base, ingestBody({ sequence: 3, run: run("manual-1", held) }))).status, 200, output());
    assert.equal(JSON.parse(await readFile(join(dayDir(held), "raw.json"), "utf8")).runId, "manual-1");
    assert.equal(await readFile(join(usage, ".snapshots", "holds", "laptop.json")).then(() => true, () => false), false, "the hold ended");
  } finally {
    await stopServer(child);
    await rm(root, { recursive: true, force: true });
  }
});

test("a hot upload goes on past a date being reverted, stores the other date, and records no hot run", { timeout: 60_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "quota-remote-busy-hot-"));
  const dayDir = (date: string) => join(root, "data", "usage", "laptop", date.slice(0, 4), date.slice(5, 7), date.slice(8, 10));
  // One clock read, so midnight cannot fall between the two dates.
  const now = Date.now();
  const today = new Date(now).toISOString().slice(0, 10);
  const yesterday = new Date(now - 86_400_000).toISOString().slice(0, 10);
  await mkdir(dayDir(yesterday), { recursive: true });
  await writeFile(join(dayDir(yesterday), ".pending"), JSON.stringify({ kind: "revert", runId: "cold-old" }));
  const { base, child } = await startServer(root, { REMOTE_API_TOKEN: TOKEN });
  try {
    const day = (date: string) => ({ date, data: { daily: [{ date, agent: "codex", modelBreakdowns: [{ modelName: "model-a", inputTokens: 1, outputTokens: 1, cost: 1 }] }] } });
    const hot = { category: "hot", runId: "hot-busy", generatedAt: new Date().toISOString(), range: { from: yesterday, to: today }, days: [day(yesterday), day(today)] };
    assert.equal((await post(base, ingestBody({ sequence: 1, run: hot }))).status, 500);
    assert.ok(!(await readdir(dayDir(yesterday))).includes("raw.json"));
    // A stuck revert holds back only its own date: today is stored, but the run is not recorded.
    assert.equal(JSON.parse(await readFile(join(dayDir(today), "raw.json"), "utf8")).runId, "hot-busy");
    assert.ok(!(await readdir(join(root, "data", "usage", "laptop"))).includes("hot-run.json"));

    // Any other failure stops a hot upload: yesterday's folder is a file, so writing it fails, and today is not reached.
    await rm(dayDir(yesterday), { recursive: true });
    await writeFile(dayDir(yesterday), "not a folder");
    // Newer than today's stored run, so the freshness check would let it through if the loop wrongly reached today.
    const other = { ...hot, runId: "hot-broken", generatedAt: new Date(Date.parse(hot.generatedAt) + 1_000).toISOString() };
    assert.equal((await post(base, ingestBody({ sequence: 2, run: other }))).status, 500);
    assert.equal(JSON.parse(await readFile(join(dayDir(today), "raw.json"), "utf8")).runId, "hot-busy", "today is left as it was");
    assert.ok(!(await readdir(join(root, "data", "usage", "laptop"))).includes("hot-run.json"));

    // A replay of a run whose busy date already holds it, from an earlier partial upload, still records nothing.
    await rm(dayDir(yesterday));
    const replayed = { ...hot, runId: "hot-replayed", generatedAt: new Date(Date.parse(hot.generatedAt) + 2_000).toISOString() };
    assert.equal((await post(base, ingestBody({ sequence: 3, run: { ...replayed, days: [day(yesterday)] } }))).status, 200);
    await writeFile(join(dayDir(yesterday), ".pending"), JSON.stringify({ kind: "revert", runId: "cold-old" }));
    assert.equal((await post(base, ingestBody({ sequence: 4, run: replayed }))).status, 500);
    assert.equal(JSON.parse(await readFile(join(dayDir(today), "raw.json"), "utf8")).runId, "hot-replayed");
    const recorded = await readFile(join(root, "data", "usage", "laptop", "hot-run.json"), "utf8").then((text) => JSON.parse(text) as { runId: string }, () => null);
    assert.notEqual(recorded?.runId, "hot-replayed", "the failed upload's run is not recorded");
  } finally {
    await stopServer(child);
    await rm(root, { recursive: true, force: true });
  }
});

test("a host whose wake cannot connect is reported unreachable until it checks in again", { timeout: 60_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "quota-remote-unreachable-"));
  const { base, child, output } = await startServer(root, { REMOTE_API_TOKEN: TOKEN });
  try {
    // Nothing listens on this port, so the wake fails at once.
    const triggerUrl = `http://127.0.0.1:${await freePort()}/trigger`;
    assert.equal((await post(base, ingestBody({ status: "ok", error: null, triggerUrl }))).status, 200, output());
    const laptop = async () => (await usageHosts(base)).hosts.find((host) => host.hostId === "laptop") as UsageHost & { unreachable?: boolean } | undefined;
    assert.equal((await laptop())?.unreachable, false);

    assert.equal((await fetch(`${base}/api/v1/usage/refresh`, { method: "POST" })).status, 202);
    const deadline = Date.now() + 10_000;
    while (!(await laptop())?.unreachable && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal((await laptop())?.unreachable, true, output());

    // A poll for commands shows the host is back, and is not hidden by a cached answer.
    assert.equal((await fetch(`${base}/api/v1/remote/commands?hostId=laptop`, { headers: { Authorization: `Bearer ${TOKEN}` } })).status, 200);
    assert.equal((await laptop())?.unreachable, false);

    // A failed wake for a cold backfill does not: the browser waits only on hot refreshes.
    assert.equal((await fetch(`${base}/api/v1/usage/cold`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ hostId: "laptop" }) })).status, 202);
    const logs = async () => (await Promise.all((await readdir(join(root, "logs")).catch(() => [])).map((name) => readFile(join(root, "logs", name), "utf8")))).join("");
    const coldDeadline = Date.now() + 10_000;
    while (!/\[cold\] \[remote\] .*trigger failed target=laptop/.test(await logs()) && Date.now() < coldDeadline) await new Promise((resolve) => setTimeout(resolve, 100));
    assert.match(await logs(), /\[cold\] \[remote\] .*trigger failed target=laptop/);
    assert.equal((await laptop())?.unreachable, false);

    // So does an upload.
    assert.equal((await fetch(`${base}/api/v1/usage/refresh`, { method: "POST" })).status, 202);
    const again = Date.now() + 10_000;
    while (!(await laptop())?.unreachable && Date.now() < again) await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal((await laptop())?.unreachable, true);
    assert.equal((await post(base, ingestBody({ sequence: 2 }))).status, 200);
    assert.equal((await laptop())?.unreachable, false);
  } finally {
    await stopServer(child);
    await rm(root, { recursive: true, force: true });
  }
});

test("a gateway error is unreachable, but a host that fetches its command while its wake times out is not", { timeout: 60_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "quota-remote-wake-"));
  // How the trigger answers each wake in turn; the last answer repeats.
  let answers: Array<"gateway" | "hang"> = ["gateway"];
  let wakes = 0;
  const hung: Array<import("node:http").ServerResponse> = [];
  const triggerServer = createHttpServer((request, response) => {
    request.resume();
    const answer = answers.length > 1 ? answers.shift()! : answers[0];
    wakes++;
    // 530: Cloudflare answering for a tunnel that is down.
    if (answer === "gateway") { response.writeHead(530); response.end(); } else hung.push(response);
  });
  await new Promise<void>((resolve) => triggerServer.listen(0, "127.0.0.1", resolve));
  const address = triggerServer.address();
  assert.ok(address && typeof address !== "string");
  const { base, child, output } = await startServer(root, { REMOTE_API_TOKEN: TOKEN });
  try {
    const triggerUrl = `http://127.0.0.1:${address.port}/trigger`;
    assert.equal((await post(base, ingestBody({ status: "ok", error: null, triggerUrl }))).status, 200, output());
    const laptop = async () => (await usageHosts(base)).hosts.find((host) => host.hostId === "laptop") as UsageHost & { unreachable?: boolean } | undefined;
    const waitFor = async (done: () => boolean | Promise<boolean>) => {
      const deadline = Date.now() + 10_000;
      while (!await done() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
    };
    const poll = () => fetch(`${base}/api/v1/remote/commands?hostId=laptop`, { headers: { Authorization: `Bearer ${TOKEN}` } });

    // A proxy or tunnel answers 5xx for an agent it cannot reach.
    assert.equal((await fetch(`${base}/api/v1/usage/refresh`, { method: "POST" })).status, 202);
    await waitFor(async () => Boolean((await laptop())?.unreachable));
    assert.equal((await laptop())?.unreachable, true, output());
    assert.equal((await poll()).status, 200);

    // The host fetches its command while the wake is still waiting for an answer that never comes.
    answers = ["hang"];
    let before = wakes;
    assert.equal((await fetch(`${base}/api/v1/usage/refresh`, { method: "POST" })).status, 202);
    await waitFor(() => wakes > before);
    assert.equal((await poll()).status, 200);
    const logs = async () => (await Promise.all((await readdir(join(root, "logs")).catch(() => [])).map((name) => readFile(join(root, "logs", name), "utf8")))).join("");
    await waitFor(async () => (await logs()).includes("error=timeout"));
    assert.match(await logs(), /trigger failed target=laptop .*error=timeout/);
    assert.equal((await laptop())?.unreachable, false);

    // An older wake that times out after a newer one failed does not undo that failure.
    answers = ["hang", "gateway"];
    before = wakes;
    assert.equal((await fetch(`${base}/api/v1/usage/refresh`, { method: "POST" })).status, 202);
    await waitFor(() => wakes > before);
    assert.equal((await poll()).status, 200);
    assert.equal((await fetch(`${base}/api/v1/usage/refresh`, { method: "POST" })).status, 202);
    await waitFor(async () => Boolean((await laptop())?.unreachable));
    assert.equal((await laptop())?.unreachable, true);
    const timeouts = (await logs()).match(/error=timeout/g)?.length ?? 0;
    await waitFor(async () => ((await logs()).match(/error=timeout/g)?.length ?? 0) > timeouts);
    assert.equal(((await logs()).match(/error=timeout/g)?.length ?? 0), timeouts + 1);
    assert.equal((await laptop())?.unreachable, true, "the newer wake's failure stands");
  } finally {
    for (const response of hung) response.destroy();
    await stopServer(child);
    await new Promise<void>((resolve) => triggerServer.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});

test("a remote agent's cached-pricing warning shows on its host until an online run clears it", { timeout: 60_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "quota-remote-warning-"));
  const { base, child, output } = await startServer(root, { REMOTE_API_TOKEN: TOKEN });
  try {
    const now = Date.now();
    const today = new Date(now).toISOString().slice(0, 10);
    const yesterday = new Date(now - 86_400_000).toISOString().slice(0, 10);
    const run = (runId: string, offsetMs: number) => ({
      category: "hot", runId, generatedAt: new Date(now + offsetMs).toISOString(), range: { from: yesterday, to: today },
      days: [
        { date: yesterday, data: { daily: [{ date: yesterday, agent: "codex", modelBreakdowns: [{ modelName: "model-a", inputTokens: 10, outputTokens: 20, cost: 1.5 }] }] } },
        { date: today, data: { daily: [] } },
      ],
    });
    type WarnedHost = UsageHost & { warning: string | null; severity: string | null };
    // Two days, so the stored hot run covers the whole range and the host is otherwise healthy.
    const laptop = async () => {
      const usage = ((await (await fetch(`${base}/api/v1/usage?days=2`)).json()) as { usage: Record<string, unknown> & { hosts: WarnedHost[] } }).usage;
      return { host: usage.hosts.find((entry) => entry.hostId === "laptop")!, usage };
    };
    const warning = "Pricing fetch failed; using cached pricing";
    assert.equal((await post(base, ingestBody({ sequence: 1, status: "ok", error: null, warning, run: run("hot-1", 0) }))).status, 200, output());
    let { host, usage } = await laptop();
    assert.equal(host.warning, warning);
    assert.equal(host.status, "ok");
    assert.equal(host.error, null);
    assert.equal(host.severity, "warning");
    assert.equal(usage.severity, "warning");
    assert.equal(usage.status, "ok");

    // A rejected or superseded upload changes nothing, even one that says pricing works again.
    assert.equal((await post(base, ingestBody({ sequence: 2, timezone: "Asia/Tokyo", status: "ok", error: null, warning: null, run: run("hot-tz", 2_000) }))).status, 422);
    assert.equal((await laptop()).host.warning, warning);
    // Restore the timezone first: the host's ingest error from the rejected upload would otherwise stay.
    assert.equal((await post(base, ingestBody({ sequence: 3 }))).status, 200);
    assert.equal((await post(base, ingestBody({ sequence: 0, status: "ok", error: null, warning: null, run: run("hot-old", -60_000) }))).status, 200);
    assert.equal((await laptop()).host.warning, warning, "a late, older upload is superseded and leaves the warning");
    // An upload whose dates are all skipped, because newer usage is already stored, stores nothing and leaves it too.
    // With more tokens: a cold run that changes nothing writes nothing, so it would not hold the later upload back.
    const coldDays = [{ date: yesterday, data: { daily: [{ date: yesterday, agent: "codex", modelBreakdowns: [{ modelName: "model-a", inputTokens: 10, outputTokens: 21, cost: 1.5 }] }] } }, { date: today, data: { daily: [] } }];
    const cold = { category: "cold", runId: "cold-newer", generatedAt: new Date(now + 5_000).toISOString(), days: coldDays };
    assert.equal((await post(base, ingestBody({ sequence: 4, run: cold }))).status, 200);
    assert.equal((await post(base, ingestBody({ sequence: 5, status: "ok", error: null, warning: null, run: run("hot-skipped", 3_000) }))).status, 200);
    assert.equal((await laptop()).host.warning, warning, "a run that stored no usage leaves the warning");
    // A run that leaves out a date of its range is stored but not recorded as the hot run, so it leaves it too.
    const partial = { ...run("hot-partial", 20_000), days: run("unused", 0).days.slice(1) };
    assert.equal((await post(base, ingestBody({ sequence: 6, status: "ok", error: null, warning: null, run: partial }))).status, 200);
    assert.equal((await laptop()).host.warning, warning, "a run the usage store did not record leaves the warning");
    // Nor does an upload that reuses the recorded run's id: its dates are skipped, so the recorded run is still the old one.
    assert.equal((await post(base, ingestBody({ sequence: 7, status: "ok", error: null, warning: null, run: run("hot-1", 4_000) }))).status, 200);
    assert.equal((await laptop()).host.warning, warning, "a reused run id is not the recorded run");
    // Nor does a newer, partial upload under the recorded run's id: its only date is stored, but the other date is the old run's.
    const reusedPartial = { ...run("hot-1", 25_000), days: run("unused", 0).days.slice(1) };
    assert.equal((await post(base, ingestBody({ sequence: 8, status: "ok", error: null, warning: null, run: reusedPartial }))).status, 200);
    assert.equal((await laptop()).host.warning, warning, "a partial upload under a recorded run's id leaves the warning");

    // A failed run keeps the warning next to its error.
    assert.equal((await post(base, ingestBody({ sequence: 9, status: "error", error: "ccusage failed" }))).status, 200);
    ({ host } = await laptop());
    assert.equal(host.warning, warning);
    assert.equal(host.severity, "error");

    assert.equal((await post(base, ingestBody({ sequence: 10, status: "ok", error: null, warning: null, run: run("hot-2", 30_000) }))).status, 200);
    ({ host, usage } = await laptop());
    assert.equal(host.warning, null);
    assert.equal(host.severity, null);
    assert.equal(usage.severity, null);

    // An upload with a recorded run's id and time but a narrower range is not that run either.
    const desk = (body: Record<string, unknown>) => post(base, ingestBody({ hostId: "desk", publisherId: "desk-agent", ...body }));
    const deskHost = async () => ((await (await fetch(`${base}/api/v1/usage?days=2`)).json()) as { usage: { hosts: WarnedHost[] } }).usage.hosts.find((entry) => entry.hostId === "desk")!;
    const deskRun = run("desk-1", 0);
    assert.equal((await desk({ sequence: 1, status: "ok", error: null, warning, run: deskRun })).status, 200);
    assert.equal((await deskHost()).warning, warning);
    const narrower = { ...deskRun, range: { from: today, to: today }, days: deskRun.days.slice(1) };
    assert.equal((await desk({ sequence: 2, status: "ok", error: null, warning: null, run: narrower })).status, 200);
    assert.equal((await deskHost()).warning, warning, "a narrower replay of a recorded run leaves the warning");
  } finally {
    await stopServer(child);
    await rm(root, { recursive: true, force: true });
  }
});

test("a backfill whose run was reverted on a remote host returns 409, and a revert left unfinished removes its command at start", { timeout: 60_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "quota-remote-stopped-"));
  const snapshots = join(root, "data", "usage", ".snapshots");
  const folder = (runId: string) => join(snapshots, createHash("sha256").update(Buffer.from(runId, "utf16le")).digest("hex"), "hosts", "laptop");
  const hostFile = join(root, "data", "usage", ".remote-hosts", "laptop.json");
  const queued = { category: "cold", mode: "offline", queuedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 86_400_000).toISOString(), leasedUntil: null, deliveries: 0 };
  await mkdir(folder("reverted-run"), { recursive: true });
  await writeFile(join(folder("reverted-run"), "reverted.json"), JSON.stringify({ revertedAt: new Date().toISOString() }));
  await mkdir(join(folder("reverted-run"), "..", "ghost"));
  await writeFile(join(folder("reverted-run"), "..", "ghost", "reverted.json"), JSON.stringify({ revertedAt: new Date().toISOString() }));
  // Its stop markers cannot be read: the folder that would hold them is a file.
  await mkdir(join(folder("unreadable-run"), "..", ".."), { recursive: true });
  await writeFile(join(folder("unreadable-run"), ".."), "");
  await writeFile(join(snapshots, "reverts.json"), JSON.stringify({ reverts: [{ runId: "cut-off-run", hostIds: ["laptop"], skipConflicts: false, attempts: 0 }] }));
  await mkdir(join(root, "data", "usage", ".remote-hosts"), { recursive: true });
  await writeFile(hostFile, JSON.stringify({ hostId: "laptop", lastSeen: new Date().toISOString(), commands: [
    { ...queued, requestId: "cut-off-run", from: "2026-08-01", to: "2026-08-02" }, { ...queued, requestId: "live-run", from: "2026-08-03", to: "2026-08-04" },
  ] }));
  await writeFile(join(root, "data", "usage", ".remote-hosts", "desk.json"), JSON.stringify({ hostId: "desk", lastSeen: new Date().toISOString(), commands: [] }));
  await writeFile(join(root, "data", "usage", ".remote-hosts", "busy.json"), JSON.stringify({ hostId: "busy", lastSeen: new Date().toISOString(), commands: Array.from({ length: 64 }, (_, index) => ({ ...queued, requestId: `busy-${index}`, from: "2026-07-01", to: "2026-07-02" })) }));
  const { base, child, output } = await startServer(root, { REMOTE_API_TOKEN: TOKEN });
  try {
    const saved = async () => (JSON.parse(await readFile(hostFile, "utf8")) as { commands: Array<{ requestId: string }> }).commands.map((command) => command.requestId);
    for (const deadline = Date.now() + 10_000; (await saved()).includes("cut-off-run");) {
      assert.ok(Date.now() < deadline, output());
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.deepEqual(await saved(), ["live-run"]);
    const backfill = (body: Record<string, unknown>) => fetch(`${base}/api/v1/usage/cold`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ from: "2026-08-10", to: "2026-08-11", ...body }) });
    const refused = await backfill({ requestId: "reverted-run", hostId: "laptop" });
    assert.equal(refused.status, 409);
    assert.deepEqual(await refused.json(), { error: "Command belongs to a run reverted on laptop", failedHosts: [], fullHosts: [], stoppedHosts: ["laptop"], stoppingHosts: [], requestId: "reverted-run", runIds: {} });
    assert.deepEqual(await saved(), ["live-run"]);
    // For all hosts too, the run is refused before any host gets the request, this one included.
    const everywhere = await backfill({ requestId: "reverted-run" });
    assert.equal(everywhere.status, 409);
    assert.deepEqual(await everywhere.json(), { error: "Command belongs to a run reverted on laptop", failedHosts: [], fullHosts: [], stoppedHosts: ["laptop"], stoppingHosts: [], requestId: "reverted-run", runIds: {} });
    const deskFile = join(root, "data", "usage", ".remote-hosts", "desk.json");
    const deskQueue = async () => (JSON.parse(await readFile(deskFile, "utf8")) as { commands: Array<{ requestId: string }> }).commands.map((command) => command.requestId);
    assert.deepEqual([await saved(), await deskQueue()], [["live-run"], []]);
    assert.doesNotMatch(output(), /\[reverted-run\] local enqueue/);
    // Where the run was not reverted it can still go on.
    const onDesk = await backfill({ requestId: "reverted-run", hostId: "desk" });
    assert.equal(onDesk.status, 202);
    assert.deepEqual(((await onDesk.json()) as { runIds: unknown }).runIds, { desk: "reverted-run" });
    // A host that never checked in is unknown, even with a stop marker there.
    assert.equal((await backfill({ requestId: "reverted-run", hostId: "ghost" })).status, 404);
    // A marker that cannot be read refuses the request too, and a retry may succeed.
    const unreadable = await backfill({ requestId: "unreadable-run" });
    assert.equal(unreadable.status, 500);
    const unreadableBody = await unreadable.json() as { failedHosts: string[]; stoppedHosts: string[]; runIds: unknown };
    assert.deepEqual([unreadableBody.failedHosts.sort(), unreadableBody.stoppedHosts, unreadableBody.runIds], [["busy", "desk", "laptop", "local-box"], [], {}]);
    assert.deepEqual([await saved(), await deskQueue()], [["live-run"], ["reverted-run"]]);

    const queuedRun = await backfill({ requestId: "new-run", hostId: "laptop" });
    assert.equal(queuedRun.status, 202);
    assert.deepEqual(((await queuedRun.json()) as { runIds: unknown }).runIds, { laptop: "new-run" });
    assert.deepEqual(await saved(), ["live-run", "new-run"]);
    // One host's queue cannot be written and another's is full. The body names the run on each host that took the
    // request: on laptop the one it was merged into.
    await rename(deskFile, `${deskFile}.kept`);
    await mkdir(deskFile);
    const partly = await backfill({ requestId: "all-run" });
    assert.equal(partly.status, 500);
    assert.deepEqual(await partly.json(), { error: "Command could not be queued for desk and found a full queue on busy", failedHosts: ["desk"], fullHosts: ["busy"], stoppedHosts: [], stoppingHosts: [], requestId: "all-run", localAccepted: true, runIds: { "local-box": "all-run", laptop: "new-run" } });
    // A retry under the same ID reaches the host that failed, and is merged there too.
    await rm(deskFile, { recursive: true });
    await rename(`${deskFile}.kept`, deskFile);
    const retried = await backfill({ requestId: "all-run", hostId: "desk" });
    assert.equal(retried.status, 202);
    assert.deepEqual(((await retried.json()) as { runIds: unknown }).runIds, { desk: "reverted-run" });
    assert.deepEqual((JSON.parse(await readFile(deskFile, "utf8")) as { commands: Array<{ requestId: string; aliases?: string[] }> }).commands.map(({ requestId, aliases }) => ({ requestId, aliases })), [{ requestId: "reverted-run", aliases: ["all-run"] }]);
    // Names the store or the agents use for their own runs.
    for (const [requestId, error] of [["undo:new-run", "requestId must not start with undo:"], ["scheduled-x", "requestId must not start with scheduled-"]]) {
      const reserved = await backfill({ requestId });
      assert.equal(reserved.status, 400);
      assert.deepEqual(await reserved.json(), { error });
    }
  } finally {
    await stopServer(child);
    await rm(root, { recursive: true, force: true });
  }
});

/**
 * Pauses the server at a chosen read or rename, for a fixed order of events. `arm` names the next one, as `<function>
 * <path>` (a rename: the new path); the server stops once that call has its answer, which it gets only after `release`.
 */
async function holdReads(root: string): Promise<{ args: string[]; arm: (call: string) => Promise<void>; held: () => Promise<void>; release: () => Promise<void> }> {
  const armed = join(root, "hold-armed");
  const holding = join(root, "hold-holding");
  const preload = join(root, "hold.mjs");
  await writeFile(preload, `
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const armed = ${JSON.stringify(armed)}, holding = ${JSON.stringify(holding)};
for (const name of ["readdir", "readFile", "stat", "rename"]) {
  const original = fs.promises[name];
  fs.promises[name] = async (...args) => {
    try { return await original(...args); }
    finally {
      if (fs.existsSync(armed) && fs.readFileSync(armed, "utf8") === name + " " + args[name === "rename" ? 1 : 0]) {
        fs.renameSync(armed, holding);
        while (fs.existsSync(holding)) await new Promise((resolve) => setTimeout(resolve, 10));
      }
    }
  };
}
syncBuiltinESMExports();
`);
  return {
    args: ["--import", preload],
    arm: async (call) => {
      await writeFile(`${armed}.new`, call);
      await rename(`${armed}.new`, armed);
    },
    held: async () => {
      for (const deadline = Date.now() + 10_000; !existsSync(holding);) {
        assert.ok(Date.now() < deadline, "the server never made the armed read");
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    },
    release: () => rm(holding),
  };
}

/**
 * Each fixture row has more output tokens than the one before, so a cold run always replaces what an earlier fixture
 * stored: these tests are about reverts and pruning, not the merge, which keeps a stored row when only its cost changes.
 */
let outputTokens = 1;
const nextOutputTokens = () => outputTokens++;

const runFolder = (data: string, runId: string) => join(data, ".snapshots", createHash("sha256").update(Buffer.from(runId, "utf16le")).digest("hex"));

test("a background revert clears the dashboard cache, and usage stored while a dashboard is built is not left out of it", { timeout: 60_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "quota-dashboard-cache-"));
  const data = join(root, "data", "usage");
  const today = new Date().toISOString().slice(0, 10);
  const daily = (costs: Record<string, number>) => ({ daily: Object.entries(costs).map(([agent, cost]) => ({ date: today, agent, modelBreakdowns: [{ modelName: "model-a", inputTokens: 1, outputTokens: nextOutputTokens(), cost }] })) });
  const usage = (runId: string, cost: number, ageMs: number) => ({ schemaVersion: 2, hostId: "laptop", date: today, timezone: "UTC", category: "cold", runId, generatedAt: new Date(Date.now() - ageMs).toISOString(), data: daily({ codex: cost }) });
  const seeded = new FilesystemUsageStore({ dataRoot: data });
  await seeded.ingest(usage("old", 1, 120_000));
  await seeded.ingest(usage("run", 5, 60_000));
  seeded.close();
  // Every date is held, so the local scheduler queues nothing and no local backfill clears the cache.
  await mkdir(join(data, ".snapshots", "holds"), { recursive: true });
  await writeFile(join(data, ".snapshots", "holds", "local-box.json"), JSON.stringify({ dates: Array.from({ length: 400 }, (_, offset) => new Date(Date.now() - offset * 86_400_000).toISOString().slice(0, 10)) }));
  await writeFile(join(data, ".snapshots", "reverts.json"), JSON.stringify({ reverts: [{ runId: "run", hostIds: ["laptop"], skipConflicts: false, attempts: 0 }] }));
  const config = join(root, "cache-config.json");
  await writeFile(config, JSON.stringify({ usageSources: { codex: { enabled: true } }, providers: Object.fromEntries(["codex", "openrouter", "ollama"].map((id) => [id, { enabled: false }])) }));
  const reads = await holdReads(root);
  // The revert replayed at start stops before it changes anything.
  await reads.arm(`readFile ${join(runFolder(data, "run"), "run.json")}`);
  const { base, child, output } = await startServer(root, { REMOTE_API_TOKEN: TOKEN, CONFIG_PATH: config }, reads.args);
  try {
    const dashboard = async (query = "") => {
      const value = await (await fetch(`${base}/api/v1/dashboard?days=1${query}`)).json() as { usage: { records: Array<{ hostId: string; provider: string; costUsd: number }> }; cache: { fetchedAt: string } };
      return { costs: Object.fromEntries(value.usage.records.filter((record) => record.hostId === "laptop").map((record) => [record.provider, record.costUsd])), fetchedAt: value.cache.fetchedAt };
    };
    let sequence = 0;
    const upload = async (costs: Record<string, number>) => {
      sequence += 1;
      const run = { category: "hot", runId: `hot-${sequence}`, generatedAt: new Date().toISOString(), range: { from: today, to: today }, days: [{ date: today, data: daily(costs) }] };
      assert.equal((await post(base, ingestBody({ sequence, status: "ok", error: null, run }))).status, 200);
    };
    await reads.held();
    // The local hot run at start clears the cache as well: it must be over.
    for (const deadline = Date.now() + 10_000; !(await readLogs(root)).includes("job complete status=success");) {
      assert.ok(Date.now() < deadline, output());
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const before = await dashboard();
    assert.deepEqual(before.costs, { codex: 5 });
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal((await dashboard()).fetchedAt, before.fetchedAt, "cached");
    await reads.release();
    for (const deadline = Date.now() + 10_000; (await dashboard()).costs.codex !== 1;) {
      assert.ok(Date.now() < deadline, `the cached dashboard outlived the revert; ${output()}`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }

    // Stored after the build read the date.
    await reads.arm(`readFile ${join(data, "laptop", today.slice(0, 4), today.slice(5, 7), today.slice(8, 10), "codex.json")}`);
    let building = dashboard("&refresh=1");
    await reads.held();
    await upload({ codex: 9 });
    await reads.release();
    assert.deepEqual((await building).costs, { codex: 1 }, "built from what was there before");
    assert.deepEqual((await dashboard()).costs, { codex: 9 }, "and not cached");

    // Stored after the build listed the tools, which it does before it reads any usage: the next read is of the Cursor
    // imports.
    await reads.arm(`readdir ${join(root, "data", "cursor-usage")}`);
    building = dashboard("&refresh=1");
    await reads.held();
    await upload({ codex: 9, "new-tool": 4 });
    await reads.release();
    assert.deepEqual((await building).costs, { codex: 9 }, "the new tool was not listed yet");
    assert.deepEqual((await dashboard()).costs, { codex: 9, "new-tool": 4 }, "and not cached");
  } finally {
    await reads.release().catch(() => undefined);
    await stopServer(child);
    await rm(root, { recursive: true, force: true });
  }
});

test("a backfill goes to the hosts it was checked for, and names the run it was saved under when that cannot be checked again", { timeout: 60_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "quota-backfill-hosts-"));
  const data = join(root, "data", "usage");
  const command = { category: "cold", mode: "offline", queuedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 86_400_000).toISOString(), leasedUntil: null, deliveries: 0 };
  const queue = (hostId: string) => join(data, ".remote-hosts", `${hostId}.json`);
  await mkdir(join(data, ".remote-hosts"), { recursive: true });
  // Away for longer than a command would wait, so an all-host request skips it.
  await writeFile(queue("returning"), JSON.stringify({ hostId: "returning", lastSeen: new Date(Date.now() - 8 * 86_400_000).toISOString(), commands: [] }));
  // Saved before IDs no run can be stored under were refused.
  await writeFile(queue("desk"), JSON.stringify({ hostId: "desk", lastSeen: new Date().toISOString(), commands: [
    { ...command, requestId: "undo:legacy", from: "2026-08-01", to: "2026-08-02" }, { ...command, requestId: " ", from: "2026-08-03", to: "2026-08-04" }, { ...command, requestId: "live", from: "2026-08-05", to: "2026-08-06" },
  ] }));
  await mkdir(join(runFolder(data, "old-run"), "hosts", "returning"), { recursive: true });
  await writeFile(join(runFolder(data, "old-run"), "hosts", "returning", "reverted.json"), JSON.stringify({ revertedAt: new Date().toISOString() }));
  const reads = await holdReads(root);
  // Local backfills (offline) run until the gate opens.
  const gate = join(root, "gate");
  const binary = join(root, "gated-ccusage.sh");
  await writeFile(binary, `#!/bin/sh\ncase " $* " in *" --offline "*) while [ ! -e "${gate}" ]; do sleep 0.1; done ;; esac\nprintf '{"daily":[]}\\n'\n`);
  await chmod(binary, 0o700);
  const { base, child, output } = await startServer(root, { REMOTE_API_TOKEN: TOKEN, CCUSAGE_BIN: binary }, reads.args);
  try {
    const backfill = (body: Record<string, unknown>) => fetch(`${base}/api/v1/usage/cold`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const queued = async (hostId: string) => (JSON.parse(await readFile(queue(hostId), "utf8")) as { commands: Array<{ requestId: string }> }).commands.map((entry) => entry.requestId);

    // A host that checks in while the markers are read was not checked: it is left out, not refused halfway.
    await reads.arm(`stat ${join(runFolder(data, "old-run"), "hosts", "local-box", "reverted.json")}`);
    const everywhere = backfill({ requestId: "old-run", from: "2026-08-10", to: "2026-08-11" });
    await reads.held();
    assert.equal((await post(base, ingestBody({ hostId: "returning" }))).status, 200);
    await reads.release();
    const accepted = await everywhere;
    assert.equal(accepted.status, 202, output());
    assert.deepEqual(((await accepted.json()) as { runIds: unknown }).runIds, { "local-box": "old-run", desk: "old-run" });
    assert.deepEqual(await queued("returning"), []);

    // Commands no run can be stored under cover no request, and no new ones are taken.
    assert.deepEqual(await queued("desk"), ["live", "old-run"]);
    for (const [from, to] of [["2026-08-01", "2026-08-02"], ["2026-08-03", "2026-08-04"]]) {
      const fresh = await backfill({ requestId: `fresh-${from}`, hostId: "desk", from, to });
      assert.deepEqual(((await fresh.json()) as { runIds: unknown }).runIds, { desk: `fresh-${from}` });
    }
    const blank = await backfill({ requestId: "  ", from: "2026-08-10", to: "2026-08-11" });
    assert.equal(blank.status, 400);

    // Merged into a run whose marker is read once, before the merge, and cannot be read again after it.
    const marker = join(runFolder(data, "live"), "hosts");
    await reads.arm(`stat ${join(marker, "desk", "reverted.json")}`);
    const merging = backfill({ requestId: "merged", hostId: "desk", from: "2026-08-05", to: "2026-08-06" });
    await reads.held();
    await mkdir(runFolder(data, "live"), { recursive: true });
    await writeFile(marker, "");
    await reads.release();
    const unsettled = await merging;
    assert.equal(unsettled.status, 500);
    assert.deepEqual(await unsettled.json(), { error: "Command joined a run that could not be checked for a revert on desk", failedHosts: ["desk"], fullHosts: [], stoppedHosts: [], stoppingHosts: [], requestId: "merged", runIds: { desk: "live" } });
    // The log is written after the response.
    for (const deadline = Date.now() + 10_000; !(await readLogs(root)).includes("[merged] command failed reason=run-check-failure runId=live ");) {
      assert.ok(Date.now() < deadline, await readLogs(root));
      await new Promise((resolve) => setTimeout(resolve, 20));
    }

    // An error about another host also says when this one did not take the request.
    let status = 202;
    for (let day = 1; status === 202; day += 1) {
      assert.ok(day <= 28, "the local queue never filled up");
      const date = `2026-07-${String(day).padStart(2, "0")}`;
      ({ status } = await backfill({ hostId: "local-box", from: date, to: date }));
    }
    assert.equal(status, 429);
    await rm(queue("desk"));
    await mkdir(queue("desk"));
    const partly = await backfill({ requestId: "partly", from: "2026-08-20", to: "2026-08-21" });
    assert.equal(partly.status, 500);
    assert.deepEqual(await partly.json(), { error: "Command could not be queued for desk", failedHosts: ["desk"], fullHosts: [], stoppedHosts: [], stoppingHosts: [], requestId: "partly", localAccepted: false, runIds: { returning: "partly" } });
  } finally {
    await reads.release().catch(() => undefined);
    await writeFile(gate, "");
    await stopServer(child);
    await rm(root, { recursive: true, force: true });
  }
});

async function readLogs(root: string): Promise<string> {
  const directory = join(root, "logs");
  const names = await readdir(directory).catch(() => []);
  return (await Promise.all(names.map((name) => readFile(join(directory, name), "utf8")))).join("\n");
}

/** Resolves once the server has logged this; it writes the log after it answers. */
async function logged(root: string, text: string): Promise<void> {
  for (const deadline = Date.now() + 10_000; !(await readLogs(root)).includes(text);) {
    assert.ok(Date.now() < deadline, `not logged: ${text}\n${await readLogs(root)}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

type ColdCall = { status: number; body: Record<string, any> };

/** A server with usage stored by "old" and then by "run", on two dates of "laptop"; "desk" has checked in and has none. */
async function revertServer(env: (root: string) => Promise<{ env?: Record<string, string>; nodeArgs?: string[] }> = async () => ({})) {
  const root = await mkdtemp(join(tmpdir(), "quota-revert-api-"));
  const data = join(root, "data", "usage");
  const day = (ago: number) => new Date(Date.now() - ago * 86_400_000).toISOString().slice(0, 10);
  const dates = [day(5), day(4)];
  const usage = (runId: string, date: string, cost: number, ageMs: number) => ({ schemaVersion: 2, hostId: "laptop", date, timezone: "UTC", category: "cold", runId, generatedAt: new Date(Date.now() - ageMs).toISOString(), data: { daily: [{ date, agent: "codex", modelBreakdowns: [{ modelName: "model-a", inputTokens: 1, outputTokens: nextOutputTokens(), cost }] }] } });
  const seeded = new FilesystemUsageStore({ dataRoot: data });
  for (const date of dates) await seeded.ingest(usage("old", date, 1, 180_000));
  for (const date of dates) await seeded.ingest(usage("run", date, 5, 120_000));
  await seeded.ingest(usage("newer", dates[1], 9, 60_000));
  seeded.close();
  // Every date is held, so the local scheduler queues nothing.
  await mkdir(join(data, ".snapshots", "holds"), { recursive: true });
  await writeFile(join(data, ".snapshots", "holds", "local-box.json"), JSON.stringify({ dates: Array.from({ length: 400 }, (_, offset) => day(offset)) }));
  await mkdir(join(data, ".remote-hosts"), { recursive: true });
  await writeFile(join(data, ".remote-hosts", "desk.json"), JSON.stringify({ hostId: "desk", lastSeen: new Date().toISOString(), commands: [] }));
  const config = join(root, "revert-config.json");
  await writeFile(config, JSON.stringify({ usageSources: { codex: { enabled: true } }, providers: Object.fromEntries(["codex", "openrouter", "ollama"].map((id) => [id, { enabled: false }])) }));
  const extra = await env(root);
  const { base, child, output } = await startServer(root, { REMOTE_API_TOKEN: TOKEN, CONFIG_PATH: config, ...extra.env }, extra.nodeArgs);
  const call = async (path: string, body?: unknown, headers: Record<string, string> = {}): Promise<ColdCall> => {
    const response = await fetch(`${base}/api/v1/usage/cold${path}`, body === undefined ? { headers } : { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() as Record<string, any> };
  };
  return {
    root, data, dates, output, base,
    call,
    revert: (body: unknown) => call("/revert", body),
    costs: async () => {
      const value = await (await fetch(`${base}/api/v1/dashboard?days=10`)).json() as { usage: { records: Array<{ hostId: string; date: string; costUsd: number }> } };
      return dates.map((date) => value.usage.records.find((record) => record.hostId === "laptop" && record.date === date)?.costUsd);
    },
    stop: async () => {
      await stopServer(child);
      await rm(root, { recursive: true, force: true });
    },
  };
}

test("a run is listed, refused over a conflict, reverted past it, by force, and its undo run reverted, over HTTP", { timeout: 60_000 }, async () => {
  const server = await revertServer();
  const { dates, call, revert, costs } = server;
  try {
    const at = (date: string) => ({ hostId: "laptop", date });
    const listed = async (requestId: string) => (await call("/snapshots")).body.runs.find((run: { requestId: string }) => run.requestId === requestId);
    const first = await listed("run");
    assert.deepEqual([first.scheduled, first.hosts.map((host: Record<string, unknown>) => [host.hostId, host.status, host.dates])], [false, [["laptop", "active", dates.map((date) => ({ date, state: "captured" }))]]]);
    assert.deepEqual(await costs(), [5, 9]);

    const everyHost = ["desk", "laptop", "local-box"];
    const refused = await revert({ requestId: "run" });
    assert.equal(refused.status, 409);
    assert.deepEqual([refused.body.requestId, refused.body.stoppedHosts, refused.body.restored, refused.body.restorable], ["run", everyHost, [], [at(dates[0])]]);
    assert.deepEqual(refused.body.conflicts.map(({ hostId, date }: Record<string, unknown>) => ({ hostId, date })), [at(dates[1])]);
    assert.match(refused.body.error, /the run is stopped/);
    assert.deepEqual(await costs(), [5, 9]);
    // Stopped on every host, also where it wrote nothing.
    assert.deepEqual((await listed("run")).hosts.map((host: Record<string, unknown>) => [host.hostId, host.status]), everyHost.map((hostId) => [hostId, "stopped"]));
    const again = await call("", { requestId: "run", from: dates[0], to: dates[0], hostId: "desk" });
    assert.deepEqual([again.status, again.body.stoppedHosts], [409, ["desk"]]);

    const skipped = await revert({ requestId: "run", hostId: "laptop", skipConflicts: true });
    assert.deepEqual([skipped.status, skipped.body.stoppedHosts, skipped.body.restored, skipped.body.undoRunIds], [200, ["laptop"], [at(dates[0])], []]);
    assert.equal(skipped.body.skipped.length, 1);
    assert.equal("error" in skipped.body || "refused" in skipped.body, false);
    assert.deepEqual(await costs(), [1, 9], "the cached dashboard is gone");

    const forced = await revert({ requestId: "run", force: true });
    assert.deepEqual([forced.status, forced.body.restored], [200, dates.map(at)]);
    assert.deepEqual(await costs(), [1, 1]);
    const [undoRunId] = forced.body.undoRunIds;
    assert.equal((await listed("run")).hosts.find((host: Record<string, unknown>) => host.hostId === "laptop").status, "reverted");
    // Only where the undo run saved something.
    const undone = await revert({ requestId: undoRunId });
    assert.deepEqual([undone.status, undone.body.stoppedHosts, undone.body.restored], [200, ["laptop"], [at(dates[1])]]);
    assert.deepEqual(await costs(), [1, 9]);
    assert.deepEqual((await listed(undoRunId)).hosts.map((host: Record<string, unknown>) => host.hostId), ["laptop"]);
    const elsewhere = await revert({ requestId: undoRunId, hostId: "desk" });
    assert.deepEqual([elsewhere.status, elsewhere.body.error], [404, "The undo run has nothing to undo on desk"]);
    await logged(server.root, "[cold] [revert] [run] refused reason=conflicts hosts=desk,laptop,local-box restored=0 conflicts=1 ");
    await logged(server.root, `[cold] [revert] [run] done hosts=desk,laptop,local-box restored=2 conflicts=0 skipped=0 busy=0 missing=0 undoRuns=${undoRunId} `);
  } finally {
    await server.stop();
  }
});

test("a revert of a run that wrote nothing yet stops it on every known host; unknown hosts and undo runs are 404", { timeout: 60_000 }, async () => {
  const server = await revertServer();
  const { data, dates, call, revert } = server;
  try {
    assert.equal((await call("", { requestId: "waiting", from: dates[0], to: dates[0], hostId: "desk" })).status, 202);
    const stopped = await revert({ requestId: "waiting" });
    assert.deepEqual([stopped.status, stopped.body], [200, { requestId: "waiting", stoppedHosts: ["desk", "laptop", "local-box"], restored: [], restorable: [], conflicts: [], skipped: [], busy: [], missing: [], undoRunIds: [], retrying: false }]);
    assert.deepEqual(JSON.parse(await readFile(join(data, ".remote-hosts", "desk.json"), "utf8")).commands, [], "its queued command is gone");
    assert.deepEqual([(await revert({ requestId: "run", hostId: "nowhere" })).status, (await revert({ requestId: "undo:none:2026-09-18T12:00:00.000Z" })).status, (await revert({ requestId: "undo:none:2026-09-18T12:00:00.000Z", hostId: "laptop" })).status], [404, 404, 404]);
    const before = (await call("/snapshots")).body;
    assert.deepEqual(before.runs.map((run: { requestId: string }) => run.requestId).sort(), ["newer", "old", "run", "waiting"]);

    for (const body of [
      {}, { requestId: " " }, { requestId: "x".repeat(129) }, { requestId: 7 },
      { requestId: "run", hostId: "../x" }, { requestId: "run", hostId: "" }, { requestId: "run", hostId: null },
      { requestId: "run", force: "true" }, { requestId: "run", skipConflicts: 1 }, { requestId: "run", abandon: null },
      { requestId: "run", abandon: true, hostId: "laptop" }, { requestId: "run", abandon: true, force: true }, { requestId: "run", abandon: true, skipConflicts: true },
    ]) assert.equal((await revert(body)).status, 400, JSON.stringify(body));
    const raw = async (body: string | Buffer) => (await fetch(`${server.base}/api/v1/usage/cold/revert`, { method: "POST", body })).status;
    assert.deepEqual([await raw("null"), await raw("[]"), await raw("{"), await raw(""), await raw(JSON.stringify({ requestId: "run", pad: "x".repeat(100_000) }))], [400, 400, 400, 400, 413]);
    // Invalid UTF-8 must not turn into another run's ID.
    assert.equal(await raw(Buffer.concat([Buffer.from('{"requestId":"run'), Buffer.from([0xff]), Buffer.from('"}')])), 400);
    // Too large is answered without waiting for the rest of the body.
    const tooLarge = await new Promise<number | undefined>((resolve, reject) => {
      const request = httpRequest(`${server.base}/api/v1/usage/cold/revert`, { method: "POST" }, (response) => { response.resume(); resolve(response.statusCode); request.destroy(); });
      request.on("error", reject);
      request.setTimeout(10_000, () => request.destroy(new Error("the server waits for the rest of the body")));
      request.write(Buffer.alloc(100_001, " "));
    });
    assert.equal(tooLarge, 413);
    const crossSite = { origin: "https://elsewhere.example" };
    assert.deepEqual([(await call("/revert", { requestId: "run" }, crossSite)).status, (await call("/snapshots", undefined, crossSite)).status], [403, 403]);
    assert.deepEqual((await call("/snapshots")).body, before, "nothing changed");
  } finally {
    await server.stop();
  }
});

test("an unfinished revert is listed, blocks a new one while it is being abandoned, and can be abandoned over HTTP", { timeout: 60_000 }, async () => {
  const server = await revertServer();
  const { data, dates, call, revert, costs } = server;
  try {
    // The date's captured files cannot be read: the revert fails, and stays journaled.
    const captured = join(runFolder(data, "run"), "hosts", "laptop", dates[0], "entry.json");
    const entry = await readFile(captured, "utf8");
    await writeFile(captured, "{");
    const failed = await revert({ requestId: "run", hostId: "laptop", skipConflicts: true });
    assert.deepEqual([failed.status, failed.body.requestId], [500, "run"]);
    assert.match(failed.body.error, /^The revert did not finish/);
    const list = (await call("/snapshots")).body;
    assert.deepEqual(list.reverts.map(({ attempts, ...rest }: Record<string, unknown>) => rest), [{ requestId: "run", hostIds: ["laptop"], skipConflicts: true, force: false, abandoning: false, stuck: false }]);
    assert.equal(list.unreadable.length, 1);
    await logged(server.root, "[cold] [revert] [run] revert failed error=");
    // Its abandon cannot read the date either, so it stays journaled, and a new revert waits for it.
    const abandoning = await revert({ requestId: "run", abandon: true });
    assert.deepEqual([abandoning.status, abandoning.body], [200, { requestId: "run", abandoned: [], unreadable: [{ hostId: "laptop", date: dates[0] }] }]);
    const blocked = await revert({ requestId: "run" });
    assert.deepEqual([blocked.status, blocked.body], [409, { error: "A revert of this run is being abandoned; try again once that is done", requestId: "run", stoppedHosts: ["laptop"] }]);
    await logged(server.root, "[cold] [revert] [run] refused reason=abandoning stopped=laptop ");
    assert.equal((await call("/snapshots")).body.reverts[0].abandoning, true);
    await writeFile(captured, entry);
    const abandoned = await revert({ requestId: "run", abandon: true });
    assert.deepEqual([abandoned.status, abandoned.body.unreadable], [200, []]);
    assert.deepEqual((await call("/snapshots")).body.reverts, []);
    assert.deepEqual(await costs(), [5, 9]);
    assert.equal((await revert({ requestId: "run", skipConflicts: true })).status, 200);
    assert.deepEqual(await costs(), [1, 9]);
  } finally {
    await server.stop();
  }
});

test("a local run is not reverted while it is queued or running, also when the two requests come together", { timeout: 60_000 }, async () => {
  let reads!: Awaited<ReturnType<typeof holdReads>>;
  let gate = "";
  const server = await revertServer(async (root) => {
    reads = await holdReads(root);
    gate = join(root, "cold-gate");
    const binary = join(root, "gated-stub.sh");
    await writeFile(binary, `#!/bin/sh\ncase " $* " in *" --offline "*) while [ ! -e "${gate}" ]; do sleep 0.1; done ;; esac\nprintf '{"daily":[]}\\n'\n`);
    await chmod(binary, 0o700);
    return { env: { CCUSAGE_BIN: binary }, nodeArgs: reads.args };
  });
  const { data, dates, call, revert } = server;
  try {
    const backfill = (requestId: string, date: string) => call("", { requestId, from: date, to: date, hostId: "local-box" });
    const active = (requestId: string) => ({ error: "The run is still queued or running on local-box; revert it once it is done", requestId, activeHosts: ["local-box"] });
    // The revert comes while the backfill is checked, before it is in the queue.
    await reads.arm(`stat ${join(runFolder(data, "first"), "hosts", "local-box", "reverted.json")}`);
    const queueing = backfill("first", dates[0]);
    await reads.held();
    const reverting = revert({ requestId: "first" });
    await logged(server.root, "[cold] [first] waits for an earlier request for this run");
    await reads.release();
    assert.equal((await queueing).status, 202);
    assert.deepEqual(await reverting, { status: 409, body: active("first") });
    // Queued behind it.
    assert.equal((await backfill("second", dates[1])).status, 202);
    assert.deepEqual(await revert({ requestId: "second", hostId: "local-box" }), { status: 409, body: active("second") });
    assert.deepEqual((await call("/snapshots")).body.runs.map((run: { requestId: string }) => run.requestId).filter((id: string) => id === "first" || id === "second"), [], "not stopped");
    // On another host it can be.
    assert.equal((await revert({ requestId: "second", hostId: "desk" })).status, 200);

    // The backfill comes while the run is being reverted, before it is stopped.
    await writeFile(join(data, ".snapshots", "reverts.json"), JSON.stringify({ reverts: [] }));
    await reads.arm(`readFile ${join(data, ".snapshots", "reverts.json")}`);
    const third = revert({ requestId: "third" });
    await reads.held();
    const late = backfill("third", dates[0]);
    await logged(server.root, "[cold] [third] waits for an earlier request for this run");
    await reads.release();
    assert.equal((await third).status, 200);
    const refused = await late;
    assert.deepEqual([refused.status, refused.body.stoppedHosts], [409, ["local-box"]]);

    await writeFile(gate, "");
    for (const deadline = Date.now() + 15_000; (await revert({ requestId: "second", hostId: "local-box" })).status !== 200;) {
      assert.ok(Date.now() < deadline, server.output());
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  } finally {
    await writeFile(gate, "").catch(() => undefined);
    await server.stop();
  }
});

test("a run with an unfinished revert takes no new work on any host it names, nor covers another request there", { timeout: 60_000 }, async () => {
  const server = await revertServer();
  const { data, dates, call, revert } = server;
  try {
    assert.equal((await post(server.base, ingestBody({ hostId: "office" }))).status, 200);
    const backfill = (requestId: string, hostId: string) => call("", { requestId, from: dates[0], to: dates[0], hostId });
    assert.equal((await backfill("waiting", "office")).status, 202);
    // The revert stops the hosts in order and fails at the first, so the others have no stop marker yet.
    const broken = join(runFolder(data, "waiting"), "hosts", "desk", "host.json");
    await mkdir(join(broken, ".."), { recursive: true });
    await writeFile(broken, "{");
    assert.equal((await revert({ requestId: "waiting" })).status, 500);
    assert.deepEqual(["office", "local-box"].map((hostId) => existsSync(join(runFolder(data, "waiting"), "hosts", hostId, "reverted.json"))), [false, false]);
    for (const hostId of ["office", "local-box"]) {
      const refused = await backfill("waiting", hostId);
      assert.deepEqual([refused.status, refused.body.error, refused.body.stoppedHosts, refused.body.stoppingHosts], [409, `Command belongs to a run with an unfinished revert on ${hostId}`, [], [hostId]]);
    }
    // The host it failed at already has its stop marker.
    const stopped = await backfill("waiting", "desk");
    assert.deepEqual([stopped.status, stopped.body.stoppedHosts, stopped.body.stoppingHosts], [409, ["desk"], []]);
    // For the same range as the run's queued command, which the revert will remove.
    const other = await backfill("other", "office");
    assert.deepEqual([other.status, other.body.runIds], [202, { office: "other" }]);
    // Not stopped there yet, so it keeps its own command in case the revert is abandoned.
    assert.deepEqual(JSON.parse(await readFile(join(data, ".remote-hosts", "office.json"), "utf8")).commands.map((command: { requestId: string }) => command.requestId), ["waiting", "other"]);
    await rm(broken);
    assert.equal((await revert({ requestId: "waiting" })).status, 200);
    assert.deepEqual(JSON.parse(await readFile(join(data, ".remote-hosts", "office.json"), "utf8")).commands.map((command: { requestId: string }) => command.requestId), ["other"]);
  } finally {
    await server.stop();
  }
});

test("a revert covers a host that checks in for the first time while a backfill for it is queued", { timeout: 60_000 }, async () => {
  let reads!: Awaited<ReturnType<typeof holdReads>>;
  const server = await revertServer(async (root) => {
    reads = await holdReads(root);
    return { nodeArgs: reads.args };
  });
  const { data, dates, call, revert } = server;
  try {
    await reads.arm(`rename ${join(data, ".remote-hosts", "fresh.json")}`);
    const checkIn = post(server.base, ingestBody({ hostId: "fresh" }));
    await reads.held();
    const queueing = call("", { requestId: "new-host-run", from: dates[0], to: dates[0], hostId: "fresh" });
    await logged(server.root, "[new-host-run] remote dispatch");
    const reverting = revert({ requestId: "new-host-run" });
    await logged(server.root, "[cold] [new-host-run] waits for an earlier request for this run");
    await reads.release();
    assert.equal((await checkIn).status, 200);
    assert.equal((await queueing).status, 202);
    const reverted = await reverting;
    assert.deepEqual([reverted.status, reverted.body.stoppedHosts], [200, ["desk", "fresh", "laptop", "local-box"]]);
    assert.deepEqual(JSON.parse(await readFile(join(data, ".remote-hosts", "fresh.json"), "utf8")).commands, []);
  } finally {
    await server.stop();
  }
});

test("a run ID whose characters are split over chunks of the request is read as it was sent", { timeout: 60_000 }, async () => {
  const server = await revertServer(async (root) => {
    // Hands the server every request body one byte at a time.
    const preload = join(root, "bytes.mjs");
    await writeFile(preload, `
import http from "node:http";
const emit = http.Server.prototype.emit;
http.Server.prototype.emit = function (name, request, ...rest) {
  if (name === "request") {
    const whole = request[Symbol.asyncIterator].bind(request);
    request[Symbol.asyncIterator] = async function* () {
      for await (const chunk of whole()) for (let index = 0; index < chunk.length; index += 1) yield chunk.subarray(index, index + 1);
    };
  }
  return emit.call(this, name, request, ...rest);
};
`);
    return { nodeArgs: ["--import", preload] };
  });
  try {
    const queued = await server.call("", { requestId: "b\u00e9", from: server.dates[0], to: server.dates[0], hostId: "desk" });
    assert.deepEqual([queued.status, queued.body.runIds], [202, { desk: "b\u00e9" }]);
    const answer = await server.revert({ requestId: "r\u00e9", hostId: "desk" });
    assert.deepEqual([answer.status, answer.body.requestId], [200, "r\u00e9"]);
    assert.ok(existsSync(runFolder(server.data, "r\u00e9")));
  } finally {
    await server.stop();
  }
});

test("every run in the list can be reverted, also one under an ID a backfill request may not use", { timeout: 60_000 }, async () => {
  const server = await revertServer();
  const { dates, call, revert, costs } = server;
  try {
    const requestId = "agent\nrun";
    const run = { category: "cold", runId: requestId, generatedAt: new Date().toISOString(), range: { from: dates[0], to: dates[0] }, days: [{ date: dates[0], data: { daily: [{ date: dates[0], agent: "codex", modelBreakdowns: [{ modelName: "model-a", inputTokens: 1, outputTokens: nextOutputTokens(), cost: 7 }] }] } }] };
    assert.equal((await post(server.base, ingestBody({ run }))).status, 200);
    assert.deepEqual(await costs(), [7, 9]);
    assert.ok((await call("/snapshots")).body.runs.some((listed: { requestId: string }) => listed.requestId === requestId));
    assert.equal((await call("", { requestId, from: dates[0], to: dates[0] })).status, 400);
    const reverted = await revert({ requestId, hostId: "laptop" });
    assert.deepEqual([reverted.status, reverted.body.requestId, reverted.body.restored], [200, requestId, [{ hostId: "laptop", date: dates[0] }]]);
    assert.deepEqual(await costs(), [5, 9]);
    assert.equal((await revert({ requestId, abandon: true })).status, 200);
    // One log line each, whatever the ID holds.
    await logged(server.root, "[cold] [revert] [agent run] done hosts=laptop restored=1 ");
  } finally {
    await server.stop();
  }
});

test("server snapshot pruning honors environment limits, protects queued remote commands, prunes old holds and logs snapshot size", { timeout: 60_000 }, async () => {
  const server = await revertServer(async (root) => {
    const data = join(root, "data", "usage");
    const dayMs = 86_400_000;
    const daysAgo = (days: number) => new Date(Date.now() - days * dayMs).toISOString();
    const dateAgo = (days: number) => new Date(Date.now() - days * dayMs).toISOString().slice(0, 10);
    const veryOldDate = dateAgo(380);
    const oldDate = dateAgo(20);
    const recentDate = dateAgo(5);
    const keptHoldDate = dateAgo(4);
    const seedRun = async (runId: string, hostId: string, ageDays: number, scheduled = false) => {
      const store = new FilesystemUsageStore({ dataRoot: data, now: () => new Date(Date.now() - ageDays * dayMs) });
      await store.ingest({
        schemaVersion: 2,
        hostId,
        date: recentDate,
        timezone: "UTC",
        category: "cold",
        runId,
        generatedAt: daysAgo(ageDays),
        data: { daily: [{ date: recentDate, agent: "codex", modelBreakdowns: [{ modelName: "model-a", inputTokens: 1, outputTokens: nextOutputTokens(), cost: 2 }] }] },
      }, { scheduled });
      store.close();
    };
    // Seed an old manual run on two hosts ("laptop" and "desk"), an older and newer scheduled run, and an expired tombstone.
    await seedRun("aged-manual", "laptop", 12, false);
    await seedRun("aged-manual", "desk", 12, false);
    await seedRun("scheduled-old", "laptop", 12, true);
    await seedRun("scheduled-keep", "laptop", 9, true);
    const expiredTombstoneHost = join(runFolder(data, "expired-tombstone"), "hosts", "laptop");
    await mkdir(expiredTombstoneHost, { recursive: true });
    await writeFile(join(runFolder(data, "expired-tombstone"), "run.json"), JSON.stringify({ runId: "expired-tombstone", createdAt: daysAgo(40), scheduled: false }));
    await writeFile(join(expiredTombstoneHost, "host.json"), JSON.stringify({ lastWriteAt: daysAgo(40), prunedAt: daysAgo(16), prunedDates: [oldDate] }));
    // Keep a live cold command for aged-manual on "desk" only, so desk is protected while laptop is pruned.
    const deskFile = join(data, ".remote-hosts", "desk.json");
    const deskRecord = JSON.parse(await readFile(deskFile, "utf8"));
    deskRecord.commands.push({
      requestId: "aged-manual",
      category: "cold",
      from: recentDate,
      to: recentDate,
      mode: "offline",
      queuedAt: daysAgo(1),
      expiresAt: new Date(Date.now() + 3 * dayMs).toISOString(),
      leasedUntil: null,
      deliveries: 0,
    });
    await writeFile(deskFile, JSON.stringify(deskRecord, null, 2));
    // Remote host keeps holds for at least 370 days even when the dashboard's CCUSAGE_DAYS=10: veryOldDate expires, oldDate and keptHoldDate stay.
    await writeFile(join(data, ".snapshots", "holds", "laptop.json"), JSON.stringify({ dates: [veryOldDate, oldDate, keptHoldDate] }));
    // Local host honors CCUSAGE_DAYS=10: oldDate expires while keptHoldDate stays.
    await writeFile(join(data, ".snapshots", "holds", "local-box.json"), JSON.stringify({ dates: [oldDate, keptHoldDate] }));
    return {
      env: {
        CCUSAGE_DAYS: "10",
        SNAPSHOT_MAX_AGE_DAYS: "10",
        SNAPSHOT_MAX_MANUAL_RUNS: "10",
        SNAPSHOT_MAX_SCHEDULED_RUNS: "1",
        SNAPSHOT_TOMBSTONE_DAYS: "15",
      },
    };
  });
  try {
    const triggerDate = server.dates[0];
    const run = {
      category: "cold",
      runId: "prune-trigger",
      generatedAt: new Date().toISOString(),
      range: { from: triggerDate, to: triggerDate },
      days: [{ date: triggerDate, data: { daily: [{ date: triggerDate, agent: "codex", modelBreakdowns: [{ modelName: "model-a", inputTokens: 1, outputTokens: nextOutputTokens(), cost: 3 }] }] } }],
    };
    assert.equal((await post(server.base, ingestBody({ run }))).status, 200);
    await logged(server.root, "Pruned snapshots:");
    const logs = await readLogs(server.root);
    assert.match(logs, /Pruned snapshots: 2 host part\(s\), 0 restored capture\(s\), 1 expired run\(s\), 2 hold\(s\); \.snapshots size \d+ bytes/);

    const listed = (await server.call("/snapshots")).body.runs as Array<{ requestId: string; hosts: Array<{ hostId: string; dates: unknown[]; prunedDates: string[] }> }>;
    const aged = listed.find((r) => r.requestId === "aged-manual")!;
    assert.equal(aged.hosts.find((h) => h.hostId === "laptop")!.dates.length, 0, "laptop part pruned over SNAPSHOT_MAX_AGE_DAYS");
    assert.equal(aged.hosts.find((h) => h.hostId === "laptop")!.prunedDates.length, 1);
    assert.equal(aged.hosts.find((h) => h.hostId === "desk")!.dates.length, 1, "desk part kept while cold command is queued");
    const schedOld = listed.find((r) => r.requestId === "scheduled-old")!;
    assert.equal(schedOld.hosts[0].dates.length, 0, "oldest scheduled run pruned under SNAPSHOT_MAX_SCHEDULED_RUNS=1");
    const schedKeep = listed.find((r) => r.requestId === "scheduled-keep")!;
    assert.equal(schedKeep.hosts[0].dates.length, 1, "newest scheduled run kept");
    assert.equal(listed.some((r) => r.requestId === "expired-tombstone"), false, "tombstone removed past SNAPSHOT_TOMBSTONE_DAYS");
    assert.equal(existsSync(runFolder(server.data, "expired-tombstone")), false);

    const laptopHolds = JSON.parse(await readFile(join(server.data, ".snapshots", "holds", "laptop.json"), "utf8")) as { dates: string[] };
    assert.equal(laptopHolds.dates.length, 2, "remote hold keeps dates within 370 days despite CCUSAGE_DAYS=10");
    assert.ok(laptopHolds.dates.includes(server.dates[1]));
    const localHolds = JSON.parse(await readFile(join(server.data, ".snapshots", "holds", "local-box.json"), "utf8")) as { dates: string[] };
    assert.deepEqual(localHolds.dates, [server.dates[1]], "local hold pruned past CCUSAGE_DAYS=10");
  } finally {
    await server.stop();
  }
});

/** Waits out a UTC midnight that is near, for a test that needs the server to have the same today as it does. */
async function clearOfMidnight(): Promise<void> {
  const left = 86_400_000 - Date.now() % 86_400_000;
  if (left < 15_000) await new Promise((resolve) => setTimeout(resolve, left + 100));
}

/** A hot run of today and yesterday without usage, as an agent sends first. */
function emptyHotRun(runId: string) {
  const now = new Date();
  const [yesterday, today] = [1, 0].map((days) => new Date(now.getTime() - days * 86_400_000).toISOString().slice(0, 10));
  return { category: "hot", runId, generatedAt: now.toISOString(), range: { from: yesterday, to: today }, days: [yesterday, today].map((date) => ({ date, data: { daily: [] } })) };
}

test("a new host's first backfill waits until today and yesterday are stored, and then clears its missing dates", { timeout: 60_000 }, async () => {
  await clearOfMidnight();
  const root = await mkdtemp(join(tmpdir(), "quota-first-backfill-"));
  const { base, child } = await startServer(root, { REMOTE_API_TOKEN: TOKEN });
  type Reply = { commands: Array<{ requestId: string; from: string; to: string }> };
  const laptop = async () => {
    const { usage } = (await (await fetch(`${base}/api/v1/usage?days=365`)).json()) as { usage: { hosts: Array<{ hostId: string; complete: boolean; missingDates: string[] }> } };
    return usage.hosts.find((host) => host.hostId === "laptop")!;
  };
  try {
    // An agent in another timezone, or one that stops before its first hot run, is asked for nothing yet.
    assert.equal((await post(base, ingestBody({ timezone: "Asia/Tokyo", run: emptyHotRun("hot-0") }))).status, 422);
    assert.deepEqual(((await (await post(base, ingestBody({ sequence: 2, status: "online" }))).json()) as Reply).commands, []);
    const partial = emptyHotRun("hot-partial");
    assert.deepEqual(((await (await post(base, ingestBody({ sequence: 3, status: "ok", run: { ...partial, days: partial.days.slice(1) } }))).json()) as Reply).commands, [], "yesterday is not stored yet");
    const { commands: [command] } = await (await post(base, ingestBody({ sequence: 4, status: "ok", run: emptyHotRun("hot-1") }))).json() as Reply;
    assert.ok(command);
    assert.equal((await laptop()).complete, false);
    const older: string[] = [];
    for (let time = Date.parse(command.from); time <= Date.parse(command.to); time += 86_400_000) older.push(new Date(time).toISOString().slice(0, 10));
    for (let index = 0; index < older.length; index += 31) {
      const days = older.slice(index, index + 31).map((date) => ({ date, data: { daily: [] } }));
      assert.equal((await post(base, ingestBody({ sequence: 5 + index, run: { category: "cold", runId: command.requestId, generatedAt: new Date().toISOString(), days } }))).status, 200);
    }
    assert.deepEqual((await laptop()).missingDates, []);
    assert.equal((await laptop()).complete, true);
  } finally {
    await stopServer(child);
    await rm(root, { recursive: true, force: true });
  }
});

test("a host that reported over MQTT before is not asked for its history again, even if that usage cannot be read", { timeout: 60_000 }, async () => {
  await clearOfMidnight();
  const root = await mkdtemp(join(tmpdir(), "quota-mqtt-upgrade-"));
  const folder = async (hostId: string) => { const path = join(root, "data", "usage", hostId, "2026", "01", "02"); await mkdir(path, { recursive: true }); return path; };
  await writeFile(join(await folder("laptop"), "raw.json"), JSON.stringify({ schemaVersion: 2, publisherId: "mqtt-agent", hostId: "laptop", generatedAt: "2026-01-03T00:00:00.000Z", timezone: "UTC", date: "2026-01-02", category: "cold", runId: "mqtt-run", data: { daily: [] } }));
  await writeFile(join(await folder("damaged"), "raw.json"), "{");
  // A folder without usage, such as one left by a partial restore, does not count.
  await folder("empty");
  const { base, child } = await startServer(root, { REMOTE_API_TOKEN: TOKEN });
  try {
    for (const [hostId, count] of [["laptop", 0], ["damaged", 0], ["empty", 1]] as const) {
      const response = await post(base, ingestBody({ hostId, status: "ok", run: emptyHotRun(`hot-${hostId}`) }));
      assert.equal(response.status, 200);
      assert.equal(((await response.json()) as { commands: unknown[] }).commands.length, count, hostId);
    }
  } finally {
    await stopServer(child);
    await rm(root, { recursive: true, force: true });
  }
});
