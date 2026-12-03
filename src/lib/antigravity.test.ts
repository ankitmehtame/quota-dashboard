import test from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AGY_TIMEOUT_MS, type AgyRun, type AgyRunner, fetchAntigravity, isAgyInstalled, parseAntigravityQuota, resolveAgyBinary, runAgy } from "./antigravity.js";
import { DEFAULT_CONFIG, PROVIDER_IDS } from "./core.js";
import { isProviderConfigured, PROVIDER_FETCHERS } from "./providers.js";

const now = Date.parse("2026-12-03T07:30:00Z");
// Shape of a live `agy usage --json` (agy 1.5.22) response.
const usage = {
  conversation_id: "", status: "SUCCESS",
  response: "Gemini Models\tWeekly Limit Remaining\t77%\t2026-12-08T06:07:34Z\n",
  duration_seconds: 0, num_turns: 0,
  usage: { input_tokens: 0, output_tokens: 0, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 0 },
  command: { name: "usage", data: {
    description: "Within each group, models share a weekly limit and a 5-hour limit.",
    groups: [
      { name: "Gemini Models", description: "Models within this group: Gemini 4 Neon", buckets: [
        { id: "gemini-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 0.771258533000946, reset_time: "2026-12-08T06:07:34Z" },
        { id: "gemini-5h", name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: 1, reset_time: "2026-12-03T04:29:53Z" },
      ] },
      { name: "Claude and GPT models", description: "Models within this group: Claude Opus 5.5", buckets: [
        { id: "3p-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 1, reset_time: "1970-01-01T00:00:00Z" },
        { id: "3p-5h", name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: 1, reset_time: "1970-01-01T00:00:00Z" },
      ] },
    ],
  } },
};
const ok = (payload: unknown = usage): AgyRun => ({ exitCode: 0, stdout: JSON.stringify(payload), stderr: "", timedOut: false });
const found = async () => "/usr/local/bin/agy";

test("Antigravity maps every agy bucket to a used-percent window", () => {
  const windows = parseAntigravityQuota(usage, now);
  // agy lists weekly first; within each group the card shows the 5-hour window first, as Claude and Codex do.
  assert.deepEqual(windows.map((window) => window.name), [
    "Gemini Models · Five Hour Limit", "Gemini Models · Weekly Limit",
    "Claude and GPT models · Five Hour Limit", "Claude and GPT models · Weekly Limit",
  ]);
  assert.deepEqual(windows.map((window) => window.windowSeconds), [18_000, 604_800, 18_000, 604_800]);
  // The dashboard groups rows by agy's group name, so it is kept apart from the display name.
  assert.deepEqual(windows.map((window) => window.group), ["Gemini Models", "Gemini Models", "Claude and GPT models", "Claude and GPT models"]);
  assert.equal(parseAntigravityQuota({ command: { data: { groups: [{ buckets: [{ name: "Weekly", window: "weekly", remaining_fraction: 1 }] }] } } }, now)[0].group, undefined);
  const weekly = windows[1];
  assert.ok(Math.abs(weekly.usedPercent! - 22.8741466999054) < 1e-9);
  assert.equal(weekly.resetAt, "2026-12-08T06:07:34.000Z");
  assert.equal(weekly.windowEnd, "2026-12-08T06:07:34.000Z");
  assert.equal(weekly.windowStart, "2026-12-01T06:07:34.000Z");
  // An elapsed window and the epoch placeholder of an unused bucket keep their bar but show no reset.
  for (const window of windows.filter((_, index) => index !== 1)) {
    assert.equal(window.usedPercent, 0);
    assert.equal(window.resetAt, null);
    assert.equal(window.windowStart, null);
    assert.equal(window.windowEnd, null);
  }
});

test("Antigravity orders each group's windows shortest first and keeps unknown windows after them", () => {
  const windows = parseAntigravityQuota({ command: { data: { groups: [
    { name: "B", buckets: [
      { name: "Monthly", window: "monthly", remaining_fraction: 1 },
      { name: "Weekly", window: "weekly", remaining_fraction: 1 },
      { name: "Daily", window: "daily", remaining_fraction: 1 },
      { name: "Five Hour", window: "5h", remaining_fraction: 1 },
    ] },
    { name: "A", buckets: [{ name: "Weekly", window: "weekly", remaining_fraction: 1 }, { name: "Five Hour", window: "5h", remaining_fraction: 1 }] },
  ] } } }, now);
  // Groups keep agy's order; unknown windows keep their relative order after the known ones.
  assert.deepEqual(windows.map((window) => window.name), ["B · Five Hour", "B · Weekly", "B · Monthly", "B · Daily", "A · Five Hour", "A · Weekly"]);
});

test("Antigravity keeps unknown buckets and skips unusable ones", () => {
  const windows = parseAntigravityQuota({ command: { data: { groups: [
    { name: "New Group", buckets: [
      { id: "monthly", name: "Monthly Allowance", window: "monthly", remaining_fraction: 0.4, reset_time: "2026-12-20T00:00:00Z" },
      { id: "bad", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: "0.5" },
      { id: "over", window: "weekly", remaining_fraction: -0.5, reset_time: "not a date" },
    ] },
    { buckets: "nope" },
  ] } } }, now);
  assert.equal(windows.length, 2);
  // The weekly bucket sorts ahead of the unknown monthly one.
  const [over, monthly] = windows;
  assert.equal(monthly.name, "New Group · Monthly Allowance");
  assert.ok(Math.abs(monthly.usedPercent! - 60) < 1e-9);
  assert.equal(monthly.windowSeconds, null);
  assert.equal(monthly.windowStart, null);
  assert.equal(monthly.resetAt, "2026-12-20T00:00:00.000Z");
  // The bucket id stands in for a missing name, and the percentage is clamped.
  assert.equal(over.name, "New Group · over");
  assert.equal(over.usedPercent, 100);
  assert.equal(over.resetAt, null);
  assert.deepEqual(parseAntigravityQuota({}), []);
  assert.deepEqual(parseAntigravityQuota(null), []);
});

test("Antigravity runs only agy usage --json at the resolved path, with a 30s timeout", async () => {
  const calls: { binary: string; args: string[]; timeout: number }[] = [];
  const runner: AgyRunner = async (binary, args, options) => { calls.push({ binary, args, timeout: options.timeout }); return ok(); };
  const result = await fetchAntigravity({}, runner, () => now, found);
  assert.equal(result.status, "ok");
  assert.equal(result.configured, true);
  assert.equal(result.windows.length, 4);
  assert.equal(AGY_TIMEOUT_MS, 30_000);
  assert.deepEqual(calls, [{ binary: "/usr/local/bin/agy", args: ["usage", "--json"], timeout: 30_000 }]);
  // Nothing runs when no binary resolves.
  const missing = await fetchAntigravity({}, runner, () => now, async () => null);
  assert.equal(missing.errorKind, "configuration");
  assert.equal(missing.configured, false);
  assert.match(missing.error!, /AGY_PATH/);
  assert.equal(calls.length, 1);
});

test("Antigravity reports agy failures by kind", async () => {
  const fetchWith = (run: AgyRun | Error) => fetchAntigravity({}, async () => { if (run instanceof Error) throw run; return run; }, () => now, found);
  const missing = await fetchWith(Object.assign(new Error("spawn agy ENOENT"), { code: "ENOENT" }));
  assert.equal(missing.errorKind, "configuration");
  assert.equal(missing.configured, false);
  assert.match(missing.error!, /AGY_PATH/);
  const slow = await fetchWith({ exitCode: null, stdout: "", stderr: "", timedOut: true });
  assert.equal(slow.errorKind, "network");
  assert.match(slow.error!, /30s/);
  const signedOut = await fetchWith({ exitCode: 1, stdout: "", stderr: "\x1b[31mError:\x1b[0m not logged in as me@example.com\n", timedOut: false });
  assert.equal(signedOut.errorKind, "authentication");
  assert.equal(signedOut.error, "agy is not signed in: Error: not logged in as [account]. Run agy on the dashboard host to sign in.");
  // A trailing period in agy's message is not doubled.
  const pleaseLogIn = await fetchWith({ exitCode: 1, stdout: "", stderr: "Not signed in. Please log in.\n", timedOut: false });
  assert.equal(pleaseLogIn.error, "agy is not signed in: Not signed in. Please log in. Run agy on the dashboard host to sign in.");
  assert.equal((await fetchWith({ exitCode: 1, stdout: "", stderr: "oauth: invalid_grant", timedOut: false })).errorKind, "authentication");
  // agy's own sign-in instruction is kept and not followed by the dashboard's.
  const instructed = await fetchWith({ exitCode: 1, stdout: "", stderr: "Error: not logged in. Run `agy` to log in.", timedOut: false });
  assert.equal(instructed.error, "agy is not signed in: Error: not logged in. Run `agy` to log in");
  // A long message is redacted in linear time, including an address cut off by the input limit.
  const long = await fetchWith({ exitCode: 2, stdout: "", stderr: "x".repeat(1_048_576), timedOut: false });
  assert.equal(long.errorKind, "server");
  const started = performance.now();
  await fetchWith({ exitCode: 2, stdout: "", stderr: "y".repeat(1_048_576), timedOut: false });
  assert.ok(performance.now() - started < 500, "redaction is not quadratic");
  // Nor is dropping a long word cut by the input limit.
  const cutStarted = performance.now();
  for (let index = 0; index < 50; index++) await fetchWith({ exitCode: 2, stdout: "", stderr: `${"z".repeat(3_990)} ${"q".repeat(20)}`, timedOut: false });
  assert.ok(performance.now() - cutStarted < 250, "dropping the cut word is not quadratic");
  const cut = await fetchWith({ exitCode: 2, stdout: "", stderr: `${" ".repeat(3_990)}abc me@example.com`, timedOut: false });
  assert.doesNotMatch(cut.error!, /me@|@exa/);
  // A cut just before the "@" does not leave the account name visible.
  const beforeAt = await fetchWith({ exitCode: 2, stdout: "", stderr: `${" ".repeat(3_990)}account-id@example.com`, timedOut: false });
  assert.doesNotMatch(beforeAt.error!, /account-id/);
  // A local part longer than an address allows is still hidden in full.
  const longLocal = await fetchWith({ exitCode: 2, stdout: "", stderr: `failed for ${"a".repeat(100)}@example.com`, timedOut: false });
  assert.equal(longLocal.error, "agy usage exited with code 2: failed for [account]");
  // Only an actual instruction suppresses the dashboard's sign-in guidance.
  for (const stderr of ["Failed to run quota check: authentication failed", "Could not use stored credentials: authentication required",
    "Unable to use refresh token, please sign in again", "Cannot use saved credentials: authentication expired.",
    "Failed to run quota check: unable to authenticate", "Could not use stored credentials: failed to sign in",
    "Failed to use refresh token: login required", "Failed to use saved login credentials", "Failed to run agy: login required",
    "Failed to use /var/lib/agy/login credentials"]) {
    assert.match((await fetchWith({ exitCode: 1, stdout: "", stderr, timedOut: false })).error!, /Run agy on the dashboard host to sign in\.$/, stderr);
  }
  for (const stderr of ["Run `agy` to log in", "run agy auth login", "Please run agy to sign in", "Use `agy login` to authenticate",
    "Run `/usr/local/bin/agy` to log in", "Please run 'agy auth login'"]) {
    assert.doesNotMatch((await fetchWith({ exitCode: 1, stdout: "", stderr, timedOut: false })).error!, /dashboard host/, stderr);
  }
  // Outages are network errors, which keep the last reading as stale, even when they happen while refreshing a token.
  for (const stderr of ["failed to refresh token: dial tcp: lookup oauth2.googleapis.com: no such host",
    "rpc error: code = Unavailable desc = connection refused", "context deadline exceeded"]) {
    const outage = await fetchWith({ exitCode: 1, stdout: "", stderr, timedOut: false });
    assert.equal(outage.errorKind, "network", stderr);
    assert.match(outage.error!, /^agy could not reach the Antigravity service: /);
  }
  const rejected = await fetchWith(ok({ status: "ERROR", error: { message: "quota lookup failed" } }));
  assert.equal(rejected.errorKind, "server");
  assert.equal(rejected.error, "agy usage reported status ERROR: quota lookup failed");
  const killed = await fetchWith({ exitCode: null, signal: "SIGKILL", stdout: "", stderr: "", timedOut: false });
  assert.equal(killed.errorKind, "server");
  assert.equal(killed.error, "agy usage was stopped by SIGKILL");
  assert.equal((await fetchWith({ exitCode: null, stdout: "", stderr: "", timedOut: false })).error, "agy usage failed while running");
  const crashed = await fetchWith({ exitCode: 2, stdout: "", stderr: "x".repeat(500), timedOut: false });
  assert.equal(crashed.errorKind, "server");
  assert.ok(crashed.error!.startsWith("agy usage exited with code 2: xxx"));
  assert.ok(crashed.error!.length < 260);
  const garbled = await fetchWith({ exitCode: 0, stdout: "Gemini Models\t77%", stderr: "", timedOut: false });
  assert.equal(garbled.errorKind, "response");
  assert.equal(garbled.error, "agy usage did not return valid JSON");
  const empty = await fetchWith(ok({ status: "SUCCESS", command: { data: { groups: [] } } }));
  assert.equal(empty.errorKind, "response");
  assert.equal(empty.error, "agy usage did not report any quota buckets");
});

test("Antigravity is registered, off by default, and detected without running agy", async () => {
  assert.ok(PROVIDER_IDS.includes("antigravity"));
  assert.equal(DEFAULT_CONFIG.providers.antigravity.enabled, false);
  assert.equal(typeof PROVIDER_FETCHERS.antigravity, "function");
  const root = await mkdtemp(join(tmpdir(), "agy-"));
  try {
    const ran = join(root, "ran");
    const binary = join(root, "agy");
    await writeFile(binary, `#!/bin/sh\ntouch "${ran}"\n`);
    assert.equal(await isAgyInstalled({ PATH: root }), false);
    await chmod(binary, 0o755);
    assert.equal(await resolveAgyBinary({ PATH: `/nonexistent-bin:${root}` }), binary);
    assert.equal(await isAgyInstalled({ PATH: "/nonexistent-bin", AGY_PATH: binary }), true);
    assert.equal(await isAgyInstalled({ PATH: root, AGY_PATH: join(root, "missing") }), false);
    // Relative AGY_PATH values and PATH entries resolve against the server's working directory, to the path that is run.
    assert.equal(await resolveAgyBinary({ AGY_PATH: "./agy" }, root), `${root}/./agy`);
    assert.equal(await resolveAgyBinary({ PATH: "/nonexistent-bin:." }, root), `${root}/./agy`);
    assert.equal(await resolveAgyBinary({ PATH: "" }, root), `${root}/./agy`);
    // A directory passes access(X_OK) but cannot be run.
    const directory = join(root, "dir");
    await mkdir(join(directory, "agy"), { recursive: true });
    assert.equal(await isAgyInstalled({ PATH: directory }), false);
    assert.equal(await isAgyInstalled({ AGY_PATH: directory }), false);
    const saved = { PATH: process.env.PATH, AGY_PATH: process.env.AGY_PATH };
    process.env.AGY_PATH = binary;
    try { assert.equal(await isProviderConfigured("antigravity"), true); } finally {
      if (saved.AGY_PATH === undefined) delete process.env.AGY_PATH; else process.env.AGY_PATH = saved.AGY_PATH;
    }
    await assert.rejects(readFile(ran));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("The agy runner captures output and stops a CLI that hangs", async () => {
  const root = await mkdtemp(join(tmpdir(), "agy-run-"));
  try {
    const script = join(root, "agy");
    await writeFile(script, `#!/bin/sh\necho "$@"\necho oops >&2\nexit 3\n`);
    await chmod(script, 0o755);
    assert.deepEqual(await runAgy(script, ["usage", "--json"], { env: { PATH: process.env.PATH }, timeout: 5_000 }),
      { exitCode: 3, signal: null, stdout: "usage --json\n", stderr: "oops\n", timedOut: false });
    await assert.rejects(runAgy(join(root, "missing"), [], { env: {}, timeout: 5_000 }));
    // A multibyte character split across two reads decodes intact.
    const split = join(root, "split");
    await writeFile(split, `#!/bin/sh\nprintf '\\303'\nsleep 0.2\nprintf '\\251\\n'\n`);
    await chmod(split, 0o755);
    assert.equal((await runAgy(split, [], { env: { PATH: process.env.PATH }, timeout: 5_000 })).stdout, "é\n");
    // A CLI that ignores SIGTERM: the caller stops waiting at the timeout, and the process is killed after the grace period.
    const hang = join(root, "hang");
    const pidFile = join(root, "hang.pid");
    await writeFile(hang, `#!/bin/sh\necho $$ > "${pidFile}"\ntrap '' TERM\nwhile :; do sleep 0.1; done\n`);
    await chmod(hang, 0o755);
    const started = Date.now();
    const run = await runAgy(hang, [], { env: { PATH: process.env.PATH }, timeout: 200, killGraceMs: 200 });
    assert.equal(run.timedOut, true);
    assert.ok(Date.now() - started < 2_000);
    const pid = Number((await readFile(pidFile, "utf8")).trim());
    let alive = true;
    for (let attempt = 0; attempt < 40 && alive; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      try { process.kill(pid, 0); } catch { alive = false; }
    }
    assert.equal(alive, false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Antigravity separates outages from sign-in problems and unreadable output", async () => {
  const fetchWith = (run: AgyRun) => fetchAntigravity({}, async () => run, () => now, found);
  const kind = async (stderr: string) => (await fetchWith({ exitCode: 1, stdout: "", stderr, timedOut: false })).errorKind;
  // Timeouts and unavailability that are not transport failures are not outages.
  assert.equal(await kind("login timed out"), "authentication");
  assert.equal(await kind("authentication timed out; please log in"), "authentication");
  assert.equal(await kind("model unavailable"), "server");
  // Expired, revoked and invalid tokens ask for a new sign-in.
  for (const stderr of ["token expired", "refresh token revoked", "invalid token", "access token has expired"]) assert.equal(await kind(stderr), "authentication", stderr);
  assert.equal(await kind("rpc error: code = DeadlineExceeded desc = request took too long"), "network");
  for (const stderr of ["Token has been expired or revoked.", "token is expired", "token is invalid"]) assert.equal(await kind(stderr), "authentication", stderr);
  // Transport timeouts stay outages even inside an authentication request.
  for (const stderr of ["net/http: TLS handshake timeout", "Get \"https://example.test\": context canceled (Client.Timeout exceeded while awaiting headers)",
    "authentication request failed: connect: connection timed out"]) assert.equal(await kind(stderr), "network", stderr);
  // A status without a message is named once.
  assert.equal((await fetchWith(ok({ status: "ERROR" }))).error, "agy usage reported status ERROR");
  assert.equal((await fetchWith(ok({ status: "PERMISSION_DENIED" }))).error, "agy usage reported status PERMISSION_DENIED");
  // A status without a message is still classified, and kept in the message when the reason does not name it.
  for (const status of ["UNAUTHORIZED", "AUTHENTICATION_FAILED"]) assert.equal((await fetchWith(ok({ status }))).errorKind, "authentication", status);
  const exited = await fetchWith({ exitCode: 1, stdout: JSON.stringify({ status: "PERMISSION_DENIED" }), stderr: "", timedOut: false });
  assert.equal(exited.errorKind, "server");
  assert.equal(exited.error, "agy usage exited with code 1: PERMISSION_DENIED");
  // A status code alone classifies the failure.
  const unauthenticated = await fetchWith(ok({ status: "UNAUTHENTICATED" }));
  assert.equal(unauthenticated.errorKind, "authentication");
  assert.equal(unauthenticated.error, "agy is not signed in: UNAUTHENTICATED. Run agy on the dashboard host to sign in.");
  assert.equal((await fetchWith(ok({ status: "UNAVAILABLE", error: "try again later" }))).errorKind, "network");
  // A JSON value that is not an object is unreadable output, which clears the card instead of keeping a stale reading.
  for (const stdout of ["[]", "null", "42", "\"SUCCESS\""]) {
    const result = await fetchWith({ exitCode: 0, stdout, stderr: "", timedOut: false });
    assert.equal(result.errorKind, "response", stdout);
    assert.equal(result.error, "agy usage did not return valid JSON");
  }
});

test("agy resolves like exec: .. after symlinks, and the default path when PATH is unset", async () => {
  const root = await mkdtemp(join(tmpdir(), "agy-resolve-"));
  try {
    const real = join(root, "real", "bin");
    await mkdir(real, { recursive: true });
    const binary = join(root, "real", "agy");
    await writeFile(binary, "#!/bin/sh\n");
    await chmod(binary, 0o755);
    await symlink(real, join(root, "current"));
    // root/current/../agy is root/real/agy once the symlink is followed, not root/agy.
    assert.equal(await resolveAgyBinary({ AGY_PATH: join(root, "current") + "/../agy" }), `${root}/current/../agy`);
    assert.equal(await resolveAgyBinary({ AGY_PATH: "current/../agy" }, root), `${root}/current/../agy`);
    // With PATH unset, the libc default path is searched rather than the working directory.
    await writeFile(join(root, "sh"), "#!/bin/sh\n");
    await chmod(join(root, "sh"), 0o755);
    const sh = await resolveAgyBinary({ AGY_PATH: "sh" }, root);
    assert.ok(sh === "/bin/sh" || sh === "/usr/bin/sh", String(sh));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
