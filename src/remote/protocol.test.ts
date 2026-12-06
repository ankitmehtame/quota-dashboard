import test from "node:test";
import assert from "node:assert/strict";

import {
  REMOTE_SCHEMA_VERSION,
  isValidRequestId,
  isValidTriggerUrl,
  parseCommandsResponse,
  parseIngestRequest,
  sanitizeHostId,
  usageSnapshots,
  type IngestRequest,
} from "./protocol.js";

function request(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: REMOTE_SCHEMA_VERSION,
    hostId: "laptop",
    publisherId: "publisher-1",
    sequence: 3,
    sentAt: "2026-09-13T12:00:00.000Z",
    timezone: "UTC",
    ...overrides,
  };
}

const hotRun = {
  category: "hot",
  runId: "run-1",
  generatedAt: "2026-09-13T12:00:00.000Z",
  range: { from: "2026-09-12", to: "2026-09-13" },
  days: [
    { date: "2026-09-12", data: { daily: [{ date: "2026-09-12", totalCost: 1 }] } },
    { date: "2026-09-13", data: { daily: [] } },
  ],
};

test("accepts a check-in and a hot run, and splits the run into per-date snapshots", () => {
  assert.equal(parseIngestRequest(request({ status: "online", triggerUrl: null })).ok, true);
  const parsed = parseIngestRequest(request({ status: "ok", error: null, completed: ["req-1"], run: hotRun, ccusageVersion: "17.0.0" }));
  assert.equal(parsed.ok, true);
  const snapshots = usageSnapshots((parsed as { request: IngestRequest }).request);
  assert.deepEqual(snapshots.map((snapshot) => snapshot.date), ["2026-09-12", "2026-09-13"]);
  for (const snapshot of snapshots) {
    assert.equal(snapshot.runId, "run-1");
    assert.equal(snapshot.category, "hot");
    assert.equal(snapshot.hostId, "laptop");
    assert.equal(snapshot.generatedAt, hotRun.generatedAt);
    assert.equal(snapshot.ccusageVersion, "17.0.0");
    assert.deepEqual(snapshot.range, hotRun.range);
  }
  // The parsed ccusage document is passed through untouched.
  assert.equal(snapshots[0].data, (parsed as { request: IngestRequest }).request.run!.days[0].data);
});

test("rejects malformed ingest requests with a reason", () => {
  const cases: Array<[Record<string, unknown>, RegExp]> = [
    [request({ schemaVersion: 2 }), /schemaVersion/],
    [request({ hostId: "../etc" }), /hostId/],
    [request({ timezone: "Not/AZone" }), /timezone/],
    [request({ status: "sleeping" }), /status/],
    [request({ status: "ok", warning: "" }), /warning/],
    [request({ status: "ok", warning: 3 }), /warning/],
    [request({ triggerUrl: "ftp://agent.local/trigger" }), /triggerUrl/],
    [request({ triggerUrl: "http://user:pass@agent.local/trigger" }), /triggerUrl/],
    [request({ completed: ["ok", "bad\nid"] }), /completed/],
    [request({ run: { ...hotRun, days: [] } }), /run.days/],
    [request({ run: { ...hotRun, days: [hotRun.days[0], hotRun.days[0]] } }), /repeated/],
    [request({ run: { ...hotRun, days: [{ date: "2026-02-30", data: {} }] } }), /invalid/],
    // A day's document may only hold that day's rows.
    [request({ run: { ...hotRun, days: [{ date: "2026-09-12", data: { daily: [{ date: "2026-09-13" }] } }] } }), /data is invalid/],
    [request({ run: { ...hotRun, range: { from: "2026-01-01", to: "2026-09-13" } } }), /range/],
    [request({ run: { ...hotRun, days: Array.from({ length: 32 }, (_, index) => ({ date: `2026-08-${String(index + 1).padStart(2, "0")}`, data: {} })) } }), /run.days/],
  ];
  for (const [body, reason] of cases) {
    const parsed = parseIngestRequest(body);
    assert.equal(parsed.ok, false, JSON.stringify(body).slice(0, 120));
    assert.match((parsed as { reason: string }).reason, reason);
  }
});

test("drops invalid commands from a response", () => {
  assert.deepEqual(parseCommandsResponse({ commands: [
    { requestId: "a", category: "hot", from: "2026-09-12", to: "2026-09-13", mode: "online" },
    { requestId: "b", category: "warm", from: "2026-09-12", to: "2026-09-13", mode: "online" },
    { requestId: "c", category: "cold", from: "2026-09-13", to: "2026-09-12", mode: "offline" },
  ] }), [{ requestId: "a", category: "hot", from: "2026-09-12", to: "2026-09-13", mode: "online" }]);
  assert.deepEqual(parseCommandsResponse(null), []);
  assert.deepEqual(parseCommandsResponse({ commands: "nope" }), []);
});

test("sanitizes empty and traversal-like host IDs", () => {
  assert.equal(sanitizeHostId(""), "host");
  assert.equal(sanitizeHostId("../../etc"), "etc");
  assert.equal(sanitizeHostId("Mac Book Pro"), "Mac-Book-Pro");
});

test("accepts request IDs while rejecting log-control characters", () => {
  assert.equal(isValidRequestId("refresh:2026-09-13"), true);
  assert.equal(isValidRequestId("x".repeat(129)), false);
  assert.equal(isValidRequestId("bad id"), false);
  assert.equal(isValidRequestId(""), false);
});

test("trigger URLs must be http(s) without credentials", () => {
  assert.equal(isValidTriggerUrl("http://192.168.1.20:4174/trigger"), true);
  assert.equal(isValidTriggerUrl("https://agent.example/trigger"), true);
  assert.equal(isValidTriggerUrl("file:///etc/passwd"), false);
  assert.equal(isValidTriggerUrl("http://user:secret@agent/trigger"), false);
  assert.equal(isValidTriggerUrl("not a url"), false);
  // The controller sends its token here, so only an agent's trigger endpoint is accepted.
  assert.equal(isValidTriggerUrl("https://proxy.example/laptop/trigger"), true);
  assert.equal(isValidTriggerUrl("http://10.0.0.5:8080/admin"), false);
  assert.equal(isValidTriggerUrl("http://10.0.0.5/trigger?x=1"), false);
  assert.equal(isValidTriggerUrl("http://10.0.0.5/trigger#x"), false);
});

test("accepts a pricing warning, and null to clear it", () => {
  assert.equal(parseIngestRequest(request({ status: "ok", warning: "Pricing fetch failed; using cached pricing" })).ok, true);
  assert.equal(parseIngestRequest(request({ status: "ok", warning: null })).ok, true);
});
