import test from "node:test";
import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { execFileSync } from "node:child_process";
import { closeSync, constants as fsConstants, openSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { FilesystemUsageStore, snapshotRunFolder, type RawUsageContainer } from "./usage-store.js";

const DATE = "2026-09-10";

async function withStore(run: (store: FilesystemUsageStore, root: string, logs: string[]) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "quota-dashboard-snapshots-"));
  const logs: string[] = [];
  try {
    await run(new FilesystemUsageStore({ dataRoot: root, now: () => new Date("2026-09-18T12:00:00.000Z"), log: (message) => logs.push(message) }), root, logs);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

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
    hostId: "my-laptop",
    date,
    timezone: "UTC",
    category: "cold",
    runId,
    generatedAt: "2026-09-18T10:00:00.000Z",
    data: { daily: agents.map(([agent, cost]) => row(agent, cost, date)) },
    ...overrides,
  };
}

const dayDir = (root: string, date = DATE, hostId = "my-laptop") => join(root, hostId, date.slice(0, 4), date.slice(5, 7), date.slice(8, 10));
const runDir = (root: string, runId: string) => join(root, ".snapshots", snapshotRunFolder(runId));
const snapDir = (root: string, runId: string, date = DATE, hostId = "my-laptop") => join(runDir(root, runId), "hosts", hostId, date);
const readJsonFile = async (path: string) => JSON.parse(await readFile(path, "utf8"));
const exists = (path: string) => stat(path).then(() => true, () => false);

/** Run `body` with every rename onto a matching target failing, as a full disk would. */
async function failRenames(t: import("node:test").TestContext, matches: (to: string) => boolean, body: () => Promise<unknown>): Promise<void> {
  const original = fs.rename;
  const renames = t.mock.method(fs, "rename", async (from: string, to: string) => {
    if (matches(String(to))) throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
    return original(from, to);
  });
  syncBuiltinESMExports();
  try {
    await body();
  } finally {
    renames.mock.restore();
    syncBuiltinESMExports();
  }
}

test("a cold run captures the date's files, as links, before its first write", async () => {
  await withStore(async (store, root) => {
    await store.ingest(cold("before", [["codex", 1]], { generatedAt: "2026-09-17T00:00:00.000Z" }));
    await store.ingest({ ...cold("hot-1", [["codex", 1]]), category: "hot", generatedAt: "2026-09-17T01:00:00.000Z" });
    await store.ingest(cold("before", [["codex", 1]], { generatedAt: "2026-09-17T00:00:00.000Z" }));
    const before = await readFile(join(dayDir(root), "codex.json"), "utf8");
    const beforeInode = (await stat(join(dayDir(root), "codex.json"))).ino;

    await store.ingest(cold("refresh", [["codex", 5]]));

    const entry = await readJsonFile(join(snapDir(root, "refresh"), "entry.json"));
    assert.deepEqual(entry, {
      dir: "cap-1",
      files: ["codex.json", "raw.json"],
      before: { runId: "before", generatedAt: "2026-09-17T00:00:00.000Z" },
      beforePending: null,
      capturedPending: false,
      writes: [{ runId: "refresh", generatedAt: "2026-09-18T10:00:00.000Z" }],
    });
    const captured = join(snapDir(root, "refresh"), "cap-1");
    assert.deepEqual((await readdir(captured)).sort(), ["codex.json", "raw.json"], "raw.hot.json stays out");
    assert.equal((await stat(join(captured, "codex.json"))).ino, beforeInode, "hard-linked");
    assert.equal(await readFile(join(captured, "codex.json"), "utf8"), before, "the link keeps the old content");
    assert.notEqual(await readFile(join(dayDir(root), "codex.json"), "utf8"), before);
    assert.deepEqual(await readJsonFile(join(runDir(root, "refresh"), "run.json")), { runId: "refresh", createdAt: "2026-09-18T12:00:00.000Z", scheduled: false });
    assert.deepEqual(await readJsonFile(join(runDir(root, "refresh"), "hosts", "my-laptop", "host.json")), { lastWriteAt: "2026-09-18T12:00:00.000Z" });
    assert.equal((await stat(captured)).mode & 0o777, 0o700);
    assert.deepEqual(await store.listHostIds(), ["my-laptop"], ".snapshots is not a host");
    assert.deepEqual(await store.listToolIds(), ["codex"]);
  });
});

test("hot runs and other categories take no snapshot", async () => {
  await withStore(async (store, root) => {
    await store.ingest(cold("old", [["codex", 1]]));
    await store.ingest({ ...cold("hot-1", [["codex", 2]]), category: "hot" });
    await store.ingest({ ...cold("daily-1", [["codex", 3]]), category: "daily" });
    assert.deepEqual(await readdir(join(root, ".snapshots")), [snapshotRunFolder("old")]);
  });
});

test("a chunk retry and a lease redelivery keep the first capture, even after a redelivery failed partway", async (t) => {
  await withStore(async (store, root) => {
    await store.ingest(cold("before", [["codex", 1]]));
    await store.ingest(cold("run", [["codex", 2]], { generatedAt: "2026-09-18T10:00:00.000Z" }));
    await store.ingest(cold("run", [["codex", 2]], { generatedAt: "2026-09-18T10:00:00.000Z" }));
    // The redelivery fails after its usage file lands but before raw.json: its marker stays, raw.json is the first write's.
    await failRenames(t, (to) => to === join(dayDir(root), "raw.json"), () =>
      assert.rejects(store.ingest(cold("run", [["codex", 3]], { generatedAt: "2026-09-18T11:00:00.000Z" })), /disk full/));
    assert.equal((await readJsonFile(join(dayDir(root), ".pending"))).generatedAt, "2026-09-18T11:00:00.000Z");
    await store.ingest(cold("run", [["codex", 4]], { generatedAt: "2026-09-18T12:00:00.000Z" }));

    const entry = await readJsonFile(join(snapDir(root, "run"), "entry.json"));
    assert.equal(entry.dir, "cap-1", "never captured again");
    assert.deepEqual(entry.before?.runId, "before");
    assert.deepEqual(entry.writes.map((write: { generatedAt: string }) => write.generatedAt), ["2026-09-18T10:00:00.000Z", "2026-09-18T11:00:00.000Z", "2026-09-18T12:00:00.000Z"]);
    assert.equal(JSON.parse(await readFile(join(snapDir(root, "run"), "cap-1", "codex.json"), "utf8")).records[0].costUsd, 1);
  });
});

test("a run captures again after another run writes the date, and keeps one complete snapshot", async () => {
  await withStore(async (store, root) => {
    await store.ingest(cold("before", [["codex", 1]]));
    await store.ingest(cold("run", [["codex", 2]]));
    await store.ingest(cold("other", [["codex", 3]], { generatedAt: "2026-09-18T10:30:00.000Z" }));
    await store.ingest(cold("run", [["codex", 4]], { generatedAt: "2026-09-18T11:00:00.000Z" }));

    const entry = await readJsonFile(join(snapDir(root, "run"), "entry.json"));
    assert.deepEqual(entry, {
      dir: "cap-2",
      files: ["codex.json", "raw.json"],
      before: { runId: "other", generatedAt: "2026-09-18T10:30:00.000Z" },
      beforePending: null,
      capturedPending: false,
      writes: [{ runId: "run", generatedAt: "2026-09-18T11:00:00.000Z" }],
    });
    assert.deepEqual(await readdir(snapDir(root, "run")), ["cap-2", "entry.json"], "the old capture is gone");
    assert.equal(JSON.parse(await readFile(join(snapDir(root, "run"), "cap-2", "codex.json"), "utf8")).records[0].costUsd, 3);
  });
});

test("a hot run between two writes of a cold run counts as another write", async () => {
  await withStore(async (store, root) => {
    await store.ingest(cold("run", [["codex", 2]]));
    await store.ingest({ ...cold("hot-1", [["codex", 3]]), category: "hot", generatedAt: "2026-09-18T10:30:00.000Z" });
    await store.ingest(cold("run", [["codex", 2]]));
    const entry = await readJsonFile(join(snapDir(root, "run"), "entry.json"));
    assert.equal(entry.dir, "cap-2");
    assert.equal(entry.before.runId, "hot-1");
  });
});

test("another run's interrupted write is captured with its marker, and an unreadable marker byte for byte", async () => {
  await withStore(async (store, root) => {
    await store.ingest(cold("before", [["codex", 1]]));
    const marker = { kind: "ingest", runId: "crashed", generatedAt: "2026-09-18T09:00:00.000Z" };
    await writeFile(join(dayDir(root), ".pending"), `${JSON.stringify(marker)}\n`);
    await store.ingest(cold("run", [["codex", 2]]));
    let entry = await readJsonFile(join(snapDir(root, "run"), "entry.json"));
    assert.deepEqual(entry.beforePending, marker);
    assert.equal(entry.capturedPending, true);
    assert.deepEqual(await readJsonFile(join(snapDir(root, "run"), "cap-1", ".pending")), marker);
    assert.deepEqual(entry.files, ["codex.json", "raw.json"], ".pending is not a usage file");

    // The same run, after an interrupted write by another run: captured again.
    await writeFile(join(dayDir(root), ".pending"), "{not json");
    await store.ingest(cold("run", [["codex", 3]], { generatedAt: "2026-09-18T11:00:00.000Z" }));
    entry = await readJsonFile(join(snapDir(root, "run"), "entry.json"));
    assert.equal(entry.dir, "cap-2");
    assert.equal(entry.beforePending, null);
    assert.equal(entry.capturedPending, true, "an unreadable marker is captured too");
    assert.equal(await readFile(join(snapDir(root, "run"), "cap-2", ".pending"), "utf8"), "{not json");
    assert.equal(await exists(join(dayDir(root), ".pending")), false);
  });
});

test("a marker matching the captured one still means another write: the same run may have changed files under it", async (t) => {
  await withStore(async (store, root) => {
    await store.ingest(cold("before", [["codex", 1]]));
    const crashed = cold("y", [["codex", 1], ["opencode", 9]], { generatedAt: "2026-09-18T09:00:00.000Z" });
    // y is interrupted before raw.json, and x captures that state and completes.
    await failRenames(t, (to) => to === join(dayDir(root), "raw.json"), () => assert.rejects(store.ingest(crashed), /disk full/));
    const marker = await readFile(join(dayDir(root), ".pending"));
    await store.ingest(cold("x", [["codex", 2]]));
    assert.equal(await exists(join(dayDir(root), "opencode.json")), true);
    await rm(join(dayDir(root), "opencode.json"));
    // y is retried with the same identity and interrupted again: it adds opencode.json under the same marker bytes.
    await failRenames(t, (to) => to === join(dayDir(root), "raw.json"), () => assert.rejects(store.ingest(crashed), /disk full/));
    assert.deepEqual(await readFile(join(dayDir(root), ".pending")), marker);
    await store.ingest(cold("x", [["codex", 3]], { generatedAt: "2026-09-18T11:00:00.000Z" }));
    const entry = await readJsonFile(join(snapDir(root, "x"), "entry.json"));
    assert.equal(entry.dir, "cap-2", "captured again");
    assert.ok(entry.files.includes("opencode.json"), "a revert of x keeps y's file");
  });
});

test("a failed write that put the captured marker back is captured again, with the same state", async (t) => {
  await withStore(async (store, root) => {
    await store.ingest(cold("before", [["codex", 1]]));
    const marker = { kind: "ingest", runId: "crashed", generatedAt: "2026-09-18T09:00:00.000Z" };
    await writeFile(join(dayDir(root), ".pending"), `${JSON.stringify(marker)}\n`);
    // Fails before any usage file moves, so the ingest puts the earlier marker back.
    await failRenames(t, (to) => to === join(dayDir(root), "codex.json"), () =>
      assert.rejects(store.ingest(cold("run", [["codex", 2]])), /disk full/));
    assert.deepEqual(await readJsonFile(join(dayDir(root), ".pending")), marker, "the earlier marker is back");
    await store.ingest(cold("run", [["codex", 2]], { generatedAt: "2026-09-18T11:00:00.000Z" }));
    const entry = await readJsonFile(join(snapDir(root, "run"), "entry.json"));
    assert.equal(entry.dir, "cap-2");
    assert.deepEqual(entry.beforePending, marker);
    assert.equal(entry.before.runId, "before");
    assert.equal(JSON.parse(await readFile(join(snapDir(root, "run"), "cap-2", "codex.json"), "utf8")).records[0].costUsd, 1);
  });
});

test("a scheduled run retried after an interrupted write to an empty date does not capture its own partial output", async (t) => {
  await withStore(async (store, root) => {
    await failRenames(t, (to) => to === join(dayDir(root), "raw.json"), () =>
      assert.rejects(store.ingest(cold("scheduled-2026-09-10", [["codex", 1]]), { scheduled: true }), /disk full/));
    assert.equal(await exists(join(dayDir(root), "codex.json")), true);
    await store.ingest(cold("scheduled-2026-09-10", [["codex", 1]], { generatedAt: "2026-09-18T11:00:00.000Z" }), { scheduled: true });
    assert.equal(await exists(join(root, ".snapshots")), false);
  });
});

test("a scheduled run whose output another run's interrupted write changed captures that state", async (t) => {
  await withStore(async (store, root) => {
    await store.ingest(cold("scheduled-2026-09-10", [["codex", 1]]), { scheduled: true });
    await failRenames(t, (to) => to === join(dayDir(root), "raw.json"), () =>
      assert.rejects(store.ingest(cold("manual", [["codex", 1], ["opencode", 2]], { generatedAt: "2026-09-18T10:30:00.000Z" })), /disk full/));
    assert.equal((await readJsonFile(join(dayDir(root), "raw.json"))).runId, "scheduled-2026-09-10", "raw.json is still the scheduled run's");
    await store.ingest(cold("scheduled-2026-09-10", [["codex", 1]], { generatedAt: "2026-09-18T11:00:00.000Z" }), { scheduled: true });
    const entry = await readJsonFile(join(snapDir(root, "scheduled-2026-09-10"), "entry.json"));
    assert.equal(entry.beforePending.runId, "manual");
    assert.deepEqual(entry.files, ["codex.json", "opencode.json", "raw.json"]);
  });
});

test("an entry for a date listed as pruned is not relied on: the date is captured afresh and taken off the list", async () => {
  await withStore(async (store, root) => {
    await store.ingest(cold("before", [["codex", 1]]));
    await store.ingest(cold("run", [["codex", 2]]));
    // A capture that stopped before taking the date off the list, or a prune that stopped before deleting the entry.
    const hostPath = join(runDir(root, "run"), "hosts", "my-laptop", "host.json");
    await writeFile(hostPath, JSON.stringify({ lastWriteAt: "2026-09-18T12:00:00.000Z", prunedAt: "2026-09-18T00:00:00.000Z", prunedDates: [DATE] }));
    await store.ingest(cold("run", [["codex", 3]], { generatedAt: "2026-09-18T11:00:00.000Z" }));
    const entry = await readJsonFile(join(snapDir(root, "run"), "entry.json"));
    assert.equal(entry.dir, "cap-2");
    assert.equal(entry.before.runId, "run");
    assert.deepEqual((await readJsonFile(hostPath)).prunedDates, []);
  });
});

test("the run that wrote the captured state writing it again since counts as another write", async () => {
  await withStore(async (store, root) => {
    const y = cold("y", [["codex", 1], ["opencode", 1]]);
    await store.ingest(y);
    await store.ingest(cold("x", [["codex", 2], ["opencode", 2], ["claude", 2]], { generatedAt: "2026-09-18T10:30:00.000Z" }));
    // y is redelivered with the same identity (and more tokens, so the merge writes it): raw.json is the captured one
    // again, but claude.json now names an archive.
    await store.ingest(cold("y", [["codex", 1], ["opencode", 1]]));
    assert.deepEqual((await readJsonFile(join(dayDir(root), "raw.json"))).runId, "y");
    const archive = (await readdir(dayDir(root))).find((name) => /^raw\.\d{4}-/.test(name));
    assert.ok(archive, "y's redelivery archived x's raw.json");
    await store.ingest(cold("x", [["codex", 3]], { generatedAt: "2026-09-18T11:00:00.000Z" }));
    const entry = await readJsonFile(join(snapDir(root, "x"), "entry.json"));
    assert.equal(entry.dir, "cap-2", "captured again");
    assert.ok(entry.files.includes(archive) && entry.files.includes("claude.json"), JSON.stringify(entry.files));
  });
});

test("a retry after a failure that changed nothing keeps the capture", async (t) => {
  await withStore(async (store, root) => {
    await store.ingest(cold("before", [["codex", 1]]));
    await failRenames(t, (to) => to === join(dayDir(root), "codex.json"), () =>
      assert.rejects(store.ingest(cold("run", [["codex", 2]])), /disk full/));
    assert.equal(await exists(join(dayDir(root), ".pending")), false, "the marker was taken back");
    await store.ingest(cold("run", [["codex", 2]], { generatedAt: "2026-09-18T11:00:00.000Z" }));
    const entry = await readJsonFile(join(snapDir(root, "run"), "entry.json"));
    assert.equal(entry.dir, "cap-1");
    assert.equal(entry.writes.length, 2);
  });
});

test("a host named run.json and run IDs differing only in a lone surrogate keep separate snapshots", async () => {
  await withStore(async (store, root) => {
    await store.ingest(cold("run", [["codex", 1]], { hostId: "run.json" }));
    assert.equal((await readJsonFile(join(runDir(root, "run"), "run.json"))).runId, "run");
    assert.equal((await readJsonFile(join(snapDir(root, "run", DATE, "run.json"), "entry.json"))).dir, "cap-1");

    await store.ingest(cold("a\uD800", [["codex", 1]], { date: "2026-09-11" }));
    await store.ingest(cold("a\uFFFD", [["codex", 2]], { date: "2026-09-11" }));
    assert.notEqual(snapshotRunFolder("a\uD800"), snapshotRunFolder("a\uFFFD"));
    assert.equal((await readJsonFile(join(snapDir(root, "a\uFFFD", "2026-09-11"), "entry.json"))).before.runId, "a\uD800");
  });
});

test("a hot write with the run's own ID and time does not count as the run's own", async (t) => {
  await withStore(async (store, root) => {
    await store.ingest(cold("x", [["codex", 1]]));
    await store.ingest(cold("z", [["codex", 2]], { generatedAt: "2026-09-18T10:30:00.000Z" }));
    // A hot write carrying x's run ID and time is interrupted after its usage file lands.
    const hot = { ...cold("x", [["codex", 3]]), category: "hot" };
    await failRenames(t, (to) => to === join(dayDir(root), "raw.json"), () => assert.rejects(store.ingest(hot), /disk full/));
    assert.equal((await readJsonFile(join(dayDir(root), ".pending"))).category, "hot");
    await store.ingest(cold("x", [["codex", 4]], { generatedAt: "2026-09-18T11:00:00.000Z" }));
    const entry = await readJsonFile(join(snapDir(root, "x"), "entry.json"));
    assert.equal(entry.dir, "cap-2", "captured again");
    assert.equal(entry.before.runId, "z");

    // A hot write with x's identity, interrupted while raw.json is still x's cold one: its files are another write.
    await store.ingest(cold("x", [["codex", 1]], { date: "2026-09-12" }));
    await failRenames(t, (to) => to === join(dayDir(root, "2026-09-12"), "raw.json"), () =>
      assert.rejects(store.ingest({ ...cold("x", [["codex", 3]], { date: "2026-09-12" }), category: "hot" }), /disk full/));
    await store.ingest(cold("x", [["codex", 4]], { date: "2026-09-12", generatedAt: "2026-09-18T11:00:00.000Z" }));
    const third = await readJsonFile(join(snapDir(root, "x", "2026-09-12"), "entry.json"));
    assert.equal(third.dir, "cap-2", "captured again");
    assert.equal(JSON.parse(await readFile(join(snapDir(root, "x", "2026-09-12"), "cap-2", "codex.json"), "utf8")).records[0].costUsd, 3);

    // The same with a hot write that completed: its raw.json names y and y's time, but it is not y's cold write.
    await store.ingest(cold("z", [["codex", 5]], { date: "2026-09-11" }));
    await store.ingest(cold("y", [["codex", 6]], { date: "2026-09-11" }));
    await store.ingest({ ...cold("y", [["codex", 7]], { date: "2026-09-11" }), category: "hot" });
    await store.ingest(cold("y", [["codex", 8]], { date: "2026-09-11", generatedAt: "2026-09-18T11:00:00.000Z" }));
    const second = await readJsonFile(join(snapDir(root, "y", "2026-09-11"), "entry.json"));
    assert.equal(second.dir, "cap-2", "a hot raw.json with y's identity is another write");
    assert.equal(JSON.parse(await readFile(join(snapDir(root, "y", "2026-09-11"), "cap-2", "codex.json"), "utf8")).records[0].costUsd, 7);
  });
});

test("a scheduled retry over another run's raw.json captures, even under its own marker from before captures existed", async () => {
  await withStore(async (store, root) => {
    await store.ingest(cold("other", [["codex", 1]]));
    // An attempt from before this change: the run's own marker (no category) over another run's raw.json.
    await writeFile(join(dayDir(root), ".pending"), JSON.stringify({ kind: "ingest", runId: "scheduled-2026-09-10", generatedAt: "2026-09-18T09:00:00.000Z" }));
    await store.ingest(cold("scheduled-2026-09-10", [["codex", 2]]), { scheduled: true });
    let entry = await readJsonFile(join(snapDir(root, "scheduled-2026-09-10"), "entry.json"));
    assert.equal(entry.before.runId, "other");

    // With no raw.json, a marker from before this change may sit over another run's partial files (a scheduled
    // attempt then did not check the date was empty), so it is not taken as the run's own: the files are captured.
    await mkdir(dayDir(root, "2026-09-12"), { recursive: true });
    await writeFile(join(dayDir(root, "2026-09-12"), "opencode.json"), "{}");
    await writeFile(join(dayDir(root, "2026-09-12"), ".pending"), JSON.stringify({ kind: "ingest", runId: "scheduled-2026-09-12", generatedAt: "2026-09-18T09:00:00.000Z" }));
    await store.ingest(cold("scheduled-2026-09-12", [["codex", 2]], { date: "2026-09-12" }), { scheduled: true });
    assert.deepEqual((await readJsonFile(join(snapDir(root, "scheduled-2026-09-12", "2026-09-12"), "entry.json"))).files, ["opencode.json"]);
    // A hot marker with the same name is not the scheduled run's.
    await mkdir(dayDir(root, "2026-09-13"), { recursive: true });
    // A tool file the cold run merges must be readable.
    await writeFile(join(dayDir(root, "2026-09-13"), "codex.json"), JSON.stringify({ hostId: "my-laptop", date: "2026-09-13", toolId: "codex", records: [] }));
    await writeFile(join(dayDir(root, "2026-09-13"), ".pending"), JSON.stringify({ kind: "ingest", runId: "scheduled-2026-09-13", generatedAt: "2026-09-18T09:00:00.000Z", category: "hot" }));
    await store.ingest(cold("scheduled-2026-09-13", [["codex", 2]], { date: "2026-09-13" }), { scheduled: true });
    assert.deepEqual((await readJsonFile(join(snapDir(root, "scheduled-2026-09-13", "2026-09-13"), "entry.json"))).files, ["codex.json"]);

    // The same with a marker that names the run as cold.
    await store.ingest(cold("other", [["codex", 1]], { date: "2026-09-11" }));
    await writeFile(join(dayDir(root, "2026-09-11"), ".pending"), JSON.stringify({ kind: "ingest", runId: "scheduled-2026-09-11", generatedAt: "2026-09-18T09:00:00.000Z", category: "cold" }));
    await store.ingest(cold("scheduled-2026-09-11", [["codex", 2]], { date: "2026-09-11" }), { scheduled: true });
    entry = await readJsonFile(join(snapDir(root, "scheduled-2026-09-11", "2026-09-11"), "entry.json"));
    assert.equal(entry.before.runId, "other");
  });
});

test("a scheduled run takes no snapshot of an empty date, nor of its own earlier output", async () => {
  await withStore(async (store, root) => {
    await store.ingest(cold("scheduled-2026-09-10", [["codex", 1]]), { scheduled: true });
    assert.equal(await exists(join(root, ".snapshots")), false, "the date held nothing");
    // The response was lost and the run is sent again: raw.json is its own.
    await store.ingest(cold("scheduled-2026-09-10", [["codex", 1]], { generatedAt: "2026-09-18T11:00:00.000Z" }), { scheduled: true });
    assert.equal(await exists(join(root, ".snapshots")), false, "its own output is not captured");
    // A hot-only date holds no usage worth keeping.
    await store.ingest({ ...cold("hot-1", [["codex", 1]], { date: "2026-09-11" }), category: "hot" });
    await rm(join(dayDir(root, "2026-09-11"), "raw.json"));
    await rm(join(dayDir(root, "2026-09-11"), "codex.json"));
    await store.ingest(cold("scheduled-2026-09-11", [["codex", 1]], { date: "2026-09-11" }), { scheduled: true });
    assert.equal(await exists(join(root, ".snapshots")), false);

    // Data written by another run is captured, and the run is recorded as scheduled.
    await store.ingest(cold("scheduled-2026-09-12", [["codex", 1]], { generatedAt: "2026-09-18T12:00:00.000Z" }), { scheduled: true });
    assert.deepEqual((await readJsonFile(join(snapDir(root, "scheduled-2026-09-12"), "entry.json"))).before, { runId: "scheduled-2026-09-10", generatedAt: "2026-09-18T11:00:00.000Z" });
    assert.equal((await readJsonFile(join(runDir(root, "scheduled-2026-09-12"), "run.json"))).scheduled, true);
  });
});

test("a manual run captures an empty date, and a date its own earlier write holds without an entry", async () => {
  await withStore(async (store, root) => {
    await store.ingest(cold("manual", [["codex", 1]]));
    assert.deepEqual(await readJsonFile(join(snapDir(root, "manual"), "entry.json")), {
      dir: "cap-1", files: [], before: null, beforePending: null, capturedPending: false, writes: [{ runId: "manual", generatedAt: "2026-09-18T10:00:00.000Z" }],
    });
    // A write from before snapshots existed (no entry) is captured too: only a scheduled run skips its own output.
    await store.ingest(cold("legacy", [["codex", 1]], { date: "2026-09-11" }), { scheduled: true });
    await store.ingest(cold("legacy", [["codex", 2]], { date: "2026-09-11", generatedAt: "2026-09-18T11:00:00.000Z" }));
    assert.deepEqual((await readJsonFile(join(snapDir(root, "legacy", "2026-09-11"), "entry.json"))).before?.runId, "legacy");
  });
});

test("a late write after its entry was pruned is captured again, even when raw.json names the run (R3-6)", async () => {
  await withStore(async (store, root, logs) => {
    await store.ingest(cold("scheduled-2026-09-10", [["codex", 1]], { generatedAt: "2026-09-17T00:00:00.000Z" }), { scheduled: true });
    await store.ingest(cold("other", [["codex", 2]], { generatedAt: "2026-09-17T01:00:00.000Z" }));
    await store.ingest(cold("scheduled-2026-09-10", [["codex", 3]], { generatedAt: "2026-09-17T02:00:00.000Z" }), { scheduled: true });
    assert.equal((await readJsonFile(join(snapDir(root, "scheduled-2026-09-10"), "entry.json"))).before.runId, "other");
    // Pruning (a later step) removes the entry and records the date.
    await rm(snapDir(root, "scheduled-2026-09-10"), { recursive: true });
    const hostPath = join(runDir(root, "scheduled-2026-09-10"), "hosts", "my-laptop", "host.json");
    await writeFile(hostPath, JSON.stringify({ lastWriteAt: "2026-09-17T02:00:00.000Z", prunedAt: "2026-09-18T00:00:00.000Z", prunedDates: [DATE, "2026-09-09"] }));

    await store.ingest(cold("scheduled-2026-09-10", [["codex", 4]], { generatedAt: "2026-09-18T10:00:00.000Z" }), { scheduled: true });
    const entry = await readJsonFile(join(snapDir(root, "scheduled-2026-09-10"), "entry.json"));
    assert.equal(entry.before.runId, "scheduled-2026-09-10", "the run's own earlier write is the state to go back to");
    assert.equal(JSON.parse(await readFile(join(snapDir(root, "scheduled-2026-09-10"), "cap-1", "codex.json"), "utf8")).records[0].costUsd, 3);
    assert.deepEqual(await readJsonFile(hostPath), { lastWriteAt: "2026-09-18T12:00:00.000Z", prunedAt: "2026-09-18T00:00:00.000Z", prunedDates: ["2026-09-09"] });
    assert.ok(logs.some((line) => line.includes("was pruned at 2026-09-18T00:00:00.000Z")), logs.join("\n"));
  });
});

test("a scheduled write to an empty date listed as pruned is captured and taken off the list", async () => {
  await withStore(async (store, root) => {
    await mkdir(join(runDir(root, "scheduled-2026-09-10"), "hosts", "my-laptop"), { recursive: true });
    const hostPath = join(runDir(root, "scheduled-2026-09-10"), "hosts", "my-laptop", "host.json");
    await writeFile(hostPath, JSON.stringify({ lastWriteAt: "2026-09-10T00:00:00.000Z", prunedAt: "2026-09-17T00:00:00.000Z", prunedDates: [DATE] }));
    await store.ingest(cold("scheduled-2026-09-10", [["codex", 1]]), { scheduled: true });
    assert.deepEqual((await readJsonFile(join(snapDir(root, "scheduled-2026-09-10"), "entry.json"))).files, []);
    assert.deepEqual((await readJsonFile(hostPath)).prunedDates, []);
  });
});

test("a usage file that is a symbolic link is captured as the content it points to, and one with no content is left out", async () => {
  await withStore(async (store, root) => {
    await store.ingest(cold("before", [["claude", 1]]));
    await writeFile(join(dayDir(root), "codex-target.data"), JSON.stringify({ records: ["relative"] }));
    await symlink("codex-target.data", join(dayDir(root), "codex.json"));
    const absolute = join(root, "elsewhere.data");
    await writeFile(absolute, JSON.stringify({ records: ["absolute"] }));
    await symlink(absolute, join(dayDir(root), "opencode.json"));
    await symlink(join(root, "missing.data"), join(dayDir(root), "grok.json"));
    await mkdir(join(root, "folder"));
    await symlink(join(root, "folder"), join(dayDir(root), "folder.json"));
    await symlink("loop.json", join(dayDir(root), "loop.json"));
    await symlink(join(absolute, "inside"), join(dayDir(root), "through.json"));
    await store.ingest(cold("run", [["claude", 2]]));
    const entry = await readJsonFile(join(snapDir(root, "run"), "entry.json"));
    assert.deepEqual(entry.files, ["claude.json", "codex.json", "opencode.json", "raw.json"], "links to nothing, a folder, themselves or through a file are left out");
    const captured = join(snapDir(root, "run"), "cap-1");
    assert.equal((await lstat(join(captured, "codex.json"))).isSymbolicLink(), false, "a copy, not a link");
    assert.deepEqual(await readJsonFile(join(captured, "codex.json")), { records: ["relative"] }, "a relative link's content");
    await writeFile(absolute, JSON.stringify({ records: ["later"] }));
    assert.deepEqual(await readJsonFile(join(captured, "opencode.json")), { records: ["absolute"] }, "the target's later content does not leak in");
    // A copied link never matches its capture, so a retry captures again: wasteful, never wrong.
    await store.ingest(cold("run", [["claude", 3]], { generatedAt: "2026-09-18T11:00:00.000Z" }));
    assert.equal((await readJsonFile(join(snapDir(root, "run"), "entry.json"))).dir, "cap-1", "the run's own raw.json keeps the capture");
  });
});

test("a run record holding JSON null or invalid JSON is written afresh on every capture path", async () => {
  await withStore(async (store, root) => {
    await store.ingest(cold("run", [["codex", 1]]));
    let hour = 10;
    for (const path of ["new entry", "retry", "re-capture"]) {
      for (const contents of ["null", "{broken", '{"runId":"run","createdAt":"2026-09-18T09:00:00.000Z"}', '{"runId":"run","createdAt":1,"scheduled":false}', '{"runId":"run","createdAt":"soon","scheduled":false}']) {
        await writeFile(join(runDir(root, "run"), "run.json"), contents);
        if (path === "new entry") await rm(join(snapDir(root, "run")), { recursive: true });
        if (path === "re-capture") await store.ingest(cold("other", [["codex", hour]]));
        const before = path === "new entry" ? null : (await readJsonFile(join(snapDir(root, "run"), "entry.json"))).dir;
        hour += 1;
        await store.ingest(cold("run", [["codex", 1]], { generatedAt: `2026-09-18T11:${String(hour).padStart(2, "0")}:00.000Z` }));
        const record = await readJsonFile(join(runDir(root, "run"), "run.json"));
        assert.equal(record.runId, "run", `${path}, ${contents}`);
        assert.ok(typeof record.createdAt === "string" && Number.isFinite(Date.parse(record.createdAt)), `${path}, ${contents}`);
        assert.equal(record.scheduled, false, `${path}, ${contents}`);
        const after = (await readJsonFile(join(snapDir(root, "run"), "entry.json"))).dir;
        if (path === "retry") assert.equal(after, before, "a retry keeps its capture");
        if (path === "re-capture") assert.notEqual(after, before, "another run's write is captured again");
      }
    }
  });
});

test("an entry.json holding JSON null is invalid, not missing", async () => {
  await withStore(async (store, root) => {
    await store.ingest(cold("before", [["codex", 1]]));
    await store.ingest(cold("run", [["codex", 2]]));
    await writeFile(join(snapDir(root, "run"), "entry.json"), "null");
    await assert.rejects(store.ingest(cold("run", [["codex", 3]], { generatedAt: "2026-09-18T11:00:00.000Z" })), /Invalid snapshot entry/);
    assert.deepEqual(await readdir(snapDir(root, "run")), ["cap-1", "entry.json"]);
  });
});

test("run IDs that look like paths stay inside .snapshots", async () => {
  await withStore(async (store, root) => {
    await store.ingest(cold("../../escape", [["codex", 1]]));
    await store.ingest(cold("a/b", [["codex", 1]], { date: "2026-09-11" }));
    assert.deepEqual((await readdir(root)).sort(), [".snapshots", "my-laptop"]);
    assert.equal((await readJsonFile(join(runDir(root, "../../escape"), "run.json"))).runId, "../../escape");
    assert.equal((await readJsonFile(join(runDir(root, "a/b"), "run.json"))).runId, "a/b");
  });
});

test("a tool named entry is captured beside entry.json without a clash", async () => {
  await withStore(async (store, root) => {
    await store.ingest(cold("before", [["entry", 1]]));
    await store.ingest(cold("run", [["entry", 2]]));
    const entry = await readJsonFile(join(snapDir(root, "run"), "entry.json"));
    assert.deepEqual(entry.files, ["entry.json", "raw.json"]);
    assert.equal(JSON.parse(await readFile(join(snapDir(root, "run"), "cap-1", "entry.json"), "utf8")).records[0].costUsd, 1);
  });
});

test("raw archives are captured, and an orphaned capture folder is replaced", async () => {
  await withStore(async (store, root) => {
    await store.ingest(cold("before", [["codex", 1], ["opencode", 1]]));
    await store.ingest(cold("drop", [["codex", 1]], { generatedAt: "2026-09-18T10:30:00.000Z" }));
    const archive = (await readdir(dayDir(root))).find((name) => /^raw\.\d{4}-/.test(name));
    assert.ok(archive);
    // A capture that crashed before its entry was written left this folder.
    await mkdir(join(snapDir(root, "run"), "cap-1"), { recursive: true });
    await writeFile(join(snapDir(root, "run"), "cap-1", "codex.json"), "partial");
    await store.ingest(cold("run", [["codex", 2]]));
    const entry = await readJsonFile(join(snapDir(root, "run"), "entry.json"));
    assert.equal(entry.dir, "cap-2");
    assert.deepEqual(entry.files, [archive, "codex.json", "opencode.json", "raw.json"].sort());
    assert.deepEqual(await readdir(snapDir(root, "run")), ["cap-2", "entry.json"]);
  });
});

test("a file that cannot be linked is copied", async (t) => {
  await withStore(async (store, root) => {
    await store.ingest(cold("before", [["codex", 1]]));
    const links = t.mock.method(fs, "link", async () => { throw Object.assign(new Error("cross-device link"), { code: "EXDEV" }); });
    syncBuiltinESMExports();
    try {
      await store.ingest(cold("run", [["codex", 2]]));
    } finally {
      links.mock.restore();
      syncBuiltinESMExports();
    }
    const captured = join(snapDir(root, "run"), "cap-1", "codex.json");
    assert.notEqual((await stat(captured)).ino, (await stat(join(dayDir(root), "codex.json"))).ino);
    assert.equal(JSON.parse(await readFile(captured, "utf8")).records[0].costUsd, 1);
    assert.equal((await stat(captured)).mode & 0o777, 0o600);
  });
});

test("a scheduled run treats a date holding only links with no content as empty", async () => {
  await withStore(async (store, root) => {
    await mkdir(dayDir(root), { recursive: true });
    await mkdir(join(root, "folder"));
    await symlink(join(root, "missing.data"), join(dayDir(root), "codex.json"));
    await symlink(join(root, "folder"), join(dayDir(root), "claude.json"));
    await store.ingest(cold("scheduled-2026-09-10", [["opencode", 1]]), { scheduled: true });
    assert.equal(await exists(join(root, ".snapshots")), false);
    // A link to a file holds usage, so the next scheduled run over that date is captured.
    await writeFile(join(root, "target.data"), JSON.stringify({ records: [] }));
    for (const entry of await readdir(dayDir(root), { withFileTypes: true })) if (!entry.isSymbolicLink()) await rm(join(dayDir(root), entry.name));
    await symlink(join(root, "target.data"), join(dayDir(root), "grok.json"));
    await store.ingest(cold("scheduled-2026-09-11", [["opencode", 2]]), { scheduled: true });
    assert.ok((await readJsonFile(join(snapDir(root, "scheduled-2026-09-11"), "entry.json"))).files.includes("grok.json"));
  });
});

test("a symbolic link to a named pipe is left out instead of blocking the capture", { skip: process.platform === "win32", timeout: 20_000 }, async () => {
  await withStore(async (store, root) => {
    await store.ingest(cold("before", [["claude", 1]]));
    execFileSync("mkfifo", [join(root, "pipe")]);
    await symlink(join(root, "pipe"), join(dayDir(root), "codex.json"));
    // Should the capture ever read the pipe, opening and closing it as a writer lets that read end, so the test fails
    // on the files below instead of hanging the test run. The open is synchronous: the stuck read may hold the only
    // worker thread.
    const unblock = setTimeout(() => closeSync(openSync(join(root, "pipe"), fsConstants.O_RDWR | fsConstants.O_NONBLOCK)), 5_000);
    try {
      await store.ingest(cold("run", [["claude", 2]]));
    } finally {
      clearTimeout(unblock);
    }
    assert.deepEqual((await readJsonFile(join(snapDir(root, "run"), "entry.json"))).files, ["claude.json", "raw.json"]);
  });
});

test("a symbolic link that cannot be read for another reason fails the ingest", async (t) => {
  await withStore(async (store, root) => {
    await store.ingest(cold("before", [["claude", 1]]));
    await writeFile(join(root, "elsewhere.data"), JSON.stringify({ records: [] }));
    await symlink(join(root, "elsewhere.data"), join(dayDir(root), "codex.json"));
    const copies = t.mock.method(fs, "copyFile", async () => { throw Object.assign(new Error("permission denied"), { code: "EACCES" }); });
    syncBuiltinESMExports();
    try {
      await assert.rejects(store.ingest(cold("run", [["claude", 2]])), /permission denied/);
    } finally {
      copies.mock.restore();
      syncBuiltinESMExports();
    }
    assert.deepEqual(await readdir(snapDir(root, "run")), []);
  });
});

test("a failed capture fails the ingest, leaves the date as it was and leaves no partial folder", async (t) => {
  await withStore(async (store, root) => {
    await store.ingest(cold("before", [["codex", 1]]));
    const before = await readFile(join(dayDir(root), "codex.json"), "utf8");
    const links = t.mock.method(fs, "link", async () => { throw Object.assign(new Error("i/o error"), { code: "EIO" }); });
    syncBuiltinESMExports();
    try {
      await assert.rejects(store.ingest(cold("run", [["codex", 2]])), /i\/o error/);
    } finally {
      links.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal(await readFile(join(dayDir(root), "codex.json"), "utf8"), before);
    assert.equal(await exists(join(dayDir(root), ".pending")), false);
    assert.deepEqual(await readdir(snapDir(root, "run")), []);
    // A retry captures and writes.
    await store.ingest(cold("run", [["codex", 2]]));
    assert.equal((await readJsonFile(join(snapDir(root, "run"), "entry.json"))).dir, "cap-1");
  });
});

test("an unreadable entry fails the ingest instead of replacing the capture", async () => {
  await withStore(async (store, root) => {
    await store.ingest(cold("before", [["codex", 1]]));
    await store.ingest(cold("run", [["codex", 2]]));
    await writeFile(join(snapDir(root, "run"), "entry.json"), "{broken");
    await assert.rejects(store.ingest(cold("run", [["codex", 3]], { generatedAt: "2026-09-18T11:00:00.000Z" })), SyntaxError);
    await writeFile(join(snapDir(root, "run"), "entry.json"), JSON.stringify({ dir: "../x", files: [], before: null, beforePending: null, writes: [] }));
    await assert.rejects(store.ingest(cold("run", [["codex", 3]], { generatedAt: "2026-09-18T11:00:00.000Z" })), /Invalid snapshot entry/);
    assert.equal(JSON.parse(await readFile(join(dayDir(root), "codex.json"), "utf8")).records[0].costUsd, 2);
  });
});

test("dates of one run captured at the same time share one run record", async () => {
  await withStore(async (store, root) => {
    const dates = ["2026-09-01", "2026-09-02", "2026-09-03", "2026-09-04"];
    await Promise.all(dates.map((date) => store.ingest(cold("before", [["codex", 1]], { date }))));
    await Promise.all(dates.map((date) => store.ingest(cold("run", [["codex", 2]], { date }))));
    assert.deepEqual((await readdir(join(runDir(root, "run"), "hosts", "my-laptop"))).sort(), [...dates, "host.json"].sort());
    for (const date of dates) assert.equal((await readJsonFile(join(snapDir(root, "run", date), "entry.json"))).before.runId, "before");
    assert.deepEqual((await readdir(runDir(root, "run"))).sort(), ["hosts", "run.json"]);
  });
});

test("captures take the snapshot lock one at a time, across dates", async (t) => {
  await withStore(async (store, root) => {
    await store.ingest(cold("before", [["codex", 1]], { date: "2026-09-01" }));
    await store.ingest(cold("before", [["codex", 1]], { date: "2026-09-02" }));
    const original = fs.link;
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let linked!: () => void;
    const started = new Promise<void>((resolve) => { linked = resolve; });
    const links = t.mock.method(fs, "link", async (from: string, to: string) => {
      if (String(from).includes(join("09", "01"))) { linked(); await held; }
      return original(from, to);
    });
    syncBuiltinESMExports();
    try {
      const first = store.ingest(cold("run", [["codex", 2]], { date: "2026-09-01" }));
      await started;
      const second = store.ingest(cold("run", [["codex", 2]], { date: "2026-09-02" }));
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal(await exists(snapDir(root, "run", "2026-09-02")), false, "the other date's capture waits");
      release();
      await Promise.all([first, second]);
    } finally {
      links.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal((await readJsonFile(join(snapDir(root, "run", "2026-09-02"), "entry.json"))).dir, "cap-1");
  });
});

test("an entry whose rename landed keeps its folder when the chmod after it fails", async (t) => {
  await withStore(async (store, root) => {
    await store.ingest(cold("before", [["codex", 1]]));
    const original = fs.chmod;
    const chmods = t.mock.method(fs, "chmod", async (path: string, mode: number) => {
      if (String(path).endsWith("entry.json")) throw Object.assign(new Error("chmod failed"), { code: "EIO" });
      return original(path, mode);
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(store.ingest(cold("run", [["codex", 2]])), /chmod failed/);
    } finally {
      chmods.mock.restore();
      syncBuiltinESMExports();
    }
    const entry = await readJsonFile(join(snapDir(root, "run"), "entry.json"));
    assert.equal(JSON.parse(await readFile(join(snapDir(root, "run"), entry.dir, "codex.json"), "utf8")).records[0].costUsd, 1, "the entry's folder is still there");
    assert.equal(JSON.parse(await readFile(join(dayDir(root), "codex.json"), "utf8")).records[0].costUsd, 1, "the failed ingest wrote nothing");
  });
});

test("a capture whose entry cannot be read back after a failed chmod keeps its folder", async (t) => {
  await withStore(async (store, root) => {
    await store.ingest(cold("before", [["codex", 1]]));
    const chmod = fs.chmod;
    const readFileOriginal = fs.readFile;
    let chmodFailed = false;
    const chmods = t.mock.method(fs, "chmod", async (path: string, mode: number) => {
      if (String(path).endsWith("entry.json")) { chmodFailed = true; throw Object.assign(new Error("chmod failed"), { code: "EIO" }); }
      return chmod(path, mode);
    });
    const reads = t.mock.method(fs, "readFile", async (path: string, ...rest: unknown[]) => {
      if (chmodFailed && String(path).endsWith("entry.json")) throw Object.assign(new Error("read failed"), { code: "EIO" });
      return (readFileOriginal as (...args: unknown[]) => Promise<unknown>)(path, ...rest);
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(store.ingest(cold("run", [["codex", 2]])), /chmod failed/);
    } finally {
      chmods.mock.restore();
      reads.mock.restore();
      syncBuiltinESMExports();
    }
    const entry = await readJsonFile(join(snapDir(root, "run"), "entry.json"));
    assert.equal(JSON.parse(await readFile(join(snapDir(root, "run"), entry.dir, "codex.json"), "utf8")).records[0].costUsd, 1);
  });
});
