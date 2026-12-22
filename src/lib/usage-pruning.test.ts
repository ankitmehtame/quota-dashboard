import test from "node:test";
import assert from "node:assert/strict";
import { link, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { RemoteHostStore } from "./remote-host-store.js";
import { REMOTE_SCHEMA_VERSION } from "../remote/protocol.js";

import {
  FilesystemUsageStore,
  snapshotRunFolder,
  type RawUsageContainer,
  type SnapshotRetentionOptions,
  type UsageStoreOptions,
} from "./usage-store.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const HOST = "my-laptop";
const DATE = "2026-09-10";

/**
 * Each row has more output tokens than the one before, so a cold run always replaces what an earlier fixture stored:
 * these tests are about snapshots, not the merge, which keeps a stored row when only its cost changes.
 */
let outputTokens = 2;
function row(agent: string, cost: number, date = DATE) {
  return { date, agent, modelBreakdowns: [{ modelName: "model-a", inputTokens: 1, outputTokens: outputTokens++, cost }] };
}

function cold(runId: string, agents: Array<[string, number]>, overrides: Partial<RawUsageContainer> = {}): RawUsageContainer {
  const date = overrides.date ?? DATE;
  return {
    schemaVersion: 2,
    hostId: HOST,
    date,
    timezone: "UTC",
    category: "cold",
    runId,
    generatedAt: "2026-09-18T10:00:00.000Z",
    data: { daily: agents.map(([agent, cost]) => row(agent, cost, date)) },
    ...overrides,
  };
}

const runDir = (root: string, runId: string) => join(root, ".snapshots", snapshotRunFolder(runId));
const hostDir = (root: string, runId: string, hostId = HOST) => join(runDir(root, runId), "hosts", hostId);
const snapDir = (root: string, runId: string, date = DATE, hostId = HOST) => join(hostDir(root, runId, hostId), date);
const readJsonFile = async (path: string) => JSON.parse(await readFile(path, "utf8"));
const exists = (path: string) => stat(path).then(() => true, () => false);

async function withClockStore(
  initialTime: string,
  run: (ctx: {
    store: FilesystemUsageStore;
    root: string;
    logs: string[];
    setNow: (iso: string) => void;
    advanceDays: (days: number) => void;
    nowIso: () => string;
  }) => Promise<void>,
  options: Omit<UsageStoreOptions, "dataRoot" | "now" | "log"> = {},
): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "quota-dashboard-pruning-"));
  const logs: string[] = [];
  let current = Date.parse(initialTime);
  const store = new FilesystemUsageStore({
    dataRoot: root,
    now: () => new Date(current),
    log: (message) => logs.push(message),
    ...options,
  });
  try {
    await run({
      store,
      root,
      logs,
      setNow: (iso) => { current = Date.parse(iso); },
      advanceDays: (days) => { current += days * DAY_MS; },
      nowIso: () => new Date(current).toISOString(),
    });
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
}

test("finished manual runs are pruned over the age limit, using the newest host write as run age", async () => {
  await withClockStore("2026-09-01T12:00:00.000Z", async ({ store, root, logs, advanceDays, nowIso }) => {
    await store.ingest(cold("old-run", [["codex", 1]], { generatedAt: nowIso() }));
    await store.ingest(cold("mixed-age", [["codex", 2]], { hostId: "host-a", generatedAt: nowIso() }));

    // host-b writes 15 days later, keeping mixed-age's run age under 30 days on day 31.
    advanceDays(15);
    await store.ingest(cold("mixed-age", [["codex", 3]], { hostId: "host-b", generatedAt: nowIso() }));

    // Exactly 30 days after old-run: not "over 30 days old" yet.
    advanceDays(15);
    await store.ingest(cold("trigger-30", [["codex", 4]], { generatedAt: nowIso() }));
    assert.equal(await exists(join(snapDir(root, "old-run"), "entry.json")), true, "30 days exactly is kept");

    // 31 days after old-run, 16 days after mixed-age's newest write.
    advanceDays(1);
    await store.ingest(cold("trigger-31", [["codex", 5]], { generatedAt: nowIso() }));
    assert.equal(await exists(snapDir(root, "old-run")), false, "old-run entry deleted");
    assert.deepEqual(await readJsonFile(join(hostDir(root, "old-run"), "host.json")), {
      lastWriteAt: "2026-09-01T12:00:00.000Z",
      prunedAt: nowIso(),
      prunedDates: [DATE],
    });
    assert.equal(await exists(join(snapDir(root, "mixed-age", DATE, "host-a"), "entry.json")), true, "mixed-age kept because host-b is newer");
    assert.equal(await exists(join(snapDir(root, "mixed-age", DATE, "host-b"), "entry.json")), true);
    assert.ok(logs.some((line) => /Pruned snapshots: 1 host part\(s\).*\.snapshots size \d+ bytes/.test(line)), logs.join("\n"));

    // 31 days after mixed-age's newest write: both host-a and host-b are pruned.
    advanceDays(16);
    await store.ingest(cold("trigger-47", [["codex", 6]], { generatedAt: nowIso() }));
    assert.equal(await exists(snapDir(root, "mixed-age", DATE, "host-a")), false);
    assert.equal(await exists(snapDir(root, "mixed-age", DATE, "host-b")), false);
  });
});

test("count limits prune oldest finished manual and scheduled runs separately, and unfinished parts stay", async () => {
  const retention: SnapshotRetentionOptions = { maxManualRuns: 2, maxScheduledRuns: 2 };
  await withClockStore("2026-09-01T12:00:00.000Z", async ({ store, root, advanceDays, nowIso }) => {
    // Seed existing data so scheduled runs capture snapshots.
    await store.ingest(cold("seed", [["codex", 1]], { generatedAt: nowIso() }));
    advanceDays(1);
    await store.ingest(cold("manual-1", [["codex", 2]], { generatedAt: nowIso() }));
    advanceDays(1);
    await store.ingest(cold("manual-2", [["codex", 3]], { generatedAt: nowIso() }));
    advanceDays(1);
    await store.ingest(cold("scheduled-2026-09-01", [["codex", 4]], { generatedAt: nowIso() }), { scheduled: true });
    advanceDays(1);
    await store.ingest(cold("scheduled-2026-09-02", [["codex", 5]], { generatedAt: nowIso() }), { scheduled: true });
    advanceDays(1);
    await store.ingest(cold("scheduled-2026-09-03", [["codex", 6]], { generatedAt: nowIso() }), { scheduled: true });

    // Advance 7 days so all of the above are finished, then create an unfinished manual run.
    advanceDays(7);
    await store.ingest(cold("manual-fresh", [["codex", 7]], { generatedAt: nowIso() }));

    // Manual finished runs: seed (oldest, pruned), manual-1 and manual-2 (2 newest finished, kept), manual-fresh (unfinished, kept).
    assert.equal(await exists(snapDir(root, "seed")), false, "oldest finished manual run pruned");
    assert.equal(await exists(join(snapDir(root, "manual-1"), "entry.json")), true, "2nd newest finished manual run kept");
    assert.equal(await exists(join(snapDir(root, "manual-2"), "entry.json")), true, "newest finished manual run kept");
    assert.equal(await exists(join(snapDir(root, "manual-fresh"), "entry.json")), true, "unfinished manual run kept");

    // Scheduled finished runs: scheduled-2026-09-01 pruned, 02 and 03 kept (separate from manual limit).
    assert.equal(await exists(snapDir(root, "scheduled-2026-09-01")), false, "oldest finished scheduled run pruned");
    assert.equal(await exists(join(snapDir(root, "scheduled-2026-09-02"), "entry.json")), true, "scheduled-02 kept");
    assert.equal(await exists(join(snapDir(root, "scheduled-2026-09-03"), "entry.json")), true, "scheduled-03 kept");

    // Scheduled runs are kept by count even over 30 days old.
    advanceDays(40);
    await store.ingest(cold("manual-later", [["codex", 8]], { generatedAt: nowIso() }));
    assert.equal(await exists(join(snapDir(root, "scheduled-2026-09-02"), "entry.json")), true, "scheduled runs ignore manual age limit");
    assert.equal(await exists(join(snapDir(root, "scheduled-2026-09-03"), "entry.json")), true);
  }, { snapshotRetention: retention });
});

test("per-host pruning keeps a host part with an active command or younger than 7 days while pruning another host", async () => {
  const active = new Set<string>(["run-1:host-queued"]);
  await withClockStore("2026-09-01T12:00:00.000Z", async ({ store, root, advanceDays, nowIso }) => {
    await store.ingest(cold("run-1", [["codex", 1]], { hostId: "host-done", generatedAt: nowIso() }));
    await store.ingest(cold("run-1", [["codex", 1]], { hostId: "host-queued", generatedAt: nowIso() }));

    // 31 days later: host-done is finished and over 30 days old, while host-queued still has an active command.
    advanceDays(31);
    await store.ingest(cold("trigger-1", [["codex", 2]], { generatedAt: nowIso() }));
    assert.equal(await exists(snapDir(root, "run-1", DATE, "host-done")), false, "finished host part pruned");
    assert.equal(await exists(join(snapDir(root, "run-1", DATE, "host-queued"), "entry.json")), true, "host with active command kept");

    // Once the command clears, the next prune prunes host-queued too.
    active.clear();
    await store.ingest(cold("trigger-2", [["codex", 3]], { generatedAt: nowIso() }));
    assert.equal(await exists(snapDir(root, "run-1", DATE, "host-queued")), false, "pruned once command clears");
  }, {
    hasActiveCommand: (runId, hostId) => active.has(`${runId}:${hostId}`),
  });
});

test("an active-command callback error protects that host part and logs the error", async () => {
  await withClockStore("2026-09-01T12:00:00.000Z", async ({ store, root, logs, advanceDays, nowIso }) => {
    await store.ingest(cold("run-1", [["codex", 1]], { generatedAt: nowIso() }));
    advanceDays(35);
    await store.ingest(cold("trigger", [["codex", 2]], { generatedAt: nowIso() }));
    assert.equal(await exists(join(snapDir(root, "run-1"), "entry.json")), true, "kept when command check fails");
    assert.ok(logs.some((line) => line.includes("Could not check active commands for run run-1")), logs.join("\n"));
  }, {
    hasActiveCommand: (runId) => {
      if (runId === "run-1") throw new Error("queue unavailable");
      return false;
    },
  });
});

test("maxManualRuns=0 prunes finished runs without pruning the newly created run itself", async () => {
  await withClockStore("2026-09-01T12:00:00.000Z", async ({ store, root, advanceDays, nowIso }) => {
    await store.ingest(cold("old", [["codex", 1]], { generatedAt: nowIso() }));
    advanceDays(8);
    await store.ingest(cold("brand-new", [["codex", 2]], { generatedAt: nowIso() }));
    assert.equal(await exists(snapDir(root, "old")), false);
    assert.equal(await exists(join(snapDir(root, "brand-new"), "entry.json")), true);
  }, { snapshotRetention: { finishedAgeMs: 0, maxManualRuns: 0 } });
});

test("creating an undo run or skipping an empty scheduled date does not trigger pruning", async () => {
  await withClockStore("2026-09-01T12:00:00.000Z", async ({ store, root, advanceDays, nowIso }) => {
    await store.ingest(cold("old-run", [["codex", 1]], { date: "2026-09-09", generatedAt: nowIso() }));
    await store.ingest(cold("to-revert", [["codex", 2]], { date: DATE, generatedAt: nowIso() }));
    await store.ingest(cold("conflict", [["codex", 3]], { date: DATE, generatedAt: nowIso() }));

    // 35 days later: old-run is eligible for pruning.
    advanceDays(35);
    // Scheduled write to an empty date skips capture and must not prune.
    await store.ingest(cold("scheduled-2026-09-12", [["codex", 1]], { date: "2026-09-12", generatedAt: nowIso() }), { scheduled: true });
    assert.equal(await exists(join(snapDir(root, "old-run", "2026-09-09"), "entry.json")), true, "empty scheduled write did not prune");

    // Forced revert creates an undo: run and must not trigger pruning.
    const reverted = await store.revert("to-revert", { hostIds: [HOST], force: true });
    assert.equal(reverted.undoRunIds.length, 1);
    assert.equal(await exists(join(snapDir(root, "old-run", "2026-09-09"), "entry.json")), true, "undo run creation did not prune");

    // Stopping an unknown undo: run creates its run.json in stopRun and must not trigger pruning either.
    await store.revert("undo:missing:2026-09-01T00:00:00.000Z", { hostIds: [HOST] });
    assert.equal(await exists(join(snapDir(root, "old-run", "2026-09-09"), "entry.json")), true, "undo stopRun did not prune");
  });
});

test("interrupted prune is safe for immediate revert/list and finished by the next prune without touching a replacement capture (R3-3)", async (t) => {
  await withClockStore("2026-09-01T12:00:00.000Z", async ({ store, root, advanceDays, nowIso }) => {
    await store.ingest(cold("seed", [["codex", 1]], { date: "2026-09-10", generatedAt: nowIso() }));
    await store.ingest(cold("seed", [["codex", 1]], { date: "2026-09-11", generatedAt: nowIso() }));
    await store.ingest(cold("run-a", [["codex", 2]], { date: "2026-09-10", generatedAt: nowIso() }));
    await store.ingest(cold("run-a", [["codex", 2]], { date: "2026-09-11", generatedAt: nowIso() }));

    advanceDays(35);

    // Simulate a crash partway through pruning run-a: fail rm on 2026-09-10 and 2026-09-11 after host.json commits.
    const originalRm = fs.rm;
    const deletedPaths: string[] = [];
    const rmMock = t.mock.method(fs, "rm", async (target: import("node:fs").PathLike, options?: import("node:fs").RmOptions) => {
      const path = String(target);
      deletedPaths.push(path);
      if (path.includes(snapshotRunFolder("run-a")) && (path.endsWith("2026-09-10") || path.endsWith("2026-09-11/entry.json"))) {
        throw Object.assign(new Error("simulated crash"), { code: "EIO" });
      }
      return originalRm(target, options);
    });
    syncBuiltinESMExports();
    try {
      await store.ingest(cold("trigger-crash", [["codex", 3]], { date: "2026-09-12", generatedAt: nowIso() }));
    } finally {
      rmMock.mock.restore();
      syncBuiltinESMExports();
    }

    // Confirm deletion order: entry.json of 2026-09-10 was deleted before its directory failed.
    const entryDel = deletedPaths.findIndex((path) => path.endsWith("2026-09-10/entry.json"));
    const dirDel = deletedPaths.findIndex((path) => path.endsWith("2026-09-10"));
    assert.ok(entryDel >= 0 && dirDel > entryDel, "entry.json deleted before date dir");
    // 2026-09-11 still has its entry.json and cap-1 on disk, while host.json already lists both in prunedDates.
    assert.equal(await exists(join(snapDir(root, "run-a", "2026-09-11"), "entry.json")), true);
    const hostAfterCrash = await readJsonFile(join(hostDir(root, "run-a"), "host.json"));
    assert.deepEqual(hostAfterCrash.prunedDates, ["2026-09-10", "2026-09-11"]);

    // List immediately before any next prune: both dates appear in prunedDates, not in dates.
    const listed = (await store.listSnapshots()).runs.find((run) => run.runId === "run-a")!;
    assert.deepEqual(listed.hosts[0].dates, []);
    assert.deepEqual(listed.hosts[0].prunedDates, ["2026-09-10", "2026-09-11"]);

    // A replacement capture lands for 2026-09-10 before the next prune.
    await store.ingest(cold("run-a", [["codex", 4]], { date: "2026-09-10", generatedAt: nowIso() }));
    assert.equal(await exists(join(snapDir(root, "run-a", "2026-09-10"), "entry.json")), true);
    assert.deepEqual((await readJsonFile(join(hostDir(root, "run-a"), "host.json"))).prunedDates, ["2026-09-11"]);

    // Next prune finishes deleting leftover 2026-09-11 without touching the replacement capture for 2026-09-10.
    await store.ingest(cold("trigger-finish", [["codex", 5]], { date: "2026-09-12", generatedAt: nowIso() }));
    assert.equal(await exists(snapDir(root, "run-a", "2026-09-11")), false, "leftover pruned dir finished");
    assert.equal(await exists(join(snapDir(root, "run-a", "2026-09-10"), "entry.json")), true, "replacement capture kept");

    // Reverting run-a restores 2026-09-10 cleanly and reports 2026-09-11 as missing.
    const reverted = await store.revert("run-a", { hostIds: [HOST] });
    assert.deepEqual(reverted.restored, [{ hostId: HOST, date: "2026-09-10" }]);
    assert.deepEqual(reverted.missing, [{ hostId: HOST, date: "2026-09-11" }]);
  });
});

test("reverting immediately after an interrupted prune reports pruned dates as missing without touching live files (R3-3)", async (t) => {
  await withClockStore("2026-09-01T12:00:00.000Z", async ({ store, root, advanceDays, nowIso }) => {
    await store.ingest(cold("seed", [["codex", 1]], { generatedAt: nowIso() }));
    await store.ingest(cold("run-a", [["codex", 2]], { generatedAt: nowIso() }));
    advanceDays(35);

    const originalRm = fs.rm;
    const rmMock = t.mock.method(fs, "rm", async (target: import("node:fs").PathLike, options?: import("node:fs").RmOptions) => {
      if (String(target).includes(snapshotRunFolder("run-a"))) throw Object.assign(new Error("crash"), { code: "EIO" });
      return originalRm(target, options);
    });
    syncBuiltinESMExports();
    try {
      await store.ingest(cold("trigger", [["codex", 3]], { date: "2026-09-12", generatedAt: nowIso() }));
    } finally {
      rmMock.mock.restore();
      syncBuiltinESMExports();
    }

    // entry.json is still on disk, yet host.json already committed DATE to prunedDates.
    assert.equal(await exists(join(snapDir(root, "run-a"), "entry.json")), true);
    const reverted = await store.revert("run-a", { hostIds: [HOST] });
    assert.deepEqual(reverted.restored, []);
    assert.deepEqual(reverted.missing, [{ hostId: HOST, date: DATE }]);
    assert.equal(await exists(join(root, HOST, "2026", "09", "10", ".pending")), false);
    assert.equal((await readJsonFile(join(root, HOST, "2026", "09", "10", "raw.json"))).runId, "run-a");
  });
});

test("two prunes of a reactivated host part keep both sets of dates in missing, and tombstone expires 30 days after the last prune", async () => {
  await withClockStore("2026-09-01T12:00:00.000Z", async ({ store, root, logs, advanceDays, nowIso }) => {
    await store.ingest(cold("run-a", [["codex", 1]], { date: "2026-09-10", generatedAt: nowIso() }));

    // Day 35: first prune deletes 2026-09-10.
    advanceDays(35);
    await store.ingest(cold("t1", [["codex", 2]], { date: "2026-09-15", generatedAt: nowIso() }));
    assert.deepEqual((await readJsonFile(join(hostDir(root, "run-a"), "host.json"))).prunedDates, ["2026-09-10"]);

    // Day 45: late chunk for 2026-09-11 reactivates run-a; it must not be treated as a tombstone.
    advanceDays(10);
    await store.ingest(cold("run-a", [["codex", 3]], { date: "2026-09-11", generatedAt: nowIso() }));
    assert.ok(logs.some((line) => line.includes("Snapshot of run run-a on my-laptop was pruned at")), logs.join("\n"));

    // Day 70 (35 days after first prunedAt, only 25 after reactivation): run-a is still active, not removed!
    advanceDays(25);
    await store.ingest(cold("t2", [["codex", 4]], { date: "2026-09-15", generatedAt: nowIso() }));
    assert.equal(await exists(join(snapDir(root, "run-a", "2026-09-11"), "entry.json")), true);

    // Day 76 (31 days after reactivation): second prune deletes 2026-09-11 and keeps BOTH dates in prunedDates.
    advanceDays(6);
    await store.ingest(cold("t3", [["codex", 5]], { date: "2026-09-15", generatedAt: nowIso() }));
    assert.equal(await exists(snapDir(root, "run-a", "2026-09-11")), false);
    assert.deepEqual((await readJsonFile(join(hostDir(root, "run-a"), "host.json"))).prunedDates, ["2026-09-10", "2026-09-11"]);

    // Day 105 (29 days after second prunedAt): tombstone still exists; listSnapshots shows both pruned dates.
    advanceDays(29);
    await store.ingest(cold("t4", [["codex", 6]], { date: "2026-09-15", generatedAt: nowIso() }));
    assert.equal(await exists(runDir(root, "run-a")), true);
    const listed = (await store.listSnapshots()).runs.find((run) => run.runId === "run-a")!;
    assert.deepEqual(listed.hosts[0].prunedDates, ["2026-09-10", "2026-09-11"]);

    // Day 106 (30 days after second prunedAt): tombstone expires and run folder is removed.
    advanceDays(1);
    await store.ingest(cold("t5", [["codex", 7]], { date: "2026-09-15", generatedAt: nowIso() }));
    assert.equal(await exists(runDir(root, "run-a")), false, "tombstone removed after 30 days");

    // Late chunk arriving after tombstone expiry starts a new run record and logs it.
    logs.length = 0;
    await store.ingest(cold("run-a", [["codex", 8]], { date: "2026-09-12", generatedAt: "2026-09-01T12:00:00.000Z" }));
    assert.equal(await exists(join(runDir(root, "run-a"), "run.json")), true);
    assert.ok(logs.some((line) => line.includes("unknown or expired run run-a")), logs.join("\n"));
  });
});

test("reverted host deletes restored captured files once finished, keeps unrestored entries and stop markers 30 days after revertedAt", async () => {
  await withClockStore("2026-09-01T12:00:00.000Z", async ({ store, root, advanceDays, nowIso }) => {
    await store.ingest(cold("seed", [["codex", 1]], { date: "2026-09-10", generatedAt: nowIso() }));
    await store.ingest(cold("seed", [["codex", 1]], { date: "2026-09-11", generatedAt: nowIso() }));
    await store.ingest(cold("run-a", [["codex", 2]], { date: "2026-09-10", generatedAt: nowIso() }));
    await store.ingest(cold("run-a", [["codex", 2]], { date: "2026-09-11", generatedAt: nowIso() }));
    // Newer write on 2026-09-11 so skipConflicts leaves it unrestored.
    await store.ingest(cold("newer", [["codex", 3]], { date: "2026-09-11", generatedAt: nowIso() }));

    // Revert run-a on day 5 with skipConflicts (restores 09-10, leaves 09-11 unrestored).
    advanceDays(5);
    const reverted = await store.revert("run-a", { hostIds: [HOST], skipConflicts: true });
    assert.deepEqual(reverted.restored, [{ hostId: HOST, date: "2026-09-10" }]);
    assert.deepEqual(reverted.skipped.map((c) => c.date), ["2026-09-11"]);

    // Revert a run with no captures on day 5 too.
    await store.revert("ghost-run", { hostIds: [HOST] });
    assert.equal(await exists(join(runDir(root, "ghost-run"), "run.json")), true);

    // Day 12 (7 days after run-a's lastWriteAt & revertedAt): part is finished, < 30 days after revertedAt.
    advanceDays(7);
    await store.ingest(cold("t1", [["codex", 4]], { date: "2026-09-15", generatedAt: nowIso() }));
    // Restored date's cap-1 is deleted, entry.json stays; unrestored date keeps cap-1 and entry.json!
    assert.equal(await exists(join(snapDir(root, "run-a", "2026-09-10"), "cap-1")), false, "restored cap-1 deleted");
    assert.equal(await exists(join(snapDir(root, "run-a", "2026-09-10"), "entry.json")), true, "restored entry.json kept");
    assert.equal(await exists(join(snapDir(root, "run-a", "2026-09-11"), "cap-1")), true, "unrestored cap-1 kept");
    assert.equal(await exists(join(hostDir(root, "run-a"), "reverted.json")), true);
    assert.equal(await exists(join(hostDir(root, "ghost-run"), "reverted.json")), true);

    // Day 34 (29 days after revertedAt): still kept even though maxManualRuns is 0!
    advanceDays(22);
    await store.ingest(cold("t2", [["codex", 5]], { date: "2026-09-15", generatedAt: nowIso() }));
    assert.equal(await exists(join(snapDir(root, "run-a", "2026-09-11"), "cap-1")), true, "still kept at 29 days");
    assert.equal(await exists(runDir(root, "ghost-run")), true, "ghost-run kept at 29 days");

    // Day 35 (30 days after revertedAt): ghost-run is removed; run-a's unrestored 09-11 is pruned into prunedDates.
    advanceDays(1);
    await store.ingest(cold("t3", [["codex", 6]], { date: "2026-09-15", generatedAt: nowIso() }));
    assert.equal(await exists(runDir(root, "ghost-run")), false, "ghost-run removed at 30 days");
    assert.equal(await exists(snapDir(root, "run-a", "2026-09-11")), false, "unrestored 09-11 pruned at 30 days");
    assert.deepEqual((await readJsonFile(join(hostDir(root, "run-a"), "host.json"))).prunedDates, ["2026-09-11"]);

    // Day 65 (30 days after run-a's prunedAt): run-a folder is removed too.
    advanceDays(30);
    await store.ingest(cold("t4", [["codex", 7]], { date: "2026-09-15", generatedAt: nowIso() }));
    assert.equal(await exists(runDir(root, "run-a")), false, "run-a removed 30 days after pruning unrestored date");
  }, { snapshotRetention: { maxManualRuns: 0 } });
});

test("reverted host with only restored dates removes its folder 30 days after revertedAt, unless an active undo run still references it", async () => {
  await withClockStore("2026-09-01T12:00:00.000Z", async ({ store, root, advanceDays, nowIso }) => {
    await store.ingest(cold("seed", [["codex", 1]], { date: "2026-09-10", generatedAt: nowIso() }));
    await store.ingest(cold("run-a", [["codex", 2]], { date: "2026-09-10", generatedAt: nowIso() }));
    await store.ingest(cold("run-a", [["codex", 2]], { date: "2026-09-11", generatedAt: nowIso() }));
    await store.ingest(cold("newer", [["codex", 3]], { date: "2026-09-11", generatedAt: nowIso() }));

    // Day 0: skipConflicts revert sets revertedAt = Day 0 (restores 09-10).
    await store.revert("run-a", { hostIds: [HOST], skipConflicts: true });

    // Day 20: forced revert restores 09-11 and creates an undo run at Day 20.
    advanceDays(20);
    const forced = await store.revert("run-a", { hostIds: [HOST], force: true });
    assert.equal(forced.undoRunIds.length, 1);
    const undoId = forced.undoRunIds[0];

    // Day 31: run-a's revertedAt is 31 days old, but undoId is only 11 days old (still active!).
    advanceDays(11);
    await store.ingest(cold("t1", [["codex", 4]], { date: "2026-09-15", generatedAt: nowIso() }));
    // run-a's cap-1 files are deleted, yet its entry.json stays so reverting undoId still sees source === "current"!
    assert.equal(await exists(join(snapDir(root, "run-a", "2026-09-11"), "cap-1")), false);
    assert.equal(await exists(join(snapDir(root, "run-a", "2026-09-11"), "entry.json")), true);

    // Reverting undoId succeeds cleanly (not skipped as superseded!).
    const undone = await store.revert(undoId, { hostIds: [HOST] });
    assert.deepEqual(undone.restored, [{ hostId: HOST, date: "2026-09-11" }]);
    assert.deepEqual(undone.skipped, []);

    // Now that undoId is reverted (not active), the next prune removes run-a!
    await store.ingest(cold("t2", [["codex", 5]], { date: "2026-09-15", generatedAt: nowIso() }));
    assert.equal(await exists(runDir(root, "run-a")), false, "run-a removed once undo run is no longer active");
  });
});

test("journaled reverts and their undo runs are never pruned, and an unreadable journal aborts pruning", async () => {
  await withClockStore("2026-09-01T12:00:00.000Z", async ({ store, root, logs, advanceDays, nowIso }) => {
    await store.ingest(cold("seed", [["codex", 1]], { date: DATE, generatedAt: nowIso() }));
    await store.ingest(cold("run-j", [["codex", 2]], { date: DATE, generatedAt: nowIso() }));
    await store.ingest(cold("newer", [["codex", 3]], { date: DATE, generatedAt: nowIso() }));
    const forced = await store.revert("run-j", { hostIds: [HOST], force: true });
    const undoId = forced.undoRunIds[0];

    // Place run-j in reverts.json (simulating an unfinished revert).
    await writeFile(join(root, ".snapshots", "reverts.json"), JSON.stringify({
      reverts: [{ runId: "run-j", hostIds: [HOST], skipConflicts: false, force: true, attempts: 1 }],
    }));

    advanceDays(80);
    await store.ingest(cold("t1", [["codex", 4]], { date: "2026-09-15", generatedAt: nowIso() }));
    assert.equal(await exists(join(snapDir(root, "run-j"), "cap-1")), true, "journaled run untouched");
    assert.equal(await exists(join(snapDir(root, undoId), "entry.json")), true, "undo run of journaled run untouched");

    // Corrupt reverts.json before t1 ages out: pruning must abort without pruning t1.
    advanceDays(40);
    await writeFile(join(root, ".snapshots", "reverts.json"), "{bad json");
    logs.length = 0;
    await store.ingest(cold("t2", [["codex", 5]], { date: "2026-09-15", generatedAt: nowIso() }));
    assert.equal(await exists(join(snapDir(root, "t1", "2026-09-15"), "entry.json")), true, "unreadable journal aborts pruning");
    assert.ok(logs.some((line) => line.includes("unreadable revert journal")), logs.join("\n"));
  });
});

test("tombstone of a run pruned then reverted stays until 30 days after the later revertedAt, and empty abandoned undo runs are cleaned up", async () => {
  await withClockStore("2026-09-01T12:00:00.000Z", async ({ store, root, advanceDays, nowIso }) => {
    await store.ingest(cold("run-a", [["codex", 1]], { date: DATE, generatedAt: nowIso() }));
    // Day 35: run-a is pruned (prunedAt = Day 35).
    advanceDays(35);
    await store.ingest(cold("t1", [["codex", 2]], { date: "2026-09-15", generatedAt: nowIso() }));
    assert.deepEqual((await readJsonFile(join(hostDir(root, "run-a"), "host.json"))).prunedDates, [DATE]);

    // Day 50: run-a is reverted (revertedAt = Day 50, later than prunedAt = Day 35).
    advanceDays(15);
    const reverted = await store.revert("run-a", { hostIds: [HOST] });
    assert.deepEqual(reverted.missing, [{ hostId: HOST, date: DATE }]);

    // Day 70 (35 days after prunedAt, only 20 days after revertedAt): must stay!
    advanceDays(20);
    await store.ingest(cold("t2", [["codex", 3]], { date: "2026-09-15", generatedAt: nowIso() }));
    assert.equal(await exists(runDir(root, "run-a")), true, "kept until 30 days after revertedAt");

    // Also create an empty undo run folder (as left by dropUndoDate after abandon).
    const emptyUndo = "undo:old:2026-09-01T00:00:00.000Z";
    await mkdir(hostDir(root, emptyUndo), { recursive: true });
    await writeFile(join(runDir(root, emptyUndo), "run.json"), JSON.stringify({ runId: emptyUndo, createdAt: "2026-09-01T00:00:00.000Z", scheduled: false }));
    await writeFile(join(hostDir(root, emptyUndo), "host.json"), JSON.stringify({ lastWriteAt: "2026-09-01T00:00:00.000Z" }));

    // Day 80 (30 days after revertedAt): run-a and emptyUndo are both removed!
    advanceDays(10);
    await store.ingest(cold("t3", [["codex", 4]], { date: "2026-09-15", generatedAt: nowIso() }));
    assert.equal(await exists(runDir(root, "run-a")), false, "run-a removed 30 days after revertedAt");
    assert.equal(await exists(runDir(root, emptyUndo)), false, "empty abandoned undo run removed");
  });
});

test("refill holds outside the rolling window are pruned, and in-window holds stay", async () => {
  await withClockStore("2026-09-20T12:00:00.000Z", async ({ store, root, logs, nowIso }) => {
    const holdsDir = join(root, ".snapshots", "holds");
    await mkdir(holdsDir, { recursive: true });
    await writeFile(join(holdsDir, "host-mixed.json"), JSON.stringify({ dates: ["2026-09-01", "2026-09-10", "2026-09-15"] }));
    await writeFile(join(holdsDir, "host-all-old.json"), JSON.stringify({ dates: ["2026-08-01", "2026-09-09"] }));
    await writeFile(join(holdsDir, "host-corrupt.json"), "{bad");

    await store.ingest(cold("trigger", [["codex", 1]], { generatedAt: nowIso() }));

    assert.deepEqual(await readJsonFile(join(holdsDir, "host-mixed.json")), { dates: ["2026-09-10", "2026-09-15"] });
    assert.equal(await exists(join(holdsDir, "host-all-old.json")), false, "empty hold file removed");
    assert.equal(await exists(join(holdsDir, "host-corrupt.json")), true, "corrupt hold file untouched");
    assert.ok(logs.some((line) => line.includes("Could not prune refill hold")), logs.join("\n"));
    assert.ok(logs.some((line) => line.includes("3 hold(s)")), logs.join("\n"));
  }, {
    holdWindowStart: () => "2026-09-10",
  });
});

test("prune errors on one corrupt run do not stop pruning healthy runs, and hard links inside .snapshots are not double-counted in logged size", async () => {
  await withClockStore("2026-09-01T12:00:00.000Z", async ({ store, root, logs, advanceDays, nowIso }) => {
    await store.ingest(cold("healthy-old", [["codex", 1]], { generatedAt: nowIso() }));
    // Add a corrupt run folder and a run with a corrupt host.json.
    const badRunDir = runDir(root, "corrupt-run");
    await mkdir(badRunDir, { recursive: true });
    await writeFile(join(badRunDir, "run.json"), "{not json");
    const badHostRun = runDir(root, "bad-host-run");
    await mkdir(join(badHostRun, "hosts", HOST), { recursive: true });
    await writeFile(join(badHostRun, "run.json"), JSON.stringify({ runId: "bad-host-run", createdAt: nowIso(), scheduled: false }));
    await writeFile(join(badHostRun, "hosts", HOST, "host.json"), "{not json");

    advanceDays(35);
    logs.length = 0;
    await store.ingest(cold("trigger", [["codex", 2]], { generatedAt: nowIso() }));

    assert.equal(await exists(snapDir(root, "healthy-old")), false, "healthy run still pruned");
    assert.equal(await exists(badRunDir), true, "corrupt run skipped");
    assert.equal(await exists(badHostRun), true, "run with corrupt host skipped");
    assert.ok(logs.some((line) => line.includes("Skipping snapshot run")), logs.join("\n"));
    assert.ok(logs.some((line) => line.includes("Skipping snapshot host")), logs.join("\n"));

    // Verify hard-link deduplication: create a 4096-byte file inside .snapshots, measure size, then add a hard link to
    // the exact same inode and verify the logged size stays identical (only changing by the next trigger run's own files).
    const payloadA = join(root, ".snapshots", "dedup-a.bin");
    const payloadB = join(root, ".snapshots", "dedup-b.bin");
    await writeFile(payloadA, "x".repeat(4096));
    logs.length = 0;
    await store.ingest(cold("size-check-1", [["codex", 3]], { date: "2026-09-12", generatedAt: nowIso() }));
    const sizeBefore = Number(/\.snapshots size (\d+) bytes/.exec(logs.find((line) => line.includes(".snapshots size")) ?? "")?.[1]);
    assert.ok(sizeBefore >= 4096, logs.join("\n"));

    await link(payloadA, payloadB);
    logs.length = 0;
    // Another run with identical byte sizes on an empty date so the delta is strictly the new run's metadata, never +4096.
    await store.ingest(cold("size-check-2", [["codex", 3]], { date: "2026-09-13", generatedAt: nowIso() }));
    const sizeWithLink = Number(/\.snapshots size (\d+) bytes/.exec(logs.find((line) => line.includes(".snapshots size")) ?? "")?.[1]);
    await rm(payloadB);
    logs.length = 0;
    await store.ingest(cold("size-check-3", [["codex", 3]], { date: "2026-09-14", generatedAt: nowIso() }));
    const sizeWithoutLink = Number(/\.snapshots size (\d+) bytes/.exec(logs.find((line) => line.includes(".snapshots size")) ?? "")?.[1]);

    const deltaWithLink = sizeWithLink - sizeBefore;
    const deltaWithoutLink = sizeWithoutLink - sizeWithLink;
    assert.equal(deltaWithLink, deltaWithoutLink, `hard link must not add 4096 bytes: before=${sizeBefore}, withLink=${sizeWithLink}, withoutLink=${sizeWithoutLink}`);
  });
});

test("a cold command admitted between the prune scan and retirement commit (or in flight) protects its snapshot", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "quota-dashboard-prune-race-"));
  let current = Date.parse("2026-09-01T12:00:00.000Z");
  const remoteHosts = new RemoteHostStore({ directory: join(root, ".remote-hosts"), now: () => current });
  await remoteHosts.recordContact({
    schemaVersion: REMOTE_SCHEMA_VERSION,
    hostId: HOST,
    publisherId: "p1",
    sequence: 1,
    sentAt: new Date(current).toISOString(),
    timezone: "UTC",
  }, null);
  let beforeRetirement: (() => Promise<void>) | null = null;
  const store = new FilesystemUsageStore({
    dataRoot: root,
    now: () => new Date(current),
    log: () => undefined,
    hasActiveCommand: (runId, hostId) => remoteHosts.hasActiveColdCommand(hostId, runId),
    withCommandAdmission: async (hostId, run) => {
      if (beforeRetirement) {
        const hook = beforeRetirement;
        beforeRetirement = null;
        await hook();
      }
      return remoteHosts.withAdmission(hostId, run);
    },
  });
  try {
    await store.ingest(cold("race-run", [["codex", 1]], { generatedAt: new Date(current).toISOString() }));
    current += 35 * DAY_MS;

    // 1. Admit a cold command strictly after the prune scan (host.finished is already true) and before retirement commits.
    let admittedAfterScan = false;
    beforeRetirement = async () => {
      admittedAfterScan = true;
      const enq = await remoteHosts.enqueue(HOST, {
        requestId: "race-run",
        category: "cold",
        from: DATE,
        to: DATE,
        mode: "offline",
      });
      assert.equal(enq.result, "queued");
      assert.equal(remoteHosts.hasActiveColdCommand(HOST, "race-run"), true);
    };
    await store.ingest(cold("trigger-1", [["codex", 3]], { date: "2026-09-12", generatedAt: new Date(current).toISOString() }));
    assert.equal(admittedAfterScan, true);
    assert.equal(await exists(join(snapDir(root, "race-run"), "entry.json")), true, "snapshot kept when command admitted after scan");

    // 2. Command whose queue write is in flight when retirement arrives: prune waits for the write, then sees the command.
    await remoteHosts.removeRun(HOST, "race-run");
    let releaseQueueWrite!: () => void;
    const queueWritePaused = new Promise<void>((resolve) => { releaseQueueWrite = resolve; });
    let hitQueueWrite!: () => void;
    const reachedQueueWrite = new Promise<void>((resolve) => { hitQueueWrite = resolve; });
    const originalRename = fs.rename;
    const queueWriteMock = t.mock.method(fs, "rename", async (from: import("node:fs").PathLike, to: import("node:fs").PathLike) => {
      if (String(to) === join(root, ".remote-hosts", `${HOST}.json`)) {
        hitQueueWrite();
        await queueWritePaused;
      }
      return originalRename(from, to);
    });
    syncBuiltinESMExports();
    try {
      const enqueueInFlight = remoteHosts.enqueue(HOST, {
        requestId: "race-run",
        category: "cold",
        from: DATE,
        to: DATE,
        mode: "offline",
      });
      await reachedQueueWrite;
      assert.equal(remoteHosts.hasActiveColdCommand(HOST, "race-run"), false, "command not yet in memory while write is in flight");
      let pruneFinished = false;
      const prunePromise = store.ingest(cold("trigger-inflight", [["codex", 5]], { date: "2026-09-14", generatedAt: new Date(current).toISOString() }))
        .then((res) => { pruneFinished = true; return res; });
      await new Promise((resolve) => setTimeout(resolve, 30));
      assert.equal(pruneFinished, false, "prune waits for in-flight cold command admission");
      releaseQueueWrite();
      await Promise.all([enqueueInFlight, prunePromise]);
    } finally {
      queueWriteMock.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal(remoteHosts.hasActiveColdCommand(HOST, "race-run"), true);
    assert.equal(await exists(join(snapDir(root, "race-run"), "entry.json")), true, "snapshot kept when enqueue write was in flight");

    // 3. Retirement paused mid-host.json rename: enqueue waits until retirement commits.
    await remoteHosts.removeRun(HOST, "race-run");
    let enqueueResolved = false;
    let releaseRename!: () => void;
    const renamePaused = new Promise<void>((resolve) => { releaseRename = resolve; });
    let hitRename!: () => void;
    const reachedRename = new Promise<void>((resolve) => { hitRename = resolve; });
    const renameMock = t.mock.method(fs, "rename", async (from: import("node:fs").PathLike, to: import("node:fs").PathLike) => {
      if (String(to) === join(hostDir(root, "race-run"), "host.json")) {
        hitRename();
        await renamePaused;
      }
      return originalRename(from, to);
    });
    syncBuiltinESMExports();
    let enqueuePromise!: Promise<unknown>;
    try {
      const triggerPromise = store.ingest(cold("trigger-2", [["codex", 4]], { date: "2026-09-13", generatedAt: new Date(current).toISOString() }));
      await reachedRename;
      enqueuePromise = remoteHosts.enqueue(HOST, {
        requestId: "race-run",
        category: "cold",
        from: DATE,
        to: DATE,
        mode: "offline",
      }).then((res) => { enqueueResolved = true; return res; });
      await new Promise((resolve) => setTimeout(resolve, 30));
      assert.equal(enqueueResolved, false, "enqueue must wait until retirement commits");
      assert.equal(remoteHosts.hasActiveColdCommand(HOST, "race-run"), false);
      releaseRename();
      await Promise.all([triggerPromise, enqueuePromise]);
    } finally {
      renameMock.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal(enqueueResolved, true);
    assert.deepEqual((await readJsonFile(join(hostDir(root, "race-run"), "host.json"))).prunedDates, [DATE]);
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("abandoned source entry referenced by an active undo run is kept past revertedAt so the undo still restores", async (t) => {
  await withClockStore("2026-09-01T12:00:00.000Z", async ({ store, root, advanceDays, nowIso }) => {
    await store.ingest(cold("seed", [["codex", 1]], { date: "2026-09-10", generatedAt: nowIso() }));
    await store.ingest(cold("seed", [["codex", 1]], { date: "2026-09-11", generatedAt: nowIso() }));
    await store.ingest(cold("run-a", [["codex", 2]], { date: "2026-09-10", generatedAt: nowIso() }));
    await store.ingest(cold("run-a", [["codex", 2]], { date: "2026-09-11", generatedAt: nowIso() }));
    await store.ingest(cold("newer", [["codex", 3]], { date: "2026-09-11", generatedAt: nowIso() }));

    // Day 0: stop run-a with skipConflicts (sets revertedAt = Day 0, restores 09-10, leaves 09-11).
    await store.revert("run-a", { hostIds: [HOST], skipConflicts: true });

    // Day 25: forced revert of 09-11 fails right after swapping the marker (before writing revertPhase: "done"), then is abandoned.
    advanceDays(25);
    const originalRename = fs.rename;
    const failFinish = t.mock.method(fs, "rename", async (from: import("node:fs").PathLike, to: import("node:fs").PathLike) => {
      if (String(to) === join(snapDir(root, "run-a", "2026-09-11"), "entry.json") && String(from).includes(".tmp-")) {
        const text = await readFile(from, "utf8");
        if (text.includes('"revertPhase":"done"')) throw Object.assign(new Error("crash"), { code: "EIO" });
      }
      return originalRename(from, to);
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(store.revert("run-a", { hostIds: [HOST], force: true }), /crash/);
    } finally {
      failFinish.mock.restore();
      syncBuiltinESMExports();
    }
    const abandoned = await store.abandonRevert("run-a");
    assert.deepEqual(abandoned.abandoned, [{ hostId: HOST, date: "2026-09-11" }]);
    const sourceEntry = await readJsonFile(join(snapDir(root, "run-a", "2026-09-11"), "entry.json"));
    assert.equal(sourceEntry.revertPhase, "abandoned");
    const undoId = sourceEntry.forced.undoRunId as string;

    // Day 31: run-a's revertedAt is 31 days old, but undoId is only 6 days old (still active).
    advanceDays(6);
    await store.ingest(cold("trigger", [["codex", 4]], { date: "2026-09-15", generatedAt: nowIso() }));
    assert.equal(await exists(join(snapDir(root, "run-a", "2026-09-11"), "entry.json")), true, "abandoned source entry kept for active undo");

    // Reverting undoId without force succeeds cleanly rather than being skipped as superseded.
    const undone = await store.revert(undoId, { hostIds: [HOST] });
    assert.deepEqual(undone.restored, [{ hostId: HOST, date: "2026-09-11" }]);
    assert.deepEqual(undone.skipped, []);
  });
});

test("interrupted tombstone deletion hides the expired run immediately via atomic rename and cleans up .removing on the next prune", async (t) => {
  await withClockStore("2026-09-01T12:00:00.000Z", async ({ store, root, advanceDays, nowIso }) => {
    await store.revert("stop-only", { hostIds: [HOST] });
    advanceDays(35);

    const originalRm = fs.rm;
    const rmMock = t.mock.method(fs, "rm", async (target: import("node:fs").PathLike, options?: import("node:fs").RmOptions) => {
      if (String(target).includes(".removing")) throw Object.assign(new Error("delete interrupted"), { code: "EIO" });
      return originalRm(target, options);
    });
    syncBuiltinESMExports();
    try {
      await store.ingest(cold("t1", [["codex", 1]], { date: DATE, generatedAt: nowIso() }));
    } finally {
      rmMock.mock.restore();
      syncBuiltinESMExports();
    }

    // Already out of the live namespace and hidden from listSnapshots!
    assert.equal(await exists(runDir(root, "stop-only")), false);
    assert.equal((await store.listSnapshots()).runs.some((r) => r.runId === "stop-only"), false);
    assert.equal((await readdir(join(root, ".snapshots", ".removing"))).length, 1);

    // Even when the live revert journal is corrupt, the next prune still cleans up already-staged folders in .removing.
    const journalPath = join(root, ".snapshots", "reverts.json");
    await writeFile(journalPath, "{broken");
    await store.ingest(cold("t2", [["codex", 2]], { date: "2026-09-11", generatedAt: nowIso() }));
    assert.equal(await exists(join(root, ".snapshots", ".removing")), false, ".removing cleaned up despite corrupt journal");
    await rm(journalPath, { force: true });
  });
});

test("after tombstone expiry, a same-date scheduled retry captures and logs expiry on every host, while pre-upgrade uncaptured writes keep legacy behavior", async () => {
  await withClockStore("2026-09-01T12:00:00.000Z", async ({ store, root, logs, advanceDays, nowIso }) => {
    const desk = "desk";
    const schedId = `scheduled-${DATE}`;
    await store.ingest(cold("seed", [["codex", 1]], { date: DATE, generatedAt: nowIso() }));
    await store.ingest(cold("seed", [["codex", 1]], { hostId: desk, date: DATE, generatedAt: nowIso() }));
    await store.ingest(cold(schedId, [["codex", 2]], { date: DATE, generatedAt: nowIso() }), { scheduled: true });
    await store.ingest(cold(schedId, [["codex", 2]], { hostId: desk, date: DATE, generatedAt: nowIso() }), { scheduled: true });
    assert.equal(await exists(join(snapDir(root, schedId, DATE, HOST), "entry.json")), true);
    assert.equal(await exists(join(snapDir(root, schedId, DATE, desk), "entry.json")), true);

    // Prune the scheduled run and let its tombstone expire on both hosts.
    advanceDays(8);
    await store.ingest(cold("trigger-prune", [["codex", 3]], { date: "2026-09-15", generatedAt: nowIso() }));
    assert.equal(await exists(snapDir(root, schedId, DATE, HOST)), false);
    assert.equal(await exists(snapDir(root, schedId, DATE, desk)), false);
    advanceDays(31);
    await store.ingest(cold("trigger-expire", [["codex", 4]], { date: "2026-09-15", generatedAt: nowIso() }));
    assert.equal(await exists(runDir(root, schedId)), false, "tombstone expired");

    // Ingest the same scheduled ID and date again on BOTH hosts: each must capture and log expiry.
    logs.length = 0;
    await store.ingest(cold(schedId, [["codex", 9]], { date: DATE, generatedAt: nowIso() }), { scheduled: true });
    await store.ingest(cold(schedId, [["codex", 9]], { hostId: desk, date: DATE, generatedAt: nowIso() }), { scheduled: true });
    assert.equal(await exists(join(snapDir(root, schedId, DATE, HOST), "entry.json")), true, "host 1 replacement snapshot captured");
    assert.equal(await exists(join(snapDir(root, schedId, DATE, desk), "entry.json")), true, "host 2 replacement snapshot captured");
    assert.ok(logs.some((line) => line.includes(`unknown or expired run ${schedId} on ${HOST}`)), logs.join("\n"));
    assert.ok(logs.some((line) => line.includes(`unknown or expired run ${schedId} on ${desk}`)), logs.join("\n"));

    // Legacy pre-upgrade uncaptured scheduled writes (no snapshotCaptured field):
    // 1. Complete legacy raw.json on an empty date, then retried after upgrade -> must not capture its own output.
    const legacyCompleteDate = "2026-09-20";
    const legacyCompleteId = `scheduled-${legacyCompleteDate}`;
    const legacyCompleteDir = join(root, HOST, "2026", "09", "20");
    await mkdir(legacyCompleteDir, { recursive: true });
    await writeFile(join(legacyCompleteDir, "raw.json"), JSON.stringify(cold(legacyCompleteId, [["codex", 5]], { date: legacyCompleteDate, generatedAt: nowIso() })));
    await store.ingest(cold(legacyCompleteId, [["codex", 5]], { date: legacyCompleteDate, generatedAt: nowIso() }), { scheduled: true });
    assert.equal(await exists(runDir(root, legacyCompleteId)), false, "complete legacy uncaptured write is not captured on retry");

    // 2. Interrupted legacy write (.pending + tool file, no raw.json, no snapshotCaptured), then retried -> must not capture partial output.
    const legacyPartialDate = "2026-09-21";
    const legacyPartialId = `scheduled-${legacyPartialDate}`;
    const legacyPartialDir = join(root, HOST, "2026", "09", "21");
    await mkdir(legacyPartialDir, { recursive: true });
    await writeFile(join(legacyPartialDir, "codex.json"), JSON.stringify({ schemaVersion: 2, toolId: "codex", date: legacyPartialDate, records: [] }));
    await writeFile(join(legacyPartialDir, ".pending"), JSON.stringify({ kind: "ingest", runId: legacyPartialId, generatedAt: nowIso(), category: "cold" }));
    await store.ingest(cold(legacyPartialId, [["codex", 6]], { date: legacyPartialDate, generatedAt: nowIso() }), { scheduled: true });
    assert.equal(await exists(runDir(root, legacyPartialId)), false, "interrupted legacy uncaptured write is not captured on retry");

    // 3. Pre-upgrade CAPTURED scheduled write (snapshot exists, but raw.json has no snapshotCaptured):
    // after pruning and tombstone expiry, retrying the same scheduled ID captures the pre-retry usage and logs expiry,
    // and the next prune cleans up legacy-expired.json once the new write carries snapshotCaptured.
    const legacyCapDate = "2026-09-22";
    const legacyCapId = `scheduled-${legacyCapDate}`;
    await store.ingest(cold("seed-legacy", [["codex", 1]], { date: legacyCapDate, generatedAt: nowIso() }));
    await store.ingest(cold(legacyCapId, [["codex", 7]], { date: legacyCapDate, generatedAt: nowIso() }), { scheduled: true });
    // Strip snapshotCaptured from raw.json to match a captured write created by the pre-upgrade base version.
    const legacyCapRawPath = join(root, HOST, "2026", "09", "22", "raw.json");
    const legacyCapRaw = await readJsonFile(legacyCapRawPath);
    delete legacyCapRaw.snapshotCaptured;
    await writeFile(legacyCapRawPath, JSON.stringify(legacyCapRaw));

    advanceDays(8);
    await store.ingest(cold("trigger-legacy-prune", [["codex", 3]], { date: "2026-09-25", generatedAt: nowIso() }));
    assert.equal(await exists(snapDir(root, legacyCapId, legacyCapDate, HOST)), false, "legacy scheduled snapshot pruned");
    advanceDays(31);
    await store.ingest(cold("trigger-legacy-expire", [["codex", 4]], { date: "2026-09-25", generatedAt: nowIso() }));
    assert.equal(await exists(runDir(root, legacyCapId)), false, "legacy scheduled tombstone expired");
    assert.equal(await exists(join(root, ".snapshots", "legacy-expired.json")), true, "legacy capture evidence preserved");

    logs.length = 0;
    await store.ingest(cold(legacyCapId, [["codex", 11]], { date: legacyCapDate, generatedAt: nowIso() }), { scheduled: true });
    assert.equal(await exists(join(snapDir(root, legacyCapId, legacyCapDate, HOST), "entry.json")), true, "expired legacy captured run recaptured");
    assert.ok(logs.some((line) => line.includes(`unknown or expired run ${legacyCapId} on ${HOST}`)), logs.join("\n"));
    const reverted = await store.revert(legacyCapId, { hostIds: [HOST] });
    assert.deepEqual(reverted.restored, [{ hostId: HOST, date: legacyCapDate }]);
    assert.equal((await readJsonFile(join(root, HOST, "2026", "09", "22", "codex.json"))).records[0].costUsd, 7, "reverted back to pre-retry legacy usage");

    // Once overwritten by a newer run, legacy-expired.json MUST stay while that newer run's snapshot can still restore
    // the unmarked legacy output. Reverting the overwrite brings back the legacy raw.json; once the refill hold expires,
    // retrying the legacy scheduled ID still captures and logs expiry.
    await store.ingest(cold("overwrite-legacy", [["codex", 12]], { date: legacyCapDate, generatedAt: nowIso() }));
    await store.ingest(cold("trigger-legacy-gc-kept", [["codex", 6]], { date: "2026-09-27", generatedAt: nowIso() }));
    assert.equal(await exists(join(root, ".snapshots", "legacy-expired.json")), true, "kept while overwrite-legacy snapshot can still restore unmarked output");

    // Revert overwrite-legacy (restores unmarked legacyCapId raw.json and adds refill hold), expire the hold, then retry.
    const undoneOverwrite = await store.revert("overwrite-legacy", { hostIds: [HOST] });
    assert.deepEqual(undoneOverwrite.restored, [{ hostId: HOST, date: legacyCapDate }]);
    await rm(join(root, ".snapshots", "holds", `${HOST}.json`), { force: true });
    // Expire legacyCapId's own previous revert tombstone before retrying.
    advanceDays(31);
    await store.ingest(cold("trigger-expire-reverted", [["codex", 7]], { date: "2026-09-28", generatedAt: nowIso() }));
    assert.equal(await exists(runDir(root, legacyCapId)), false);
    logs.length = 0;
    await store.ingest(cold(legacyCapId, [["codex", 13]], { date: legacyCapDate, generatedAt: nowIso() }), { scheduled: true });
    assert.equal(await exists(join(snapDir(root, legacyCapId, legacyCapDate, HOST), "entry.json")), true, "recaptured after newer run was reverted");
    assert.ok(logs.some((line) => line.includes(`unknown or expired run ${legacyCapId} on ${HOST}`)), logs.join("\n"));

    // Now overwrite with a new manual run, prune that manual run's snapshot so nothing can restore legacy output, and verify cleanup.
    await store.ingest(cold("final-overwrite", [["codex", 14]], { date: legacyCapDate, generatedAt: nowIso() }));
    advanceDays(35);
    await store.ingest(cold("trigger-legacy-gc-clean", [["codex", 8]], { date: "2026-09-29", generatedAt: nowIso() }));
    assert.equal(await exists(join(root, ".snapshots", "legacy-expired.json")), false, "legacy-expired.json removed once live date and all retained snapshots are clear");
  }, { snapshotRetention: { maxScheduledRuns: 0 } });
});

test("legacy capture evidence survives an active write that temporarily replaces .pending and then fails, and survives overwrite before expiry", async (t) => {
  await withClockStore("2026-09-01T12:00:00.000Z", async ({ store, root, logs, advanceDays, nowIso }) => {
    // Case A: legacy captured scheduled run overwritten by manual run B BEFORE A's tombstone expires.
    const dateA = "2026-09-10";
    const idA = `scheduled-${dateA}`;
    await store.ingest(cold("seed-a", [["codex", 1]], { date: dateA, generatedAt: nowIso() }));
    await store.ingest(cold(idA, [["codex", 2]], { date: dateA, generatedAt: nowIso() }), { scheduled: true });
    const rawAPath = join(root, HOST, "2026", "09", "10", "raw.json");
    const rawA = await readJsonFile(rawAPath);
    delete rawA.snapshotCaptured;
    await writeFile(rawAPath, JSON.stringify(rawA));

    // Prune A (tombstone stays), then overwrite dateA with manual run B while A's tombstone is still alive.
    advanceDays(8);
    await store.ingest(cold("manual-b", [["codex", 5]], { date: dateA, generatedAt: nowIso() }));
    assert.equal(await exists(snapDir(root, idA, dateA, HOST)), false);
    // Advance 31 days (A's tombstone expires, while B is refreshed/kept via maxManualRuns=50 and age 31? Wait: B is 31d old, so keep B under manualMaxAgeMs=60d).
    advanceDays(31);
    await store.ingest(cold("trigger-a-expire", [["codex", 6]], { date: "2026-09-15", generatedAt: nowIso() }));
    assert.equal(await exists(runDir(root, idA)), false, "A's tombstone expired");
    assert.equal(await exists(join(root, ".snapshots", "legacy-expired.json")), true, "evidence recorded because B's snapshot still holds A's unmarked raw.json");

    // Revert B (restores A's unmarked raw.json), drop hold, retry A -> must capture and log expiry!
    assert.deepEqual((await store.revert("manual-b", { hostIds: [HOST] })).restored, [{ hostId: HOST, date: dateA }]);
    await rm(join(root, ".snapshots", "holds", `${HOST}.json`), { force: true });
    logs.length = 0;
    await store.ingest(cold(idA, [["codex", 9]], { date: dateA, generatedAt: nowIso() }), { scheduled: true });
    assert.equal(await exists(join(snapDir(root, idA, dateA, HOST), "entry.json")), true, "A recaptured after B reverted");
    assert.ok(logs.some((line) => line.includes(`unknown or expired run ${idA} on ${HOST}`)), logs.join("\n"));

    // Case B: interrupted legacy captured scheduled run (.pending + codex.json, no raw.json) while a hot ingest
    // temporarily replaces .pending, pruning runs on another date, then the hot ingest fails and restores .pending.
    const dateB = "2026-09-11";
    const idB = `scheduled-${dateB}`;
    await store.ingest(cold("seed-b", [["codex", 1]], { date: dateB, generatedAt: nowIso() }));
    await store.ingest(cold(idB, [["codex", 3]], { date: dateB, generatedAt: nowIso() }), { scheduled: true });
    const dirB = join(root, HOST, "2026", "09", "11");
    await rm(join(dirB, "raw.json"));
    await writeFile(join(dirB, ".pending"), JSON.stringify({ kind: "ingest", runId: idB, generatedAt: nowIso(), category: "cold" }));
    advanceDays(8);
    await store.ingest(cold("prune-b", [["codex", 4]], { date: "2026-09-16", generatedAt: nowIso() }));
    advanceDays(31);

    // Pause a hot ingest on dateB right after it writes its own .pending and before its first usage rename, then fail it.
    let hitUsageRename!: () => void;
    const reachedUsageRename = new Promise<void>((resolve) => { hitUsageRename = resolve; });
    let releaseHot!: () => void;
    const hotPaused = new Promise<void>((resolve) => { releaseHot = resolve; });
    const originalRename = fs.rename;
    const renameMock = t.mock.method(fs, "rename", async (from: import("node:fs").PathLike, to: import("node:fs").PathLike) => {
      if (String(to) === join(dirB, "codex.json")) {
        hitUsageRename();
        await hotPaused;
        throw Object.assign(new Error("hot rename failed"), { code: "EIO" });
      }
      return originalRename(from, to);
    });
    syncBuiltinESMExports();
    try {
      const hotPromise = store.ingest({ ...cold("hot-tmp", [["codex", 99]], { date: dateB, generatedAt: nowIso() }), category: "hot" });
      await reachedUsageRename;
      // While hot-tmp owns .pending on dateB, trigger pruning on another date to expire idB's tombstone.
      await store.ingest(cold("expire-b", [["codex", 5]], { date: "2026-09-17", generatedAt: nowIso() }));
      assert.equal(await exists(runDir(root, idB)), false, "idB tombstone expired during hot write");
      // Also run a second prune while hot-tmp still owns .pending to exercise pruneLegacyExpired under active date lock.
      await store.ingest(cold("gc-during-hot", [["codex", 6]], { date: "2026-09-18", generatedAt: nowIso() }));
      releaseHot();
      await assert.rejects(hotPromise, /hot rename failed/);
    } finally {
      renameMock.mock.restore();
      syncBuiltinESMExports();
    }
    // hot-tmp restored idB's legacy .pending; retrying idB must capture and log expiry.
    logs.length = 0;
    await store.ingest(cold(idB, [["codex", 10]], { date: dateB, generatedAt: nowIso() }), { scheduled: true });
    assert.equal(await exists(join(snapDir(root, idB, dateB, HOST), "entry.json")), true, "idB recaptured after failed hot write restored .pending");
    assert.ok(logs.some((line) => line.includes(`unknown or expired run ${idB} on ${HOST}`)), logs.join("\n"));

    // Case C: hot write starts AFTER the initial dateLocks check, during hasUnmarkedLegacyOutput's raw.json read,
    // replaces .pending, and fails after pruning finishes (both tombstone expiry and pruneLegacyExpired cleanup).
    const dateC = "2026-09-12";
    const idC = `scheduled-${dateC}`;
    await store.ingest(cold("seed-c", [["codex", 1]], { date: dateC, generatedAt: nowIso() }));
    await store.ingest(cold(idC, [["codex", 3]], { date: dateC, generatedAt: nowIso() }), { scheduled: true });
    const dirC = join(root, HOST, "2026", "09", "12");
    await rm(join(dirC, "raw.json"));
    await writeFile(join(dirC, ".pending"), JSON.stringify({ kind: "ingest", runId: idC, generatedAt: nowIso(), category: "cold" }));
    advanceDays(8);
    await store.ingest(cold("prune-c", [["codex", 4]], { date: "2026-09-19", generatedAt: nowIso() }));
    advanceDays(31);

    const runMidReadRace = async (triggerId: string, triggerDate: string) => {
      let startedHot = false;
      let hotPausedAtRename = false;
      let hotFinishedBeforeReturn = false;
      let hotPromise!: Promise<unknown>;
      let releaseHotC!: () => void;
      const hotPausedC = new Promise<void>((resolve) => { releaseHotC = resolve; });
      let hitHotRenameC!: () => void;
      const reachedHotRenameC = new Promise<void>((resolve) => { hitHotRenameC = resolve; });
      const origReadFile = fs.readFile;
      const origRename = fs.rename;
      const readMock = t.mock.method(fs, "readFile", async (...args: Parameters<typeof fs.readFile>) => {
        if (!startedHot && String(args[0]) === join(dirC, "raw.json")) {
          startedHot = true;
          hotPromise = store.ingest({ ...cold(`hot-${triggerId}`, [["codex", 99]], { date: dateC, generatedAt: nowIso() }), category: "hot" });
          await reachedHotRenameC;
          hotPausedAtRename = true;
        }
        const res = await origReadFile(...args);
        if (hotPausedAtRename && !hotFinishedBeforeReturn && String(args[0]) === join(dirC, ".pending")) {
          // Pruning just read the hot write's temporary .pending; now let the hot write fail, restore the legacy
          // .pending, and release its date lock BEFORE readPendingFile resolves, so only touched.has(key) catches it.
          hotFinishedBeforeReturn = true;
          releaseHotC();
          await assert.rejects(hotPromise, /hot mid-read rename failed/);
        }
        return res;
      });
      const renMock = t.mock.method(fs, "rename", async (from: import("node:fs").PathLike, to: import("node:fs").PathLike) => {
        if (String(to) === join(dirC, "codex.json")) {
          hitHotRenameC();
          await hotPausedC;
          throw Object.assign(new Error("hot mid-read rename failed"), { code: "EIO" });
        }
        return origRename(from, to);
      });
      syncBuiltinESMExports();
      try {
        await store.ingest(cold(triggerId, [["codex", 5]], { date: triggerDate, generatedAt: nowIso() }));
        assert.equal(startedHot, true, "hot write started mid-read");
        assert.equal(hotFinishedBeforeReturn, true, "hot write released date lock before readPendingFile resolved");
      } finally {
        readMock.mock.restore();
        renMock.mock.restore();
        syncBuiltinESMExports();
      }
    };

    // First race during tombstone expiry, then race again during pruneLegacyExpired cleanup.
    await runMidReadRace("expire-c", "2026-09-20");
    assert.equal(await exists(runDir(root, idC)), false, "idC tombstone expired");
    await runMidReadRace("gc-c", "2026-09-21");
    logs.length = 0;
    await store.ingest(cold(idC, [["codex", 10]], { date: dateC, generatedAt: nowIso() }), { scheduled: true });
    assert.equal(await exists(join(snapDir(root, idC, dateC, HOST), "entry.json")), true, "idC recaptured after mid-read hot write failed");
    assert.ok(logs.some((line) => line.includes(`unknown or expired run ${idC} on ${HOST}`)), logs.join("\n"));
  }, { snapshotRetention: { maxScheduledRuns: 0, manualMaxAgeMs: 60 * DAY_MS } });
});

test("empty finished manual runs and empty host directories without host.json are cleaned up after tombstone age", async () => {
  await withClockStore("2026-09-01T12:00:00.000Z", async ({ store, root, advanceDays, nowIso }) => {
    await store.ingest(cold("empty-manual", [["codex", 1]], { generatedAt: nowIso() }));
    // Simulate a manual run whose only date directory was lost (no entries, no prunedAt, no stop marker).
    await rm(snapDir(root, "empty-manual"), { recursive: true, force: true });

    // Also create a run with an empty host directory lacking host.json.
    const emptyHostRun = runDir(root, "empty-host-dir");
    await mkdir(join(emptyHostRun, "hosts", HOST), { recursive: true });
    await writeFile(join(emptyHostRun, "run.json"), JSON.stringify({ runId: "empty-host-dir", createdAt: nowIso(), scheduled: false }));

    // And a multi-host run mixing an expired tombstone host with an empty host part.
    const mixedRun = runDir(root, "mixed-empty-tombstone");
    await mkdir(join(mixedRun, "hosts", HOST), { recursive: true });
    await mkdir(join(mixedRun, "hosts", "desk"), { recursive: true });
    await writeFile(join(mixedRun, "run.json"), JSON.stringify({ runId: "mixed-empty-tombstone", createdAt: nowIso(), scheduled: false }));
    await writeFile(join(mixedRun, "hosts", HOST, "host.json"), JSON.stringify({ lastWriteAt: nowIso(), prunedAt: nowIso(), prunedDates: [DATE] }));
    await writeFile(join(mixedRun, "hosts", "desk", "host.json"), JSON.stringify({ lastWriteAt: nowIso() }));

    advanceDays(31);
    await store.ingest(cold("trigger", [["codex", 2]], { date: "2026-09-12", generatedAt: nowIso() }));
    assert.equal(await exists(runDir(root, "empty-manual")), false, "empty manual run removed");
    assert.equal(await exists(emptyHostRun), false, "run with empty host dir removed");
    assert.equal(await exists(mixedRun), false, "mixed expired tombstone + empty host run removed");
  });
});

test("concurrent pruning ingests, revert and replay settle without deadlocking", async () => {
  await withClockStore("2026-09-01T12:00:00.000Z", async ({ store, nowIso }) => {
    await store.ingest(cold("seed", [["codex", 1]], { date: "2026-09-10", generatedAt: nowIso() }));
    await store.ingest(cold("target", [["codex", 2]], { date: "2026-09-10", generatedAt: nowIso() }));
    await store.ingest(cold("target", [["codex", 2]], { date: "2026-09-11", generatedAt: nowIso() }));

    const tasks: Array<Promise<unknown>> = [
      store.revert("target", { hostIds: [HOST], skipConflicts: true }),
      store.replayReverts(),
    ];
    for (let i = 0; i < 16; i++) {
      tasks.push(store.ingest(cold(`concurrent-${i}`, [["codex", i + 3]], { date: i % 2 === 0 ? "2026-09-10" : "2026-09-12", generatedAt: nowIso() })));
    }
    const outcomes = await Promise.allSettled(tasks);
    for (const outcome of outcomes) {
      if (outcome.status === "rejected") assert.equal((outcome.reason as Error).name, "DateBusyError", String(outcome.reason));
    }
    const listed = await store.listSnapshots();
    assert.deepEqual(listed.reverts, []);
    assert.deepEqual(listed.unreadable, []);
  }, { snapshotRetention: { finishedAgeMs: 0, maxManualRuns: 3 } });
});

test("stop-first scheduled run settles scheduled=true on capture and preserves legacy capture evidence for pre-upgrade stop-first records", async () => {
  await withClockStore("2026-09-01T12:00:00.000Z", async ({ store, root, logs, advanceDays, nowIso }) => {
    const hostB = "desk";
    const schedId = `scheduled-${DATE}`;
    // 1. Stop scheduled run on host A before its first capture (plus an empty orphan date dir on host B from a failed
    // pre-upgrade capture, with a pre-upgrade stop-first run.json lacking provisionalScheduled), then ingest on host B.
    await store.revert(schedId, { hostIds: [HOST] });
    await writeFile(join(runDir(root, schedId), "run.json"), JSON.stringify({ runId: schedId, createdAt: nowIso(), scheduled: false }));
    await mkdir(snapDir(root, schedId, DATE, hostB), { recursive: true });
    await store.ingest(cold("seed-b", [["codex", 1]], { hostId: hostB, date: DATE, generatedAt: nowIso() }));
    await store.ingest(cold(schedId, [["codex", 2]], { hostId: hostB, date: DATE, generatedAt: nowIso() }), { scheduled: true });
    assert.equal((await readJsonFile(join(runDir(root, schedId), "run.json"))).scheduled, true, "run.json updated to scheduled=true even with orphan date dir");

    // Host B must be pruned under maxScheduledRuns=0 once finished (8 days), not kept as manual for 30 days.
    advanceDays(8);
    await store.ingest(cold("trigger-prune", [["codex", 3]], { date: "2026-09-15", generatedAt: nowIso() }));
    assert.equal(await exists(snapDir(root, schedId, DATE, hostB)), false, "host B pruned under scheduled limit");

    // 2. Pre-upgrade stop-first record that ALREADY captured on host B before upgrading (run.json has scheduled: false
    // without provisionalScheduled, and raw.json lacks snapshotCaptured):
    // - Pruning classifies it as scheduled right away (honoring maxScheduledRuns=0 at day 8, without waiting 30 days)
    //   and preserves legacy capture evidence across tombstone expiry.
    const legacyDate = "2026-09-12";
    const legacyId = `scheduled-${legacyDate}`;
    await store.revert(legacyId, { hostIds: [HOST] });
    await store.ingest(cold("seed-legacy-b", [["codex", 1]], { hostId: hostB, date: legacyDate, generatedAt: nowIso() }));
    await store.ingest(cold(legacyId, [["codex", 4]], { hostId: hostB, date: legacyDate, generatedAt: nowIso() }), { scheduled: true });
    // Simulate pre-upgrade on-disk state: run.json has scheduled: false and raw.json lacks snapshotCaptured.
    await writeFile(join(runDir(root, legacyId), "run.json"), JSON.stringify({ runId: legacyId, createdAt: nowIso(), scheduled: false }));
    const rawBPath = join(root, hostB, "2026", "09", "12", "raw.json");
    const rawB = await readJsonFile(rawBPath);
    delete rawB.snapshotCaptured;
    await writeFile(rawBPath, JSON.stringify(rawB));

    // At day 8 (before manualMaxAgeMs=30d), prune must classify host B under scheduled limits (maxScheduledRuns=0)!
    advanceDays(8);
    await store.ingest(cold("trigger-legacy-prune", [["codex", 5]], { date: "2026-09-16", generatedAt: nowIso() }));
    assert.equal(await exists(snapDir(root, legacyId, legacyDate, hostB)), false, "pre-upgrade stop-first run pruned as scheduled at day 8");
    advanceDays(31);
    await store.ingest(cold("trigger-legacy-expire", [["codex", 6]], { date: "2026-09-16", generatedAt: nowIso() }));
    assert.equal(await exists(runDir(root, legacyId)), false, "stop-first legacy tombstone expired");

    logs.length = 0;
    await store.ingest(cold(legacyId, [["codex", 9]], { hostId: hostB, date: legacyDate, generatedAt: nowIso() }), { scheduled: true });
    assert.equal(await exists(join(snapDir(root, legacyId, legacyDate, hostB), "entry.json")), true, "recaptured after stop-first legacy expiry");
    assert.ok(logs.some((line) => line.includes(`unknown or expired run ${legacyId} on ${hostB}`)), logs.join("\n"));

    // 3. Post-upgrade scheduled retry of a pre-upgrade stop-first run that already captured on TWO unstopped hosts settles run.json to scheduled=true.
    const hostC = "workstation";
    const retryDate = "2026-09-13";
    const retryId = `scheduled-${retryDate}`;
    await store.revert(retryId, { hostIds: [HOST] });
    await store.ingest(cold("seed-retry-b", [["codex", 1]], { hostId: hostB, date: retryDate, generatedAt: nowIso() }));
    await store.ingest(cold("seed-retry-c", [["codex", 1]], { hostId: hostC, date: retryDate, generatedAt: nowIso() }));
    await store.ingest(cold(retryId, [["codex", 2]], { hostId: hostB, date: retryDate, generatedAt: nowIso() }), { scheduled: true });
    await store.ingest(cold(retryId, [["codex", 2]], { hostId: hostC, date: retryDate, generatedAt: nowIso() }), { scheduled: true });
    await writeFile(join(runDir(root, retryId), "run.json"), JSON.stringify({ runId: retryId, createdAt: nowIso(), scheduled: false }));
    await store.ingest(cold(retryId, [["codex", 2]], { hostId: hostB, date: retryDate, generatedAt: nowIso() }), { scheduled: true });
    assert.equal((await readJsonFile(join(runDir(root, retryId), "run.json"))).scheduled, true, "scheduled retry settles pre-upgrade stop-first run.json even with two captured hosts");

    // 4. Legacy manual run named scheduled-<date> WITHOUT any stop marker followed by a scheduled upload on the same
    // host must STAY manual (not flipped to scheduled=true and not pruned at day 8 under maxScheduledRuns=0).
    const manualSameHostDate = "2026-09-15";
    const manualSameHostId = `scheduled-${manualSameHostDate}`;
    await store.ingest(cold("seed-manual-same", [["codex", 1]], { hostId: hostB, date: manualSameHostDate, generatedAt: nowIso() }));
    await store.ingest(cold(manualSameHostId, [["codex", 2]], { hostId: hostB, date: manualSameHostDate, generatedAt: nowIso() }));
    await store.ingest(cold(manualSameHostId, [["codex", 2]], { hostId: hostB, date: manualSameHostDate, generatedAt: nowIso() }), { scheduled: true });
    assert.equal((await readJsonFile(join(runDir(root, manualSameHostId), "run.json"))).scheduled, false, "manual run without stop marker is not promoted to scheduled");

    // 5. Legacy manual run named scheduled-<date> captured on host B, then stopped on host A a day LATER (revertedAt !== createdAt),
    // must STAY manual even if a scheduled upload arrives on host B and must NOT be pruned at day 8 under maxScheduledRuns=0.
    const manualLaterStopDate = "2026-09-16";
    const manualLaterStopId = `scheduled-${manualLaterStopDate}`;
    await store.ingest(cold("seed-later-stop", [["codex", 1]], { hostId: hostB, date: manualLaterStopDate, generatedAt: nowIso() }));
    await store.ingest(cold(manualLaterStopId, [["codex", 3]], { hostId: hostB, date: manualLaterStopDate, generatedAt: nowIso() }));
    advanceDays(1);
    await store.revert(manualLaterStopId, { hostIds: [HOST] });
    await store.ingest(cold(manualLaterStopId, [["codex", 3]], { hostId: hostB, date: manualLaterStopDate, generatedAt: nowIso() }), { scheduled: true });
    assert.equal((await readJsonFile(join(runDir(root, manualLaterStopId), "run.json"))).scheduled, false, "later stop marker does not promote manual run on scheduled upload");

    advanceDays(8);
    await store.ingest(cold("trigger-keep-manual", [["codex", 4]], { date: "2026-09-21", generatedAt: nowIso() }));
    assert.equal(await exists(snapDir(root, manualSameHostId, manualSameHostDate, hostB)), true, "manual run without stop marker survives maxScheduledRuns=0 at day 8");
    assert.equal(await exists(snapDir(root, manualLaterStopId, manualLaterStopDate, hostB)), true, "manual run with later stop marker survives maxScheduledRuns=0 at day 8");

    // 6. Legacy manual capture on host A and scheduled capture on host B sharing a scheduled-<date> ID (no stop marker):
    // run.json stays manual, yet tombstone expiry still preserves host B's legacy capture evidence for the named date.
    const sharedDate = "2026-09-14";
    const sharedId = `scheduled-${sharedDate}`;
    await store.ingest(cold(sharedId, [["codex", 1]], { hostId: HOST, date: "2026-09-19", generatedAt: nowIso() }));
    await store.ingest(cold("seed-shared-b", [["codex", 1]], { hostId: hostB, date: sharedDate, generatedAt: nowIso() }));
    await store.ingest(cold(sharedId, [["codex", 3]], { hostId: hostB, date: sharedDate, generatedAt: nowIso() }), { scheduled: true });
    const rawSharedBPath = join(root, hostB, "2026", "09", "14", "raw.json");
    const rawSharedB = await readJsonFile(rawSharedBPath);
    delete rawSharedB.snapshotCaptured;
    await writeFile(rawSharedBPath, JSON.stringify(rawSharedB));
    assert.equal((await readJsonFile(join(runDir(root, sharedId), "run.json"))).scheduled, false, "mixed manual+scheduled run stays manual");

    advanceDays(31);
    await store.ingest(cold("trigger-shared-prune", [["codex", 5]], { date: "2026-09-20", generatedAt: nowIso() }));
    assert.equal(await exists(snapDir(root, sharedId, sharedDate, hostB)), false);
    advanceDays(31);
    await store.ingest(cold("trigger-shared-expire", [["codex", 6]], { date: "2026-09-20", generatedAt: nowIso() }));
    assert.equal(await exists(runDir(root, sharedId)), false, "mixed run tombstone expired");

    logs.length = 0;
    await store.ingest(cold(sharedId, [["codex", 10]], { hostId: hostB, date: sharedDate, generatedAt: nowIso() }), { scheduled: true });
    assert.equal(await exists(join(snapDir(root, sharedId, sharedDate, hostB), "entry.json")), true, "host B recaptured after mixed run tombstone expiry");
    assert.ok(logs.some((line) => line.includes(`unknown or expired run ${sharedId} on ${hostB}`)), logs.join("\n"));
  }, { snapshotRetention: { maxScheduledRuns: 0 } });
});

test("replaying an interrupted pre-upgrade initial stop settles scheduled=true on later capture (before or after replay), and an unreadable host does not block targeted revert", async (t) => {
  await withClockStore("2026-09-01T12:00:00.000Z", async ({ store, root, advanceDays, nowIso }) => {
    const hostB = "desk";
    const schedDate = "2026-09-10";
    const schedId = `scheduled-${schedDate}`;
    // 1. Seed a legacy interrupted initial stop: run.json (without provisionalScheduled) and pending revert journal, no reverted.json yet.
    await mkdir(runDir(root, schedId), { recursive: true });
    await writeFile(join(runDir(root, schedId), "run.json"), JSON.stringify({ runId: schedId, createdAt: nowIso(), scheduled: false }));
    await writeFile(join(root, ".snapshots", "reverts.json"), JSON.stringify({
      reverts: [{ runId: schedId, hostIds: [HOST], skipConflicts: false, attempts: 1 }],
    }));

    // Next day: replay finishes writing reverted.json (revertedAt is a day later than run.json.createdAt).
    advanceDays(1);
    await store.replayReverts();
    assert.equal(await exists(join(hostDir(root, schedId, HOST), "reverted.json")), true);

    // Unstopped host B captures the named date as scheduled; run.json must settle to scheduled=true and survive maxManualRuns=0.
    await store.ingest(cold("seed-b", [["codex", 1]], { hostId: hostB, date: schedDate, generatedAt: nowIso() }));
    await store.ingest(cold(schedId, [["codex", 2]], { hostId: hostB, date: schedDate, generatedAt: nowIso() }), { scheduled: true });
    assert.equal((await readJsonFile(join(runDir(root, schedId), "run.json"))).scheduled, true, "replayed interrupted stop settled to scheduled=true");

    // 2. Interrupted initial stop left an empty host directory for host A before reverted.json, AND host B captures BEFORE replay runs.
    const schedDate2 = "2026-09-11";
    const schedId2 = `scheduled-${schedDate2}`;
    await mkdir(hostDir(root, schedId2, HOST), { recursive: true });
    await writeFile(join(runDir(root, schedId2), "run.json"), JSON.stringify({ runId: schedId2, createdAt: nowIso(), scheduled: false }));
    await writeFile(join(root, ".snapshots", "reverts.json"), JSON.stringify({
      reverts: [{ runId: schedId2, hostIds: [HOST], skipConflicts: false, attempts: 1 }],
    }));
    await store.ingest(cold("seed-b2", [["codex", 1]], { hostId: hostB, date: schedDate2, generatedAt: nowIso() }));
    await store.ingest(cold(schedId2, [["codex", 2]], { hostId: hostB, date: schedDate2, generatedAt: nowIso() }), { scheduled: true });
    await store.replayReverts();
    assert.equal((await readJsonFile(join(runDir(root, schedId2), "run.json"))).scheduled, true, "capture before replay with empty host dir settles scheduled=true");

    advanceDays(8);
    await store.ingest(cold("trigger", [["codex", 3]], { date: "2026-09-15", generatedAt: nowIso() }));
    assert.equal(await exists(join(snapDir(root, schedId, schedDate, hostB), "entry.json")), true, "scheduled snapshot kept under maxScheduledRuns=14 despite maxManualRuns=0");
    assert.equal(await exists(join(snapDir(root, schedId2, schedDate2, hostB), "entry.json")), true, "capture-before-replay scheduled snapshot kept under maxScheduledRuns=14");

    // 3. An unreadable snapshot directory on host A (sorting BEFORE host B!) must NOT block a targeted revert of host B.
    const blockedHost = "aaa-blocked";
    const manualId = "manual-unreadable-peer";
    await store.ingest(cold("seed-peer", [["codex", 1]], { hostId: blockedHost, date: "2026-09-16", generatedAt: nowIso() }));
    await store.ingest(cold("seed-peer", [["codex", 1]], { hostId: hostB, date: "2026-09-16", generatedAt: nowIso() }));
    await store.ingest(cold(manualId, [["codex", 4]], { hostId: blockedHost, date: "2026-09-16", generatedAt: nowIso() }));
    await store.ingest(cold(manualId, [["codex", 5]], { hostId: hostB, date: "2026-09-16", generatedAt: nowIso() }));
    const blockedDir = hostDir(root, manualId, blockedHost);
    const origReaddir = fs.readdir;
    const mock = t.mock.method(fs, "readdir", async (...args: Parameters<typeof fs.readdir>) => {
      if (String(args[0]) === blockedDir) throw Object.assign(new Error("EACCES"), { code: "EACCES" });
      return origReaddir(...args);
    });
    syncBuiltinESMExports();
    try {
      const reverted = await store.revert(manualId, { hostIds: [hostB] });
      assert.deepEqual(reverted.restored, [{ hostId: hostB, date: "2026-09-16" }]);
      assert.equal(await exists(join(hostDir(root, manualId, hostB), "reverted.json")), true);
    } finally {
      mock.mock.restore();
      syncBuiltinESMExports();
    }
  }, { snapshotRetention: { maxManualRuns: 0, maxScheduledRuns: 14 } });
});

test("missing run.json on a retained snapshot keeps legacy-expired.json, and marked .pending without live JSON bypasses empty-date shortcut", async () => {
  await withClockStore("2026-09-01T12:00:00.000Z", async ({ store, root, logs, advanceDays, nowIso }) => {
    // 1. Missing run.json on an overwriting manual run must not drop legacy capture evidence.
    const dateA = "2026-09-10";
    const idA = `scheduled-${dateA}`;
    await store.ingest(cold("seed-a", [["codex", 1]], { date: dateA, generatedAt: nowIso() }));
    await store.ingest(cold(idA, [["codex", 2]], { date: dateA, generatedAt: nowIso() }), { scheduled: true });
    const rawAPath = join(root, HOST, "2026", "09", "10", "raw.json");
    const rawA = await readJsonFile(rawAPath);
    delete rawA.snapshotCaptured;
    await writeFile(rawAPath, JSON.stringify(rawA));

    advanceDays(8);
    await store.ingest(cold("prune-a", [["codex", 3]], { date: "2026-09-15", generatedAt: nowIso() }));
    advanceDays(31);
    await store.ingest(cold("expire-a", [["codex", 4]], { date: "2026-09-15", generatedAt: nowIso() }));
    assert.equal(await exists(runDir(root, idA)), false);
    assert.equal(await exists(join(root, ".snapshots", "legacy-expired.json")), true);

    await store.ingest(cold("manual-no-runjson", [["codex", 5]], { date: dateA, generatedAt: nowIso() }));
    await rm(join(runDir(root, "manual-no-runjson"), "run.json"));
    await store.ingest(cold("trigger-gc", [["codex", 6]], { date: "2026-09-16", generatedAt: nowIso() }));
    assert.equal(await exists(join(root, ".snapshots", "legacy-expired.json")), true, "legacy evidence kept when another run folder lacks run.json");

    // Reverting manual-no-runjson by ID restores A's unmarked raw.json; retrying A still captures and logs expiry.
    assert.deepEqual((await store.revert("manual-no-runjson", { hostIds: [HOST] })).restored, [{ hostId: HOST, date: dateA }]);
    await rm(join(root, ".snapshots", "holds", `${HOST}.json`), { force: true });
    logs.length = 0;
    await store.ingest(cold(idA, [["codex", 9]], { date: dateA, generatedAt: nowIso() }), { scheduled: true });
    assert.equal(await exists(join(snapDir(root, idA, dateA, HOST), "entry.json")), true, "A recaptured after revert of run without run.json");
    assert.ok(logs.some((line) => line.includes(`unknown or expired run ${idA} on ${HOST}`)), logs.join("\n"));

    // 2. Expired captured scheduled run leaving only a marked .pending (snapshotCaptured: true) and no live JSON
    // must bypass the empty-date shortcut and capture + log expiry on retry.
    const dateB = "2026-09-11";
    const idB = `scheduled-${dateB}`;
    const dirB = join(root, HOST, "2026", "09", "11");
    await mkdir(dirB, { recursive: true });
    await writeFile(join(dirB, ".pending"), JSON.stringify({ kind: "ingest", runId: idB, generatedAt: nowIso(), category: "cold", snapshotCaptured: true }));
    logs.length = 0;
    await store.ingest(cold(idB, [["codex", 8]], { date: dateB, generatedAt: nowIso() }), { scheduled: true });
    assert.equal(await exists(join(snapDir(root, idB, dateB, HOST), "entry.json")), true, "marked .pending without live JSON still captured");
    assert.ok(logs.some((line) => line.includes(`unknown or expired run ${idB} on ${HOST}`)), logs.join("\n"));
  }, { snapshotRetention: { maxScheduledRuns: 0 } });
});

test("transiently unreadable active undo run files keep source entry.json alive for saveSource", async (t) => {
  await withClockStore("2026-09-01T12:00:00.000Z", async ({ store, root, advanceDays, nowIso }) => {
    await store.ingest(cold("seed", [["codex", 1]], { date: "2026-09-10", generatedAt: nowIso() }));
    await store.ingest(cold("seed", [["codex", 1]], { date: "2026-09-11", generatedAt: nowIso() }));
    await store.ingest(cold("run-a", [["codex", 2]], { date: "2026-09-10", generatedAt: nowIso() }));
    await store.ingest(cold("run-a", [["codex", 2]], { date: "2026-09-11", generatedAt: nowIso() }));
    await store.ingest(cold("newer", [["codex", 3]], { date: "2026-09-11", generatedAt: nowIso() }));

    await store.revert("run-a", { hostIds: [HOST], skipConflicts: true });
    advanceDays(20);
    const forced = await store.revert("run-a", { hostIds: [HOST], force: true });
    const undoId = forced.undoRunIds[0];
    assert.ok(undoId);

    // Day 31: run-a's revertedAt is past 30 days while undoId is active. Make undoId's entry.json and then run.json
    // transiently unreadable during pruning; run-a must survive both passes.
    advanceDays(11);
    const origReadFile = fs.readFile;
    for (const blocked of [join(snapDir(root, undoId, "2026-09-11"), "entry.json"), join(runDir(root, undoId), "run.json")]) {
      const mock = t.mock.method(fs, "readFile", async (...args: Parameters<typeof fs.readFile>) => {
        if (String(args[0]) === blocked) throw Object.assign(new Error("EACCES"), { code: "EACCES" });
        return origReadFile(...args);
      });
      syncBuiltinESMExports();
      try {
        await store.ingest(cold(`trigger-${blocked.endsWith("run.json") ? "run" : "entry"}`, [["codex", 4]], { date: "2026-09-15", generatedAt: nowIso() }));
      } finally {
        mock.mock.restore();
        syncBuiltinESMExports();
      }
      assert.equal(await exists(join(snapDir(root, "run-a", "2026-09-11"), "entry.json")), true, `source entry kept when ${blocked} is unreadable`);
    }

    const undone = await store.revert(undoId, { hostIds: [HOST] });
    assert.deepEqual(undone.restored, [{ hostId: HOST, date: "2026-09-11" }]);
    assert.deepEqual(undone.skipped, []);

    // An unrelated run folder missing run.json must NOT prevent run-a from expiring once undoId itself has expired.
    await mkdir(runDir(root, "unrelated-no-runjson"), { recursive: true });
    advanceDays(35);
    await store.ingest(cold("trigger-expire-both", [["codex", 5]], { date: "2026-09-16", generatedAt: nowIso() }));
    assert.equal(await exists(runDir(root, undoId)), false, "reverted undo run expired");
    await store.ingest(cold("trigger-expire-source", [["codex", 6]], { date: "2026-09-17", generatedAt: nowIso() }));
    assert.equal(await exists(runDir(root, "run-a")), false, "source run expires despite unrelated missing run.json");
  });
});

test("hasSnapshotOtherThan still detects another date after that date was pruned", async () => {
  await withClockStore("2026-09-01T12:00:00.000Z", async ({ store, advanceDays, nowIso }) => {
    await store.ingest(cold("scheduled-2026-09-10", [["codex", 1]], { date: "2026-09-11", generatedAt: nowIso() }));
    advanceDays(35);
    await store.ingest(cold("trigger", [["codex", 2]], { date: "2026-09-12", generatedAt: nowIso() }));
    assert.equal(await store.hasSnapshotOtherThan("scheduled-2026-09-10", HOST, "2026-09-10"), true);
    assert.equal(await store.hasSnapshotOtherThan("scheduled-2026-09-10", HOST, "2026-09-11"), false);
  });
});
