import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock } from "node:test";

import {
  fetchOpenCodeGo,
  isOpenCodeGoConfigured,
  parseOpenCodeGoConsoleStatus,
  parseOpenCodeGoUsage,
  resolveOpenCodeGoCredentials,
} from "./opencode-go.js";

test("parses OpenCode Console Go status meters", () => {
  const windows = parseOpenCodeGoConsoleStatus({
    product: "go",
    access: {
      meters: {
        fiveHour: { usedMicroCents: 25_000_000, limitMicroCents: 100_000_000, resetsAt: "2026-12-21T05:00:00Z" },
        week: { usedMicroCents: 1, limitMicroCents: 3, resetsAt: "2026-12-27T00:00:00Z" },
        month: { usedMicroCents: 120, limitMicroCents: 100, resetsAt: 1798761600 },
      },
    },
  });
  assert.deepEqual(
    windows.map((window) => ({
      name: window.name,
      usedPercent: window.usedPercent,
      resetAt: window.resetAt,
      windowSeconds: window.windowSeconds,
    })),
    [
      { name: "5h", usedPercent: 25, resetAt: "2026-12-21T05:00:00.000Z", windowSeconds: 18_000 },
      { name: "weekly", usedPercent: 33.33, resetAt: "2026-12-27T00:00:00.000Z", windowSeconds: 604_800 },
      { name: "monthly", usedPercent: 100, resetAt: "2027-01-01T00:00:00.000Z", windowSeconds: 2_592_000 },
    ],
  );
});

test("ignores malformed OpenCode Console Go meters", () => {
  assert.deepEqual(parseOpenCodeGoConsoleStatus(null), []);
  assert.deepEqual(parseOpenCodeGoConsoleStatus({ access: { meters: { fiveHour: { usedMicroCents: 10, limitMicroCents: 0, resetsAt: "2026-12-21T05:00:00Z" } } } }), []);
  assert.deepEqual(parseOpenCodeGoConsoleStatus({ access: { meters: { fiveHour: { usedMicroCents: -1, limitMicroCents: 100, resetsAt: "2026-12-21T05:00:00Z" } } } }), []);
  assert.deepEqual(parseOpenCodeGoConsoleStatus({ access: { meters: { fiveHour: { usedMicroCents: 10, limitMicroCents: 100, resetsAt: "invalid" } } } }), []);
});

test("parses OpenCode Go usage API windows", () => {
  const windows = parseOpenCodeGoUsage({
    usage: {
      rolling: { percent: 42, resetsAt: "2026-12-21T05:00:00Z" },
      weekly: { percent: 18, resetsAt: "2026-12-27T00:00:00Z" },
      monthly: { percent: 9, resetsAt: "2027-01-01T00:00:00Z" },
    },
  });
  assert.deepEqual(
    windows.map((window) => ({
      name: window.name,
      usedPercent: window.usedPercent,
      resetAt: window.resetAt,
      windowSeconds: window.windowSeconds,
    })),
    [
      { name: "5h", usedPercent: 42, resetAt: "2026-12-21T05:00:00.000Z", windowSeconds: 18_000 },
      { name: "weekly", usedPercent: 18, resetAt: "2026-12-27T00:00:00.000Z", windowSeconds: 604_800 },
      { name: "monthly", usedPercent: 9, resetAt: "2027-01-01T00:00:00.000Z", windowSeconds: 2_592_000 },
    ],
  );
  assert.deepEqual(parseOpenCodeGoUsage({ usage: { rolling: { percent: "unknown", resetsAt: "2026-12-21T05:00:00Z" } } }), []);
});

test("resolves OpenCode Go credentials from auth.json and env override", async () => {
  const directory = await mkdtemp(join(tmpdir(), "quota-dashboard-opencode-go-"));
  const authPath = join(directory, "auth.json");
  try {
    assert.equal(await isOpenCodeGoConfigured({ OPENCODE_AUTH_PATH: authPath }), false);

    await writeFile(authPath, JSON.stringify({
      opencode: { type: "oauth", access: "oauth-token", server: "https://opencode.ai/console", orgID: "org_01ABC", expires: Date.now() + 60_000 },
      "opencode-go": { type: "api", key: "oc_sk_go" },
    }));
    const resolved = await resolveOpenCodeGoCredentials({ OPENCODE_AUTH_PATH: authPath });
    assert.equal(resolved.consoleOAuth?.access, "oauth-token");
    assert.equal(resolved.consoleOAuth?.orgID, "org_01ABC");
    assert.equal(resolved.goApiKey?.key, "oc_sk_go");
    assert.equal(await isOpenCodeGoConfigured({ OPENCODE_AUTH_PATH: authPath }), true);

    const envResolved = await resolveOpenCodeGoCredentials({ OPENCODE_AUTH_PATH: join(directory, "missing.json"), OPENCODE_GO_API_KEY: "oc_sk_env" });
    assert.equal(envResolved.envApiKey?.key, "oc_sk_env");
    assert.equal(await isOpenCodeGoConfigured({ OPENCODE_AUTH_PATH: join(directory, "missing.json"), OPENCODE_GO_API_KEY: "oc_sk_env" }), true);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("fetches OpenCode Go quota via Console OAuth", async () => {
  const directory = await mkdtemp(join(tmpdir(), "quota-dashboard-opencode-oauth-"));
  const authPath = join(directory, "auth.json");
  await writeFile(authPath, JSON.stringify({
    opencode: { type: "oauth", access: "oauth-access", server: "https://opencode.ai/console", orgID: "wrk_01XYZ", expires: Date.now() + 60_000 },
  }));
  const requests: Array<{ url: string; headers: Record<string, string> }> = [];
  mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    requests.push({ url: String(input), headers: Object.fromEntries(new Headers(init?.headers).entries()) });
    return new Response(JSON.stringify({
      product: "go-plus",
      access: {
        meters: {
          fiveHour: { usedMicroCents: 150, limitMicroCents: 1000, resetsAt: "2026-12-21T05:00:00Z" },
        },
      },
    }), { status: 200 });
  });
  try {
    const fetched = await fetchOpenCodeGo({ OPENCODE_AUTH_PATH: authPath });
    assert.equal(fetched.configured, true);
    assert.equal(fetched.status, "ok");
    assert.equal(fetched.error, null);
    assert.equal(fetched.windows.length, 1);
    assert.equal(fetched.windows[0].name, "5h");
    assert.equal(fetched.windows[0].usedPercent, 15);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, "https://opencode.ai/console/api/go/status");
    assert.equal(requests[0].headers.authorization, "Bearer oauth-access");
    assert.equal(requests[0].headers["x-org-id"], "wrk_01XYZ");
  } finally {
    mock.restoreAll();
    await rm(directory, { recursive: true, force: true });
  }
});

test("fetches OpenCode Go quota via API key using Console status first and falling back to usage API", async () => {
  const directory = await mkdtemp(join(tmpdir(), "quota-dashboard-opencode-key-"));
  const authPath = join(directory, "auth.json");
  await writeFile(authPath, JSON.stringify({
    "opencode-go": { type: "api", key: "oc_sk_live" },
  }));
  const urls: string[] = [];
  let consoleOk = true;
  mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    urls.push(url);
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer oc_sk_live");
    if (url === "https://opencode.ai/console/api/go/status") {
      return consoleOk
        ? new Response(JSON.stringify({
            product: "go",
            access: { meters: { fiveHour: { usedMicroCents: 245, limitMicroCents: 1000, resetsAt: "2026-12-21T05:00:00Z" } } },
          }), { status: 200 })
        : new Response(JSON.stringify({ _tag: "Unauthorized" }), { status: 401 });
    }
    assert.equal(new Headers(init?.headers).get("x-opencode-session"), "quota-dashboard-usage");
    return new Response(JSON.stringify({
      usage: { rolling: { percent: 24, resetsAt: "2026-12-21T05:00:00Z" } },
    }), { status: 200 });
  });
  try {
    const primary = await fetchOpenCodeGo({ OPENCODE_AUTH_PATH: authPath });
    assert.equal(primary.status, "ok");
    assert.equal(primary.windows[0].usedPercent, 24.5);
    assert.deepEqual(urls, ["https://opencode.ai/console/api/go/status"]);

    urls.length = 0;
    consoleOk = false;
    const fallback = await fetchOpenCodeGo({ OPENCODE_AUTH_PATH: authPath });
    assert.equal(fallback.status, "ok");
    assert.equal(fallback.windows[0].usedPercent, 24);
    assert.deepEqual(urls, ["https://opencode.ai/console/api/go/status", "https://opencode.ai/zen/go/v1/usage"]);
  } finally {
    mock.restoreAll();
    await rm(directory, { recursive: true, force: true });
  }
});

test("reports expired API keys and falls back from refused opencode key to opencode-go key", async () => {
  const directory = await mkdtemp(join(tmpdir(), "quota-dashboard-opencode-fallback-"));
  const authPath = join(directory, "auth.json");
  await writeFile(authPath, JSON.stringify({
    opencode: { type: "api", key: "oc_sk_console" },
    "opencode-go": { type: "api", key: "oc_sk_go" },
  }));
  let goExpired = false;
  mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const auth = new Headers(init?.headers).get("authorization");
    if (auth === "Bearer oc_sk_console") {
      return new Response(JSON.stringify({ error: { code: "forbidden" } }), { status: 403 });
    }
    if (goExpired) {
      return new Response(JSON.stringify({ error: { code: "api_key_expired" } }), { status: 401 });
    }
    if (url === "https://opencode.ai/console/api/go/status") {
      return new Response(JSON.stringify({
        product: "go",
        access: { meters: { week: { usedMicroCents: 500, limitMicroCents: 1000, resetsAt: "2026-12-27T00:00:00Z" } } },
      }), { status: 200 });
    }
    return new Response(null, { status: 500 });
  });
  try {
    const recovered = await fetchOpenCodeGo({ OPENCODE_AUTH_PATH: authPath });
    assert.equal(recovered.status, "ok");
    assert.equal(recovered.windows[0].name, "weekly");
    assert.equal(recovered.windows[0].usedPercent, 50);

    goExpired = true;
    const expired = await fetchOpenCodeGo({ OPENCODE_AUTH_PATH: authPath });
    assert.equal(expired.configured, true);
    assert.equal(expired.status, "error");
    assert.match(expired.error ?? "", /expired/i);
  } finally {
    mock.restoreAll();
    await rm(directory, { recursive: true, force: true });
  }
});

test("prefers OPENCODE_GO_API_KEY env override over auth.json and reports unconfigured state", async () => {
  const directory = await mkdtemp(join(tmpdir(), "quota-dashboard-opencode-env-"));
  const authPath = join(directory, "auth.json");
  await writeFile(authPath, JSON.stringify({ "opencode-go": { type: "api", key: "oc_sk_file" } }));
  const seenAuth: string[] = [];
  mock.method(globalThis, "fetch", async (_input: string | URL | Request, init?: RequestInit) => {
    seenAuth.push(new Headers(init?.headers).get("authorization") ?? "");
    return new Response(JSON.stringify({
      product: "go",
      access: { meters: { fiveHour: { usedMicroCents: 100, limitMicroCents: 1000, resetsAt: "2026-12-21T05:00:00Z" } } },
    }), { status: 200 });
  });
  try {
    const envResult = await fetchOpenCodeGo({ OPENCODE_AUTH_PATH: authPath, OPENCODE_GO_API_KEY: "oc_sk_env" });
    assert.equal(envResult.status, "ok");
    assert.deepEqual(seenAuth, ["Bearer oc_sk_env"]);

    const missing = await fetchOpenCodeGo({ OPENCODE_AUTH_PATH: join(directory, "absent.json") });
    assert.equal(missing.configured, false);
    assert.equal(missing.status, "error");
  } finally {
    mock.restoreAll();
    await rm(directory, { recursive: true, force: true });
  }
});
