import test from "node:test";
import assert from "node:assert/strict";
import { createServer as createTcpServer } from "node:net";
import { spawn } from "node:child_process";
import { chmod, mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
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

type UsageHostResponse = { hostId: string; category: string | null; generatedAt: string | null; stale: boolean };

test("a host's hot run counts as fresh only once all its dates are stored", { timeout: 60_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "quota-hot-run-test-"));
  const data = join(root, "usage");
  const configPath = join(root, "config.json");
  const binary = join(root, "ccusage-stub.sh");
  await mkdir(join(root, "home"), { recursive: true });
  await writeFile(configPath, JSON.stringify({ usageSources: { codex: { enabled: true } } }));
  await writeFile(binary, "#!/bin/sh\nprintf '{\"daily\":[]}\\n'\n");
  await chmod(binary, 0o700);

  // The fixtures and the server must agree on today's date, so start after UTC midnight rather than just before it.
  const untilMidnight = 86_400_000 - (Date.now() % 86_400_000);
  if (untilMidnight < 30_000) await new Promise((resolve) => setTimeout(resolve, untilMidnight + 1_000));
  const now = Date.now();
  const today = new Date(now).toISOString().slice(0, 10);
  const yesterday = new Date(now - 86_400_000).toISOString().slice(0, 10);
  const range = { from: yesterday, to: today };
  const at = (minutesAgo: number) => new Date(now - minutesAgo * 60_000).toISOString();
  const store = new FilesystemUsageStore({ dataRoot: data, log: () => undefined });
  const hotDay = (hostId: string, date: string, runId: string, generatedAt: string, dayRange?: { from: string; to: string }) => store.ingest({
    schemaVersion: 2, hostId, date, timezone: "UTC", category: "hot", runId, generatedAt, ...(dayRange ? { range: dayRange } : {}), data: { daily: [] },
  });

  // A completed run, then the next run with only yesterday stored, as between its two ingests.
  await hotDay("yesterday-first", yesterday, "run-1", at(5), range);
  await hotDay("yesterday-first", today, "run-1", at(5), range);
  await hotDay("yesterday-first", yesterday, "run-2", at(1), range);
  // Parallel remote ingests: today's date landed before yesterday's.
  await hotDay("today-first", yesterday, "run-1", at(5), range);
  await hotDay("today-first", today, "run-1", at(5), range);
  await hotDay("today-first", today, "run-2", at(1), range);
  // The first hot run of a day: yesterday's run covered the day before, and today has no files yet.
  const dayBefore = new Date(now - 2 * 86_400_000).toISOString().slice(0, 10);
  await hotDay("new-day", dayBefore, "run-1", at(8), { from: dayBefore, to: yesterday });
  await hotDay("new-day", yesterday, "run-1", at(8), { from: dayBefore, to: yesterday });
  await hotDay("new-day", yesterday, "run-2", at(1), range);
  // A completed run whose dates are both stored.
  await hotDay("complete", yesterday, "run-1", at(2), range);
  await hotDay("complete", today, "run-1", at(1), range);
  // A host's first hot run, with only yesterday stored so far.
  await hotDay("first-run", yesterday, "run-1", at(1), range);
  // Data stored before hosts had a recorded hot run has no record until its next complete run.
  // Stamped now, so its date is today even just after midnight, when a timestamp minutes old falls on yesterday.
  await hotDay("legacy", today, "run-1", at(0));
  await rm(join(data, "legacy", "hot-run.json"));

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
      QUOTA_LOG_DIR: join(root, "logs"),
      CCUSAGE_BIN: binary,
      CCUSAGE_HOT_INTERVAL_MS: "600000",
      CCUSAGE_COLD_INTERVAL_MS: "600000",
      CCUSAGE_COLD_MODE: "offline",
      MQTT_ENABLED: "false",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (chunk: Buffer) => { output += chunk.toString(); });
  child.stderr.on("data", (chunk: Buffer) => { output += chunk.toString(); });
  try {
    const deadline = Date.now() + 10_000;
    let hosts: UsageHostResponse[] | null = null;
    while (!hosts && Date.now() < deadline) {
      try {
        const response = await fetch(`http://127.0.0.1:${port}/api/v1/usage`);
        if (response.ok) hosts = ((await response.json()) as { usage: { hosts: UsageHostResponse[] } }).usage.hosts;
      } catch { /* not listening yet */ }
      if (!hosts) await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.ok(hosts, `server did not answer; output=${output}`);
    // The startup hot run of the local host stores both dates under one runId, so it is recorded.
    const localDeadline = Date.now() + 10_000;
    let localGeneratedAt: string | null = null;
    while (!localGeneratedAt && Date.now() < localDeadline) {
      const response = await fetch(`http://127.0.0.1:${port}/api/v1/usage`);
      localGeneratedAt = ((await response.json()) as { usage: { hosts: UsageHostResponse[] } }).usage.hosts.find((entry) => entry.hostId === "local-box")?.generatedAt ?? null;
      if (!localGeneratedAt) await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.ok(localGeneratedAt, `the local host's hot run was never recorded; output=${output}`);
    const host = (hostId: string) => hosts!.find((entry) => entry.hostId === hostId);

    assert.equal(host("yesterday-first")?.generatedAt, at(5), "a run with only yesterday stored is not reported yet");
    assert.equal(host("today-first")?.generatedAt, at(5), "a run with only today stored is not reported yet");
    assert.equal(host("new-day")?.generatedAt, at(8), "the first run of a day waits for today's files");
    assert.equal(host("complete")?.generatedAt, at(1), "a completed run reports its newest date's timestamp");
    assert.equal(host("first-run")?.generatedAt, null, "a host's first run waits for all its dates");
    assert.equal(host("legacy")?.generatedAt, null, "the newest stored date may belong to a partly stored run");
    for (const hostId of ["yesterday-first", "today-first", "new-day", "complete"]) assert.equal(host(hostId)?.category, "hot", hostId);
    // Staleness follows the newest run of any kind, so a partly stored run still keeps the host from looking stale.
    for (const hostId of ["yesterday-first", "first-run", "legacy"]) assert.equal(host(hostId)?.stale, false, hostId);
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
