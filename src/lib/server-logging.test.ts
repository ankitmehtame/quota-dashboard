import test from "node:test";
import assert from "node:assert/strict";
import { createConnection, createServer as createTcpServer } from "node:net";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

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

async function waitFor(predicate: () => Promise<boolean>, timeoutMs = 12_000, description = "condition", diagnostics?: () => Promise<string>): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.fail(`Timed out after ${timeoutMs}ms waiting for ${description}${diagnostics ? `; ${await diagnostics()}` : ""}`);
}

async function readLog(directory: string): Promise<string> {
  try {
    const files = (await readdir(directory)).filter((name) => /^server-info-\d{4}-\d{2}-\d{2}\.log$/.test(name));
    return (await Promise.all(files.map((name) => readFile(join(directory, name), "utf8")))).join("\n");
  } catch {
    return "";
  }
}

async function startServer(options: { enabled: boolean; hotIntervalMs?: number; coldIntervalMs?: number; stub?: string; localHostId?: string; seed?: (data: string) => Promise<void> }): Promise<{
  root: string;
  port: number;
  process: ChildProcess;
  logs: string;
  stdout: () => string;
  stop(): Promise<void>;
}> {
  const root = await mkdtemp(join(tmpdir(), "quota-server-log-test-"));
  const home = join(root, "home");
  const logs = join(root, "logs");
  const data = join(root, "usage");
  const configPath = join(root, "config.json");
  const binary = join(root, "ccusage-stub.sh");
  const port = await freePort();
  await mkdir(home, { recursive: true });
  await options.seed?.(data);
  const enabled = options.enabled;
  await writeFile(configPath, JSON.stringify({ usageSources: Object.fromEntries(["codex", "opencode", "hermes", "antigravity"].map((id) => [id, { enabled }])) }));
  await writeFile(binary, options.stub ?? `#!/bin/sh
case " $* " in
  *" --no-offline "*)
    n=$(cat "$HOT_COUNTER" 2>/dev/null || echo 0)
    n=$((n + 1))
    echo "$n" > "$HOT_COUNTER"
    if [ "$n" -le 3 ]; then sleep 1; printf '{"token":"%s"' "$CCUSAGE_TEST_SECRET"; exit 0; fi
    ;;
  *" --offline "*)
    if [ ! -e "$COLD_GATE" ]; then echo "$CCUSAGE_TEST_SECRET" >&2; exit 1; fi
    ;;
esac
printf '{"daily":[]}\n'
`);
  const { chmod } = await import("node:fs/promises");
  await chmod(binary, 0o700);
  const child = spawn(process.execPath, [serverPath], {
    env: {
      ...process.env,
      HOME: home,
      HOST: "127.0.0.1",
      PORT: String(port),
      CONFIG_PATH: configPath,
      USAGE_DATA_DIR: data,
      USAGE_TIMEZONE: "UTC",
      QUOTA_LOG_DIR: logs,
      CCUSAGE_BIN: binary,
      CCUSAGE_HOT_TIMEOUT_MS: "8000",
      CCUSAGE_COLD_TIMEOUT_MS: "8000",
      CCUSAGE_HOT_INTERVAL_MS: String(options.hotIntervalMs ?? 600),
      CCUSAGE_COLD_INTERVAL_MS: String(options.coldIntervalMs ?? 60_000),
      CCUSAGE_DAYS: "3",
      HOT_COUNTER: join(root, "hot-counter"),
      COLD_GATE: join(root, "cold-gate"),
      CCUSAGE_TEST_SECRET: "TEST_CCUSAGE_SECRET_DO_NOT_LOG",
      ...(options.localHostId ? { LOCAL_HOST_ID: options.localHostId } : {}),
     
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (chunk: Buffer) => { output += chunk.toString(); });
  child.stderr.on("data", (chunk: Buffer) => { output += chunk.toString(); });

  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => { child.kill("SIGKILL"); resolve(); }, 5000);
        child.once("exit", () => { clearTimeout(timer); resolve(); });
      });
    }
    await rm(root, { recursive: true, force: true });
  };

  try {
    await waitFor(async () => {
      try { return (await fetch(`http://127.0.0.1:${port}/api/v1/providers`)).ok; }
      catch { return false; }
    });
  } catch (error) {
    await stop();
    throw error;
  }
  return { root, port, process: child, logs, stdout: () => output, stop };
}

test("server process logs hot request lifecycle, scheduled recovery, cold recovery, and no ccusage payloads", { timeout: 35_000 }, async () => {
  const server = await startServer({ enabled: true });
  try {
    const scheduledDateValue = new Date();
    scheduledDateValue.setUTCDate(scheduledDateValue.getUTCDate() - 2);
    const scheduledDate = scheduledDateValue.toISOString().slice(0, 10);
    await waitFor(async () => (await readLog(server.logs)).includes(`job start range=${scheduledDate}..${scheduledDate}`), 5000, "scheduled cold job start");
    const coldInitialLog = await readLog(server.logs);
    const originalJob = coldInitialLog.match(new RegExp(`\\[cold\\] \\[local\\] \\[([^\\]]+)\\] local enqueue range=${scheduledDate}\\.\\.${scheduledDate}`));
    assert.ok(originalJob, "scheduled cold queue records its original job ID");
    const duplicateResponse = await fetch(`http://127.0.0.1:${server.port}/api/v1/usage/cold`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ from: scheduledDate, to: scheduledDate, requestId: "duplicate-cold-request" }),
    });
    assert.equal(duplicateResponse.status, 202);
    // The scheduled job is already running and may have skipped capturing the date, so the manual request queues its own.
    await waitFor(async () => (await readLog(server.logs)).includes(`[duplicate-cold-request] local enqueue range=${scheduledDate}..${scheduledDate}`));
    assert.doesNotMatch(await readLog(server.logs), new RegExp(`deduplicated jobId=${originalJob[1]}`));

    await waitFor(async () => {
      const log = await readLog(server.logs);
      return log.includes("[hot] [local]") && log.includes("[cold] [local]")
        && log.includes("job complete status=failure") && log.includes("job failed error=ccusage-failure");
    }, 12_000, `initial failures; stdout=${server.stdout()} daily=${await readLog(server.logs)}`);
    const initialLog = await readLog(server.logs);
    assert.match(initialLog, /scheduler check complete reason=enabled/);
    assert.match(initialLog, /scheduler check complete reason=queued/);

    const now = new Date();
    now.setUTCDate(now.getUTCDate() - 3);
    const yesterday = now.toISOString().slice(0, 10);
    await writeFile(join(server.root, "cold-gate"), "ready");
    const coldResponse = await fetch(`http://127.0.0.1:${server.port}/api/v1/usage/cold`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ from: yesterday, to: yesterday }),
    });
    assert.equal(coldResponse.status, 202);
    await waitFor(async () => /\[cold\] \[local\] \[[^\]]+\] health recovered/.test(server.stdout()), 12_000, "cold recovery", async () => `stdout=${server.stdout()} daily=${await readLog(server.logs)}`);
    await waitFor(async () => /\[hot\] \[local\] \[[^\]]+\] health recovered/.test(server.stdout()));
    await waitFor(async () => ((await readLog(server.logs)).match(/job complete status=success/g) || []).length >= 2);
    const scheduledSuccesses = [...(await readLog(server.logs)).matchAll(/\[hot\] \[local\] \[([^\]]+)\] job complete status=success[^\n]*checkId=/g)];
    assert.ok(scheduledSuccesses.length >= 2, "the recovery and a following scheduled hot run succeed");
    const nextScheduledJobId = scheduledSuccesses.at(-1)![1];
    assert.doesNotMatch(server.stdout(), new RegExp(`\\[hot\\] \\[local\\] \\[${nextScheduledJobId}\\] job complete status=success`), "scheduled success progress stays out of the main log");

    const hotResponse = await fetch(`http://127.0.0.1:${server.port}/api/v1/usage/refresh`, { method: "POST" });
    assert.equal(hotResponse.status, 202);
    await waitFor(async () => server.stdout().includes("job complete status=success") && server.stdout().includes("http complete"));
    await hotResponse.json();
    const output = server.stdout();
    const httpCompletion = output.match(/http complete id=([^ ]+) method=POST path=\/api\/v1\/usage\/refresh status=202/);
    assert.ok(httpCompletion, "HTTP completion includes correlation ID and pathname");
    const httpId = httpCompletion[1];
    const apiReceipt = output.match(new RegExp(`API receipt httpId=${httpId} requestId=([^ ]+)`));
    assert.ok(apiReceipt, "HTTP ID is linked to the existing command request ID");
    const requestId = apiReceipt[1];
    assert.match(output, new RegExp(`job accepted source=on-demand httpId=${httpId} requestId=${requestId}`));
    assert.match(output, /job complete status=success duration=\d+\.\d{3}s/);

    await waitFor(async () => (await readLog(server.logs)).includes("health recovered"));
    const daily = await readLog(server.logs);
    assert.equal((output.match(/health recovered/g) || []).length, 2, "each local category logs its first success to the main log once");
    assert.equal((daily.match(/health recovered/g) || []).length, 2, "each local category logs recovery daily once");
    const fullLog = `${daily}\n${output}`;
    assert.doesNotMatch(fullLog, /TEST_CCUSAGE_SECRET_DO_NOT_LOG/);
    assert.match(fullLog, /reason=covered|reason=already-running/);
  } finally {
    await server.stop();
  }
});

test("a manual cold request for a queued scheduled date makes that job manual, so it captures the date", { timeout: 40_000 }, async () => {
  const day = (offset: number) => new Date(Date.now() - offset * 86_400_000).toISOString().slice(0, 10);
  const scheduledDate = day(2);
  const dateDir = (data: string) => join(data, "local-box", scheduledDate.slice(0, 4), scheduledDate.slice(5, 7), scheduledDate.slice(8, 10));
  const server = await startServer({
    enabled: true,
    hotIntervalMs: 60_000,
    coldIntervalMs: 300,
    localHostId: "local-box",
    // Cold (offline) runs wait for the gate; hot runs finish at once.
    stub: `#!/bin/sh
case " $* " in
  *" --offline "*) while [ ! -e "$COLD_GATE" ]; do sleep 0.1; done ;;
esac
printf '{"daily":[]}\n'
`,
    // The scheduler finds every date covered until the test removes this one.
    seed: async (data) => {
      await mkdir(dateDir(data), { recursive: true });
      await writeFile(join(dateDir(data), "raw.json"), JSON.stringify({ schemaVersion: 2, hostId: "local-box", date: scheduledDate, timezone: "UTC", category: "cold", runId: "seed", generatedAt: new Date().toISOString(), data: { daily: [] } }));
    },
  });
  try {
    await waitFor(async () => (await readLog(server.logs)).includes("scheduler check complete reason=covered"), 10_000, "covered check");
    const cold = (from: string, requestId: string) => fetch(`http://127.0.0.1:${server.port}/api/v1/usage/cold`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ from, to: from, requestId, hostId: "local-box" }),
    });
    // A manual job holds the queue, so the scheduled job stays queued behind it.
    assert.equal((await cold(day(10), "blocker")).status, 202);
    await waitFor(async () => (await readLog(server.logs)).includes(`[blocker] job start`), 10_000, "blocker start");
    await rm(join(dateDir(join(server.root, "usage")), "raw.json"));
    let jobId = "";
    await waitFor(async () => {
      jobId = /scheduler check complete reason=queued jobId=(\S+)/.exec(await readLog(server.logs))?.[1] ?? "";
      return jobId !== "";
    }, 10_000, "scheduled job queued");
    const merged = await cold(scheduledDate, "manual-request");
    assert.equal(merged.status, 202);
    assert.deepEqual(((await merged.json()) as { runIds: unknown }).runIds, { "local-box": jobId }, "its usage is written as the job it joined");
    await waitFor(async () => (await readLog(server.logs)).includes(`[manual-request] local enqueue deduplicated jobId=${jobId} upgraded=manual`), 10_000, "upgrade");

    await writeFile(join(server.root, "cold-gate"), "open");
    const entry = join(server.root, "usage", ".snapshots", createHash("sha256").update(Buffer.from(jobId, "utf16le")).digest("hex"), "hosts", "local-box", scheduledDate, "entry.json");
    await waitFor(async () => readFile(entry, "utf8").then(() => true, () => false), 15_000, "capture of the upgraded job", async () => readLog(server.logs));
    assert.deepEqual(JSON.parse(await readFile(entry, "utf8")).files, [], "the empty date is captured, as a manual run does");

    // A scheduled job that stays scheduled backfills the emptied date without a snapshot.
    await waitFor(async () => readFile(join(dateDir(join(server.root, "usage")), "raw.json")).then(() => true, () => false), 10_000, "upgraded job stored");
    await rm(join(dateDir(join(server.root, "usage")), "raw.json"));
    const before = (await readLog(server.logs)).length;
    let scheduledJobId = "";
    await waitFor(async () => {
      scheduledJobId = /scheduler check complete reason=queued jobId=(\S+)/.exec((await readLog(server.logs)).slice(before))?.[1] ?? "";
      return scheduledJobId !== "" && await readFile(join(dateDir(join(server.root, "usage")), "raw.json"), "utf8").then((text) => JSON.parse(text).runId === scheduledJobId, () => false);
    }, 15_000, "scheduled backfill stored", async () => readLog(server.logs));
    const snapshots = await readdir(join(server.root, "usage", ".snapshots"));
    assert.ok(snapshots.includes(createHash("sha256").update(Buffer.from("blocker", "utf16le")).digest("hex")), "the manual blocker captured its date");
    assert.ok(!snapshots.includes(createHash("sha256").update(Buffer.from(scheduledJobId, "utf16le")).digest("hex")), "no snapshot for the scheduled backfill");
  } finally {
    await server.stop();
  }
});

test("the local scheduler leaves held dates empty, and fills a date once its hold ends", { timeout: 40_000 }, async () => {
  const day = (offset: number) => new Date(Date.now() - offset * 86_400_000).toISOString().slice(0, 10);
  const held = Array.from({ length: 60 }, (_, offset) => day(offset));
  const holdFile = (data: string) => join(data, ".snapshots", "holds", "local-box.json");
  const server = await startServer({
    enabled: true,
    hotIntervalMs: 60_000,
    coldIntervalMs: 300,
    localHostId: "local-box",
    stub: "#!/bin/sh\nprintf '{\"daily\":[]}\\n'\n",
    seed: async (data) => {
      await mkdir(join(data, ".snapshots", "holds"), { recursive: true });
      await writeFile(holdFile(data), JSON.stringify({ dates: held }));
    },
  });
  try {
    await waitFor(async () => (await readLog(server.logs)).includes("scheduler check complete reason=covered"), 10_000, "covered check", async () => readLog(server.logs));
    assert.doesNotMatch(await readLog(server.logs), /scheduler check complete reason=queued/);
    // Ending the hold of one date lets the scheduler fill it.
    const free = day(2);
    await writeFile(holdFile(join(server.root, "usage")), JSON.stringify({ dates: held.filter((date) => date !== free) }));
    await waitFor(async () => (await readLog(server.logs)).includes(`job start range=${free}..${free}`), 10_000, "scheduled job for the freed date", async () => readLog(server.logs));
  } finally {
    await server.stop();
  }
});

test("a local backfill of a reverted run is refused, and a job whose run is reverted while it runs logs each skipped date", { timeout: 40_000 }, async () => {
  const day = new Date(Date.now() - 10 * 86_400_000).toISOString().slice(0, 10);
  const stopped = (data: string) => join(data, ".snapshots", createHash("sha256").update(Buffer.from("stopped-request", "utf16le")).digest("hex"), "hosts", "local-box");
  const server = await startServer({
    enabled: true,
    hotIntervalMs: 60_000,
    coldIntervalMs: 60_000,
    localHostId: "local-box",
    // Cold (offline) runs wait for the gate.
    stub: `#!/bin/sh
case " $* " in
  *" --offline "*) while [ ! -e "$COLD_GATE" ]; do sleep 0.1; done ;;
esac
printf '{"daily":[]}\n'
`,
    // Every date is held, so the scheduler queues nothing.
    seed: async (data) => {
      await mkdir(join(data, ".snapshots", "holds"), { recursive: true });
      await writeFile(join(data, ".snapshots", "holds", "local-box.json"), JSON.stringify({ dates: Array.from({ length: 60 }, (_, offset) => new Date(Date.now() - offset * 86_400_000).toISOString().slice(0, 10)) }));
    },
  });
  try {
    const backfill = (requestId = "stopped-request") => fetch(`http://127.0.0.1:${server.port}/api/v1/usage/cold`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ from: day, to: day, requestId, hostId: "local-box" }),
    });
    const accepted = await backfill();
    assert.equal(accepted.status, 202);
    assert.deepEqual(((await accepted.json()) as { runIds: unknown }).runIds, { "local-box": "stopped-request" });
    await waitFor(async () => (await readLog(server.logs)).includes("[stopped-request] job start"), 10_000, "job start", async () => readLog(server.logs));
    const joined = await backfill("joining-request");
    assert.equal(joined.status, 202);
    assert.deepEqual(((await joined.json()) as { runIds: unknown }).runIds, { "local-box": "stopped-request" }, "a request for the same range joins the running job");
    const data = join(server.root, "usage");
    await mkdir(stopped(data), { recursive: true });
    await writeFile(join(stopped(data), "reverted.json"), JSON.stringify({ revertedAt: new Date().toISOString() }));
    const refused = await backfill();
    assert.equal(refused.status, 409);
    assert.deepEqual(await refused.json(), { error: "Command belongs to a run reverted on local-box", failedHosts: [], fullHosts: [], stoppedHosts: ["local-box"], stoppingHosts: [], requestId: "stopped-request", runIds: {} });
    assert.equal((await readLog(server.logs)).match(/\[stopped-request\] local enqueue/g)?.length, 1, "the refused one never reached the queue");
    await writeFile(join(server.root, "cold-gate"), "open");
    await waitFor(async () => (await readLog(server.logs)).includes(`[stopped-request] day ${day} skipped reason=run-stopped`), 20_000, "skip logged", async () => readLog(server.logs));
    const dayDir = join(server.root, "usage", "local-box", day.slice(0, 4), day.slice(5, 7), day.slice(8, 10));
    assert.equal(await readdir(dayDir).then(() => true, () => false), false, "nothing written");
  } finally {
    await server.stop();
  }
});

test("disabled scheduled checks are traced without running ccusage", { timeout: 10_000 }, async () => {
  const server = await startServer({ enabled: false, hotIntervalMs: 1000, coldIntervalMs: 1000 });
  try {
    await waitFor(async () => {
      const log = await readLog(server.logs);
      return log.includes("[hot] [local]") && log.includes("[cold] [local]")
        && log.includes("scheduler check complete reason=disabled");
    });
    assert.match(await readLog(server.logs), /scheduler check complete reason=disabled/);
    assert.equal(server.stdout().includes("Local hot usage refresh failed"), false);
  } finally {
    await server.stop();
  }
});

test("HTTP access logs cover static, error, and aborted responses without query strings", { timeout: 15_000 }, async () => {
  const server = await startServer({ enabled: false, hotIntervalMs: 60_000 });
  try {
    for (const [path, status] of [["/", 200], ["/api/v1/missing", 404]] as const) {
      const response = await fetch(`http://127.0.0.1:${server.port}${path}?token=DO_NOT_LOG_QUERY`);
      assert.equal(response.status, status);
      await response.text();
      await waitFor(async () => server.stdout().includes(`method=GET path=${path} status=${status}`));
      assert.equal(server.stdout().split("\n").filter((line) => line.includes(`method=GET path=${path} status=${status}`)).length, 1);
    }
    const invalid = await fetch(`http://127.0.0.1:${server.port}/api/v1/usage/cold`, { method: "POST", body: "{" });
    assert.equal(invalid.status, 500);
    await invalid.text();
    await waitFor(async () => server.stdout().includes("method=POST path=/api/v1/usage/cold status=500"));

    const socket = createConnection({ host: "127.0.0.1", port: server.port });
    try {
      await new Promise<void>((resolve, reject) => { socket.once("connect", resolve); socket.once("error", reject); });
      socket.write("POST /api/v1/usage/cold?secret=DO_NOT_LOG_QUERY HTTP/1.1\r\nHost: localhost\r\nContent-Length: 100\r\n\r\n{\"from\":");
      await waitFor(async () => (await readLog(server.logs)).split("\n").filter((line) => line.includes("http arrival") && line.includes("path=/api/v1/usage/cold")).length >= 2);
      socket.destroy();
      await waitFor(async () => server.stdout().includes("aborted=true"));
    } finally { socket.destroy(); }
    const aborted = server.stdout().split("\n").filter((line) => line.includes("aborted=true"));
    assert.equal(aborted.length, 1);
    const abortedId = aborted[0].match(/id=([^ ]+)/)![1];
    assert.equal(server.stdout().split("\n").filter((line) => line.includes(`http complete id=${abortedId} `)).length, 1);
    assert.doesNotMatch(`${server.stdout()}\n${await readLog(server.logs)}`, /DO_NOT_LOG_QUERY|\?token=|\?secret=/);
  } finally { await server.stop(); }
});

test("shutdown closes idle keep-alive connections and flushes their access records", { timeout: 10_000 }, async () => {
  const server = await startServer({ enabled: false, hotIntervalMs: 60_000 });
  const socket = createConnection({ host: "127.0.0.1", port: server.port });
  try {
    let response = "";
    socket.on("data", (chunk: Buffer) => { response += chunk.toString(); });
    await new Promise<void>((resolve, reject) => { socket.once("connect", resolve); socket.once("error", reject); });
    socket.write("GET / HTTP/1.1\r\nHost: localhost\r\nConnection: keep-alive\r\n\r\n");
    await waitFor(async () => response.includes("HTTP/1.1 200") && server.stdout().includes("method=GET path=/ status=200"));
    assert.equal(socket.destroyed, false, "client leaves the idle keep-alive socket open");
    let exitCode: number | null | undefined;
    server.process.once("exit", (code) => { exitCode = code; });
    server.process.kill("SIGTERM");
    await waitFor(async () => exitCode !== undefined, 3000, "shutdown without waiting for the keep-alive timeout", async () => server.stdout());
    assert.equal(exitCode, 0);
    const daily = await readLog(server.logs);
    assert.match(daily, /http complete .*method=GET path=\/ status=200/);
    assert.doesNotMatch(server.stdout(), /shutdown timed out/);
  } finally {
    socket.destroy();
    await server.stop();
  }
});

test("local hot falls back to cached pricing as a warning, then clears it after an online success", { timeout: 30_000 }, async () => {
  const server = await startServer({
    enabled: true,
    hotIntervalMs: 600,
    stub: `#!/bin/sh
case " $* " in
  *" --no-offline "*) if [ ! -e "$COLD_GATE" ]; then echo "network down" >&2; exit 1; fi ;;
esac
printf '{"daily":[{"date":"%s","modelBreakdowns":[{"modelName":"m","cost":1,"inputTokens":1}]}]}\\n' "$(date -u +%F)"
`,
  });
  // One day: the run covers it, so the host is complete and the warning alone sets its severity.
  const usage = async (days = 1) => {
    const body = await (await fetch(`http://127.0.0.1:${server.port}/api/v1/usage?days=${days}`)).json() as { usage: { severity: string | null; status: string; error: string | null; hosts: Array<{ local: boolean; severity: string | null; warning: string | null; error: string | null; status: string }> } };
    return { ...body.usage, host: body.usage.hosts.find((host) => host.local)! };
  };
  try {
    await waitFor(async () => (await readLog(server.logs)).includes("job complete status=degraded"), 12_000, "degraded hot run");
    assert.match(await readLog(server.logs), /mode=online->offline reason=/);
    const degraded = await usage();
    assert.equal(degraded.host.warning, "Pricing fetch failed; using cached pricing");
    assert.equal(degraded.host.severity, "warning");
    assert.equal(degraded.host.error, null, "a successful fallback is not an error");
    assert.equal(degraded.host.status, "ok");
    assert.equal(degraded.severity, "warning");
    assert.equal(degraded.status, "ok");
    assert.equal(degraded.error, null);
    assert.doesNotMatch(server.stdout(), /Local hot usage refresh failed/);
    // Over a range the local host does not cover, the coverage gap is not hidden behind a warning severity.
    const uncovered = await usage(30);
    assert.equal(uncovered.host.warning, "Pricing fetch failed; using cached pricing");
    assert.equal(uncovered.host.severity, null);

    await writeFile(join(server.root, "cold-gate"), "ready");
    await waitFor(async () => (await usage()).host.warning === null, 12_000, "warning cleared");
    const recovered = await usage();
    assert.equal(recovered.host.severity, null);
    assert.equal(recovered.severity, null);
  } finally {
    await server.stop();
  }
});

test("a local fallback the store does not record as the hot run leaves the warning unset", { timeout: 30_000 }, async () => {
  // A hot run recorded a little ahead of this clock, as after the clock is set back: a newer run on the slower clock is
  // stored but not recorded, so its warning must not be paired with the recorded run.
  const today = new Date().toISOString().slice(0, 10);
  const generatedAt = new Date(Date.now() + 50_000).toISOString();
  const server = await startServer({
    enabled: true,
    hotIntervalMs: 60_000,
    localHostId: "local-box",
    seed: async (data) => {
      await mkdir(join(data, "local-box"), { recursive: true });
      await writeFile(join(data, "local-box", "hot-run.json"), `${JSON.stringify({ hostId: "local-box", timezone: "UTC", runId: "ahead", generatedAt, range: { from: today, to: today } })}\n`);
    },
    stub: `#!/bin/sh
case " $* " in
  *" --no-offline "*) echo "network down" >&2; exit 1 ;;
esac
printf '{"daily":[]}\\n'
`,
  });
  try {
    await waitFor(async () => (await readLog(server.logs)).includes("job complete status=degraded"), 12_000, "degraded hot run");
    const body = await (await fetch(`http://127.0.0.1:${server.port}/api/v1/usage?days=1`)).json() as { usage: { hosts: Array<{ local: boolean; warning: string | null; generatedAt: string | null }> } };
    const host = body.usage.hosts.find((candidate) => candidate.local)!;
    assert.equal(host.generatedAt, generatedAt, "the record ahead of the clock is kept");
    assert.equal(host.warning, null);
  } finally {
    await server.stop();
  }
});

test("an empty local cached-pricing fallback is a usable host with a warning, not an error", { timeout: 30_000 }, async () => {
  const server = await startServer({
    enabled: true,
    hotIntervalMs: 600,
    stub: `#!/bin/sh
case " $* " in
  *" --no-offline "*) echo "network down" >&2; exit 1 ;;
esac
printf '{"daily":[]}\\n'
`,
  });
  try {
    await waitFor(async () => (await readLog(server.logs)).includes("job complete status=degraded"), 12_000, "degraded hot run");
    const body = await (await fetch(`http://127.0.0.1:${server.port}/api/v1/usage?days=1`)).json() as { usage: { severity: string | null; hosts: Array<{ local: boolean; severity: string | null; warning: string | null; error: string | null; status: string; usable: boolean }> } };
    const host = body.usage.hosts.find((entry) => entry.local)!;
    assert.equal(host.warning, "Pricing fetch failed; using cached pricing");
    assert.equal(host.status, "ok");
    assert.equal(host.severity, "warning");
    assert.equal(host.error, null);
    assert.equal(host.usable, true);
    assert.equal(body.usage.severity, "warning");
  } finally {
    await server.stop();
  }
});

type LocalHostBody = { usage: { severity: string | null; hosts: Array<{ hostId: string; local: boolean; severity: string | null; warning: string | null; error: string | null; status: string; usable: boolean; stale: boolean; disabledReason: string | null; category: string | null }> } };
const localUsage = async (port: number): Promise<{ body: LocalHostBody; host: LocalHostBody["usage"]["hosts"][number] }> => {
  const body = await (await fetch(`http://127.0.0.1:${port}/api/v1/usage?days=1`)).json() as LocalHostBody;
  return { body, host: body.usage.hosts.find((entry) => entry.local)! };
};

test("an empty clean online hot run is a known zero: ok, usable and fresh", { timeout: 30_000 }, async () => {
  const server = await startServer({ enabled: true, hotIntervalMs: 600, stub: `#!/bin/sh\nprintf '{"daily":[]}\\n'\n` });
  try {
    await waitFor(async () => (await readLog(server.logs)).includes("job complete status=success"), 12_000, "successful hot run");
    const { body, host } = await localUsage(server.port);
    assert.equal(host.status, "ok");
    assert.equal(host.severity, null);
    assert.equal(host.warning, null);
    assert.equal(host.error, null);
    assert.equal(host.stale, false);
    assert.equal(host.usable, true);
    assert.equal(host.disabledReason, null, "a known zero is not reported as unavailable data");
    assert.equal(host.category, "hot", "an empty hot run counts as fresh hot usage for Refresh polling");
    assert.equal(body.usage.severity, null);
  } finally {
    await server.stop();
  }
});

test("an empty online recovery after an empty cached-pricing fallback stays ok and usable", { timeout: 30_000 }, async () => {
  const server = await startServer({
    enabled: true,
    hotIntervalMs: 600,
    stub: `#!/bin/sh
case " $* " in
  *" --no-offline "*)
    if [ ! -e "$COLD_GATE" ]; then echo "network down" >&2; exit 1; fi
    ;;
esac
printf '{"daily":[]}\\n'
`,
  });
  try {
    await waitFor(async () => (await readLog(server.logs)).includes("job complete status=degraded"), 12_000, "degraded hot run");
    assert.equal((await localUsage(server.port)).host.severity, "warning");
    const { writeFile } = await import("node:fs/promises");
    await writeFile(join(server.root, "cold-gate"), "");
    await waitFor(async () => (await readLog(server.logs)).includes("job complete status=success"), 12_000, "online recovery");
    const { body, host } = await localUsage(server.port);
    assert.equal(host.warning, null);
    assert.equal(host.status, "ok");
    assert.equal(host.severity, null);
    assert.equal(host.usable, true);
    assert.equal(body.usage.severity, null);
  } finally {
    await server.stop();
  }
});

test("a fresh empty fallback is not stale because of older stored usage, and a failed hot job keeps the warning", { timeout: 30_000 }, async () => {
  const server = await startServer({
    enabled: true,
    hotIntervalMs: 600,
    stub: `#!/bin/sh
if [ -e "$COLD_GATE" ]; then echo "broken" >&2; exit 1; fi
case " $* " in
  *" --no-offline "*) echo "network down" >&2; exit 1 ;;
esac
printf '{"daily":[]}\\n'
`,
  });
  try {
    await waitFor(async () => (await readLog(server.logs)).includes("job complete status=degraded"), 12_000, "degraded hot run");
    const hostId = (await localUsage(server.port)).host.hostId;
    const old = new Date(Date.now() - 3 * 86_400_000);
    const oldDate = old.toISOString().slice(0, 10);
    const { FilesystemUsageStore } = await import("./usage-store.js");
    await new FilesystemUsageStore({ dataRoot: join(server.root, "usage") }).ingest({
      schemaVersion: 1, hostId, date: oldDate, timezone: "UTC", category: "hot", runId: "fixture", generatedAt: old.toISOString(),
      data: { daily: [{ date: oldDate, agent: "codex", modelBreakdowns: [{ modelName: "example", inputTokens: 1, cost: 2 }] }] },
    });
    const { body, host } = await localUsage(server.port);
    assert.equal(host.stale, false);
    assert.equal(host.status, "ok");
    assert.equal(host.severity, "warning");
    assert.equal(host.usable, true);
    assert.equal(body.usage.severity, "warning");

    const { writeFile } = await import("node:fs/promises");
    await writeFile(join(server.root, "cold-gate"), "");
    await waitFor(async () => (await readLog(server.logs)).includes("status=failure"), 12_000, "failed hot run");
    const failed = (await (await fetch(`http://127.0.0.1:${server.port}/api/v1/usage?days=1&_=1`)).json() as LocalHostBody).usage.hosts.find((entry) => entry.local)!;
    assert.equal(failed.severity, "error");
    assert.ok(failed.error);
    assert.equal(failed.warning, "Pricing fetch failed; using cached pricing", "a failed hot job keeps the last fallback warning");
  } finally {
    await server.stop();
  }
});
