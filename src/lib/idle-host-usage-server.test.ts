import test from "node:test";
import assert from "node:assert/strict";
import { createServer as createTcpServer } from "node:net";
import { spawn } from "node:child_process";
import { chmod, mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { FilesystemUsageStore } from "./usage-store.js";

const serverPath = fileURLToPath(new URL("../server.js", import.meta.url));

async function freePort(): Promise<number> {
  const server = createTcpServer();
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const port = address.port;
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return port;
}

async function waitFor(predicate: () => Promise<boolean>, timeoutMs: number, description: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.fail(`Timed out after ${timeoutMs}ms waiting for ${description}`);
}

async function readLogs(directory: string): Promise<string> {
  try {
    const files = (await readdir(directory)).filter((name) => name.endsWith(".log"));
    return (await Promise.all(files.map((name) => readFile(join(directory, name), "utf8")))).join("\n");
  } catch {
    return "";
  }
}

async function hotRuns(counter: string): Promise<number> {
  try { return Number((await readFile(counter, "utf8")).trim()) || 0; } catch { return 0; }
}

type UsageHostResponse = { hostId: string; category: string | null; generatedAt: string | null; stale: boolean };

test("hosts whose latest run found no usage count as fresh", { timeout: 120_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "quota-idle-host-test-"));
  const data = join(root, "usage");
  const logs = join(root, "logs");
  const configPath = join(root, "config.json");
  const binary = join(root, "ccusage-stub.sh");
  const counter = join(root, "hot-runs");
  await mkdir(join(root, "home"), { recursive: true });
  await writeFile(configPath, JSON.stringify({ usageSources: { codex: { enabled: true } } }));
  // Every run finds no usage. Hot runs are counted so the test can tell whether requests queue more of them.
  await writeFile(binary, `#!/bin/sh
case " $* " in
  *" --no-offline "*) n=$(cat "$HOT_COUNTER" 2>/dev/null || echo 0); echo $((n + 1)) > "$HOT_COUNTER" ;;
esac
printf '{"daily":[]}\\n'
`);
  await chmod(binary, 0o700);

  // An idle remote host: older usage from a cold run, then a newer hot run that found nothing.
  // The fixtures and the server must agree on today's date. The test takes a few seconds, so start after UTC midnight
  // rather than in the last minute before it.
  const untilMidnight = 86_400_000 - (Date.now() % 86_400_000);
  if (untilMidnight < 60_000) await new Promise((resolve) => setTimeout(resolve, untilMidnight + 1_000));
  const now = new Date();
  const today = now.toISOString().slice(0, 10);
  const older = new Date(now.getTime() - 3 * 86_400_000).toISOString().slice(0, 10);
  const yesterday = new Date(now.getTime() - 86_400_000).toISOString().slice(0, 10);
  const remoteHotAt = new Date(now.getTime() - 60_000).toISOString();
  const store = new FilesystemUsageStore({ dataRoot: data, log: () => undefined });
  // Hot runs cover yesterday and today under one runId, as a publisher sends them. A run for today alone stamped
  // before midnight would not be recorded, because its range would start after the day it ran.
  const hotRun = async (hostId: string, runId: string, generatedAt: string) => {
    for (const date of [yesterday, today]) {
      await store.ingest({ schemaVersion: 2, hostId, date, timezone: "UTC", category: "hot", runId, generatedAt, range: { from: yesterday, to: today }, data: { daily: [] } });
    }
  };
  await store.ingest({
    schemaVersion: 2, hostId: "idle-mac", date: older, timezone: "UTC", category: "cold", runId: "cold-run",
    generatedAt: new Date(now.getTime() - 3_600_000).toISOString(),
    data: { daily: [{ date: older, agent: "codex", modelBreakdowns: [{ modelName: "model-a", inputTokens: 1, outputTokens: 2, cost: 1 }] }] },
  });
  await hotRun("idle-mac", "hot-run", remoteHotAt);
  // A cold run for today that found nothing finished after the hot run. The hot run still decides freshness.
  await store.ingest({ schemaVersion: 2, hostId: "idle-mac", date: today, timezone: "UTC", category: "cold", runId: "same-day-cold", generatedAt: new Date(now.getTime() - 20_000).toISOString(), data: { daily: [] } });
  // Another host's hot run is 30 minutes old, but it ran a cold backfill for today a minute ago. It is not stale.
  const oldHotAt = new Date(now.getTime() - 30 * 60_000).toISOString();
  await hotRun("backfill-mac", "old-hot", oldHotAt);
  // The backfill brings usage the hot run did not have: a cold run that changes nothing stored writes nothing, so it
  // would not count as a run here.
  await store.ingest({ schemaVersion: 2, hostId: "backfill-mac", date: today, timezone: "UTC", category: "cold", runId: "new-cold", generatedAt: remoteHotAt, data: { daily: [{ date: today, agent: "codex", modelBreakdowns: [{ modelName: "model-a", inputTokens: 1, outputTokens: 2, cost: 1 }] }] } });
  // A backfill that reached into a future date found nothing. It must not hide today's hot run.
  const future = new Date(now.getTime() + 2 * 86_400_000).toISOString().slice(0, 10);
  await store.ingest({ schemaVersion: 2, hostId: "idle-mac", date: future, timezone: "UTC", category: "cold", runId: "future-cold", generatedAt: new Date(now.getTime() - 30_000).toISOString(), data: { daily: [] } });

  const port = await freePort();
  const child = spawn(process.execPath, [serverPath], {
    env: {
      ...process.env,
      HOME: join(root, "home"),
      HOST: "127.0.0.1",
      PORT: String(port),
      CONFIG_PATH: configPath,
      USAGE_DATA_DIR: data,
      USAGE_TIMEZONE: "UTC",
      LOCAL_HOST_ID: "local-box",
      QUOTA_LOG_DIR: logs,
      CCUSAGE_BIN: binary,
      CCUSAGE_HOT_INTERVAL_MS: "600000",
      CCUSAGE_COLD_INTERVAL_MS: "600000",
      CCUSAGE_COLD_MODE: "offline",
      REMOTE_STALE_AFTER_SECONDS: "900",
      HOT_COUNTER: counter,
     
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (chunk: Buffer) => { output += chunk.toString(); });
  child.stderr.on("data", (chunk: Buffer) => { output += chunk.toString(); });
  try {
    const usage = async (): Promise<UsageHostResponse[]> => {
      const response = await fetch(`http://127.0.0.1:${port}/api/v1/usage`);
      assert.equal(response.status, 200);
      return ((await response.json()) as { usage: { hosts: UsageHostResponse[] } }).usage.hosts;
    };
    await waitFor(async () => /\[hot\] \[local\] \[[^\]]+\] job complete status=success/.test(await readLogs(logs)), 10_000, `the startup hot run; output=${output}`);
    const runsAfterStartup = await hotRuns(counter);
    assert.equal(runsAfterStartup, 1);

    // Before the fix, each request saw no local records for today and queued another hot run.
    for (let index = 0; index < 3; index += 1) {
      const hosts = await usage();
      const local = hosts.find((host) => host.hostId === "local-box");
      assert.equal(local?.category, "hot");
      assert.equal(local?.stale, false);
      const remote = hosts.find((host) => host.hostId === "idle-mac");
      assert.equal(remote?.category, "hot");
      assert.equal(remote?.generatedAt, remoteHotAt);
      assert.equal(remote?.stale, false);
      const backfill = hosts.find((host) => host.hostId === "backfill-mac");
      assert.equal(backfill?.category, "hot");
      assert.equal(backfill?.generatedAt, oldHotAt);
      assert.equal(backfill?.stale, false);
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal(await hotRuns(counter), runsAfterStartup, "usage requests must not queue more hot runs");
    assert.doesNotMatch(await readLogs(logs), /job accepted source=on-demand/);

    // A same-day cold run that found nothing replaces today's raw.json. The hot run still counts, so no hot run is queued.
    const local = (date: string, category: string, generatedAt: string, daily: unknown[]) => store.ingest({
      schemaVersion: 2, hostId: "local-box", date, timezone: "UTC", category, runId: `${category}-${generatedAt}`, generatedAt, data: { daily },
    });
    const usageRow = { date: today, agent: "codex", modelBreakdowns: [{ modelName: "model-a", inputTokens: 1, outputTokens: 2, cost: 1 }] };
    await local(today, "hot", new Date().toISOString(), [usageRow]);
    await local(today, "cold", new Date().toISOString(), []);
    await usage();
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal(await hotRuns(counter), runsAfterStartup, "the latest hot run keeps the local host fresh");

    // Once the latest hot run is older than 10 minutes, a usage request queues a hot run.
    const old = new Date(Date.now() - 11 * 60_000).toISOString();
    await local(today, "hot", old, [usageRow]);
    await local(today, "cold", new Date().toISOString(), []);
    await usage();
    await waitFor(async () => await hotRuns(counter) === runsAfterStartup + 1, 5_000, "a hot run queued by a usage request");
    assert.match(await readLogs(logs), /job accepted source=on-demand/);
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => { child.kill("SIGKILL"); resolve(); }, 5000);
        child.once("exit", () => { clearTimeout(timer); resolve(); });
      });
    }
    await rm(root, { recursive: true, force: true });
  }
});
