import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { chmod, link, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock } from "node:test";

import { fetchCodex, fetchOllama, isProviderConfigured, parseCodexQuota, parseCodexRenewalDate, parseCodexResetCredits, parseOllamaBalance, parseOllamaCreditBalance, resolveCodexAccounts } from "./providers.js";

test("parses Codex ChatGPT weekly quota", () => {
  const windows = parseCodexQuota({ plan_type: "plus", rate_limit: { primary_window: { used_percent: 97, limit_window_seconds: 604800, reset_at: 1787012669 } } });
  assert.equal(windows[0].name, "weekly");
  assert.equal(windows[0].usedPercent, 97);
  assert.equal(windows[0].windowSeconds, 604800);
});

test("parses Codex ChatGPT five-hour and weekly quota windows", () => {
  const windows = parseCodexQuota({ rate_limit: {
    primary_window: { used_percent: 12, limit_window_seconds: 18_000, reset_at: 1787012669 },
    secondary_window: { used_percent: 34, limit_window_seconds: 604_800, reset_at: 1787617469 },
  } });
  assert.deepEqual(windows.map((window) => ({ name: window.name, usedPercent: window.usedPercent, windowSeconds: window.windowSeconds })), [
    { name: "5-hour", usedPercent: 12, windowSeconds: 18_000 },
    { name: "weekly", usedPercent: 34, windowSeconds: 604_800 },
  ]);
});

test("normalizes Codex renewal timestamps and treats missing timezones as UTC", () => {
  for (const [value, expected] of [
    ["2026-08-25T13:45:22Z", "2026-08-25T13:45:22.000Z"],
    ["2026-08-25T13:45:22.867265Z", "2026-08-25T13:45:22.867Z"],
    ["2026-08-25T13:45:22+05:30", "2026-08-25T08:15:22.000Z"],
    ["2026-08-25T23:45:22-07:00", "2026-08-26T06:45:22.000Z"],
    ["2026-08-25T13:45:22", "2026-08-25T13:45:22.000Z"],
    ["2026-08-25T13:45:22.123456", "2026-08-25T13:45:22.123Z"],
    ["2026-08-25T13:45", "2026-08-25T13:45:00.000Z"],
    ["2024-02-29T00:00:00Z", "2024-02-29T00:00:00.000Z"],
    ["2000-02-29T00:00:00Z", "2000-02-29T00:00:00.000Z"],
  ]) assert.equal(parseCodexRenewalDate(value), expected, value);
});

test("omits missing, malformed, date-only, and impossible Codex renewal timestamps", () => {
  for (const value of [undefined, null, 1787664000, false, {}, [], "", "invalid", "1", "2026-08-25",
    "Aug 25, 2026", "2026-08-25 13:45:22", "2026-08-25T13:45:22Z trailing", "2026-08-25T13:45:22Z\n",
    "2026-02-29T00:00:00Z", "1900-02-29T00:00:00Z", "2026-04-31T00:00:00+05:30",
    "2026-00-25T13:45:22Z", "2026-13-25T13:45:22Z", "2026-08-00T13:45:22Z", "2026-08-32T13:45:22Z",
    "2026-08-25T24:00:00Z", "2026-08-25T13:60:00Z", "2026-08-25T13:45:60Z",
    "2026-08-25T13:45:22+24:00", "2026-08-25T13:45:22+05:60", "2026-08-25T13:45:22+0530",
  ]) assert.equal(parseCodexRenewalDate(value), null, JSON.stringify(value));
});

test("parses available Codex rate-limit reset credits", () => {
  const credits = parseCodexResetCredits({ credits: [
    { id: "available", status: "available", title: "Full reset", description: "One reset", expires_at: "2026-09-21T05:34:22.867265Z" },
    { id: "redeemed", status: "redeemed", title: "Full reset", expires_at: null },
  ] });
  assert.deepEqual(credits, [{ id: "available", title: "Full reset", description: "One reset", expiresAt: "2026-09-21T05:34:22.867265Z" }]);
});

test("ignores malformed Codex reset credits payloads", () => {
  assert.deepEqual(parseCodexResetCredits(null), undefined);
  assert.deepEqual(parseCodexResetCredits({}), undefined);
  assert.deepEqual(parseCodexResetCredits({ credits: null }), undefined);
  assert.deepEqual(parseCodexResetCredits({ credits: [] }), []);
  assert.deepEqual(parseCodexResetCredits({ credits: [{ id: "used", status: "redeemed", title: "Full reset" }] }), []);
  // A grant that is there but cannot be read is not reported as none.
  for (const credit of [{ id: 123, status: "available" }, { id: "untitled", status: "available" }, { id: "blank", status: "", title: "Full reset" }, "invalid"]) assert.equal(parseCodexResetCredits({ credits: [credit] }), undefined);
  assert.equal(parseCodexResetCredits({ credits: [{ id: "untitled", status: "available" }, { id: "one", status: "available", title: "Full reset" }] })?.length, 1);
});

test("refreshes Codex credentials after an unauthorized quota response", async (t) => {
  const { home } = await codexHome(t);
  const authPath = join(home, "auth.json");
  await writeFile(authPath, JSON.stringify({ auth_mode: "chatgpt", tokens: {
    access_token: "expired-access",
    refresh_token: "old-refresh",
    id_token: "old-id",
    account_id: "account-id",
  } }));
  process.env.CODEX_AUTH_PATH = authPath;
  const requests: Array<{ url: string; headers: Record<string, string>; body: string }> = [];
  mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    requests.push({ url: String(input), headers, body: typeof init?.body === "string" ? init.body : init?.body instanceof URLSearchParams ? init.body.toString() : "" });
    if (String(input) === "https://chatgpt.com/backend-api/wham/usage" && requests.filter((request) => request.url === String(input)).length === 1) {
      return new Response(null, { status: 401 });
    }
    if (String(input) === "https://auth.openai.com/oauth/token") {
      return new Response(JSON.stringify({ access_token: "fresh-access", refresh_token: "rotated-refresh", id_token: "fresh-id" }), { status: 200 });
    }
    if (String(input) === "https://chatgpt.com/backend-api/wham/usage") {
      return new Response(JSON.stringify({ subscription_active_until: "2026-08-25T13:45:22", rate_limit: { primary_window: { used_percent: 12, limit_window_seconds: 18_000, reset_at: 1787012669 } } }), { status: 200 });
    }
    return new Response(JSON.stringify({ credits: [] }), { status: 200 });
  });
  const result = await fetchCodex();
  assert.equal(result.error, null);
  assert.equal(result.windows[0].usedPercent, 12);
  assert.equal(result.subscriptionActiveUntil, "2026-08-25T13:45:22.000Z");
  assert.equal(requests[0].headers.authorization, "Bearer expired-access");
  assert.equal(requests[1].headers["content-type"], "application/x-www-form-urlencoded");
  assert.match(requests[1].body, /grant_type=refresh_token/);
  assert.match(requests[1].body, /client_id=app_EMoamEEZ73f0CkXaXp7hrann/);
  assert.equal(requests[2].headers.authorization, "Bearer fresh-access");
  assert.equal(requests[2].headers.originator, "codex_cli_rs");
  const savedAuth = JSON.parse(await readFile(authPath, "utf8"));
  assert.equal(savedAuth.tokens.access_token, "fresh-access");
  assert.equal(savedAuth.tokens.refresh_token, "rotated-refresh");
  assert.equal(savedAuth.tokens.id_token, "fresh-id");
});

test("fetchCodex omits unavailable renewal dates without changing quota windows", async (t) => {
  const { home } = await codexHome(t);
  const authPath = join(home, "auth.json");
  await writeFile(authPath, JSON.stringify({ tokens: { access_token: "access", account_id: "account" } }));
  process.env.CODEX_AUTH_PATH = authPath;
  let renewal: unknown;
  const payload = { rate_limit: { primary_window: { used_percent: 12, limit_window_seconds: 18_000, reset_at: 1787012669 } } };
  mock.method(globalThis, "fetch", async (input: string | URL | Request) => new Response(JSON.stringify(
    String(input).endsWith("/usage") ? { ...payload, subscription_active_until: renewal } : { credits: [] },
  )));
  for (renewal of [undefined, null, "invalid", "2026-02-29T00:00:00Z", "2026-08-25"]) {
    const result = await fetchCodex();
    assert.equal(result.error, null);
    assert.equal(result.subscriptionActiveUntil, null);
    assert.deepEqual(result.windows, parseCodexQuota(payload));
  }
});

test("a Codex quota is dated when it is answered, not after its body or the wait for reset grants", async (t) => {
  const { home } = await codexHome(t);
  const authPath = join(home, "auth.json");
  await writeFile(authPath, JSON.stringify({ tokens: { access_token: "access", account_id: "account" } }));
  process.env.CODEX_AUTH_PATH = authPath;
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-31T23:59:59Z") });
  mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
    const body = String(input).endsWith("/usage") ? { rate_limit: { primary_window: { used_percent: 99, limit_window_seconds: 18_000, reset_at: 1787012669 } } } : { credits: [] };
    const response = Response.json(body);
    Object.defineProperty(response, "json", { value: async () => { t.mock.timers.tick(1_000); return body; } });
    return response;
  });
  const result = await fetchCodex();
  assert.equal(result.fetchedAt, "2026-12-31T23:59:59.000Z");
  assert.deepEqual(result.resetCredits, []);
});

test("fetchCodex tells no reset grants from a failed grants request", async (t) => {
  const { home } = await codexHome(t);
  const authPath = join(home, "auth.json");
  await writeFile(authPath, JSON.stringify({ tokens: { access_token: "access", account_id: "account" } }));
  process.env.CODEX_AUTH_PATH = authPath;
  let status = 200;
  mock.method(globalThis, "fetch", async (input: string | URL | Request) => String(input).endsWith("/usage")
    ? Response.json({ rate_limit: { primary_window: { used_percent: 12, limit_window_seconds: 18_000, reset_at: 1787012669 } } })
    : Response.json({ credits: [] }, { status }));
  assert.deepEqual((await fetchCodex()).resetCredits, []);
  status = 500;
  const failed = await fetchCodex();
  assert.equal(failed.status, "ok");
  assert.equal(failed.resetCredits, undefined);
});

/** A home directory for Codex logins, with the process environment pointing at it until the test ends. */
async function codexHome(t: TestContext, env: Record<string, string> = {}) {
  const home = await mkdtemp(join(tmpdir(), "quota-dashboard-codex-accounts-"));
  const original = { ...process.env };
  for (const name of Object.keys(process.env)) if (/^(CODEX_|OPENCODE_|XDG_DATA_HOME$)/.test(name)) delete process.env[name];
  Object.assign(process.env, { HOME: home }, env);
  t.after(async () => {
    mock.restoreAll();
    for (const name of Object.keys(process.env)) if (!(name in original)) delete process.env[name];
    Object.assign(process.env, original);
    await rm(home, { recursive: true, force: true });
  });
  const login = async (directory: string, name: string) => {
    await mkdir(join(home, directory), { recursive: true });
    await writeFile(join(home, directory, "auth.json"), JSON.stringify({ tokens: { access_token: `${name}-access`, refresh_token: `${name}-refresh`, account_id: name } }));
  };
  const saved = async (directory: string) => JSON.parse(await readFile(join(home, directory, "auth.json"), "utf8")).tokens;
  return { home, login, saved };
}

const codexUsage = (usedPercent: number, plan = "plus") => Response.json({ plan_type: plan,
  rate_limit: { primary_window: { used_percent: usedPercent, limit_window_seconds: 18_000, reset_at: 1787012669 } } });
const bearer = (init?: RequestInit) => new Headers(init?.headers).get("authorization");

test("Codex accounts are the default login and the numbered ones, in number order", async (t) => {
  const { home, login } = await codexHome(t);
  await login(".codex", "main");
  assert.deepEqual(await resolveCodexAccounts({}, home), [{ id: "default", label: "Default", path: join(home, ".codex/auth.json"), error: null, apiSpend: null }]);
  const accounts = await resolveCodexAccounts({
    CODEX_ACCOUNT_10_AUTH_PATH: "/ten/auth.json", CODEX_ACCOUNT_2_LABEL: " Work\n", CODEX_ACCOUNT_2_AUTH_PATH: "~/.codex-work/auth.json",
    CODEX_ACCOUNT_3_LABEL: "No path", CODEX_ACCOUNT_X_AUTH_PATH: "/ignored",
  }, home);
  assert.deepEqual(accounts.map(({ id, label, path, error }) => [id, label, path, error]), [
    ["default", "Default", join(home, ".codex/auth.json"), null],
    ["account-2", "Work", join(home, ".codex-work/auth.json"), null],
    ["account-3", "No path", "", "CODEX_ACCOUNT_3_AUTH_PATH is missing or empty"],
    ["account-10", "Account 10", "/ten/auth.json", null],
  ]);
});

test("a numbered entry for the default Codex login names it, and any other repeated file is an error", async (t) => {
  const { home, login } = await codexHome(t);
  await login(".codex", "main");
  await login(".codex-work", "work");
  await symlink(join(home, ".codex-work"), join(home, "linked"));
  await link(join(home, ".codex-work/auth.json"), join(home, "hard-link.json"));
  const accounts = await resolveCodexAccounts({
    CODEX_ACCOUNT_1_LABEL: "Personal", CODEX_ACCOUNT_1_AUTH_PATH: "~/.codex/auth.json",
    CODEX_ACCOUNT_2_LABEL: "Work", CODEX_ACCOUNT_2_AUTH_PATH: "~/.codex-work/auth.json",
    CODEX_ACCOUNT_3_LABEL: "Linked", CODEX_ACCOUNT_3_AUTH_PATH: "~/linked/auth.json",
    CODEX_ACCOUNT_4_LABEL: "Again", CODEX_ACCOUNT_4_AUTH_PATH: "~/.codex/auth.json",
    CODEX_ACCOUNT_5_LABEL: "Hard", CODEX_ACCOUNT_5_AUTH_PATH: "~/hard-link.json",
  }, home);
  assert.deepEqual(accounts.map(({ id, label }) => [id, label]), [["default", "Personal"], ["account-2", "Work"], ["account-3", "Linked"], ["account-4", "Again"], ["account-5", "Hard"]]);
  assert.equal(accounts[1].error, null);
  assert.match(accounts[2].error!, /same login file as CODEX_ACCOUNT_2_AUTH_PATH/);
  assert.match(accounts[3].error!, /same login file as the default Codex login/);
  assert.match(accounts[4].error!, /same login file as CODEX_ACCOUNT_2_AUTH_PATH/);
});

test("a Codex login path is opened as written, so a symlink before .. leads where the system takes it", async (t) => {
  const { home, login } = await codexHome(t);
  await login("real/nested", "nested");
  await login("real", "target");
  await login(".", "folded");
  await symlink(join(home, "real/nested"), join(home, "link"));
  process.env.CODEX_AUTH_PATH = `${home}/link/../auth.json`;
  const names: Array<string | null> = [];
  mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    names.push(bearer(init));
    return String(input).endsWith("/usage") ? codexUsage(12) : Response.json({ credits: [] });
  });
  assert.equal((await fetchCodex()).status, "ok");
  assert.deepEqual([...new Set(names)], ["Bearer target-access"]);
});

test("a Codex account keeps the login file that was checked for repeats, even if its link moves afterwards", async (t) => {
  const { home, login } = await codexHome(t);
  await login(".codex", "main");
  await login(".codex-work", "work");
  await symlink(join(home, ".codex-work/auth.json"), join(home, "current.json"));
  const accounts = await resolveCodexAccounts({ CODEX_ACCOUNT_1_AUTH_PATH: "~/current.json" }, home);
  assert.deepEqual(accounts.map(({ path, error }) => [path, error]), [[join(home, ".codex/auth.json"), null], [join(home, ".codex-work/auth.json"), null]]);
});

test("a renewed Codex login is saved to the file it was read from, even if its link moves meanwhile", async (t) => {
  const { home, login, saved } = await codexHome(t, { CODEX_ACCOUNT_1_AUTH_PATH: "~/current.json" });
  await login(".codex", "main");
  await login(".codex-work", "work");
  await symlink(join(home, ".codex-work/auth.json"), join(home, "current.json"));
  mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    if (String(input) === "https://auth.openai.com/oauth/token") {
      await rm(join(home, "current.json"));
      await symlink(join(home, ".codex/auth.json"), join(home, "current.json"));
      return Response.json({ access_token: "work-fresh", refresh_token: "work-rotated" });
    }
    if (bearer(init) === "Bearer work-access") return new Response(null, { status: 401 });
    return String(input).endsWith("/usage") ? codexUsage(12) : Response.json({ credits: [] });
  });
  assert.equal((await fetchCodex()).status, "ok");
  assert.equal((await saved(".codex")).access_token, "main-access");
  assert.deepEqual(await saved(".codex-work"), { access_token: "work-fresh", refresh_token: "work-rotated", account_id: "work" });
});

test("a Codex login file replaced by a link to another account during its renewal does not use that account's login", async (t) => {
  const { home, login, saved } = await codexHome(t, { CODEX_ACCOUNT_1_AUTH_PATH: "~/.codex-work/auth.json" });
  await login(".codex", "main");
  await login(".codex-work", "work");
  const used: string[] = [];
  mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    if (String(input) === "https://auth.openai.com/oauth/token") {
      used.push((init?.body as URLSearchParams).get("refresh_token")!);
      await rm(join(home, ".codex-work/auth.json"));
      await symlink(join(home, ".codex/auth.json"), join(home, ".codex-work/auth.json"));
      return Response.json({ access_token: "work-fresh", refresh_token: "work-rotated" });
    }
    if (String(input).endsWith("/usage")) used.push(bearer(init)!);
    if (bearer(init) === "Bearer work-access") return new Response(null, { status: 401 });
    return String(input).endsWith("/usage") ? codexUsage(12) : Response.json({ credits: [] });
  });
  const { codexAccounts } = await fetchCodex();
  assert.deepEqual(used.sort(), ["Bearer main-access", "Bearer work-access", "work-refresh"]);
  assert.equal(codexAccounts![0].windows[0].usedPercent, 12);
  assert.match(codexAccounts![1].error!, /changed while it was read/);
  assert.equal((await saved(".codex")).refresh_token, "main-refresh");
});

test("a Codex refresh token is never sent twice, whether two reads overlap or one falls behind", async (t) => {
  const { login, saved } = await codexHome(t);
  let renewals = 0;
  let usageReads = 0;
  let releaseRenewal = () => {};
  let releaseUsage = () => {};
  let renewal = Promise.resolve();
  let secondUsage = Promise.resolve();
  mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    if (String(input) === "https://auth.openai.com/oauth/token") {
      renewals++;
      await renewal;
      return Response.json({ access_token: "fresh", refresh_token: "rotated" });
    }
    if (bearer(init) === "Bearer main-access") {
      if (++usageReads === 2) await secondUsage;
      return new Response(null, { status: 401 });
    }
    return String(input).endsWith("/usage") ? codexUsage(12) : Response.json({ credits: [] });
  });
  // The second read finds the first one's renewal still running.
  await login(".codex", "main");
  renewal = new Promise((resolve) => { releaseRenewal = resolve; });
  const reads = [fetchCodex(), fetchCodex()];
  const busy = await Promise.race(reads);
  releaseRenewal();
  assert.match(busy.error!, /already being renewed/);
  assert.deepEqual((await Promise.all(reads)).map((entry) => entry.status).sort(), ["error", "ok"]);
  assert.equal(renewals, 1);
  // The second read has the old login, but gets to renewing it only after the first one saved the new login.
  await login(".codex", "main");
  renewals = usageReads = 0;
  secondUsage = new Promise((resolve) => { releaseUsage = resolve; });
  const late = [fetchCodex(), fetchCodex()];
  assert.equal((await Promise.race(late)).status, "ok");
  releaseUsage();
  assert.ok((await Promise.all(late)).some((entry) => /changed while it was read/.test(entry.error ?? "")));
  assert.equal(renewals, 1);
  assert.equal((await saved(".codex")).refresh_token, "rotated");
});

test("the default Codex account keeps its place without a login, so its fields never become another account's", async (t) => {
  const { login } = await codexHome(t, { CODEX_ACCOUNT_1_AUTH_PATH: "~/.codex-work/auth.json" });
  await login(".codex-work", "work");
  mock.method(globalThis, "fetch", async (input: string | URL | Request) => String(input).endsWith("/usage") ? codexUsage(84) : Response.json({ credits: [] }));
  const result = await fetchCodex();
  assert.deepEqual([result.configured, result.status, result.windows.length], [true, "partial", 0]);
  assert.deepEqual(result.codexAccounts?.map(({ id, configured, status }) => [id, configured, status]), [["default", false, "error"], ["account-1", true, "ok"]]);
});

test("a Codex login that cannot be saved after renewal says so without its path or token", { skip: process.getuid?.() === 0 && "root can write a read-only file" }, async (t) => {
  const { home, login } = await codexHome(t, { CODEX_ACCOUNT_1_AUTH_PATH: "~/.codex-work/auth.json" });
  for (const [directory, name] of [[".codex", "main"], [".codex-work", "work"]]) {
    await login(directory, name);
    await chmod(join(home, directory, "auth.json"), 0o400);
  }
  mock.method(globalThis, "fetch", async (input: string | URL | Request) =>
    String(input) === "https://auth.openai.com/oauth/token" ? Response.json({ access_token: "SECRET" }) : new Response(null, { status: 401 }));
  const result = await fetchCodex();
  for (const entry of result.codexAccounts!) assert.match(entry.error!, /could not be saved/);
  assert.equal(JSON.stringify(result).includes(home), false);
  assert.doesNotMatch(JSON.stringify(result), /SECRET/);
});

test("an unexpected Codex error is replaced by a general one, since it can quote the token", async (t) => {
  const { login } = await codexHome(t);
  await login(".codex", "SECRET\nTOKEN");
  mock.method(globalThis, "fetch", async (_input: string | URL | Request, init?: RequestInit) => { new Headers(init?.headers); return new Response(null, { status: 500 }); });
  const result = await fetchCodex();
  assert.equal(result.error, "Codex quota request failed");
  assert.doesNotMatch(JSON.stringify(result), /SECRET|TOKEN/);
});

test("a sign-in, renewal or logout during a Codex renewal is kept, and the next read uses it", async (t) => {
  const { home, login, saved } = await codexHome(t);
  const file = join(home, ".codex/auth.json");
  const save = (accessToken: string, refreshToken: string) =>
    writeFile(file, JSON.stringify({ tokens: { access_token: accessToken, refresh_token: refreshToken, account_id: "old" } }));
  let meanwhile = async () => {};
  let renewal = () => Response.json({});
  mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    if (String(input) === "https://auth.openai.com/oauth/token") {
      await meanwhile();
      return renewal();
    }
    if (bearer(init) === "Bearer old-access") return new Response(null, { status: 401 });
    return String(input).endsWith("/usage") ? codexUsage(bearer(init) === "Bearer new-access" ? 12 : 84) : Response.json({ credits: [] });
  });
  const rotated = () => Response.json({ access_token: "old-fresh", refresh_token: "old-rotated" });
  const kept = () => Response.json({ access_token: "old-fresh" });
  const same = () => Response.json({ access_token: "old-fresh", refresh_token: "old-refresh" });
  const refused = () => new Response(null, { status: 401 });
  // A new sign-in, then a renewal by Codex that kept the refresh token.
  for (const [refreshToken, renewals] of [["new-refresh", [rotated, kept, refused]], ["old-refresh", [kept, same, refused]]] as const) {
    for (renewal of renewals) {
      await login(".codex", "old");
      meanwhile = () => save("new-access", refreshToken);
      const changed = await fetchCodex();
      assert.match(changed.error!, /changed while it was read/);
      assert.deepEqual(changed.windows, []);
      assert.deepEqual(await saved(".codex"), { access_token: "new-access", refresh_token: refreshToken, account_id: "old" });
      assert.equal((await fetchCodex()).windows[0].usedPercent, 12);
    }
  }
  // This renewal replaced the refresh token that is still in the file, so it has to be saved.
  await login(".codex", "old");
  renewal = rotated;
  meanwhile = () => save("new-access", "old-refresh");
  assert.equal((await fetchCodex()).windows[0].usedPercent, 84);
  assert.deepEqual(await saved(".codex"), { access_token: "old-fresh", refresh_token: "old-rotated", account_id: "old" });
  await login(".codex", "old");
  meanwhile = () => rm(file);
  assert.match((await fetchCodex()).error!, /changed while it was read/);
  await assert.rejects(readFile(file), { code: "ENOENT" });
  assert.equal((await fetchCodex()).configured, false);
  // With no newer login in the file, a refusal is reported.
  await login(".codex", "old");
  meanwhile = async () => {};
  renewal = refused;
  assert.match((await fetchCodex()).error!, /run codex login again/);
});

test("Codex is configured when any account has a login", async (t) => {
  const { login } = await codexHome(t, { CODEX_ACCOUNT_1_AUTH_PATH: "~/.codex-work/auth.json" });
  assert.equal(await isProviderConfigured("codex"), false);
  await login(".codex-work", "work");
  assert.equal(await isProviderConfigured("codex"), true);
});

test("one Codex account keeps the single-account result", async (t) => {
  const { login } = await codexHome(t);
  await login(".codex", "main");
  mock.method(globalThis, "fetch", async (input: string | URL | Request) => String(input).endsWith("/usage") ? codexUsage(12) : Response.json({ credits: [] }));
  const result = await fetchCodex();
  assert.equal(result.status, "ok");
  assert.equal("codexAccounts" in result, false);
});

test("several Codex accounts are fetched with their own logins and renewed into their own files", async (t) => {
  const { login, saved } = await codexHome(t, { CODEX_ACCOUNT_1_LABEL: "Work", CODEX_ACCOUNT_1_AUTH_PATH: "~/.codex-work/auth.json" });
  await login(".codex", "main");
  await login(".codex-work", "work");
  mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    if (String(input) === "https://auth.openai.com/oauth/token") {
      const name = (init!.body as URLSearchParams).get("refresh_token")!.replace("-refresh", "");
      return Response.json({ access_token: `${name}-fresh`, refresh_token: `${name}-rotated` });
    }
    const [, name, state] = /^Bearer (\w+)-(\w+)$/.exec(bearer(init)!)!;
    assert.equal(new Headers(init?.headers).get("chatgpt-account-id"), name);
    if (state !== "fresh") return new Response(null, { status: 401 });
    if (String(input).endsWith("/usage")) return name === "main" ? codexUsage(12) : codexUsage(80, "pro");
    return Response.json({ credits: [{ id: name, title: `${name} reset`, status: "available" }] });
  });
  const result = await fetchCodex();
  assert.equal(result.status, "ok");
  assert.equal(result.error, null);
  assert.equal(result.windows[0].usedPercent, 12);
  assert.deepEqual(result.codexAccounts?.map((entry) => [entry.id, entry.label, entry.windows[0].usedPercent, entry.planType, entry.resetCredits?.[0].title]),
    [["default", "Default", 12, "plus", "main reset"], ["account-1", "Work", 80, "pro", "work reset"]]);
  for (const [directory, name] of [[".codex", "main"], [".codex-work", "work"]]) {
    assert.deepEqual(await saved(directory), { access_token: `${name}-fresh`, refresh_token: `${name}-rotated`, account_id: name });
  }
  assert.doesNotMatch(JSON.stringify(result), /-fresh|-rotated|auth\.json/);
});

// Node.js releases before 22.13 cannot load node:sqlite, so tests that need a database are skipped there.
const sqlite = await import("node:sqlite").catch(() => null);
const needsSqlite = { skip: sqlite ? false : "requires node:sqlite" };

/** Two or three signed-in Codex accounts, and a writer for the OpenAI logins in OpenCode's database, newest last. */
async function openCodeHome(t: TestContext, env: Record<string, string> = {}) {
  const { home, login } = await codexHome(t, { CODEX_ACCOUNT_1_LABEL: "Work", CODEX_ACCOUNT_1_AUTH_PATH: "~/.codex-work/auth.json", ...env });
  await login(".codex", "main");
  await login(".codex-work", "work");
  const directory = join(home, ".local", "share", "opencode");
  await mkdir(directory, { recursive: true });
  const databasePath = join(directory, "opencode.db");
  const writeLogins = (logins: Array<{ account?: string; active?: number; type?: string }>, migration = "20260805200742_import_legacy_credentials") => {
    const database = new sqlite!.DatabaseSync(databasePath);
    database.exec(`DROP TABLE IF EXISTS migration; DROP TABLE IF EXISTS credential;
      CREATE TABLE migration (id TEXT PRIMARY KEY);
      CREATE TABLE credential (id text PRIMARY KEY, integration_id text, value text, active integer, time_created integer);`);
    database.prepare("INSERT INTO migration VALUES (?)").run(migration);
    logins.forEach(({ account, active, type = "oauth" }, index) => database.prepare("INSERT INTO credential VALUES (?, 'openai', ?, ?, ?)")
      .run(`cred_${index}`, JSON.stringify({ type, access: "opencode-access", refresh: "opencode-refresh", metadata: { accountID: account, email: "person@example.com" } }), active ?? null, index));
    database.close();
  };
  const tokens: Array<string | null> = [];
  mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    tokens.push(bearer(init));
    return String(input).endsWith("/usage") ? codexUsage(12) : Response.json({ credits: [] });
  });
  /** The IDs of the marked rows, and whether the result says OpenCode's account is not listed. */
  const read = async () => {
    const result = await fetchCodex();
    assert.deepEqual([result.status, result.error], ["ok", null]);
    assert.doesNotMatch(JSON.stringify(result), /"(main|work|other)"|opencode-|person@/);
    assert.ok(tokens.every((token) => !token?.includes("opencode")));
    return [result.codexAccounts?.filter((entry) => entry.inUseByOpenCode).map((entry) => entry.id), result.openCodeAccountUnlisted ?? false];
  };
  return { home, login, databasePath, writeLogins, read };
}

test("the Codex account OpenCode uses is marked, and follows a switch at the next read", needsSqlite, async (t) => {
  const { databasePath, writeLogins, read } = await openCodeHome(t);
  writeLogins([{ account: "work", active: 1 }, { account: "main", active: 0 }]);
  const before = await readFile(databasePath);
  assert.deepEqual(await read(), [["account-1"], false]);
  assert.deepEqual(await readFile(databasePath), before);
  writeLogins([{ account: "work", active: 0 }, { account: "main", active: 1 }]);
  assert.deepEqual(await read(), [["default"], false]);
  // OpenCode uses the newest login when none is marked active.
  writeLogins([{ account: "main" }, { account: "work" }]);
  assert.deepEqual(await read(), [["account-1"], false]);
});

test("an OpenCode account that no Codex row has is reported, unless a row's own account is unknown", needsSqlite, async (t) => {
  const { home, writeLogins, read } = await openCodeHome(t);
  writeLogins([{ account: "other", active: 1 }]);
  assert.deepEqual(await read(), [[], true]);
  // The signed-out row could be the account OpenCode uses.
  await rm(join(home, ".codex-work", "auth.json"));
  const result = await fetchCodex();
  assert.equal("openCodeAccountUnlisted" in result, false);
});

test("a switch that is only in the database's write-ahead log is read, and the database file is left unchanged", needsSqlite, async (t) => {
  const { databasePath, writeLogins, read } = await openCodeHome(t);
  writeLogins([{ account: "main", active: 1 }, { account: "work", active: 0 }]);
  const openCode = new sqlite!.DatabaseSync(databasePath);
  t.after(() => openCode.close());
  openCode.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; UPDATE credential SET active = 1 - active");
  const before = await readFile(databasePath);
  assert.deepEqual(await read(), [["account-1"], false]);
  assert.deepEqual(await readFile(databasePath), before);
});

test("the mark belongs to the account whose quota was read, even if the login file changes meanwhile", needsSqlite, async (t) => {
  const { login, writeLogins } = await openCodeHome(t);
  writeLogins([{ account: "other", active: 1 }]);
  mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    if (bearer(init) === "Bearer work-access") await login(".codex-work", "other");
    return String(input).endsWith("/usage") ? codexUsage(12) : Response.json({ credits: [] });
  });
  const { codexAccounts } = await fetchCodex();
  assert.equal(codexAccounts!.some((entry) => entry.inUseByOpenCode), false);
  assert.equal((await fetchCodex()).codexAccounts![1].inUseByOpenCode, true);
});

test("no Codex row is marked when several have OpenCode's account ID", needsSqlite, async (t) => {
  const { login, writeLogins, read } = await openCodeHome(t, { CODEX_ACCOUNT_2_AUTH_PATH: "~/.codex-team/auth.json" });
  await login(".codex-team", "work");
  writeLogins([{ account: "work", active: 1 }]);
  assert.deepEqual(await read(), [[], false]);
  writeLogins([{ account: "main", active: 1 }]);
  assert.deepEqual(await read(), [["default"], false]);
});

test("a missing, unreadable, changed or unused OpenCode database leaves the Codex rows as they are", needsSqlite, async (t) => {
  const { databasePath, writeLogins, read } = await openCodeHome(t);
  const none = [[], false];
  assert.deepEqual(await read(), none);
  await writeFile(databasePath, "not a database, but long enough to be read as one".repeat(100));
  assert.deepEqual(await read(), none);
  await rm(databasePath);
  writeLogins([{ account: "work", active: 1 }], "another_migration");
  assert.deepEqual(await read(), none);
  writeLogins([{ account: "work", active: 1, type: "key" }]);
  assert.deepEqual(await read(), none);
  // OpenCode's "Sign in with ChatGPT" saves no account ID.
  writeLogins([{ account: "work", active: 0 }, { active: 1 }]);
  assert.deepEqual(await read(), none);
  writeLogins([]);
  assert.deepEqual(await read(), none);
  writeLogins([{ account: "work", active: 1 }]);
  const database = new sqlite!.DatabaseSync(databasePath);
  database.exec("ALTER TABLE credential RENAME COLUMN active TO selected");
  database.close();
  assert.deepEqual(await read(), none);
});

test("one Codex account is not compared with OpenCode's", needsSqlite, async (t) => {
  const { writeLogins } = await openCodeHome(t);
  delete process.env.CODEX_ACCOUNT_1_LABEL;
  delete process.env.CODEX_ACCOUNT_1_AUTH_PATH;
  writeLogins([{ account: "other", active: 1 }]);
  const result = await fetchCodex();
  assert.equal("codexAccounts" in result || "openCodeAccountUnlisted" in result, false);
});

test("a failing Codex account does not hide the others or lend it their measurements", async (t) => {
  const { login } = await codexHome(t, { CODEX_ACCOUNT_1_LABEL: "Work", CODEX_ACCOUNT_1_AUTH_PATH: "~/.codex-work/auth.json" });
  await login(".codex", "main");
  await login(".codex-work", "work");
  let failing = ["work"];
  mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) =>
    failing.some((name) => bearer(init)!.includes(name)) ? new Response(null, { status: 503 })
      : String(input).endsWith("/usage") ? codexUsage(12) : Response.json({ credits: [] }));
  const second = await fetchCodex();
  assert.deepEqual([second.status, second.error, second.windows.length], ["partial", "One or more Codex accounts need attention", 1]);
  assert.deepEqual(second.codexAccounts?.map((entry) => [entry.status, entry.error]), [["ok", null], ["error", "Codex quota returned HTTP 503"]]);
  failing = ["main"];
  const first = await fetchCodex();
  assert.deepEqual([first.status, first.error, first.windows.length], ["partial", "Codex quota returned HTTP 503", 0]);
  assert.equal(first.codexAccounts?.[1].windows[0].usedPercent, 12);
  failing = ["main", "work"];
  assert.equal((await fetchCodex()).status, "error");
});

const ollamaBalance = {
  included: { balance_usd: 2.06662, allowance_usd: 2.5, period: { from: "2026-09-19T00:50:25.281112Z", until: "2026-10-19T00:50:25.281112Z" } },
  purchased: { balance_usd: 0 },
};

test("calculates Ollama monthly quota from included credit balance", () => {
  const [window] = parseOllamaBalance(ollamaBalance);
  assert.equal(window.name, "monthly");
  assert.equal(window.usedPercent, 17.34);
  assert.ok(Math.abs(window.usedValue! - 0.43338) < 1e-10);
  assert.equal(window.limitValue, 2.5);
  assert.equal(window.valueLabel, "$2.07 remaining · $0.43 used");
  assert.equal(window.windowStart, "2026-09-19T00:50:25.281Z");
  assert.equal(window.resetAt, "2026-10-19T00:50:25.281Z");
  assert.equal(window.windowSeconds, 30 * 86400);
});

test("keeps purchased credits separate from monthly quota", () => {
  const windows = parseOllamaBalance({ ...ollamaBalance, purchased: { balance_usd: 25 } });
  assert.equal(windows[0].usedPercent, 17.34);
  assert.equal(windows.length, 1);
  assert.deepEqual(parseOllamaCreditBalance({ ...ollamaBalance, purchased: { balance_usd: 25 } }), { includedUsd: 2.06662, purchasedUsd: 25 });
  assert.deepEqual(parseOllamaCreditBalance(ollamaBalance), { includedUsd: 2.06662, purchasedUsd: 0 });
  assert.deepEqual(parseOllamaCreditBalance({ included: ollamaBalance.included }), { includedUsd: 2.06662, purchasedUsd: null });
  assert.equal(parseOllamaCreditBalance({}), undefined);
});

test("handles empty and exhausted Ollama allowances without dividing by zero", () => {
  for (const [balance, allowance, expected] of [[0, 0, null], [0, 2.5, 100], [2.5, 2.5, 0], [-1, 2.5, 100], [3, 2.5, 0]] as const) {
    const [window] = parseOllamaBalance({ included: { balance_usd: balance, allowance_usd: allowance } });
    assert.equal(window.usedPercent, expected);
  }
});

test("does not infer Ollama reset dates for malformed billing periods", () => {
  for (const period of [{}, { from: "invalid", until: "2026-10-19" }, { from: "2026-10-19", until: "2026-09-19" }]) {
    const [window] = parseOllamaBalance({ included: { ...ollamaBalance.included, period } });
    assert.equal(window.usedPercent, 17.34);
    assert.equal(window.resetAt, null);
    assert.equal(window.windowSeconds, null);
  }
});

test("rejects malformed balances and old Ollama usage responses", () => {
  for (const payload of [null, {}, { included: {} }, { included: { balance_usd: null, allowance_usd: 2.5 } },
    { included: { balance_usd: false, allowance_usd: 2.5 } }, { included: { balance_usd: 1, allowance_usd: -1 } },
    { limits: { monthly: { usage: 0.5 } } }, { totals: { usage_usd: 0.1841 } }]) {
    assert.deepEqual(parseOllamaBalance(payload), []);
  }
});

test("fetches only Ollama balance and never falls back to usage", async () => {
  const originalKey = process.env.OLLAMA_API_KEY;
  process.env.OLLAMA_API_KEY = "test-key";
  const urls: string[] = [];
  let status = 200;
  mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    urls.push(String(input));
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer test-key");
    return new Response(JSON.stringify(ollamaBalance), { status });
  });
  try {
    const fetched = await fetchOllama();
    assert.equal(fetched.windows[0].usedPercent, 17.34);
    assert.deepEqual(fetched.creditBalance, { includedUsd: 2.06662, purchasedUsd: 0 });
    status = 503;
    const failed = await fetchOllama();
    assert.equal(failed.status, "error");
    assert.equal(failed.error, "Ollama returned HTTP 503");
    assert.deepEqual(urls, ["https://ollama.com/api/balance", "https://ollama.com/api/balance"]);
  } finally {
    mock.restoreAll();
    if (originalKey === undefined) delete process.env.OLLAMA_API_KEY;
    else process.env.OLLAMA_API_KEY = originalKey;
  }
});

test("API spend shows only on the Codex account with an admin key, and neither reading fails the other", async (t) => {
  const { login } = await codexHome(t, { CODEX_ACCOUNT_1_AUTH_PATH: "~/.codex-work/auth.json", CODEX_ACCOUNT_1_API_ADMIN_KEY: "sk-admin-SECRET", CODEX_ACCOUNT_1_API_MONTHLY_BUDGET_USD: "20" });
  await login(".codex", "main");
  await login(".codex-work", "work");
  let costs = 200;
  let quota = 200;
  mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes("/organization/costs")) return Response.json({ data: [], has_more: false }, { status: costs });
    return url.endsWith("/usage") ? quota === 200 ? codexUsage(12) : new Response(null, { status: quota }) : Response.json({ credits: [] });
  });
  const result = await fetchCodex();
  assert.deepEqual(result.codexAccounts!.map(({ apiSpend }) => apiSpend && [apiSpend.budgetUsd, apiSpend.monthUsd]), [undefined, [20, 0]]);
  assert.equal(result.apiSpend, undefined);
  assert.doesNotMatch(JSON.stringify(result), /SECRET/);
  costs = 500;
  const costsDown = await fetchCodex();
  assert.deepEqual([costsDown.status, costsDown.codexAccounts![1].error, costsDown.codexAccounts![1].apiSpend!.error], ["ok", null, "OpenAI costs returned HTTP 500"]);
  costs = 200;
  quota = 503;
  assert.equal((await fetchCodex()).codexAccounts![1].apiSpend!.monthUsd, 0);
});

test("a numbered entry that names the default Codex login can hold its API spend settings", async (t) => {
  const { home, login } = await codexHome(t);
  await login(".codex", "main");
  const env = { CODEX_API_ADMIN_KEY: "shared", CODEX_ACCOUNT_1_LABEL: "Me", CODEX_ACCOUNT_1_AUTH_PATH: "~/.codex/auth.json" };
  const resolve = async (extra: Record<string, string>) => (await resolveCodexAccounts({ ...env, ...extra }, home)).map(({ label, apiSpend }) => [label, apiSpend?.adminKey, apiSpend?.budgetUsd]);
  assert.deepEqual(await resolve({}), [["Me", "shared", 50]]);
  assert.deepEqual(await resolve({ CODEX_ACCOUNT_1_API_ADMIN_KEY: "own", CODEX_ACCOUNT_1_API_MONTHLY_BUDGET_USD: "80" }), [["Me", "own", 80]]);
  // Without a key of its own, its budget still applies to the shared key.
  assert.deepEqual(await resolve({ CODEX_ACCOUNT_1_API_MONTHLY_BUDGET_USD: "80" }), [["Me", "shared", 80]]);
  assert.deepEqual(await resolve({ CODEX_ACCOUNT_1_API_MONTHLY_BUDGET_USD: "oops" }), [["Me", "shared", null]]);
  // A budget with no login or admin key of its own does not list an account.
  assert.deepEqual(await resolve({ CODEX_ACCOUNT_7_API_MONTHLY_BUDGET_USD: "80" }), [["Me", "shared", 50]]);
});
