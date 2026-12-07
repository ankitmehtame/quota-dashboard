import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createHotRunLedger, createSerialLock, readHotRunWithWarning, type HotRunReadDependencies, type SerialLock } from "./hot-run-read.js";
import { RemoteHostStore } from "./remote-host-store.js";
import { REMOTE_SCHEMA_VERSION } from "../remote/protocol.js";

const WARNING = "Pricing fetch failed; using cached pricing";

function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => { open = resolve; });
  return { open, opened };
}

/** A local commit: the run is recorded, then (after `between`) its warning is set, both under `lock`. */
function localSetup(lock: SerialLock) {
  const state = { run: "old-run", warning: null as string | null };
  const dependencies: HotRunReadDependencies<string> = {
    localHostId: "local",
    readHotRun: async () => state.run,
    localLock: createSerialLock(),
    localWarning: () => state.warning,
    remote: { has: () => false, withHost: (_hostId, work) => work(), warning: () => null },
  };
  const commit = (between: Promise<void>) => lock(async () => {
    state.run = "new-run";
    await between;
    state.warning = WARNING;
  });
  return { state, dependencies, commit };
}

test("a local read waits for a hot run commit and sees the run with its warning", async () => {
  const lock = createSerialLock();
  const { dependencies, commit } = localSetup(lock);
  dependencies.localLock = lock;
  const between = gate();
  const committing = commit(between.opened);
  let read: { hotRun: string; warning: string | null } | null = null;
  const reading = readHotRunWithWarning("local", dependencies).then((value) => { read = value; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(read, null, "the read waits for the commit in flight");
  between.open();
  await Promise.all([committing, reading]);
  assert.deepEqual(read, { hotRun: "new-run", warning: WARNING });
});

test("without the shared lock the same read sees the new run without its warning", async () => {
  // The control for the test above: it fails if the read and the commit stop sharing a lock.
  const { dependencies, commit } = localSetup(createSerialLock());
  const between = gate();
  const committing = commit(between.opened);
  const read = await readHotRunWithWarning("local", dependencies);
  assert.deepEqual(read, { hotRun: "new-run", warning: null });
  between.open();
  await committing;
});

test("a remote read waits under the host lock for storeHotRun to record the run and write its warning", async () => {
  const directory = await mkdtemp(join(tmpdir(), "quota-hot-run-read-"));
  try {
    const store = new RemoteHostStore({ directory, now: () => Date.parse("2026-09-13T12:00:00.000Z") });
    await store.recordContact({ schemaVersion: REMOTE_SCHEMA_VERSION, hostId: "laptop", publisherId: "p1", sequence: 1, sentAt: "2026-09-13T12:00:00.000Z", timezone: "UTC", status: "ok" }, null);
    let recordedRun = "old-run";
    const dependencies: HotRunReadDependencies<string> = {
      localHostId: "local",
      readHotRun: async () => recordedRun,
      localLock: createSerialLock(),
      localWarning: () => null,
      remote: { has: (hostId) => store.has(hostId), withHost: (hostId, work) => store.withHost(hostId, work), warning: (hostId) => store.get(hostId)?.warning ?? null },
    };
    const between = gate();
    const recorded = gate();
    const storing = store.storeHotRun("laptop", { publisherId: "p1", sequence: 2, generatedAt: "2026-09-13T12:02:00.000Z", warning: WARNING }, async () => {
      recordedRun = "new-run";
      recorded.open();
      await between.opened;
      return true;
    });
    await recorded.opened;
    // Outside the lock, the gap is there: the new run, the old warning.
    assert.deepEqual({ hotRun: recordedRun, warning: store.get("laptop")!.warning }, { hotRun: "new-run", warning: null });
    let read: { hotRun: string; warning: string | null } | null = null;
    const reading = readHotRunWithWarning("laptop", dependencies).then((value) => { read = value; });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(read, null, "the read waits for the run in flight");
    between.open();
    await Promise.all([storing, reading]);
    assert.deepEqual(read, { hotRun: "new-run", warning: WARNING });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a host with no record is read at once, and a failed locked call does not block the next", async () => {
  const lock = createSerialLock();
  await assert.rejects(lock(async () => { throw new Error("boom"); }));
  assert.equal(await lock(async () => "next"), "next");
  const dependencies: HotRunReadDependencies<string> = {
    localHostId: "local",
    readHotRun: async (hostId) => `${hostId}-run`,
    localLock: lock,
    localWarning: () => null,
    remote: { has: () => false, withHost: () => { throw new Error("no host lock for an unknown host"); }, warning: () => "stale" },
  };
  assert.deepEqual(await readHotRunWithWarning("ghost", dependencies), { hotRun: "ghost-run", warning: "stale" });
});

test("the ledger's local commit and read share one lock, and a partly stored run keeps the old warning", async () => {
  let recordedRun = "old-run";
  const noRemote = { has: () => false, withHost: <T>(_hostId: string, work: () => Promise<T>) => work(), get: () => undefined };
  const ledger = createHotRunLedger({ localHostId: "local", readHotRun: async () => recordedRun, remoteHosts: noRemote });
  const between = gate();
  const committing = ledger.commitLocal(WARNING, async () => {
    recordedRun = "new-run";
    await between.opened;
    return true;
  });
  let read: { hotRun: string; warning: string | null } | null = null;
  const reading = ledger.read("local").then((value) => { read = value; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(read, null, "the read waits for the commit in flight");
  between.open();
  assert.equal(await committing, true);
  await reading;
  assert.deepEqual(read, { hotRun: "new-run", warning: WARNING });
  assert.equal(await ledger.commitLocal(null, async () => false), false);
  assert.equal(ledger.localWarning(), WARNING);
});

test("the ledger reads a remote host under the lock storeHotRun holds", async () => {
  const directory = await mkdtemp(join(tmpdir(), "quota-hot-run-ledger-"));
  try {
    const store = new RemoteHostStore({ directory, now: () => Date.parse("2026-09-13T12:00:00.000Z") });
    await store.recordContact({ schemaVersion: REMOTE_SCHEMA_VERSION, hostId: "laptop", publisherId: "p1", sequence: 1, sentAt: "2026-09-13T12:00:00.000Z", timezone: "UTC", status: "ok" }, null);
    let recordedRun = "old-run";
    const ledger = createHotRunLedger({ localHostId: "local", readHotRun: async () => recordedRun, remoteHosts: store });
    const between = gate();
    const recorded = gate();
    const storing = store.storeHotRun("laptop", { publisherId: "p1", sequence: 2, generatedAt: "2026-09-13T12:02:00.000Z", warning: WARNING }, async () => {
      recordedRun = "new-run";
      recorded.open();
      await between.opened;
      return true;
    });
    await recorded.opened;
    let read: { hotRun: string; warning: string | null } | null = null;
    const reading = ledger.read("laptop").then((value) => { read = value; });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(read, null, "the read waits for the run in flight");
    between.open();
    await Promise.all([storing, reading]);
    assert.deepEqual(read, { hotRun: "new-run", warning: WARNING });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
