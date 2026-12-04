import test from "node:test";
import assert from "node:assert/strict";

import { RemoteHttpClient, RemoteHttpError, readCustomHeaders, redactSecrets } from "./http-client.js";

type Call = { url: string; init: RequestInit };

function fakeFetch(respond: (call: Call) => Response | Promise<Response>): { fetch: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  return {
    calls,
    fetch: (async (input: string | URL | Request, init: RequestInit = {}) => {
      const call = { url: String(input), init };
      calls.push(call);
      return respond(call);
    }) as typeof fetch,
  };
}

function headersOf(call: Call): Record<string, string> {
  return Object.fromEntries(Object.entries(call.init.headers as Record<string, string>).map(([name, value]) => [name.toLowerCase(), value]));
}

test("reads numbered header pairs with exact names", () => {
  assert.deepEqual(readCustomHeaders({
    REMOTE_HEADER_KEY_1: "CF-Access-Client-Id",
    REMOTE_HEADER_VALUE_1: "client.access",
    REMOTE_HEADER_KEY_7: "X_Odd_Header",
    REMOTE_HEADER_VALUE_7: "value with spaces",
    REMOTE_HEADER_VALUE: "ignored without a number",
  }), [
    { name: "CF-Access-Client-Id", value: "client.access" },
    { name: "X_Odd_Header", value: "value with spaces" },
  ]);
  assert.deepEqual(readCustomHeaders({}), []);
});

test("refuses incomplete, invalid or repeated header pairs", () => {
  assert.throws(() => readCustomHeaders({ REMOTE_HEADER_KEY_1: "X-One" }), /without REMOTE_HEADER_VALUE_1/);
  assert.throws(() => readCustomHeaders({ REMOTE_HEADER_VALUE_2: "secret" }), /without REMOTE_HEADER_KEY_2/);
  assert.throws(() => readCustomHeaders({ REMOTE_HEADER_KEY_1: "Bad Header", REMOTE_HEADER_VALUE_1: "x" }), /not a valid header name/);
  assert.throws(() => readCustomHeaders({ REMOTE_HEADER_KEY_1: "X-One", REMOTE_HEADER_VALUE_1: "a", REMOTE_HEADER_KEY_2: "x-one", REMOTE_HEADER_VALUE_2: "b" }), /repeats/);
  assert.throws(() => readCustomHeaders({ REMOTE_HEADER_KEY_1: "X-One", REMOTE_HEADER_VALUE_1: "a\r\nInjected: yes" }), /line breaks/);
  // fetch cannot send these, so they are refused at startup instead of failing every request.
  assert.throws(() => readCustomHeaders({ REMOTE_HEADER_KEY_1: "X-One", REMOTE_HEADER_VALUE_1: "it\u2019s" }), /Latin-1/);
  assert.throws(() => readCustomHeaders({ REMOTE_HEADER_KEY_1: "X-One", REMOTE_HEADER_VALUE_1: "a\u0001b" }), /control characters/);
  assert.equal(readCustomHeaders({ REMOTE_HEADER_KEY_1: "X-One", REMOTE_HEADER_VALUE_1: "a\tb" })[0].value, "a\tb");
  // Error messages name settings, never values.
  try {
    readCustomHeaders({ REMOTE_HEADER_KEY_1: "X-One", REMOTE_HEADER_VALUE_1: "super-secret\n" });
  } catch (error) {
    assert.doesNotMatch((error as Error).message, /super-secret/);
  }
});

test("sends the bearer token and custom headers, never following redirects", async () => {
  const { fetch, calls } = fakeFetch(() => Response.json({ ok: true, commands: [] }));
  const client = new RemoteHttpClient({ baseUrl: "https://quota.example/dash", token: "token-123", headers: [{ name: "CF-Access-Client-Id", value: "cid" }], fetch });
  const response = await client.post("/api/v1/remote/ingest", { hello: true });
  assert.deepEqual(response.body, { ok: true, commands: [] });
  assert.equal(calls[0].url, "https://quota.example/dash/api/v1/remote/ingest");
  assert.equal(calls[0].init.redirect, "manual");
  assert.equal(calls[0].init.method, "POST");
  const headers = headersOf(calls[0]);
  assert.equal(headers.authorization, "Bearer token-123");
  assert.equal(headers["cf-access-client-id"], "cid");
  assert.equal(headers["content-type"], "application/json");

  await client.get("/api/v1/remote/commands", { hostId: "laptop" });
  assert.equal(calls[1].url, "https://quota.example/dash/api/v1/remote/commands?hostId=laptop");
});

test("a custom Authorization header replaces the bearer token", async () => {
  const { fetch, calls } = fakeFetch(() => new Response(null, { status: 204 }));
  const client = new RemoteHttpClient({ baseUrl: "http://controller:4173", token: "token-123", headers: [{ name: "authorization", value: "Basic abc" }], fetch });
  assert.deepEqual(await client.get("/x"), { status: 204, body: null });
  assert.equal(headersOf(calls[0]).authorization, "Basic abc");
  assert.equal(Object.keys(calls[0].init.headers as object).filter((name) => name.toLowerCase() === "authorization").length, 1);
});

test("classifies redirects, auth failures, server errors and non-JSON bodies", async () => {
  const cases: Array<[Response, string, boolean, RegExp]> = [
    [new Response(null, { status: 302, headers: { Location: "https://team.cloudflareaccess.com/cdn-cgi/access/login?redirect_url=%2Fsecret" } }), "gateway", false, /redirected \(HTTP 302 to team\.cloudflareaccess\.com\)/],
    [new Response("denied", { status: 401 }), "auth", false, /HTTP 401/],
    [new Response("denied", { status: 403 }), "auth", false, /HTTP 403/],
    [Response.json({ error: "Usage could not be stored" }, { status: 500 }), "server", true, /HTTP 500: Usage could not be stored/],
    [Response.json({ error: "hostId is invalid" }, { status: 400 }), "client", false, /HTTP 400: hostId is invalid/],
    [new Response("<html>login</html>", { status: 200 }), "invalid-response", false, /not JSON/],
    // A relative Location is reported against the host that was asked.
    [new Response(null, { status: 302, headers: { Location: "/login?next=secret" } }), "gateway", false, /redirected \(HTTP 302 to quota\.example\)/],
  ];
  for (const [response, kind, retryable, message] of cases) {
    const client = new RemoteHttpClient({ baseUrl: "https://quota.example", token: "t0ken", fetch: fakeFetch(() => response).fetch });
    await assert.rejects(client.post("/api/v1/remote/ingest", {}), (error: unknown) => {
      assert.ok(error instanceof RemoteHttpError);
      assert.equal(error.kind, kind);
      assert.equal(error.retryable, retryable);
      assert.match(error.message, message);
      // The redirect target's path and query are never reported.
      assert.doesNotMatch(error.message, /redirect_url|secret/);
      return true;
    });
  }
  const network = new RemoteHttpClient({ baseUrl: "https://quota.example", token: "t0ken", fetch: (async () => { throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } }); }) as typeof fetch });
  await assert.rejects(network.get("/x"), (error: unknown) => error instanceof RemoteHttpError && error.kind === "network" && error.retryable && /ECONNREFUSED/.test(error.message));
});

test("rejects controller URLs with credentials or other schemes", () => {
  assert.throws(() => new RemoteHttpClient({ baseUrl: "https://user:pw@quota.example", token: "t" }), /credentials/);
  assert.throws(() => new RemoteHttpClient({ baseUrl: "mqtt://broker:1883", token: "t" }), /http\(s\)/);
});

test("redacts configured secrets and credential-looking text", () => {
  const text = redactSecrets("token-123 sent with cid-secret; Authorization: Bearer other password=hunter2", ["token-123", "cid-secret", "ab"]);
  assert.doesNotMatch(text, /token-123|cid-secret|other|hunter2/);
  assert.match(text, /\[redacted\]/);
});

test("a 200 whose body is cut off is a retryable network failure, not an empty success", async () => {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('{"ok":true,"comm'));
      controller.error(Object.assign(new TypeError("terminated"), { cause: { code: "ECONNRESET" } }));
    },
  });
  const client = new RemoteHttpClient({ baseUrl: "https://quota.example", token: "t0ken", fetch: fakeFetch(() => new Response(body, { status: 200 })).fetch });
  await assert.rejects(client.post("/api/v1/remote/ingest", {}), (error: unknown) => error instanceof RemoteHttpError && error.kind === "network" && error.retryable && /response body/.test(error.message));
});

test("a custom header replaces a default of the same name in any case, but the body stays JSON", async () => {
  const { fetch, calls } = fakeFetch(() => Response.json({ ok: true }));
  const client = new RemoteHttpClient({ baseUrl: "https://quota.example", token: "t0ken", fetch, headers: [{ name: "accept", value: "application/vnd.custom+json" }, { name: "content-type", value: "text/plain" }] });
  await client.post("/api/v1/remote/ingest", {});
  const raw = calls[0].init.headers as Record<string, string>;
  assert.deepEqual(Object.keys(raw).filter((name) => name.toLowerCase() === "accept"), ["accept"]);
  assert.equal(headersOf(calls[0]).accept, "application/vnd.custom+json");
  assert.deepEqual(Object.keys(raw).filter((name) => name.toLowerCase() === "content-type"), ["Content-Type"]);
  assert.equal(headersOf(calls[0])["content-type"], "application/json");
});
