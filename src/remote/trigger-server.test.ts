import test from "node:test";
import assert from "node:assert/strict";

import { TriggerServer, isLoopbackAddress, parseTriggerBind } from "./trigger-server.js";

async function withServer(run: (base: string, triggers: () => number, advance: (milliseconds: number) => void) => Promise<void>, minIntervalMs?: number): Promise<void> {
  let count = 0;
  let now = 1_000_000;
  const server = new TriggerServer({
    bind: { host: "127.0.0.1", port: 0 },
    token: "trigger-token",
    allowedOrigins: ["https://quota.example"],
    onTrigger: () => { count += 1; },
    now: () => now,
    minIntervalMs,
  });
  await server.start();
  try {
    await run(`http://127.0.0.1:${server.address!.port}`, () => count, (milliseconds) => { now += milliseconds; });
  } finally {
    await server.stop();
  }
}

test("answers the preflight for an allowed origin with CORS and private network headers", async () => {
  await withServer(async (base) => {
    const response = await fetch(`${base}/trigger`, { method: "OPTIONS", headers: { Origin: "https://quota.example", "Access-Control-Request-Method": "POST", "Access-Control-Request-Private-Network": "true" } });
    assert.equal(response.status, 204);
    assert.equal(response.headers.get("access-control-allow-origin"), "https://quota.example");
    assert.equal(response.headers.get("access-control-allow-private-network"), "true");
    assert.equal(response.headers.get("access-control-allow-methods"), "POST");
    assert.match(response.headers.get("access-control-allow-headers") ?? "", /Authorization/);
    assert.equal(response.headers.get("vary"), "Origin");
    const other = await fetch(`${base}/trigger`, { method: "OPTIONS", headers: { Origin: "https://evil.example" } });
    assert.equal(other.status, 403);
    assert.equal(other.headers.get("access-control-allow-origin"), null);
  });
});

test("loopback callers need an allowed origin or the token, and get only { ok }", async () => {
  await withServer(async (base, triggers, advance) => {
    const fromPwa = await fetch(`${base}/trigger`, { method: "POST", headers: { Origin: "https://quota.example" } });
    assert.equal(fromPwa.status, 200);
    assert.deepEqual(await fromPwa.json(), { ok: true });
    assert.equal(triggers(), 1);

    advance(10_000);
    const evil = await fetch(`${base}/trigger`, { method: "POST", headers: { Origin: "https://evil.example", "Content-Type": "text/plain" }, body: "x" });
    assert.equal(evil.status, 403);
    const noOrigin = await fetch(`${base}/trigger`, { method: "POST" });
    assert.equal(noOrigin.status, 403);
    const wrongToken = await fetch(`${base}/trigger`, { method: "POST", headers: { Authorization: "Bearer nope" } });
    assert.equal(wrongToken.status, 403);
    assert.equal(triggers(), 1);

    const curl = await fetch(`${base}/trigger`, { method: "POST", headers: { Authorization: "Bearer trigger-token" } });
    assert.equal(curl.status, 200);
    assert.equal(triggers(), 2);
  });
});

test("triggers inside the rate limit are coalesced", async () => {
  await withServer(async (base, triggers, advance) => {
    for (let index = 0; index < 3; index += 1) {
      const response = await fetch(`${base}/trigger`, { method: "POST", headers: { Origin: "https://quota.example" } });
      assert.equal(response.status, 200);
    }
    assert.equal(triggers(), 1);
    advance(5_000);
    await fetch(`${base}/trigger`, { method: "POST", headers: { Origin: "https://quota.example" } });
    assert.equal(triggers(), 2);
  });
});

test("only /trigger exists, and only POST and OPTIONS", async () => {
  await withServer(async (base) => {
    assert.equal((await fetch(`${base}/usage`, { method: "POST" })).status, 404);
    assert.equal((await fetch(`${base}/trigger`, { headers: { Origin: "https://quota.example" } })).status, 405);
  });
});

test("parses bind settings and recognizes loopback peers", () => {
  assert.deepEqual(parseTriggerBind("4174"), { host: "127.0.0.1", port: 4174 });
  assert.deepEqual(parseTriggerBind("0.0.0.0:4180"), { host: "0.0.0.0", port: 4180 });
  assert.deepEqual(parseTriggerBind("[::1]:4174"), { host: "::1", port: 4174 });
  assert.throws(() => parseTriggerBind("nope"));
  assert.throws(() => parseTriggerBind("0"));
  assert.equal(isLoopbackAddress("127.0.0.1"), true);
  assert.equal(isLoopbackAddress("::ffff:127.0.0.1"), true);
  assert.equal(isLoopbackAddress("::1"), true);
  assert.equal(isLoopbackAddress("192.168.1.20"), false);
  assert.equal(isLoopbackAddress(undefined), false);
});

test("a trigger inside the rate limit wakes the agent once more when the limit allows", async () => {
  await withServer(async (base, triggers) => {
    for (let index = 0; index < 3; index += 1) {
      await fetch(`${base}/trigger`, { method: "POST", headers: { Origin: "https://quota.example" } });
    }
    assert.equal(triggers(), 1);
    const deadline = Date.now() + 2_000;
    while (triggers() < 2 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(triggers(), 2, "the coalesced triggers become one trailing wake");
  }, 50);
});

test("a request forwarded by a proxy on this machine is not loopback, so it needs the token", async () => {
  await withServer(async (base, triggers) => {
    const proxied = await fetch(`${base}/trigger`, { method: "POST", headers: { Origin: "https://quota.example", "X-Forwarded-For": "192.168.1.50" } });
    assert.equal(proxied.status, 403);
    assert.equal(triggers(), 0);
    const withToken = await fetch(`${base}/trigger`, { method: "POST", headers: { Authorization: "Bearer trigger-token", "X-Forwarded-For": "192.168.1.50" } });
    assert.equal(withToken.status, 200);
    assert.equal(triggers(), 1);
  });
});
