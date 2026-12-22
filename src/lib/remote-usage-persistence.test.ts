import test from "node:test";
import assert from "node:assert/strict";

import { createRemoteUsagePersistence } from "./remote-usage-persistence.js";
import type { IngestResult, RawUsageContainer } from "./usage-store.js";

function message(hostId: string, date: string): RawUsageContainer {
  return { schemaVersion: 2, hostId, date, timezone: "UTC", category: "hot", runId: "run-1", generatedAt: `${date}T10:00:00.000Z`, data: { daily: [] } };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

test("stores a host's messages one at a time in arrival order, across dates", async () => {
  const events: string[] = [];
  const gates = new Map<string, ReturnType<typeof deferred<IngestResult>>>();
  const persistence = createRemoteUsagePersistence({
    ingest: (item) => {
      const key = `${item.hostId}/${item.date}`;
      events.push(`start ${key}`);
      const gate = deferred<IngestResult>();
      gates.set(key, gate);
      return gate.promise.then((result) => { events.push(`end ${key}`); return result; });
    },
  });
  // A publisher sends yesterday, then today. Today must wait even though it is a different date.
  const yesterday = persistence.store(message("mac", "2026-09-17"));
  const today = persistence.store(message("mac", "2026-09-18"));
  const other = persistence.store(message("linux", "2026-09-18"));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(events, ["start mac/2026-09-17", "start linux/2026-09-18"], "another host's messages do not wait");
  gates.get("mac/2026-09-17")!.resolve({ written: true });
  await yesterday;
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(events.slice(2), ["end mac/2026-09-17", "start mac/2026-09-18"]);
  gates.get("mac/2026-09-18")!.resolve({ written: true, hotRunRecorded: true });
  gates.get("linux/2026-09-18")!.resolve({ written: true });
  await Promise.all([today, other]);
});

test("a failed message does not stop the host's later messages", async () => {
  const stored: string[] = [];
  const persistence = createRemoteUsagePersistence({
    ingest: async (item) => { if (item.date === "2026-09-17") throw new Error("disk full"); stored.push(item.date); return { written: true }; },
  });
  await assert.rejects(persistence.store(message("mac", "2026-09-17")), /disk full/);
  await persistence.store(message("mac", "2026-09-18"));
  assert.deepEqual(stored, ["2026-09-18"]);
});

test("keeps a date's error until that date succeeds or a hot run is recorded", async () => {
  const failing = new Set(["2026-09-17"]);
  let recordHotRun = false;
  const persistence = createRemoteUsagePersistence({
    ingest: async (item) => {
      if (failing.has(item.date)) throw new Error(`cannot store ${item.date}`);
      return { written: true, ...(recordHotRun ? { hotRunRecorded: true } : {}) };
    },
  });
  await assert.rejects(persistence.store(message("mac", "2026-09-17")));
  assert.equal(persistence.error("mac"), "cannot store 2026-09-17");
  // Today's success leaves the host's run unrecorded, so yesterday's error must stay visible.
  await persistence.store(message("mac", "2026-09-18"));
  assert.equal(persistence.error("mac"), "cannot store 2026-09-17");
  assert.equal(persistence.error("linux"), null);

  failing.clear();
  await persistence.store(message("mac", "2026-09-17"));
  assert.equal(persistence.error("mac"), null, "the date's own success clears its error");

  failing.add("2026-09-10");
  await assert.rejects(persistence.store(message("mac", "2026-09-10")));
  recordHotRun = true;
  await persistence.store(message("mac", "2026-09-18"));
  assert.equal(persistence.error("mac"), null, "a recorded hot run clears the host's errors");
});

test("passes the options to the ingest, reports a skipped message, and reports a failed check like any failure", async () => {
  const ingested: string[] = [];
  const failed: string[] = [];
  const stored: string[] = [];
  const persistence = createRemoteUsagePersistence({
    ingest: async (item, options) => {
      if (item.date === "2026-09-16") throw new Error("EIO: read failed");
      if (options.skipIfStoredAfter !== undefined && options.skipIfStoredAfter < Date.parse(`${item.date}T12:00:00.000Z`)) {
        return { written: false, skipped: "newer-usage-stored" };
      }
      ingested.push(item.date);
      return { written: true };
    },
    onStored: (item) => stored.push(item.date),
    onFailed: (item) => failed.push(item.date),
  });
  assert.equal(await persistence.store(message("mac", "2026-09-17"), { skipIfStoredAfter: Date.parse("2026-09-17T10:00:00.000Z") }), "newer-usage-stored");
  assert.equal(await persistence.store(message("mac", "2026-09-18")), "stored");
  assert.deepEqual(ingested, ["2026-09-18"]);
  assert.deepEqual(stored, ["2026-09-18"], "a skipped message is not reported as stored");
  await assert.rejects(persistence.store(message("mac", "2026-09-16"), { skipIfStoredAfter: 0 }), /EIO/);
  assert.deepEqual(failed, ["2026-09-16"]);
  assert.equal(persistence.error("mac"), "EIO: read failed");
});

test("a message the ingest did not write is not counted as stored, so the date keeps its error", async () => {
  let fail = true;
  const persistence = createRemoteUsagePersistence({
    ingest: async () => {
      if (fail) throw new Error("disk full");
      return { written: false };
    },
  });
  await assert.rejects(persistence.store(message("mac", "2026-09-18")), /disk full/);
  fail = false;
  assert.equal(await persistence.store(message("mac", "2026-09-18")), "skipped");
  assert.equal(persistence.error("mac"), "disk full");
});

test("a cold run that changed nothing clears the date's error without counting as stored", async () => {
  let fail = true;
  const stored: string[] = [];
  const persistence = createRemoteUsagePersistence({
    ingest: async () => {
      if (fail) throw new Error("disk full");
      return { written: false, skipped: "unchanged" };
    },
    onStored: (item) => stored.push(item.date),
  });
  await assert.rejects(persistence.store(message("mac", "2026-09-18")), /disk full/);
  await assert.rejects(persistence.store(message("mac", "2026-09-17")), /disk full/);
  fail = false;
  assert.equal(await persistence.store(message("mac", "2026-09-18")), "unchanged");
  assert.equal(persistence.error("mac"), "disk full", "the other date keeps its error");
  assert.equal(await persistence.store(message("mac", "2026-09-17")), "unchanged");
  assert.equal(persistence.error("mac"), null);
  assert.deepEqual(stored, []);
});
