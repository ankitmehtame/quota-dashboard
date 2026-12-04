import { appendFile, chmod, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import assert from "node:assert/strict";

const execFileAsync = promisify(execFile);
const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const archivePath = process.argv[2];

if (!archivePath) throw new Error("Usage: node scripts/smoke-test-remote-agent.mjs <archive>");

const tempDir = await mkdtemp(path.join(os.tmpdir(), "quota-dashboard-remote-agent-smoke-"));
const extractDir = path.join(tempDir, "archive");
const fakeBinDir = path.join(tempDir, "bin");
const homeDir = path.join(tempDir, "home");
const macHomeDir = path.join(tempDir, "mac-home");
const systemctlLog = path.join(tempDir, "systemctl.log");
const launchctlLog = path.join(tempDir, "launchctl.log");

function runSetup(setup, options, input) {
  return new Promise((resolve, reject) => {
    const child = spawn(setup, [], options);
    let stderr = "";
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (code) => code === 0 ? resolve() : reject(new Error(`setup failed (${code}): ${stderr}`)));
    child.stdin.end(input);
  });
}

try {
  const { stdout: archiveListing } = await execFileAsync("tar", ["-tzf", path.resolve(rootDir, archivePath)]);
  const archiveEntries = archiveListing.trim().split("\n");
  assert.ok(archiveEntries.includes("remote/package.json"));
  assert.ok(archiveEntries.includes("remote/package-lock.json"));
  assert.ok(archiveEntries.includes("remote/index.js"));
  assert.ok(archiveEntries.includes("remote/http-client.js"));
  assert.ok(archiveEntries.includes("remote/trigger-server.js"));
  assert.ok(archiveEntries.includes("remote/setup.sh"));
  assert.ok(archiveEntries.includes("remote/lib/daily-logger.js"));
  // The agent depends only on Node.js built-ins: no node_modules, and no MQTT client.
  const allowedArchiveEntry = /^remote\/(?:$|package(?:-lock)?\.json$|(?:index|publisher|ccusage|protocol|http-client|trigger-server)\.js$|lib\/(?:$|daily-logger\.js$)|setup\.sh$)/;
  assert.ok(archiveEntries.every((entry) => allowedArchiveEntry.test(entry)), archiveEntries.filter((entry) => !allowedArchiveEntry.test(entry)).join(", "));

  await execFileAsync("tar", ["-xzf", path.resolve(rootDir, archivePath), "-C", tempDir]);
  await rename(path.join(tempDir, "remote"), extractDir);
  await mkdir(fakeBinDir, { recursive: true });
  await mkdir(homeDir, { recursive: true });

  const ccusageStub = path.join(fakeBinDir, "ccusage");
  const systemctlStub = path.join(fakeBinDir, "systemctl");
  const launchctlStub = path.join(fakeBinDir, "launchctl");
  const unameStub = path.join(fakeBinDir, "uname");
  const npmStub = path.join(fakeBinDir, "npm");
  await writeFile(ccusageStub, "#!/bin/sh\nprintf 'ccusage smoke version\\n'\n");
  await writeFile(systemctlStub, "#!/bin/sh\nprintf '%s\\n' \"$*\" >> \"$SMOKE_SYSTEMCTL_LOG\"\n");
  await writeFile(launchctlStub, "#!/bin/sh\nprintf '%s\\n' \"$*\" >> \"$SMOKE_LAUNCHCTL_LOG\"\n");
  await writeFile(unameStub, "#!/bin/sh\nprintf 'Linux\\n'\n");
  await writeFile(npmStub, "#!/bin/sh\nprintf 'npm must not be called by the archive installer\\n' >&2\nexit 1\n");
  await Promise.all([
    chmod(ccusageStub, 0o755),
    chmod(systemctlStub, 0o755),
    chmod(launchctlStub, 0o755),
    chmod(unameStub, 0o755),
    chmod(npmStub, 0o755),
  ]);

  const setup = path.join(extractDir, "setup.sh");
  const linuxEnv = (extra = {}) => ({
    cwd: extractDir,
    env: { ...process.env, HOME: homeDir, PATH: `${fakeBinDir}:${process.env.PATH}`, SMOKE_SYSTEMCTL_LOG: systemctlLog, SMOKE_LAUNCHCTL_LOG: launchctlLog, ...extra },
  });
  // URL, token, one custom header (name, value, then no more), host ID, timezone, no trigger listener.
  await runSetup(setup, linuxEnv({ QUOTA_LOG_DIR: path.join(homeDir, "custom logs") }),
    "https://quota.example\nsmoke-token\ny\nCF-Access-Client-Id\nsmoke-client.access\nn\nsmoke-host\nUTC\nn\n");

  const envFile = path.join(homeDir, ".config/quota-dashboard/remote.env");
  const launcher = path.join(homeDir, ".local/bin/quota-dashboard-remote");
  const unit = path.join(homeDir, ".config/systemd/user/quota-dashboard-remote.service");
  let envContents = await readFile(envFile, "utf8");
  assert.match(envContents, /^QUOTA_DASHBOARD_URL='https:\/\/quota\.example'$/m);
  assert.match(envContents, /^REMOTE_API_TOKEN='smoke-token'$/m);
  assert.match(envContents, /^REMOTE_HEADER_KEY_1='CF-Access-Client-Id'$/m);
  assert.match(envContents, /^REMOTE_HEADER_VALUE_1='smoke-client\.access'$/m);
  assert.match(envContents, /^HOST_ID='smoke-host'$/m);
  assert.match(envContents, /CCUSAGE_BIN='.*\/ccusage'/);
  assert.doesNotMatch(envContents, /MQTT_|REMOTE_TRIGGER_BIND/);
  assert.ok(envContents.includes(`QUOTA_LOG_DIR='${path.join(homeDir, "custom logs")}'`));
  assert.equal((await readFile(launcher, "utf8")).includes(`${extractDir}/index.js`), true);
  assert.match(await readFile(unit, "utf8"), /quota-dashboard-remote/);

  // Rerunning setup keeps every answer by default, keeps settings it does not ask about, and can add a trigger listener.
  await appendFile(envFile, "REMOTE_TRIGGER_ALLOWED_ORIGINS='https://quota.example,https://other.example'\nREMOTE_REQUEST_TIMEOUT_MS='30000'\nREMOTE_COMMAND_POLL_INTERVAL_MS='15000'\n");
  await runSetup(setup, linuxEnv(), "\n\n\n\n\n\ny\n\nhttp://192.168.1.20:4174/trigger\n");
  envContents = await readFile(envFile, "utf8");
  assert.match(envContents, /^QUOTA_DASHBOARD_URL='https:\/\/quota\.example'$/m);
  assert.match(envContents, /^REMOTE_API_TOKEN='smoke-token'$/m);
  assert.match(envContents, /^REMOTE_HEADER_VALUE_1='smoke-client\.access'$/m);
  assert.match(envContents, /^HOST_ID='smoke-host'$/m);
  assert.match(envContents, /^REMOTE_TRIGGER_BIND='127\.0\.0\.1:4174'$/m);
  assert.match(envContents, /^REMOTE_TRIGGER_URL='http:\/\/192\.168\.1\.20:4174\/trigger'$/m);
  assert.match(envContents, /^REMOTE_TRIGGER_ALLOWED_ORIGINS='https:\/\/quota\.example,https:\/\/other\.example'$/m);
  assert.match(envContents, /^REMOTE_REQUEST_TIMEOUT_MS='30000'$/m);
  assert.match(envContents, /^REMOTE_COMMAND_POLL_INTERVAL_MS='15000'$/m);

  // URLs the agent would refuse at startup are refused here, and the existing settings are left alone.
  await assert.rejects(runSetup(setup, linuxEnv(), "quota.example.com\n"), /dashboard URL is not a URL/);
  await assert.rejects(runSetup(setup, linuxEnv(), "\n\n\n\n\n\ny\n\nhttp://10.0.0.5:4174\n"), /trigger URL must end in \/trigger/);
  // Any other setting the agent would refuse is caught by the agent's own checks before remote.env is replaced.
  await assert.rejects(runSetup(setup, linuxEnv(), "\n\n\n\n\n\ny\nlocalhost\n\n"), /would stop the agent at startup/);
  await assert.rejects(runSetup(setup, linuxEnv(), "\n\n\ny\nCF-Access-Client-Id:\nvalue\nn\n\n\n\n"), /would stop the agent at startup: REMOTE_HEADER_KEY_2/);
  assert.equal(await readFile(envFile, "utf8"), envContents);
  assert.ok(envContents.includes(`QUOTA_LOG_DIR='${path.join(homeDir, "custom logs")}'`));
  const systemctlContents = await readFile(systemctlLog, "utf8");
  assert.match(systemctlContents, /enable quota-dashboard-remote\.service/);
  assert.equal((systemctlContents.match(/restart quota-dashboard-remote\.service/g) || []).length, 2);
  // The check ignores variables exported in the shell running setup: only the new remote.env counts.
  await runSetup(setup, linuxEnv({ REMOTE_HEADER_KEY_9: "X-Stray", REMOTE_TRIGGER_URL: "not a url" }), "\n\n\n\n\n\ny\n\n\n");

  // A Mac set up for MQTT keeps its host ID and timezone; the MQTT settings are dropped.
  await writeFile(unameStub, "#!/bin/sh\nprintf 'Darwin\\n'\n");
  await mkdir(path.join(macHomeDir, ".config/quota-dashboard"), { recursive: true });
  await writeFile(path.join(macHomeDir, ".config/quota-dashboard/remote.env"), [
    "MQTT_URL='mqtt://mac-broker:1883'", "MQTT_USERNAME='mac-user'", "MQTT_PASSWORD='it'\\''s secret'", "MQTT_HOST_ID='old-mac'",
    "MQTT_PREFIX='quota-dashboard/v1'", "CCUSAGE_TIMEZONE='Europe/Berlin'", "MQTT_INTERVAL_MS='600000'", "",
  ].join("\n"));
  await runSetup(setup, {
    cwd: extractDir,
    env: { ...process.env, HOME: macHomeDir, QUOTA_LOG_DIR: "", PATH: `${fakeBinDir}:${process.env.PATH}`, SMOKE_SYSTEMCTL_LOG: systemctlLog, SMOKE_LAUNCHCTL_LOG: launchctlLog },
  }, "https://quota.example\nmac-token\nn\n\n\nn\n");
  const macEnvFile = path.join(macHomeDir, ".config/quota-dashboard/remote.env");
  const macLauncher = path.join(macHomeDir, ".local/bin/quota-dashboard-remote");
  const plist = path.join(macHomeDir, "Library/LaunchAgents/local.quota-dashboard.remote.plist");
  const [macEnvContents, macLauncherContents, plistContents] = await Promise.all([
    readFile(macEnvFile, "utf8"),
    readFile(macLauncher, "utf8"),
    readFile(plist, "utf8"),
  ]);
  assert.match(macEnvContents, /^HOST_ID='old-mac'$/m);
  assert.match(macEnvContents, /^CCUSAGE_TIMEZONE='Europe\/Berlin'$/m);
  assert.doesNotMatch(macEnvContents, /MQTT_/);
  assert.equal(macEnvContents.includes("QUOTA_LOG_DIR="), false);
  assert.equal(macLauncherContents.includes(`${extractDir}/index.js`), true);
  assert.match(plistContents, /local\.quota-dashboard\.remote/);
  assert.match(await readFile(launchctlLog, "utf8"), /bootout gui\/\d+\/local\.quota-dashboard\.remote/);
  assert.match(await readFile(launchctlLog, "utf8"), /bootstrap gui\/\d+ .*local\.quota-dashboard\.remote\.plist/);

  // The archived agent sends a hot run as one HTTP request.
  const { RemoteHttpPublisher } = await import(pathToFileURL(path.join(extractDir, "publisher.js")).href);
  const requests = [];
  const publisher = new RemoteHttpPublisher({
    controllerUrl: "https://quota.example",
    token: "smoke-token",
    hostId: "smoke-host",
    timezone: "UTC",
    ccusageBinary: "ccusage",
    rollingDays: 2,
    publishIntervalMs: 60_000,
    ccusageTimeoutMs: 1000,
    ccusageMaxBuffer: 1024,
  }, {
    fetch: async (url, init) => {
      requests.push({ url: String(url), body: JSON.parse(init.body), authorization: init.headers.Authorization });
      return Response.json({ ok: true, commands: [] });
    },
    now: () => new Date("2026-09-13T12:00:00.000Z"),
    runCcusage: async () => ({ document: { daily: [] }, stdout: "{}", stderr: "" }),
    infoLog: () => {},
    log: () => {},
  });
  assert.equal(await publisher.publishHot(), true);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, "https://quota.example/api/v1/remote/ingest");
  assert.equal(requests[0].authorization, "Bearer smoke-token");
  assert.deepEqual(requests[0].body.run.days.map((day) => day.date), ["2026-09-12", "2026-09-13"]);
  await publisher.stop();
} finally {
  await rm(tempDir, { recursive: true, force: true });
}

console.log("Remote agent archive and offline installer smoke test passed.");
