import test from "node:test";
import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, readFile, readdir, readlink, rm, stat, symlink, writeFile } from "node:fs/promises";
import fs from "node:fs/promises";
import { readFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { RemoteHostStore } from "./remote-host-store.js";
import { DateBusyError, FilesystemUsageStore, REVERT_REPLAY_MAX_DELAY_MS, RevertAbandoningError, revertReplayDelay, snapshotRunFolder, type RawUsageContainer, type UsageStoreOptions } from "./usage-store.js";

const DATE = "2026-09-10";
const HOST = "my-laptop";

async function withStore(run: (store: FilesystemUsageStore, root: string, logs: string[]) => Promise<void>, options: Partial<UsageStoreOptions> = {}): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "quota-dashboard-revert-"));
  const logs: string[] = [];
  const store = new FilesystemUsageStore({ dataRoot: root, now: () => new Date("2026-09-18T12:00:00.000Z"), log: (message) => logs.push(message), ...options });
  try {
    await run(store, root, logs);
  } finally {
    store.close();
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

const hot = (runId: string, agents: Array<[string, number]>, overrides: Partial<RawUsageContainer> = {}) => ({ ...cold(runId, agents, overrides), category: "hot" });
const dayDir = (root: string, date = DATE, hostId = HOST) => join(root, hostId, date.slice(0, 4), date.slice(5, 7), date.slice(8, 10));
const runDir = (root: string, runId: string) => join(root, ".snapshots", snapshotRunFolder(runId));
const hostDir = (root: string, runId: string, hostId = HOST) => join(runDir(root, runId), "hosts", hostId);
const entryPath = (root: string, runId: string, date = DATE, hostId = HOST) => join(hostDir(root, runId, hostId), date, "entry.json");
const journalPath = (root: string) => join(root, ".snapshots", "reverts.json");
/** What an abandoned plain revert of "run" leaves in place of its marker. */
const ABANDONED = { kind: "abandoned", runId: "run", plain: true };
const base64 = (text: string) => Buffer.from(text).toString("base64");
const readJsonFile = async (path: string) => JSON.parse(await readFile(path, "utf8"));
const exists = (path: string) => stat(path).then(() => true, () => false);
const at = (date: string, hostId = HOST) => ({ hostId, date });

/** Every file in a date folder, by name, with its contents (a link: its target). Missing folder: empty. */
async function folder(directory: string): Promise<Record<string, string>> {
  let names: string[];
  try {
    names = await readdir(directory);
  } catch {
    return {};
  }
  const files: Record<string, string> = {};
  for (const name of names.sort()) {
    const path = join(directory, name);
    files[name] = (await lstat(path)).isSymbolicLink() ? `link to ${await readlink(path)}` : await readFile(path, "utf8");
  }
  return files;
}

/** Run `body` with the given fs function failing for matching paths. */
async function failing(t: import("node:test").TestContext, name: "rename" | "readFile" | "rm" | "link" | "rmdir" | "chmod" | "open" | "lstat" | "stat" | "readlink", matches: (path: string) => boolean, body: () => Promise<unknown>, code = "EIO"): Promise<void> {
  const original = fs[name] as (...args: unknown[]) => Promise<unknown>;
  const mock = t.mock.method(fs, name, async (...args: unknown[]) => {
    const path = String(name === "rename" || name === "link" ? args[1] : args[0]);
    if (matches(path)) throw Object.assign(new Error(`${name} failed`), { code });
    return original(...args);
  });
  syncBuiltinESMExports();
  try {
    await body();
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
}

test("a revert puts every date of a multi-chunk run back as it was and stops the run", async () => {
  await withStore(async (store, root) => {
    // Before the run: a date with usage, archives and a hot snapshot, and a date with nothing.
    await store.ingest(cold("old", [["codex", 1], ["claude", 2]], { generatedAt: "2026-09-17T00:00:00.000Z" }));
    await store.ingest(hot("hot-1", [["codex", 1], ["claude", 2]], { generatedAt: "2026-09-17T01:00:00.000Z" }));
    await store.ingest(cold("old", [["codex", 1]], { generatedAt: "2026-09-17T02:00:00.000Z" })); // drops claude: archives raw.json
    const before = await folder(dayDir(root));
    assert.ok(Object.keys(before).some((name) => /^raw\.\d{4}-/.test(name)), "an archive to restore");
    const usageBefore = await store.readNormalized(HOST, DATE, DATE);

    // The run, in two chunks for each date; on the first date it drops codex and adds opencode.
    for (const generatedAt of ["2026-09-18T10:00:00.000Z", "2026-09-18T10:05:00.000Z"]) {
      await store.ingest(cold("run", [["opencode", 3]], { generatedAt }));
      await store.ingest(cold("run", [["codex", 4]], { generatedAt, date: "2026-09-11" }));
    }
    assert.notDeepEqual(await folder(dayDir(root)), before);

    const result = await store.revert("run", { hostIds: [HOST] });
    assert.deepEqual(result, { refused: false, restored: [at(DATE), at("2026-09-11")], restorable: [], conflicts: [], skipped: [], busy: [], missing: [], undoRunIds: [], retrying: false });
    // Hot snapshot, archives, tool files and raw.json all as they were; no marker or temp file left.
    assert.deepEqual(await folder(dayDir(root)), before);
    assert.equal(await exists(dayDir(root, "2026-09-11")), false, "a date with nothing before is removed");
    assert.equal((await readJsonFile(entryPath(root, "run"))).revertPhase, "done");
    assert.deepEqual(await readJsonFile(join(hostDir(root, "run"), "reverted.json")), { revertedAt: "2026-09-18T12:00:00.000Z" });
    assert.deepEqual([...await store.readRefillHold(HOST)], [DATE, "2026-09-11"]);
    assert.deepEqual(await store.readNormalized(HOST, DATE, DATE), usageBefore);

    // A later chunk of the stopped run is skipped and leaves the date alone, including a date it never wrote.
    assert.deepEqual(await store.ingest(cold("run", [["opencode", 9]], { generatedAt: "2026-09-18T11:00:00.000Z" })), { written: false, hostId: HOST, date: DATE, skipped: "run-stopped" });
    assert.deepEqual(await store.ingest(cold("run", [["opencode", 9]], { date: "2026-09-12" })), { written: false, hostId: HOST, date: "2026-09-12", skipped: "run-stopped" });
    assert.equal(await exists(dayDir(root, "2026-09-12")), false, "a skipped write does not create the folder");
    assert.deepEqual(await folder(dayDir(root)), before);

    // Reverting again changes nothing and reports the same dates.
    assert.deepEqual((await store.revert("run", { hostIds: [HOST] })).restored, [at(DATE), at("2026-09-11")]);
    assert.deepEqual(await folder(dayDir(root)), before);
  });
});

test("a revert stops the run on every host it names, including hosts the run never wrote", async () => {
  await withStore(async (store, root) => {
    const result = await store.revert("later", { hostIds: [HOST, "desk"] });
    assert.deepEqual(result.restored, []);
    assert.equal((await readJsonFile(join(runDir(root, "later"), "run.json"))).runId, "later");
    for (const hostId of [HOST, "desk"]) {
      assert.equal((await readJsonFile(join(hostDir(root, "later", hostId), "host.json"))).lastWriteAt, "2026-09-18T12:00:00.000Z");
      assert.equal((await store.ingest(cold("later", [["codex", 1]], { hostId }))).skipped, "run-stopped");
    }
    // The first stop time stays.
    await new FilesystemUsageStore({ dataRoot: root, now: () => new Date("2026-09-19T00:00:00.000Z"), log: () => undefined }).revert("later", { hostIds: [HOST] });
    assert.equal((await readJsonFile(join(hostDir(root, "later"), "reverted.json"))).revertedAt, "2026-09-18T12:00:00.000Z");
    await assert.rejects(store.revert("later", { hostIds: [] }), /hostIds/);
    await assert.rejects(store.revert("later", { hostIds: ["../x"] }), /Invalid host ID/);
  });
});

test("reverting one host leaves the run's other hosts as they are", async () => {
  await withStore(async (store, root) => {
    await store.ingest(cold("run", [["codex", 1]]));
    await store.ingest(cold("run", [["codex", 1]], { hostId: "desk" }));
    await store.revert("run", { hostIds: [HOST] });
    assert.equal(await exists(dayDir(root)), false);
    assert.equal(await exists(dayDir(root, DATE, "desk")), true);
    assert.equal((await readJsonFile(entryPath(root, "run", DATE, "desk"))).revertPhase, undefined);
    assert.equal((await store.ingest(cold("run", [["codex", 2]], { hostId: "desk", generatedAt: "2026-09-18T11:00:00.000Z" }))).written, true);
  });
});

test("a first revert with conflicts changes nothing, and skipConflicts then restores only the other dates", async () => {
  await withStore(async (store, root) => {
    for (const date of [DATE, "2026-09-11", "2026-09-12", "2026-09-13"]) await store.ingest(cold("old", [["codex", 1]], { date, generatedAt: "2026-09-17T00:00:00.000Z" }));
    for (const date of [DATE, "2026-09-11", "2026-09-12", "2026-09-13"]) await store.ingest(cold("run", [["codex", 5]], { date }));
    // Since the run: a newer cold run, a newer hot run, and another run's interrupted write.
    await store.ingest(cold("newer", [["codex", 6]], { date: "2026-09-11" }));
    await store.ingest(hot("hot-2", [["codex", 7]], { date: "2026-09-12" }));
    await writeFile(join(dayDir(root, "2026-09-13"), ".pending"), JSON.stringify({ kind: "ingest", runId: "other", generatedAt: "2026-09-18T11:00:00.000Z", category: "cold" }));
    const states = await Promise.all([DATE, "2026-09-11", "2026-09-12", "2026-09-13"].map((date) => folder(dayDir(root, date))));

    const refused = await store.revert("run", { hostIds: [HOST] });
    assert.equal(refused.refused, true);
    assert.deepEqual(refused.restorable, [at(DATE)]);
    assert.deepEqual(refused.conflicts, [
      { ...at("2026-09-11"), reason: "newer-write", runId: "newer", category: "cold" },
      { ...at("2026-09-12"), reason: "newer-write", runId: "hot-2", category: "hot" },
      { ...at("2026-09-13"), reason: "interrupted-write", runId: "run", category: "cold" },
    ]);
    assert.deepEqual(refused.restored, []);
    assert.deepEqual(await Promise.all([DATE, "2026-09-11", "2026-09-12", "2026-09-13"].map((date) => folder(dayDir(root, date)))), states, "no date changed");
    assert.deepEqual([...await store.readRefillHold(HOST)], [], "no date held");
    assert.equal((await store.ingest(cold("run", [["codex", 8]], { generatedAt: "2026-09-18T11:00:00.000Z" }))).skipped, "run-stopped", "the run is stopped anyway");

    const partial = await store.revert("run", { hostIds: [HOST], skipConflicts: true });
    assert.equal(partial.refused, false);
    assert.deepEqual(partial.restored, [at(DATE)]);
    assert.deepEqual(partial.skipped.map(({ date }) => date), ["2026-09-11", "2026-09-12", "2026-09-13"]);
    assert.equal((await readJsonFile(join(dayDir(root), "raw.json"))).runId, "old");
    assert.deepEqual(await Promise.all(["2026-09-11", "2026-09-12", "2026-09-13"].map((date) => folder(dayDir(root, date)))), states.slice(1), "skipped dates unchanged");

    // Once a date has changed, a later attempt without skipConflicts is not refused: it reports the conflicts as skipped.
    const again = await store.revert("run", { hostIds: [HOST] });
    assert.equal(again.refused, false);
    assert.deepEqual(again.skipped.map(({ date }) => date), ["2026-09-11", "2026-09-12", "2026-09-13"]);
  });
});

test("an unreadable marker or raw.json conflicts; a hot write with the run's own identity conflicts too", async () => {
  await withStore(async (store, root) => {
    for (const date of [DATE, "2026-09-11", "2026-09-12"]) await store.ingest(cold("run", [["codex", 5]], { date }));
    await writeFile(join(dayDir(root), ".pending"), "{broken");
    await writeFile(join(dayDir(root, "2026-09-11"), "raw.json"), "{broken");
    await store.ingest(hot("run", [["codex", 6]], { date: "2026-09-12" }));
    const result = await store.revert("run", { hostIds: [HOST] });
    assert.deepEqual(result.conflicts, [
      { ...at(DATE), reason: "interrupted-write", runId: "run", category: "cold" },
      { ...at("2026-09-11"), reason: "newer-write", runId: null, category: null },
      { ...at("2026-09-12"), reason: "newer-write", runId: "run", category: "hot" },
    ]);
  });
});

test("retries, redeliveries and the run's own interrupted write are not conflicts", async (t) => {
  await withStore(async (store, root) => {
    await store.ingest(cold("old", [["codex", 1]], { generatedAt: "2026-09-17T00:00:00.000Z" }));
    await store.ingest(cold("old", [["codex", 1]], { date: "2026-09-11", generatedAt: "2026-09-17T00:00:00.000Z" }));
    const before = await folder(dayDir(root));
    await store.ingest(cold("run", [["codex", 5]]));
    await store.ingest(cold("run", [["codex", 5]], { generatedAt: "2026-09-18T10:30:00.000Z" }));
    // A redelivery that stops after its first rename leaves its marker and an earlier identity of the run in raw.json.
    await failing(t, "rename", (path) => path.endsWith("raw.json"), () =>
      assert.rejects(store.ingest(cold("run", [["codex", 6], ["claude", 1]], { generatedAt: "2026-09-18T11:00:00.000Z" }))));
    assert.equal((await readJsonFile(join(dayDir(root), ".pending"))).generatedAt, "2026-09-18T11:00:00.000Z");
    // A write of the run that failed before changing anything puts the captured state back.
    await store.ingest(cold("run", [["codex", 5]], { date: "2026-09-11" }));
    const result = await store.revert("run", { hostIds: [HOST] });
    assert.deepEqual(result.conflicts, []);
    assert.deepEqual(result.restored, [at(DATE), at("2026-09-11")]);
    assert.deepEqual(await folder(dayDir(root)), before);
  });
});

test("a date captured with another write's marker gets that marker back", async () => {
  await withStore(async (store, root) => {
    await store.ingest(cold("old", [["codex", 1]], { generatedAt: "2026-09-17T00:00:00.000Z" }));
    const marker = JSON.stringify({ kind: "ingest", runId: "crashed", generatedAt: "2026-09-17T05:00:00.000Z", category: "cold" });
    await writeFile(join(dayDir(root), ".pending"), marker);
    const before = await folder(dayDir(root));
    await store.ingest(cold("run", [["codex", 5]]));
    assert.equal(await exists(join(dayDir(root), ".pending")), false);
    await store.revert("run", { hostIds: [HOST] });
    assert.deepEqual(await folder(dayDir(root)), before);
    assert.equal(await readFile(join(dayDir(root), ".pending"), "utf8"), marker);
  });
});

test("a captured marker counts as unchanged only while the marker and every file are still the captured ones", async (t) => {
  await withStore(async (store, root) => {
    const marker = (runId: string) => JSON.stringify({ kind: "ingest", runId, generatedAt: "2026-09-17T05:00:00.000Z", category: "cold" });
    for (const date of [DATE, "2026-09-11", "2026-09-12"]) {
      await store.ingest(cold("old", [["codex", 1]], { date, generatedAt: "2026-09-17T00:00:00.000Z" }));
      await writeFile(join(dayDir(root, date), ".pending"), marker("crashed"));
      // The run's write fails before changing anything and puts the captured marker back.
      await failing(t, "rename", (path) => path.startsWith(dayDir(root, date)) && path.endsWith("codex.json"), () =>
        assert.rejects(store.ingest(cold("run", [["codex", 5]], { date }))));
      assert.equal(await readFile(join(dayDir(root, date), ".pending"), "utf8"), marker("crashed"));
    }
    // Since then: another write's marker on one date, and a changed usage file under the captured marker on another.
    await writeFile(join(dayDir(root, "2026-09-11"), ".pending"), marker("crashed-again"));
    const codex = join(dayDir(root, "2026-09-12"), "codex.json");
    // A write replaces a file, never edits it: the captured copy is a link to the same file.
    const changed = JSON.stringify({ ...(await readJsonFile(codex)), changed: true });
    await rm(codex);
    await writeFile(codex, changed);
    const result = await store.revert("run", { hostIds: [HOST] });
    assert.deepEqual(result.restorable, [at(DATE)]);
    assert.deepEqual(result.conflicts.map(({ date, reason }) => [date, reason]), [["2026-09-11", "interrupted-write"], ["2026-09-12", "interrupted-write"]]);
  });
});

test("the captured identity in raw.json is not enough when another write replaced the files since", async () => {
  await withStore(async (store, root) => {
    const a = cold("a", [["codex", 1]], { generatedAt: "2026-09-17T00:00:00.000Z" });
    await store.ingest(a);
    await store.ingest(cold("b", [["codex", 2]], { generatedAt: "2026-09-17T01:00:00.000Z" }));
    await store.ingest(cold("c", [["codex", 3], ["claude", 4]], { generatedAt: "2026-09-17T02:00:00.000Z" }));
    // A redelivery of run a puts a's identity back in raw.json, which is what b captured, beside files b never saw. It
    // has more tokens, so the merge writes it.
    await store.ingest(cold("a", [["codex", 1]], { generatedAt: "2026-09-17T00:00:00.000Z" }));
    assert.equal((await readJsonFile(join(dayDir(root), "raw.json"))).runId, "a");
    const state = await folder(dayDir(root));
    const result = await store.revert("b", { hostIds: [HOST] });
    assert.equal(result.refused, true);
    assert.deepEqual(result.conflicts, [{ ...at(DATE), reason: "newer-write", runId: "a", category: "cold" }]);
    assert.deepEqual(await folder(dayDir(root)), state);
  });
});

test("a capture that had to copy files is still unchanged after a write of the run that changed nothing", async (t) => {
  await withStore(async (store, root) => {
    await store.ingest(cold("old", [["codex", 1], ["claude", 2]], { generatedAt: "2026-09-17T00:00:00.000Z" }));
    const before = await folder(dayDir(root));
    await failing(t, "link", () => true, () =>
      failing(t, "rename", (path) => path.startsWith(dayDir(root)) && path.endsWith("codex.json"), () =>
        assert.rejects(store.ingest(cold("run", [["codex", 5]])))), "EXDEV");
    assert.deepEqual(await folder(dayDir(root)), before);
    const result = await store.revert("run", { hostIds: [HOST] });
    assert.deepEqual(result.conflicts, []);
    assert.deepEqual(result.restored, [at(DATE)]);
    assert.deepEqual(await folder(dayDir(root)), before);
    // A file with other bytes is still a change.
    await store.ingest(cold("old", [["codex", 1]], { date: "2026-09-11", generatedAt: "2026-09-17T00:00:00.000Z" }));
    await failing(t, "link", () => true, () =>
      failing(t, "rename", (path) => path.startsWith(dayDir(root, "2026-09-11")) && path.endsWith("codex.json"), () =>
        assert.rejects(store.ingest(cold("run2", [["codex", 5]], { date: "2026-09-11" })))), "EXDEV");
    const codex = join(dayDir(root, "2026-09-11"), "codex.json");
    const changed = JSON.stringify({ ...(await readJsonFile(codex)), changed: true });
    await rm(codex);
    await writeFile(codex, changed);
    assert.deepEqual((await store.revert("run2", { hostIds: [HOST] })).conflicts.map(({ reason }) => reason), ["newer-write"]);
  });
});

test("a revert whose marker cannot be written leaves the date unheld and unchanged, and a retry restores it", async (t) => {
  await withStore(async (store, root) => {
    await store.ingest(cold("old", [["codex", 1]], { generatedAt: "2026-09-17T00:00:00.000Z" }));
    const before = await folder(dayDir(root));
    await store.ingest(cold("run", [["codex", 5]]));
    const state = await folder(dayDir(root));
    await failing(t, "rename", (path) => path === join(dayDir(root), ".pending"), () => assert.rejects(store.revert("run", { hostIds: [HOST] })));
    assert.deepEqual([...await store.readRefillHold(HOST)], []);
    assert.deepEqual(await folder(dayDir(root)), state);
    assert.deepEqual((await store.revert("run", { hostIds: [HOST] })).restored, [at(DATE)]);
    assert.deepEqual(await folder(dayDir(root)), before);
    assert.deepEqual([...await store.readRefillHold(HOST)], [DATE]);
  });
});

test("a capture whose .pending is gone is missing, not restored without its marker", async () => {
  await withStore(async (store, root) => {
    for (const date of [DATE, "2026-09-11"]) {
      await store.ingest(cold("old", [["codex", 1]], { date, generatedAt: "2026-09-17T00:00:00.000Z" }));
      // A valid marker on one date, an unreadable one on the other: both are captured.
      await writeFile(join(dayDir(root, date), ".pending"), date === DATE ? JSON.stringify({ kind: "ingest", runId: "crashed", generatedAt: "2026-09-17T05:00:00.000Z", category: "cold" }) : "{broken");
      await store.ingest(cold("run", [["codex", 5]], { date }));
      const entry = await readJsonFile(entryPath(root, "run", date));
      assert.equal(entry.capturedPending, true);
      await rm(join(hostDir(root, "run"), date, entry.dir, ".pending"));
    }
    const states = await Promise.all([DATE, "2026-09-11"].map((date) => folder(dayDir(root, date))));
    const result = await store.revert("run", { hostIds: [HOST] });
    assert.deepEqual(result.missing, [at(DATE), at("2026-09-11")]);
    assert.deepEqual(result.restored, []);
    assert.deepEqual(await Promise.all([DATE, "2026-09-11"].map((date) => folder(dayDir(root, date)))), states);
  });
});

test("a retry after the files were restored keeps the date busy if its captured marker is gone, unless the swap was done", async (t) => {
  await withStore(async (store, root) => {
    const marker = JSON.stringify({ kind: "ingest", runId: "crashed", generatedAt: "2026-09-17T05:00:00.000Z", category: "cold" });
    for (const [runId, date] of [["run", DATE], ["run2", "2026-09-11"]]) {
      await store.ingest(cold("old", [["codex", 1]], { date, generatedAt: "2026-09-17T00:00:00.000Z" }));
      await writeFile(join(dayDir(root, date), ".pending"), marker);
      await store.ingest(cold(runId, [["codex", 5]], { date }));
    }
    // run: the swap to the captured marker fails. run2: the swap lands and the "done" write fails.
    let swaps = 0;
    await failing(t, "rename", (path) => path === join(dayDir(root), ".pending") && ++swaps === 2, () => assert.rejects(store.revert("run", { hostIds: [HOST] })));
    let entryWrites = 0;
    await failing(t, "rename", (path) => path === entryPath(root, "run2", "2026-09-11") && ++entryWrites === 2, () => assert.rejects(store.revert("run2", { hostIds: [HOST] })));
    assert.deepEqual(await readJsonFile(join(dayDir(root), ".pending")), { kind: "revert", runId: "run" });
    assert.equal(await readFile(join(dayDir(root, "2026-09-11"), ".pending"), "utf8"), marker);
    for (const [runId, date] of [["run", DATE], ["run2", "2026-09-11"]]) {
      const entry = await readJsonFile(entryPath(root, runId, date));
      assert.equal(entry.revertPhase, "files", date);
      await rm(join(hostDir(root, runId), date, entry.dir, ".pending"));
    }
    const stuck = await store.revert("run", { hostIds: [HOST] });
    assert.deepEqual([stuck.missing, stuck.restored], [[at(DATE)], []]);
    assert.deepEqual(await readJsonFile(join(dayDir(root), ".pending")), { kind: "revert", runId: "run" }, "still busy, not finished without its marker");
    assert.equal((await readJsonFile(entryPath(root, "run"))).revertPhase, "files");
    const swapped = await store.revert("run2", { hostIds: [HOST] });
    assert.deepEqual([swapped.missing, swapped.restored], [[], [at("2026-09-11")]]);
    assert.equal(await readFile(join(dayDir(root, "2026-09-11"), ".pending"), "utf8"), marker);
    assert.equal((await readJsonFile(entryPath(root, "run2", "2026-09-11"))).revertPhase, "done");
  });
});

test("a symbolic link with no content, which capture leaves out, is neither a change nor removed by the restore", async (t) => {
  await withStore(async (store, root) => {
    await store.ingest(cold("old", [["codex", 1]], { generatedAt: "2026-09-17T00:00:00.000Z" }));
    await symlink(join(root, "nowhere.json"), join(dayDir(root), "unused.json"));
    const before = await folder(dayDir(root));
    await failing(t, "rename", (path) => path.startsWith(dayDir(root)) && path.endsWith("codex.json"), () =>
      assert.rejects(store.ingest(cold("run", [["codex", 5]]))));
    assert.deepEqual((await readJsonFile(entryPath(root, "run"))).files, ["codex.json", "raw.json"]);
    const result = await store.revert("run", { hostIds: [HOST] });
    assert.deepEqual([result.conflicts, result.restored], [[], [at(DATE)]]);
    assert.deepEqual(await folder(dayDir(root)), before);
    assert.equal(await readlink(join(dayDir(root), "unused.json")), join(root, "nowhere.json"));
  });
});

test("a dangling raw.json link, which capture leaves out, stays after the revert", async (t) => {
  await withStore(async (store, root) => {
    await mkdir(dayDir(root), { recursive: true });
    await writeFile(join(dayDir(root), "codex.json"), JSON.stringify({ toolId: "codex", records: [] }));
    await symlink(join(root, "nowhere.json"), join(dayDir(root), "raw.json"));
    const before = await folder(dayDir(root));
    await failing(t, "rename", (path) => path.startsWith(dayDir(root)) && path.endsWith("codex.json"), () =>
      assert.rejects(store.ingest(cold("run", [["codex", 5]]))));
    assert.deepEqual((await readJsonFile(entryPath(root, "run"))).files, ["codex.json"]);
    assert.deepEqual((await store.revert("run", { hostIds: [HOST] })).restored, [at(DATE)]);
    assert.deepEqual(await folder(dayDir(root)), before);
  });
});

test("a raw.json that cannot be checked for a link fails the restore rather than deleting it", async (t) => {
  await withStore(async (store, root) => {
    await mkdir(dayDir(root), { recursive: true });
    await writeFile(join(dayDir(root), "codex.json"), JSON.stringify({ toolId: "codex", records: [] }));
    await symlink(join(root, "nowhere.json"), join(dayDir(root), "raw.json"));
    const before = await folder(dayDir(root));
    await failing(t, "rename", (path) => path.startsWith(dayDir(root)) && path.endsWith("codex.json"), () =>
      assert.rejects(store.ingest(cold("run", [["codex", 5]]))));
    await failing(t, "lstat", (path) => path === join(dayDir(root), "raw.json"), () => assert.rejects(store.revert("run", { hostIds: [HOST] })));
    assert.equal(await readlink(join(dayDir(root), "raw.json")), join(root, "nowhere.json"));
    assert.deepEqual((await store.revert("run", { hostIds: [HOST] })).restored, [at(DATE)]);
    assert.deepEqual(await folder(dayDir(root)), before);
  });
});

test("a dangling link to a file the run then writes stays after the revert", async () => {
  await withStore(async (store, root) => {
    // Tool files without raw.json, and a link to the raw.json the run is about to write.
    await mkdir(dayDir(root), { recursive: true });
    await writeFile(join(dayDir(root), "codex.json"), JSON.stringify({ toolId: "codex", records: [] }));
    await symlink("raw.json", join(dayDir(root), "alias.json"));
    const before = await folder(dayDir(root));
    await store.ingest(cold("run", [["codex", 5]]));
    assert.deepEqual((await readJsonFile(entryPath(root, "run"))).files, ["codex.json"]);
    assert.deepEqual((await store.revert("run", { hostIds: [HOST] })).restored, [at(DATE)]);
    assert.deepEqual(await folder(dayDir(root)), before);
  });
});

test("a retry that finds its own marker on a date it cannot finish still counts as started", async (t) => {
  await withStore(async (store, root) => {
    const dates = [DATE, "2026-09-11", "2026-09-12"];
    for (const date of dates) {
      await store.ingest(cold("old", [["codex", 1]], { date, generatedAt: "2026-09-17T00:00:00.000Z" }));
      await store.ingest(cold("run", [["codex", 5]], { date }));
    }
    // The first date stops at raw.json; then its capture loses a file and the second date gets a newer write.
    await failing(t, "rename", (path) => path === join(dayDir(root), "raw.json"), () => assert.rejects(store.revert("run", { hostIds: [HOST] })));
    const entry = await readJsonFile(entryPath(root, "run"));
    await rm(join(hostDir(root, "run"), DATE, entry.dir, "codex.json"));
    await store.ingest(hot("hot-2", [["codex", 9]], { date: "2026-09-11" }));
    const result = await store.revert("run", { hostIds: [HOST] });
    assert.equal(result.refused, false);
    assert.deepEqual(result.missing, [at(DATE)]);
    assert.deepEqual(result.skipped.map(({ date }) => date), ["2026-09-11"]);
    assert.deepEqual(result.restored, [at("2026-09-12")]);
    assert.deepEqual(await readJsonFile(join(dayDir(root), ".pending")), { kind: "revert", runId: "run" }, "the half-restored date stays busy");
  });
});

test("a marker gone since the capture is a later finished write, for revert and for capture", async (t) => {
  await withStore(async (store, root) => {
    for (const date of [DATE, "2026-09-11"]) {
      // a finishes its write but cannot remove its marker; b captures that, then fails before changing anything.
      await store.ingest(cold("old", [["codex", 1]], { date, generatedAt: "2026-09-17T00:00:00.000Z" }));
      const a = cold("a", [["codex", 2]], { date, generatedAt: "2026-09-17T01:00:00.000Z" });
      await failing(t, "rm", (path) => path === join(dayDir(root, date), ".pending"), () => store.ingest(a));
      assert.equal((await readJsonFile(join(dayDir(root, date), ".pending"))).runId, "a");
      await failing(t, "rename", (path) => path.startsWith(dayDir(root, date)) && path.endsWith("codex.json"), () =>
        assert.rejects(store.ingest(cold("b", [["codex", 3]], { date }))));
      // A retry of a writes the same bytes and clears its marker.
      await store.ingest(a);
      assert.equal(await exists(join(dayDir(root, date), ".pending")), false);
    }
    // Revert b now: the date changed since b's capture, so a stale marker must not come back.
    const state = await folder(dayDir(root));
    const result = await store.revert("b", { hostIds: [HOST] });
    assert.deepEqual(result.conflicts.map(({ date, reason, runId }) => [date, reason, runId]), [[DATE, "newer-write", "a"], ["2026-09-11", "newer-write", "a"]]);
    assert.deepEqual(await folder(dayDir(root)), state);
  });
  await withStore(async (store, root) => {
    await store.ingest(cold("old", [["codex", 1]], { generatedAt: "2026-09-17T00:00:00.000Z" }));
    const a = cold("a", [["codex", 2]], { generatedAt: "2026-09-17T01:00:00.000Z" });
    await failing(t, "rm", (path) => path === join(dayDir(root), ".pending"), () => store.ingest(a));
    await failing(t, "rename", (path) => path.startsWith(dayDir(root)) && path.endsWith("codex.json"), () =>
      assert.rejects(store.ingest(cold("b", [["codex", 3]]))));
    await store.ingest(a);
    const clean = await folder(dayDir(root));
    // b retries instead: it captures again, so its revert goes back to a's finished write, with no marker.
    await store.ingest(cold("b", [["codex", 3]]));
    const entry = await readJsonFile(entryPath(root, "b"));
    assert.deepEqual([entry.dir, entry.capturedPending], ["cap-2", false]);
    assert.deepEqual((await store.revert("b", { hostIds: [HOST] })).restored, [at(DATE)]);
    assert.deepEqual(await folder(dayDir(root)), clean);
  });
});

test("an entry from before capturedPending, with an unreadable captured marker, still counts that marker", async (t) => {
  for (const retry of [false, true]) {
    await withStore(async (store, root) => {
      const old = cold("old", [["codex", 1]], { generatedAt: "2026-09-17T00:00:00.000Z" });
      await store.ingest(old);
      await writeFile(join(dayDir(root), ".pending"), "{broken");
      await failing(t, "rename", (path) => path.startsWith(dayDir(root)) && path.endsWith("codex.json"), () =>
        assert.rejects(store.ingest(cold("b", [["codex", 3]]))));
      assert.equal(await readFile(join(dayDir(root), ".pending"), "utf8"), "{broken");
      // An entry written before the field: no capturedPending, and the unreadable marker parsed as null.
      const entry = await readJsonFile(entryPath(root, "b"));
      delete entry.capturedPending;
      assert.equal(entry.beforePending, null);
      await writeFile(entryPath(root, "b"), JSON.stringify(entry));
      // A redelivery of the captured write finishes and clears the marker.
      await store.ingest(old);
      assert.equal(await exists(join(dayDir(root), ".pending")), false);
      const clean = await folder(dayDir(root));
      if (retry) {
        await store.ingest(cold("b", [["codex", 3]]));
        assert.equal((await readJsonFile(entryPath(root, "b"))).dir, "cap-2", "captured again");
        assert.deepEqual((await store.revert("b", { hostIds: [HOST] })).restored, [at(DATE)]);
        assert.deepEqual(await folder(dayDir(root)), clean);
      } else {
        assert.deepEqual((await store.revert("b", { hostIds: [HOST] })).conflicts.map(({ reason }) => reason), ["newer-write"]);
        assert.deepEqual(await folder(dayDir(root)), clean);
      }
    });
  }
});

test("a date with lost captured files is missing even when its marker cannot be read", async (t) => {
  await withStore(async (store, root) => {
    for (const date of [DATE, "2026-09-11"]) {
      await store.ingest(cold("old", [["codex", 1]], { date, generatedAt: "2026-09-17T00:00:00.000Z" }));
      await store.ingest(cold("run", [["codex", 5]], { date }));
    }
    const entry = await readJsonFile(entryPath(root, "run"));
    await rm(join(hostDir(root, "run"), DATE, entry.dir, "codex.json"));
    await writeFile(join(dayDir(root), ".pending"), JSON.stringify({ kind: "ingest", runId: "x", generatedAt: "2026-09-18T11:00:00.000Z", category: "cold" }));
    await failing(t, "readFile", (path) => path === join(dayDir(root), ".pending"), async () => {
      const result = await store.revert("run", { hostIds: [HOST] });
      assert.deepEqual([result.refused, result.missing, result.restored], [false, [at(DATE)], [at("2026-09-11")]]);
    }, "EACCES");
  });
});

test("an error while checking a date for later writes is a conflict for that date alone", async (t) => {
  await withStore(async (store, root) => {
    for (const date of [DATE, "2026-09-11"]) await store.ingest(cold("old", [["codex", 1]], { date, generatedAt: "2026-09-17T00:00:00.000Z" }));
    // A copied capture, then a write of the run that changed nothing: the check compares raw.json's bytes.
    await failing(t, "link", () => true, () =>
      failing(t, "rename", (path) => path.startsWith(dayDir(root)) && path.endsWith("codex.json"), () =>
        assert.rejects(store.ingest(cold("run", [["codex", 5]])))), "EXDEV");
    await store.ingest(cold("run", [["codex", 5]], { date: "2026-09-11" }));
    let reads = 0;
    await failing(t, "readFile", (path) => path === join(dayDir(root), "raw.json") && ++reads === 2, async () => {
      const refused = await store.revert("run", { hostIds: [HOST] });
      assert.deepEqual([refused.refused, refused.conflicts], [true, [{ ...at(DATE), reason: "newer-write", runId: null, category: null }]]);
    });
    reads = 0;
    await failing(t, "readFile", (path) => path === join(dayDir(root), "raw.json") && ++reads === 2, async () => {
      const partial = await store.revert("run", { hostIds: [HOST], skipConflicts: true });
      assert.deepEqual([partial.skipped.map(({ date }) => date), partial.restored], [[DATE], [at("2026-09-11")]]);
    });
    assert.deepEqual((await store.revert("run", { hostIds: [HOST] })).restored, [at(DATE), at("2026-09-11")]);
  });
});

test("a finish-only retry whose live marker cannot be read skips that date and goes on", async (t) => {
  await withStore(async (store, root) => {
    for (const date of [DATE, "2026-09-11"]) {
      await store.ingest(cold("old", [["codex", 1]], { date, generatedAt: "2026-09-17T00:00:00.000Z" }));
      await store.ingest(cold("run", [["codex", 5]], { date }));
    }
    let entryWrites = 0;
    await failing(t, "rename", (path) => path === entryPath(root, "run") && ++entryWrites === 2, () => assert.rejects(store.revert("run", { hostIds: [HOST] })));
    assert.equal((await readJsonFile(entryPath(root, "run"))).revertPhase, "files");
    await writeFile(join(dayDir(root), ".pending"), JSON.stringify({ kind: "ingest", runId: "x", generatedAt: "2026-09-18T11:00:00.000Z", category: "hot" }));
    await failing(t, "readFile", (path) => path === join(dayDir(root), ".pending"), async () => {
      const result = await store.revert("run", { hostIds: [HOST] });
      assert.equal(result.refused, false);
      assert.deepEqual(result.skipped.map(({ date, reason }) => [date, reason]), [[DATE, "interrupted-write"]]);
      assert.deepEqual(result.restored, [at("2026-09-11")]);
    }, "EACCES");
    assert.equal((await readJsonFile(entryPath(root, "run"))).revertPhase, "files");
  });
});

test("a finish-only retry after the marker swap does not read the snapshot", async (t) => {
  await withStore(async (store, root) => {
    for (const date of [DATE, "2026-09-11"]) {
      await store.ingest(cold("old", [["codex", 1]], { date, generatedAt: "2026-09-17T00:00:00.000Z" }));
      await store.ingest(cold("run", [["codex", 5]], { date }));
    }
    // The swap lands and the "done" write fails; the entry is then made one from before capturedPending.
    let entryWrites = 0;
    await failing(t, "rename", (path) => path === entryPath(root, "run") && ++entryWrites === 2, () => assert.rejects(store.revert("run", { hostIds: [HOST] })));
    const entry = await readJsonFile(entryPath(root, "run"));
    assert.equal(entry.revertPhase, "files");
    delete entry.capturedPending;
    await writeFile(entryPath(root, "run"), JSON.stringify(entry));
    const captured = join(hostDir(root, "run"), DATE, entry.dir);
    await failing(t, "lstat", (path) => path.startsWith(captured), async () => {
      assert.deepEqual((await store.revert("run", { hostIds: [HOST] })).restored, [at(DATE), at("2026-09-11")]);
    }, "EACCES");
  });
});

test("a marker or raw.json that cannot be read is a conflict for its date alone", async (t) => {
  await withStore(async (store, root) => {
    for (const date of [DATE, "2026-09-11", "2026-09-12"]) {
      await store.ingest(cold("old", [["codex", 1]], { date, generatedAt: "2026-09-17T00:00:00.000Z" }));
      await store.ingest(cold("run", [["codex", 5]], { date }));
    }
    await writeFile(join(dayDir(root), ".pending"), JSON.stringify({ kind: "ingest", runId: "run", generatedAt: "2026-09-18T10:00:00.000Z", category: "cold" }));
    const unreadable = (path: string) => path === join(dayDir(root), ".pending") || path === join(dayDir(root, "2026-09-11"), "raw.json");
    await failing(t, "readFile", unreadable, async () => {
      // The unreadable marker could be this revert's own, so the call cannot refuse: it fails with the read error.
      await assert.rejects(store.revert("run", { hostIds: [HOST] }), /readFile failed/);
      const partial = await store.revert("run", { hostIds: [HOST], skipConflicts: true });
      assert.deepEqual(partial.skipped, [
        { ...at(DATE), reason: "interrupted-write", runId: null, category: null },
        { ...at("2026-09-11"), reason: "newer-write", runId: null, category: null },
      ]);
      assert.deepEqual(partial.restored, [at("2026-09-12")]);
    }, "EACCES");
    assert.equal((await readJsonFile(join(dayDir(root, "2026-09-12"), "raw.json"))).runId, "old");
  });
  // A raw.json that cannot be read, with every marker readable: a plain conflict, which a first attempt refuses.
  await withStore(async (store, root) => {
    for (const date of [DATE, "2026-09-11"]) {
      await store.ingest(cold("old", [["codex", 1]], { date, generatedAt: "2026-09-17T00:00:00.000Z" }));
      await store.ingest(cold("run", [["codex", 5]], { date }));
    }
    await failing(t, "readFile", (path) => path === join(dayDir(root), "raw.json"), async () => {
      const refused = await store.revert("run", { hostIds: [HOST] });
      assert.deepEqual([refused.refused, refused.conflicts, refused.restorable], [true, [{ ...at(DATE), reason: "newer-write", runId: null, category: null }], [at("2026-09-11")]]);
    }, "EACCES");
  });
});

test("a retry that cannot read its own marker fails rather than refusing as a first attempt", async (t) => {
  await withStore(async (store, root) => {
    for (const date of [DATE, "2026-09-11"]) {
      await store.ingest(cold("old", [["codex", 1]], { date, generatedAt: "2026-09-17T00:00:00.000Z" }));
      await store.ingest(cold("run", [["codex", 5]], { date }));
    }
    await failing(t, "rename", (path) => path === join(dayDir(root), "raw.json"), () => assert.rejects(store.revert("run", { hostIds: [HOST] })));
    assert.deepEqual(await readJsonFile(join(dayDir(root), ".pending")), { kind: "revert", runId: "run" });
    await store.ingest(hot("hot-2", [["codex", 9]], { date: "2026-09-11" }));
    await failing(t, "readFile", (path) => path === join(dayDir(root), ".pending"), () =>
      assert.rejects(store.revert("run", { hostIds: [HOST] }), /readFile failed/), "EACCES");
    // Once the marker can be read, the retry finishes the date and skips the newer write.
    const retry = await store.revert("run", { hostIds: [HOST] });
    assert.deepEqual([retry.refused, retry.restored, retry.skipped.map(({ date }) => date)], [false, [at(DATE)], ["2026-09-11"]]);
  });
});

test("a retry removes the empty folder an earlier attempt could not", async (t) => {
  await withStore(async (store, root) => {
    await store.ingest(cold("run", [["codex", 5]]));
    await failing(t, "rmdir", (path) => path === dayDir(root), () => assert.rejects(store.revert("run", { hostIds: [HOST] })));
    assert.deepEqual(await readdir(dayDir(root)), []);
    assert.deepEqual((await store.revert("run", { hostIds: [HOST] })).restored, [at(DATE)]);
    assert.equal(await exists(dayDir(root)), false);
  });
});

test("a restore file that fails after it was written leaves no temp file", async (t) => {
  await withStore(async (store, root) => {
    await store.ingest(cold("old", [["codex", 1]], { generatedAt: "2026-09-17T00:00:00.000Z" }));
    const before = await folder(dayDir(root));
    await store.ingest(cold("run", [["codex", 5]]));
    await failing(t, "chmod", (path) => path.startsWith(join(dayDir(root), ".tmp-")), () => assert.rejects(store.revert("run", { hostIds: [HOST] })));
    assert.deepEqual((await readdir(dayDir(root))).filter((name) => name.startsWith(".tmp-")), []);
    assert.deepEqual((await store.revert("run", { hostIds: [HOST] })).restored, [at(DATE)]);
    assert.deepEqual(await folder(dayDir(root)), before);
  });
});

test("a date with tool files but no raw.json, and a tool named entry, are restored", async () => {
  await withStore(async (store, root) => {
    await mkdir(dayDir(root), { recursive: true });
    await writeFile(join(dayDir(root), "entry.json"), JSON.stringify({ toolId: "entry", records: [] }));
    await writeFile(join(dayDir(root), "codex.json"), JSON.stringify({ toolId: "codex", records: [] }));
    const before = await folder(dayDir(root));
    await store.ingest(cold("run", [["entry", 5]]));
    await store.revert("run", { hostIds: [HOST] });
    assert.deepEqual(await folder(dayDir(root)), before);
  });
});

test("a date another run's revert is restoring is busy and left alone", async () => {
  await withStore(async (store, root) => {
    await store.ingest(cold("run", [["codex", 5]]));
    await store.ingest(cold("run", [["codex", 5]], { date: "2026-09-11" }));
    await writeFile(join(dayDir(root), ".pending"), JSON.stringify({ kind: "revert", runId: "other" }));
    const state = await folder(dayDir(root));
    const result = await store.revert("run", { hostIds: [HOST] });
    assert.deepEqual(result.busy, [{ ...at(DATE), runId: "other" }]);
    assert.deepEqual(result.restored, [at("2026-09-11")]);
    assert.deepEqual(await folder(dayDir(root)), state);
  });
});

test("a revert that stops while restoring files leaves the date busy, and a retry finishes it", async (t) => {
  await withStore(async (store, root) => {
    await store.ingest(cold("old", [["codex", 1], ["claude", 2]], { generatedAt: "2026-09-17T00:00:00.000Z" }));
    const before = await folder(dayDir(root));
    await store.ingest(cold("run", [["codex", 5]]));
    await store.ingest(cold("run", [["codex", 5]], { date: "2026-09-11" }));
    // The first date's raw.json cannot be put back.
    await failing(t, "rename", (path) => path === join(dayDir(root), "raw.json"), () =>
      assert.rejects(store.revert("run", { hostIds: [HOST] }), /rename failed/));
    assert.deepEqual(await readJsonFile(join(dayDir(root), ".pending")), { kind: "revert", runId: "run" });
    assert.equal((await readJsonFile(entryPath(root, "run"))).revertPhase, undefined);
    assert.equal((await readdir(dayDir(root))).some((name) => name.startsWith(".tmp-")), false, "no temp file left");
    // An ingest for the half-restored date fails at once; another date goes on.
    await assert.rejects(store.ingest(hot("hot-2", [["codex", 9]])), DateBusyError);
    assert.equal((await store.ingest(hot("hot-2", [["codex", 9]], { date: "2026-09-14" }))).written, true);

    const retry = await store.revert("run", { hostIds: [HOST] });
    assert.equal(retry.refused, false);
    assert.deepEqual(retry.restored, [at(DATE), at("2026-09-11")]);
    assert.deepEqual(await folder(dayDir(root)), before);
  });
});

test("a revert that stops after the files are back finishes on a retry, whether or not the marker was swapped", async (t) => {
  await withStore(async (store, root) => {
    await store.ingest(cold("old", [["codex", 1]], { generatedAt: "2026-09-17T00:00:00.000Z" }));
    const before = await folder(dayDir(root));
    await store.ingest(cold("run", [["codex", 5]]));
    // Stop before the marker swap: the "done" write fails after the files and the "files" phase are in place.
    let entryWrites = 0;
    await failing(t, "rename", (path) => path === entryPath(root, "run") && ++entryWrites === 2, () =>
      assert.rejects(store.revert("run", { hostIds: [HOST] })));
    // The marker swap happened before the failed write; put this revert's marker back to stop before the swap instead.
    assert.equal((await readJsonFile(entryPath(root, "run"))).revertPhase, "files");
    await writeFile(join(dayDir(root), ".pending"), JSON.stringify({ kind: "revert", runId: "run" }));
    const retry = await store.revert("run", { hostIds: [HOST] });
    assert.deepEqual(retry.restored, [at(DATE)]);
    assert.deepEqual(await folder(dayDir(root)), before);
    assert.equal((await readJsonFile(entryPath(root, "run"))).revertPhase, "done");
  });
});

test("after the marker swap, a write lands before the retry: the retry finishes the date and keeps that write", async (t) => {
  await withStore(async (store, root) => {
    await store.ingest(cold("old", [["codex", 1]], { generatedAt: "2026-09-17T00:00:00.000Z" }));
    await store.ingest(cold("run", [["codex", 5]]));
    let entryWrites = 0;
    await failing(t, "rename", (path) => path === entryPath(root, "run") && ++entryWrites === 2, () =>
      assert.rejects(store.revert("run", { hostIds: [HOST] })));
    assert.equal(await exists(join(dayDir(root), ".pending")), false, "the marker is gone");
    // Not busy, so a hot refresh writes the date.
    await store.ingest(hot("hot-2", [["codex", 9]]));
    const state = await folder(dayDir(root));
    const retry = await store.revert("run", { hostIds: [HOST] });
    assert.deepEqual(retry.restored, [at(DATE)]);
    assert.deepEqual(await folder(dayDir(root)), state);
  });
});

test("a pruned date and a date whose captured files are gone are missing, never restored", async () => {
  await withStore(async (store, root, logs) => {
    for (const date of [DATE, "2026-09-11", "2026-09-12"]) {
      await store.ingest(cold("old", [["codex", 1]], { date, generatedAt: "2026-09-17T00:00:00.000Z" }));
      await store.ingest(cold("run", [["codex", 5]], { date }));
    }
    // A prune listed the first date and stopped before deleting its files; the second lost a captured file.
    const host = join(hostDir(root, "run"), "host.json");
    await writeFile(host, JSON.stringify({ ...(await readJsonFile(host)), prunedAt: "2026-09-18T11:00:00.000Z", prunedDates: [DATE] }));
    const entry = await readJsonFile(entryPath(root, "run", "2026-09-11"));
    await rm(join(hostDir(root, "run"), "2026-09-11", entry.dir, "codex.json"));
    const states = await Promise.all([DATE, "2026-09-11"].map((date) => folder(dayDir(root, date))));
    const result = await store.revert("run", { hostIds: [HOST] });
    assert.deepEqual(result.missing, [at(DATE), at("2026-09-11")]);
    assert.deepEqual(result.restored, [at("2026-09-12")]);
    assert.deepEqual(await Promise.all([DATE, "2026-09-11"].map((date) => folder(dayDir(root, date)))), states);
    assert.ok(logs.some((line) => line.includes("lost captured files")));
  });
});

test("a refill hold keeps scheduled runs off a reverted date until a manual cold write", async () => {
  await withStore(async (store, root) => {
    await store.ingest(cold("run", [["codex", 5]]));
    await store.revert("run", { hostIds: [HOST] });
    assert.equal(await exists(dayDir(root)), false);
    for (const runId of ["scheduled-a", "scheduled-b"]) {
      assert.deepEqual(await store.ingest(cold(runId, [["codex", 5]]), { scheduled: true }), { written: false, hostId: HOST, date: DATE, skipped: "refill-hold" });
    }
    assert.equal(await exists(dayDir(root)), false, "a held date is not created");
    // A hot write is not held back, and does not end the hold.
    assert.equal((await store.ingest(hot("hot-1", [["codex", 1]]))).written, true);
    assert.deepEqual([...await store.readRefillHold(HOST)], [DATE]);
    // A manual cold write lands and ends the hold.
    assert.equal((await store.ingest(cold("manual", [["codex", 7]]))).written, true);
    assert.deepEqual([...await store.readRefillHold(HOST)], []);
    assert.equal(await exists(join(root, ".snapshots", "holds", `${HOST}.json`)), false);
    assert.equal((await store.ingest(cold("scheduled-c", [["codex", 8]]), { scheduled: true })).written, true);
  });
});

test("a failed manual write keeps the hold, and a hold that cannot be cleared does not fail the write", async (t) => {
  await withStore(async (store, root, logs) => {
    await store.ingest(cold("run", [["codex", 5]]));
    await store.ingest(cold("run", [["codex", 5]], { date: "2026-09-11" }));
    await store.revert("run", { hostIds: [HOST] });
    await failing(t, "rename", (path) => path.endsWith("raw.json"), () => assert.rejects(store.ingest(cold("manual", [["codex", 7]]))));
    assert.deepEqual([...await store.readRefillHold(HOST)], [DATE, "2026-09-11"]);
    const holdFile = join(root, ".snapshots", "holds", `${HOST}.json`);
    await failing(t, "rename", (path) => path === holdFile, async () => {
      assert.equal((await store.ingest(cold("manual", [["codex", 7]]))).written, true);
    });
    assert.ok(logs.some((line) => line.includes("Could not end the refill hold")));
    assert.deepEqual([...await store.readRefillHold(HOST)], [DATE, "2026-09-11"]);
  });
});

test("revert and ingests of the same and other dates run together without deadlock", async () => {
  await withStore(async (store, root) => {
    const dates = ["2026-09-10", "2026-09-11", "2026-09-12", "2026-09-13"];
    for (const date of dates) await store.ingest(cold("run", [["codex", 5]], { date }));
    for (const date of dates) await store.ingest(cold("run2", [["codex", 6]], { date, hostId: "desk" }));
    const work = [
      store.revert("run", { hostIds: [HOST] }),
      store.revert("run2", { hostIds: ["desk"] }),
      ...dates.map((date) => store.ingest(hot("hot-x", [["codex", 9]], { date, generatedAt: "2026-09-18T11:00:00.000Z" }))),
      ...dates.map((date) => store.ingest(cold("manual", [["codex", 9]], { date, hostId: "desk", generatedAt: "2026-09-18T11:00:00.000Z" }))),
    ];
    const settled = await Promise.race([
      Promise.allSettled(work),
      new Promise((resolve) => setTimeout(() => resolve("timeout"), 10_000)),
    ]);
    assert.notEqual(settled, "timeout");
    // Each date is either reverted (and maybe rewritten after) or left with a conflict: never half-done.
    for (const hostId of [HOST, "desk"]) {
      for (const date of dates) assert.equal(await exists(join(dayDir(root, date, hostId), ".pending")), false);
    }
  });
});

test("two reverts over the same dates, naming hosts in opposite orders, both finish", async () => {
  await withStore(async (store, root) => {
    const dates = [DATE, "2026-09-11", "2026-09-12"];
    for (const hostId of [HOST, "desk"]) {
      for (const date of dates) {
        await store.ingest(cold("x", [["codex", 1]], { hostId, date, generatedAt: "2026-09-17T00:00:00.000Z" }));
        await store.ingest(cold("y", [["codex", 2]], { hostId, date, generatedAt: "2026-09-17T01:00:00.000Z" }));
      }
    }
    const settled = await Promise.race([
      Promise.all([store.revert("y", { hostIds: [HOST, "desk"] }), store.revert("x", { hostIds: ["desk", HOST] }), store.revert("y", { hostIds: ["desk", HOST] })]),
      new Promise((resolve) => setTimeout(() => resolve("timeout"), 10_000)),
    ]);
    assert.notEqual(settled, "timeout");
    // Whichever order they ran in, y is back out; x was either refused (y still there) or reverted after y.
    for (const hostId of [HOST, "desk"]) {
      for (const date of dates) assert.equal(await exists(join(dayDir(root, date, hostId), ".pending")), false);
    }
    assert.equal((await readJsonFile(entryPath(root, "y"))).revertPhase, "done");
  });
});

test("a chain of runs on one date reverts newest first, and the older run is refused while the newer one stands", async () => {
  await withStore(async (store, root) => {
    await store.ingest(cold("old", [["codex", 1]], { generatedAt: "2026-09-17T00:00:00.000Z" }));
    const original = await folder(dayDir(root));
    await store.ingest(cold("a", [["codex", 2], ["claude", 1]], { generatedAt: "2026-09-17T01:00:00.000Z" }));
    const afterA = await folder(dayDir(root));
    await store.ingest(cold("b", [["codex", 3]], { generatedAt: "2026-09-17T02:00:00.000Z" }));
    const first = await store.revert("a", { hostIds: [HOST] });
    assert.equal(first.refused, true);
    assert.deepEqual(first.conflicts.map(({ runId, reason }) => [runId, reason]), [["b", "newer-write"]]);
    assert.deepEqual((await store.revert("b", { hostIds: [HOST] })).restored, [at(DATE)]);
    assert.deepEqual(await folder(dayDir(root)), afterA);
    // a was stopped by its refused attempt, which changed nothing, so its next attempt may still refuse; here none conflicts.
    const second = await store.revert("a", { hostIds: [HOST] });
    assert.deepEqual([second.refused, second.restored], [false, [at(DATE)]]);
    assert.deepEqual(await folder(dayDir(root)), original);
  });
});

test("a scheduled run that filled an empty date has nothing to restore there, and its usage stays", async () => {
  await withStore(async (store, root) => {
    await store.ingest(cold("scheduled-2026-09-10", [["codex", 5]]), { scheduled: true });
    const state = await folder(dayDir(root));
    const result = await store.revert("scheduled-2026-09-10", { hostIds: [HOST] });
    assert.deepEqual([result.refused, result.restored, result.missing], [false, [], []]);
    assert.deepEqual(await folder(dayDir(root)), state);
    assert.deepEqual([...await store.readRefillHold(HOST)], []);
  });
});

test("an invalid refill hold fails the revert before any date changes", async () => {
  await withStore(async (store, root) => {
    await store.ingest(cold("old", [["codex", 1]], { generatedAt: "2026-09-17T00:00:00.000Z" }));
    await store.ingest(cold("run", [["codex", 5]]));
    const state = await folder(dayDir(root));
    const holdFile = join(root, ".snapshots", "holds", `${HOST}.json`);
    await mkdir(join(root, ".snapshots", "holds"), { recursive: true });
    await writeFile(holdFile, "{broken");
    await assert.rejects(store.revert("run", { hostIds: [HOST] }), /Invalid refill hold|JSON/);
    assert.deepEqual(await folder(dayDir(root)), state, "no marker, nothing changed");
    assert.equal(await exists(join(dayDir(root), ".pending")), false, "the date is not busy");
    await rm(holdFile);
    assert.deepEqual((await store.revert("run", { hostIds: [HOST] })).restored, [at(DATE)]);
  });
});

/**
 * Run `body` with the first rename onto `hold` held until a rename onto `release` has landed. `held` resolves once that
 * rename is waiting, `released` once the release rename has landed.
 */
async function gated(t: import("node:test").TestContext, hold: string, release: string, body: (gate: { held: Promise<void>; released: Promise<void> }) => Promise<void>): Promise<void> {
  const original = fs.rename;
  let reach!: () => void;
  let open!: () => void;
  const held = new Promise<void>((resolve) => { reach = resolve; });
  const released = new Promise<void>((resolve) => { open = resolve; });
  let armed = true;
  const mock = t.mock.method(fs, "rename", async (from: Parameters<typeof fs.rename>[0], to: Parameters<typeof fs.rename>[1]) => {
    if (armed && String(to) === hold) {
      armed = false;
      reach();
      await released;
    }
    await original(from, to);
    if (String(to) === release) open();
  });
  syncBuiltinESMExports();
  try {
    await body({ held, released });
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
}

test("a chunk of the run that arrives while the revert starts is either reverted or skipped", async (t) => {
  // Each ordering is forced. "captured": the chunk has captured the date and waits at its first rename into the date
  // until the revert has stopped the run; its write lands, then the revert puts it back. "stopped": the chunk is sent
  // once the stop marker is in place and is skipped. Either way nothing of the chunk stays.
  for (const order of ["captured", "stopped"] as const) {
    await withStore(async (store, root) => {
      await store.ingest(cold("old", [["codex", 1]], { generatedAt: "2026-09-17T00:00:00.000Z" }));
      const before = await folder(dayDir(root));
      await store.ingest(cold("run", [["codex", 5]]));
      const chunk = () => store.ingest(cold("run", [["codex", 6], ["claude", 1]], { generatedAt: "2026-09-18T10:05:00.000Z" }));
      const revert = () => store.revert("run", { hostIds: [HOST] });
      await gated(t, join(dayDir(root), ".pending"), join(hostDir(root, "run"), "reverted.json"), async ({ held, released }) => {
        const [written, result] = order === "captured"
          ? await (async () => { const pending = chunk(); await held; return Promise.all([pending, revert()]); })()
          : await (async () => { const pending = revert(); await released; return Promise.all([chunk(), pending]); })();
        assert.equal(written.written, order === "captured", order);
        if (order === "stopped") assert.equal(written.skipped, "run-stopped");
        assert.deepEqual(result.restored, [at(DATE)], order);
      });
      assert.deepEqual(await folder(dayDir(root)), before, order);
    });
  }
  // A chunk for a date the run has not written yet: captured and reverted, or skipped. Either way nothing stays.
  for (const order of ["captured", "stopped"] as const) {
    await withStore(async (store, root) => {
      await store.ingest(cold("run", [["codex", 5]]));
      const chunk = () => store.ingest(cold("run", [["codex", 6]], { date: "2026-09-11" }));
      const revert = () => store.revert("run", { hostIds: [HOST] });
      await gated(t, join(dayDir(root, "2026-09-11"), ".pending"), join(hostDir(root, "run"), "reverted.json"), async ({ held, released }) => {
        const [written, result] = order === "captured"
          ? await (async () => { const pending = chunk(); await held; return Promise.all([pending, revert()]); })()
          : await (async () => { const pending = revert(); await released; return Promise.all([chunk(), pending]); })();
        assert.equal(written.written, order === "captured", `new date, ${order}`);
        if (order === "stopped") assert.equal(written.skipped, "run-stopped");
        assert.deepEqual(result.restored.map((date) => date.date).sort(), order === "captured" ? ["2026-09-11", DATE].sort() : [DATE], `new date, ${order}`);
      });
      assert.equal(await exists(dayDir(root, "2026-09-11")), false, `new date, ${order}`);
      if (order === "captured") assert.equal((await readJsonFile(entryPath(root, "run", "2026-09-11"))).revertPhase, "done");
    });
  }
});

test("a revert that fails at any file operation is finished by a retry", async (t) => {
  // Every file operation a revert makes; each must be failed at least once.
  const names = ["rename", "rm", "writeFile", "chmod", "rmdir", "mkdir", "readFile", "stat", "lstat", "readdir"] as const;
  const failedNames = new Set<string>();
  let k = 0;
  for (;;) {
    k++;
    let failed = false;
    await withStore(async (store, root) => {
      // One date with usage and an archive, one empty before the run, one with another write's interrupted marker, and
      // one with a dangling link where the run's write failed before changing anything (its check compares files).
      await store.ingest(cold("old", [["codex", 1], ["claude", 2]], { generatedAt: "2026-09-17T00:00:00.000Z" }));
      await store.ingest(cold("old", [["codex", 1]], { generatedAt: "2026-09-17T01:00:00.000Z" }));
      await store.ingest(cold("old", [["codex", 1]], { date: "2026-09-12", generatedAt: "2026-09-17T00:00:00.000Z" }));
      await writeFile(join(dayDir(root, "2026-09-12"), ".pending"), JSON.stringify({ kind: "ingest", runId: "crashed", generatedAt: "2026-09-17T05:00:00.000Z", category: "cold" }));
      await store.ingest(cold("old", [["codex", 1]], { date: "2026-09-13", generatedAt: "2026-09-17T00:00:00.000Z" }));
      await symlink(join(root, "nowhere.json"), join(dayDir(root, "2026-09-13"), "unused.json"));
      const dates = [DATE, "2026-09-11", "2026-09-12", "2026-09-13"];
      const before = await Promise.all(dates.map((date) => folder(dayDir(root, date))));
      for (const date of dates.slice(0, 3)) await store.ingest(cold("run", [["codex", 5]], { date }));
      await failing(t, "rename", (path) => path.startsWith(dayDir(root, "2026-09-13")) && path.endsWith("codex.json"), () =>
        assert.rejects(store.ingest(cold("run", [["codex", 5]], { date: "2026-09-13" }))));
      let calls = 0;
      const mocks = names.map((name) => {
        const original = fs[name] as (...args: unknown[]) => Promise<unknown>;
        return t.mock.method(fs, name, async (...args: unknown[]) => {
          if (++calls === k) {
            failed = true;
            failedNames.add(name);
            throw Object.assign(new Error(`${name} failed`), { code: "EIO" });
          }
          return original(...args);
        });
      });
      syncBuiltinESMExports();
      try {
        await store.revert("run", { hostIds: [HOST] }).catch(() => undefined);
      } finally {
        for (const mock of mocks) mock.mock.restore();
        syncBuiltinESMExports();
      }
      const retry = await store.revert("run", { hostIds: [HOST] });
      assert.deepEqual(retry.restored, dates.map((date) => at(date)), `call ${k}`);
      assert.deepEqual(await Promise.all(dates.map((date) => folder(dayDir(root, date)))), before, `call ${k}`);
      assert.equal(await exists(journalPath(root)), false, `call ${k}: nothing left in the journal`);
    });
    if (!failed) break;
  }
  assert.deepEqual([...failedNames].sort(), [...names].sort());
});

test("a run ID with path characters stays inside .snapshots", async () => {
  await withStore(async (store, root) => {
    await store.ingest(cold("../../escape", [["codex", 5]]));
    const result = await store.revert("../../escape", { hostIds: [HOST] });
    assert.deepEqual(result.restored, [at(DATE)]);
    assert.equal(await exists(join(root, "..", "escape")), false);
    assert.equal((await readJsonFile(join(runDir(root, "../../escape"), "run.json"))).runId, "../../escape");
  });
});

// Revert journal: replay and abandon.

/** A revert of "run" on DATE and 2026-09-11 that throws on DATE after its marker is in: DATE is half-restored and busy. */
async function halfRestored(t: import("node:test").TestContext, store: FilesystemUsageStore, root: string): Promise<Array<Record<string, string>>> {
  await store.ingest(cold("old", [["codex", 1]], { generatedAt: "2026-09-17T00:00:00.000Z" }));
  await store.ingest(cold("old", [["codex", 2]], { date: "2026-09-11", generatedAt: "2026-09-17T00:00:00.000Z" }));
  const before = [await folder(dayDir(root)), await folder(dayDir(root, "2026-09-11"))];
  await store.ingest(cold("run", [["codex", 5], ["claude", 1]]));
  await store.ingest(cold("run", [["codex", 6]], { date: "2026-09-11" }));
  await failing(t, "rename", (path) => path === join(dayDir(root), "raw.json"), () => assert.rejects(store.revert("run", { hostIds: [HOST] }), /rename failed/));
  assert.equal((await readJsonFile(join(dayDir(root), ".pending"))).kind, "revert");
  return before;
}

/** Run `body` with a promise that resolves once the first call of fs `name` on a matching path has completed. */
async function afterCall(t: import("node:test").TestContext, name: "readFile", matches: (path: string) => boolean, body: (done: Promise<void>) => Promise<void>): Promise<void> {
  const original = fs[name] as (...args: unknown[]) => Promise<unknown>;
  let signal!: () => void;
  const done = new Promise<void>((resolve) => { signal = resolve; });
  let armed = true;
  const mock = t.mock.method(fs, name, async (...args: unknown[]) => {
    const result = await original(...args);
    if (armed && matches(String(args[0]))) {
      armed = false;
      signal();
    }
    return result;
  });
  syncBuiltinESMExports();
  try {
    await body(done);
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
}

test("a revert that throws stays in the journal, and a replay finishes it while other dates are written", async (t) => {
  await withStore(async (store, root, logs) => {
    const before = await halfRestored(t, store, root);
    assert.deepEqual((await readJsonFile(journalPath(root))).reverts, [{ runId: "run", hostIds: [HOST], skipConflicts: false, attempts: 0 }]);
    // Ingests do not wait for the replay: the busy date fails at once, other dates are written.
    await assert.rejects(store.ingest(cold("next", [["codex", 9]])), DateBusyError);
    assert.equal((await store.ingest(cold("next", [["codex", 9]], { date: "2026-09-14" }))).written, true);

    await store.replayReverts();
    assert.deepEqual([await folder(dayDir(root)), await folder(dayDir(root, "2026-09-11"))], before);
    assert.equal(await exists(journalPath(root)), false);
    assert.ok(logs.some((line) => line === `Replayed the revert of run run on ${HOST}: 2 restored, 0 skipped, 0 busy, 0 missing`), logs.join("\n"));
    assert.equal((await store.revert("run", { hostIds: [HOST] })).retrying, false);
    assert.equal((await store.ingest(cold("next", [["codex", 9]]))).written, true);
  });
});

test("a revert cut off by a stop of the process is finished by the next store's replay", async (t) => {
  await withStore(async (store, root) => {
    const before = await halfRestored(t, store, root);
    store.close();
    const restarted = new FilesystemUsageStore({ dataRoot: root, now: () => new Date("2026-09-18T12:00:00.000Z"), log: () => undefined });
    try {
      await restarted.replayReverts();
    } finally {
      restarted.close();
    }
    assert.deepEqual([await folder(dayDir(root)), await folder(dayDir(root, "2026-09-11"))], before);
    assert.equal(await exists(journalPath(root)), false);
  });
});

test("retries of a revert share its journal entry, and a failed replay counts its attempts and is tried again", async (t) => {
  await withStore(async (store, root, logs) => {
    const before = await halfRestored(t, store, root);
    await failing(t, "rename", (path) => path === join(dayDir(root), "raw.json"), async () => {
      await assert.rejects(store.revert("run", { hostIds: [HOST] }), /rename failed/);
      await store.replayReverts();
    });
    const [entry, ...rest] = (await readJsonFile(journalPath(root))).reverts;
    assert.deepEqual(rest, [], "one entry for the request");
    assert.ok(entry.attempts >= 1, JSON.stringify(entry));
    assert.ok(logs.some((line) => /^Replay of the revert of run run on my-laptop failed: rename failed \(attempt 1\)$/.test(line)), logs.join("\n"));
    // The replay comes again on its own once the fault is gone.
    for (let wait = 0; await exists(journalPath(root)); wait++) {
      assert.ok(wait < 500, "replayed within 5 s");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await store.replayReverts();
    assert.deepEqual([await folder(dayDir(root)), await folder(dayDir(root, "2026-09-11"))], before);
  }, { revertReplayDelayMs: 5 });
});

test("a revert that returns is not journaled, also when it is refused or finds only dates another revert is restoring", async (t) => {
  await withStore(async (store, root) => {
    // A first-attempt refusal.
    await store.ingest(cold("old", [["codex", 1]], { generatedAt: "2026-09-17T00:00:00.000Z" }));
    await store.ingest(cold("a", [["codex", 2]]));
    await store.ingest(hot("hot-1", [["codex", 3]], { generatedAt: "2026-09-18T11:00:00.000Z" }));
    assert.equal((await store.revert("a", { hostIds: [HOST] })).refused, true);
    assert.equal(await exists(journalPath(root)), false);
  });
  await withStore(async (store, root) => {
    // Run b wrote the date after run a; b's revert is cut off, so the date is busy for a's revert.
    await store.ingest(cold("old", [["codex", 1]], { generatedAt: "2026-09-17T00:00:00.000Z" }));
    const before = await folder(dayDir(root));
    await store.ingest(cold("a", [["codex", 2]]));
    await store.ingest(cold("b", [["codex", 3]]));
    await failing(t, "rename", (path) => path === join(dayDir(root), "raw.json"), () => assert.rejects(store.revert("b", { hostIds: [HOST] })));
    const result = await store.revert("a", { hostIds: [HOST] });
    assert.deepEqual(result.busy, [{ ...at(DATE), runId: "b" }]);
    assert.deepEqual((await readJsonFile(journalPath(root))).reverts.map((entry: { runId: string }) => entry.runId), ["b"], "only b's revert is journaled");
    // Once b's revert is finished, a's goes through.
    await store.replayReverts();
    assert.deepEqual((await store.revert("a", { hostIds: [HOST] })).restored, [at(DATE)]);
    assert.deepEqual(await folder(dayDir(root)), before);
    assert.equal(await exists(journalPath(root)), false);
  });
});

test("an invalid revert journal fails a revert before it stops the run", async () => {
  await withStore(async (store, root, logs) => {
    await store.ingest(cold("run", [["codex", 5]]));
    await mkdir(join(root, ".snapshots"), { recursive: true });
    await writeFile(journalPath(root), "{broken");
    await assert.rejects(store.revert("run", { hostIds: [HOST] }), /JSON/);
    assert.equal(await exists(join(hostDir(root, "run"), "reverted.json")), false);
    await store.replayReverts();
    assert.ok(logs.some((line) => line.startsWith("Could not read the revert journal")), logs.join("\n"));
    await writeFile(journalPath(root), JSON.stringify({ reverts: [{ runId: "run", hostIds: ["../x"], skipConflicts: false, attempts: 0 }] }));
    await assert.rejects(store.revert("run", { hostIds: [HOST] }), /Invalid revert journal/);
  });
});

test("an abandon leaves a half-restored date as it is, ends the revert and lets the date be written", async (t) => {
  await withStore(async (store, root, logs) => {
    await halfRestored(t, store, root);
    const half = await folder(dayDir(root));
    const result = await store.abandonRevert("run");
    assert.deepEqual(result.abandoned, [at(DATE)], "only the date it had started");
    const files = { ...half, ".pending": `${JSON.stringify(ABANDONED)}\n` };
    assert.deepEqual(await folder(dayDir(root)), files, "files left as they were, the marker no longer a revert's");
    assert.equal((await readJsonFile(entryPath(root, "run"))).revertPhase, "abandoned");
    assert.equal((await readJsonFile(entryPath(root, "run", "2026-09-11"))).revertPhase, undefined);
    assert.equal(await exists(journalPath(root)), false);
    assert.ok(logs.includes(`Abandoned the revert of run run on ${HOST} for ${DATE}: the date is left half-restored`), logs.join("\n"));
    // A replay has nothing to do, and the run stays stopped.
    await store.replayReverts();
    assert.deepEqual(await folder(dayDir(root)), files);
    assert.equal((await store.ingest(cold("run", [["codex", 7]]))).skipped, "run-stopped");
    // A later revert checks the abandoned date from scratch: raw.json is still the run's, so it is restored.
    const again = await store.revert("run", { hostIds: [HOST] });
    assert.deepEqual(again.restored, [at(DATE), at("2026-09-11")]);
    assert.equal((await store.ingest(cold("next", [["codex", 9]]))).written, true);
  });
});

test("a date whose captured files are lost keeps the revert journaled and busy until it is abandoned", async (t) => {
  await withStore(async (store, root) => {
    await halfRestored(t, store, root);
    const captured = join(hostDir(root, "run"), DATE, (await readJsonFile(entryPath(root, "run"))).dir);
    await rm(join(captured, "codex.json"));
    const result = await store.revert("run", { hostIds: [HOST] });
    assert.deepEqual(result.missing, [at(DATE)]);
    assert.deepEqual(result.restored, [at("2026-09-11")]);
    assert.deepEqual((await readJsonFile(journalPath(root))).reverts.map((entry: { stuck?: boolean }) => entry.stuck), [true], "kept: the date is still busy");
    await assert.rejects(store.ingest(cold("next", [["codex", 9]])), DateBusyError);
    assert.deepEqual((await store.abandonRevert("run")).abandoned, [at(DATE)]);
    assert.equal(await exists(journalPath(root)), false);
    assert.equal((await store.ingest(cold("next", [["codex", 9]]))).written, true);
  });
});

test("a revert kept only for a date no attempt can finish is left alone by the replay, so a busy date is not restored unasked", async (t) => {
  await withStore(async (store, root) => {
    await halfRestored(t, store, root);
    // Run b wrote 2026-09-11 after the run, and b's revert there is cut off: the date is busy for the run's revert.
    const second = "2026-09-11";
    await store.ingest(cold("b", [["codex", 7]], { date: second }));
    await failing(t, "rename", (path) => path === join(dayDir(root, second), "raw.json"), () => assert.rejects(store.revert("b", { hostIds: [HOST] })));
    // And DATE, half-restored by the run's revert, has lost a captured file.
    const captured = join(hostDir(root, "run"), DATE, (await readJsonFile(entryPath(root, "run"))).dir);
    await rm(join(captured, "codex.json"));
    const result = await store.revert("run", { hostIds: [HOST] });
    assert.deepEqual([result.missing, result.busy, result.retrying], [[at(DATE)], [{ ...at(second), runId: "b" }], false]);
    const stuck = (entries: Array<{ runId: string; stuck?: boolean }>) => entries.map((entry) => [entry.runId, entry.stuck]);
    assert.deepEqual(stuck((await readJsonFile(journalPath(root))).reverts), [["run", true], ["b", undefined]]);
    // The replay finishes b's revert, and leaves the date as b's revert put it back, also in a second pass, which would
    // find the date free.
    await store.replayReverts();
    await store.replayReverts();
    assert.equal((await readJsonFile(join(dayDir(root, second), "raw.json"))).runId, "run", "not restored by the run's revert");
    assert.deepEqual(stuck((await readJsonFile(journalPath(root))).reverts), [["run", true]]);
    // Asked again, the run's revert restores it; the entry stays, stuck, for DATE until it is abandoned.
    assert.deepEqual((await store.revert("run", { hostIds: [HOST] })).restored, [at(second)]);
    assert.deepEqual(stuck((await readJsonFile(journalPath(root))).reverts), [["run", true]]);
    assert.deepEqual((await store.abandonRevert("run")).abandoned, [at(DATE)]);
    assert.equal(await exists(journalPath(root)), false);
  });
});

test("an explicit retry of a stuck revert is replayed if it fails", async (t) => {
  await withStore(async (store, root, logs) => {
    await halfRestored(t, store, root);
    const captured = join(hostDir(root, "run"), DATE, (await readJsonFile(entryPath(root, "run"))).dir);
    await rm(join(captured, "codex.json"));
    await store.revert("run", { hostIds: [HOST] });
    assert.equal((await readJsonFile(journalPath(root))).reverts[0].stuck, true);
    // A retry may change dates again, so it clears the flag before anything else; here it fails right after.
    await failing(t, "chmod", (path) => path === journalPath(root), () => assert.rejects(store.revert("run", { hostIds: [HOST] })));
    assert.equal((await readJsonFile(journalPath(root))).reverts[0].stuck, undefined, "the failed retry is replayed");
    logs.length = 0;
    await store.replayReverts();
    assert.ok(logs.some((line) => line.startsWith("Replayed the revert of run run")), logs.join("\n"));
    assert.equal((await readJsonFile(journalPath(root))).reverts[0].stuck, true);
  });
});

/**
 * Three failed replays, then an explicit attempt that marks the revert stuck (with `markFault`, the mark's write lands
 * and then fails), then an explicit retry that clears the mark and fails: the replay of it counts from 1.
 */
async function countAfterStuck(t: import("node:test").TestContext, markFault: boolean): Promise<void> {
  await withStore(async (store, root, logs) => {
    await halfRestored(t, store, root);
    store.close();
    const replaying = new FilesystemUsageStore({ dataRoot: root, now: () => new Date("2026-09-18T12:00:00.000Z"), log: (line) => logs.push(line) });
    try {
      await failing(t, "rename", (path) => path === join(dayDir(root), "raw.json"), async () => {
        for (let pass = 0; pass < 3; pass++) await replaying.replayReverts();
      });
      assert.equal((await readJsonFile(journalPath(root))).reverts[0].attempts, 3);
      const captured = join(hostDir(root, "run"), DATE, (await readJsonFile(entryPath(root, "run"))).dir);
      await rm(join(captured, "codex.json"));
      if (markFault) {
        await failing(t, "chmod", (path) => path === journalPath(root), () => assert.rejects(replaying.revert("run", { hostIds: [HOST] })));
      } else {
        await replaying.revert("run", { hostIds: [HOST] });
      }
      assert.deepEqual((await readJsonFile(journalPath(root))).reverts.map((entry: { attempts: number; stuck?: boolean }) => [entry.attempts, entry.stuck]), [[0, true]]);
      await failing(t, "chmod", (path) => path === journalPath(root), () => assert.rejects(replaying.revert("run", { hostIds: [HOST] })));
      logs.length = 0;
      await failing(t, "readFile", (path) => path === entryPath(root, "run"), () => replaying.replayReverts());
      assert.ok(logs.some((line) => line.startsWith("Replay of the revert of run run") && line.endsWith("(attempt 1)")), logs.join("\n"));
    } finally {
      replaying.close();
    }
  });
}

test("a revert marked stuck starts its failure count afresh", (t) => countAfterStuck(t, false));

test("a revert marked stuck starts its failure count afresh also when the mark's journal write landed and then failed", (t) => countAfterStuck(t, true));

test("an abandon cut off partway is finished by the replay, never the revert", async (t) => {
  await withStore(async (store, root, logs) => {
    await halfRestored(t, store, root);
    const half = await folder(dayDir(root));
    await failing(t, "rename", (path) => path === join(dayDir(root), ".pending"), () => assert.rejects(store.abandonRevert("run"), /rename failed/));
    assert.deepEqual((await readJsonFile(journalPath(root))).reverts, [{ runId: "run", hostIds: [HOST], skipConflicts: false, attempts: 0, abandoning: true }]);
    assert.equal((await readJsonFile(entryPath(root, "run"))).revertPhase, "abandoned");
    await assert.rejects(store.ingest(cold("next", [["codex", 9]])), DateBusyError, "the marker is still there");
    await store.replayReverts();
    assert.deepEqual(await folder(dayDir(root)), { ...half, ".pending": `${JSON.stringify(ABANDONED)}\n` }, "left half-restored, not restored");
    assert.equal(await exists(journalPath(root)), false);
    assert.ok(logs.includes("Finished the abandon of the revert of run run"), logs.join("\n"));
  });
  await withStore(async (store, root) => {
    // An abandon of a run with no revert journaled is recorded too, so it is finished the same way.
    await halfRestored(t, store, root);
    await rm(journalPath(root));
    await failing(t, "rename", (path) => path === join(dayDir(root), ".pending"), () => assert.rejects(store.abandonRevert("run")));
    assert.deepEqual((await readJsonFile(journalPath(root))).reverts, [{ runId: "run", hostIds: [], skipConflicts: false, attempts: 0, abandoning: true }]);
    await store.replayReverts();
    assert.deepEqual(await readJsonFile(join(dayDir(root), ".pending")), ABANDONED);
    assert.equal(await exists(journalPath(root)), false);
  });
});

test("a replay does nothing once its revert is abandoned, also while it waits for a date lock", async (t) => {
  await withStore(async (store, root, logs) => {
    // Queued behind the abandon: the replay finds its entry gone before it stops the run again.
    await halfRestored(t, store, root);
    await Promise.all([store.replayReverts(), store.abandonRevert("run")]);
    assert.equal((await readJsonFile(entryPath(root, "run"))).revertPhase, "abandoned");
    assert.equal(logs.some((line) => line.startsWith("Replayed")), false, logs.join("\n"));
  });
  await withStore(async (store, root, logs) => {
    // Waiting for 2026-09-11, which another run's ingest holds, when the abandon comes in: it checks again under the locks.
    await halfRestored(t, store, root);
    await gated(t, join(dayDir(root, "2026-09-11"), ".pending"), journalPath(root), async ({ held }) => {
      const ingest = store.ingest(cold("other", [["codex", 8]], { date: "2026-09-11" }));
      await held;
      await afterCall(t, "readFile", (path) => path === entryPath(root, "run", "2026-09-11"), async (read) => {
        const replay = store.replayReverts();
        await read;
        const abandon = store.abandonRevert("run");
        await Promise.all([ingest, replay, abandon]);
      });
    });
    assert.equal((await readJsonFile(entryPath(root, "run"))).revertPhase, "abandoned");
    assert.equal((await readJsonFile(entryPath(root, "run", "2026-09-11"))).revertPhase, undefined);
    assert.equal(logs.some((line) => line.startsWith("Replayed")), false, logs.join("\n"));
    assert.equal(await exists(journalPath(root)), false);
  });
});

test("a revert that throws is replayed on its own once the fault is gone", async (t) => {
  await withStore(async (store, root) => {
    const before = await halfRestored(t, store, root);
    for (let wait = 0; await exists(journalPath(root)); wait++) {
      assert.ok(wait < 500, "replayed within 5 s");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await store.replayReverts();
    assert.deepEqual([await folder(dayDir(root)), await folder(dayDir(root, "2026-09-11"))], before);
  }, { revertReplayDelayMs: 5 });
});

test("an abandon also ends a date whose files are back but whose phase was never set to done", async (t) => {
  await withStore(async (store, root) => {
    await store.ingest(cold("old", [["codex", 1]], { generatedAt: "2026-09-17T00:00:00.000Z" }));
    const before = await folder(dayDir(root));
    await store.ingest(cold("run", [["codex", 5]]));
    let entryWrites = 0;
    await failing(t, "rename", (path) => path === entryPath(root, "run") && ++entryWrites === 2, () => assert.rejects(store.revert("run", { hostIds: [HOST] })));
    assert.equal((await readJsonFile(entryPath(root, "run"))).revertPhase, "files");
    assert.deepEqual(await folder(dayDir(root)), before, "files and marker done");
    assert.deepEqual((await store.abandonRevert("run")).abandoned, [at(DATE)]);
    assert.equal((await readJsonFile(entryPath(root, "run"))).revertPhase, "abandoned");
    assert.deepEqual(await folder(dayDir(root)), before);
  });
});

test("a restored date whose captured write marker is lost before the swap keeps the revert journaled until it is abandoned", async (t) => {
  await withStore(async (store, root) => {
    await store.ingest(cold("old", [["codex", 1]], { generatedAt: "2026-09-17T00:00:00.000Z" }));
    await writeFile(join(dayDir(root), ".pending"), JSON.stringify({ kind: "ingest", runId: "crashed", generatedAt: "2026-09-17T05:00:00.000Z", category: "cold" }));
    await store.ingest(cold("run", [["codex", 5]]));
    // The marker swap fails: the second rename onto .pending, after the revert's own marker.
    let markerWrites = 0;
    await failing(t, "rename", (path) => path === join(dayDir(root), ".pending") && ++markerWrites === 2, () => assert.rejects(store.revert("run", { hostIds: [HOST] })));
    assert.equal((await readJsonFile(entryPath(root, "run"))).revertPhase, "files");
    const captured = join(hostDir(root, "run"), DATE, (await readJsonFile(entryPath(root, "run"))).dir);
    await rm(join(captured, ".pending"));
    assert.deepEqual((await store.revert("run", { hostIds: [HOST] })).missing, [at(DATE)]);
    assert.deepEqual((await readJsonFile(journalPath(root))).reverts.map((entry: { stuck?: boolean }) => entry.stuck), [true], "kept: the date is still busy");
    await assert.rejects(store.ingest(cold("next", [["codex", 9]])), DateBusyError);
    assert.deepEqual((await store.abandonRevert("run")).abandoned, [at(DATE)]);
    assert.equal(await exists(journalPath(root)), false);
  });
});

test("a replay that cannot read a date's marker keeps the revert journaled and tries again", async (t) => {
  await withStore(async (store, root, logs) => {
    // DATE is restored; 2026-09-11 is left half-restored with the revert's marker.
    await store.ingest(cold("old", [["codex", 1]], { generatedAt: "2026-09-17T00:00:00.000Z" }));
    await store.ingest(cold("old", [["codex", 2]], { date: "2026-09-11", generatedAt: "2026-09-17T00:00:00.000Z" }));
    const before = [await folder(dayDir(root)), await folder(dayDir(root, "2026-09-11"))];
    await store.ingest(cold("run", [["codex", 5]]));
    await store.ingest(cold("run", [["codex", 6]], { date: "2026-09-11" }));
    await failing(t, "rename", (path) => path === join(dayDir(root, "2026-09-11"), "raw.json"), () => assert.rejects(store.revert("run", { hostIds: [HOST] })));
    await failing(t, "readFile", (path) => path === join(dayDir(root, "2026-09-11"), ".pending"), () => store.replayReverts(), "EACCES");
    assert.deepEqual((await readJsonFile(journalPath(root))).reverts, [{ runId: "run", hostIds: [HOST], skipConflicts: false, attempts: 1 }]);
    assert.ok(logs.includes(`Replay of the revert of run run on ${HOST} left a date whose write marker could not be read (attempt 1)`), logs.join("\n"));
    await store.replayReverts();
    assert.deepEqual([await folder(dayDir(root)), await folder(dayDir(root, "2026-09-11"))], before);
    assert.equal(await exists(journalPath(root)), false);
  });
  await withStore(async (store, root) => {
    // The same from an explicit retry, which returns: the replay comes on its own.
    await store.ingest(cold("old", [["codex", 1]], { generatedAt: "2026-09-17T00:00:00.000Z" }));
    await store.ingest(cold("old", [["codex", 2]], { date: "2026-09-11", generatedAt: "2026-09-17T00:00:00.000Z" }));
    const before = await folder(dayDir(root, "2026-09-11"));
    await store.ingest(cold("run", [["codex", 5]]));
    await store.ingest(cold("run", [["codex", 6]], { date: "2026-09-11" }));
    await failing(t, "rename", (path) => path === join(dayDir(root, "2026-09-11"), "raw.json"), () => assert.rejects(store.revert("run", { hostIds: [HOST] })));
    // A new store, so the only replay that can come is the one the retry asks for.
    store.close();
    const retrying = new FilesystemUsageStore({ dataRoot: root, now: () => new Date("2026-09-18T12:00:00.000Z"), log: () => undefined, revertReplayDelayMs: 5 });
    try {
      await failing(t, "readFile", (path) => path === join(dayDir(root, "2026-09-11"), ".pending"), async () => {
        const result = await retrying.revert("run", { hostIds: [HOST] });
        assert.deepEqual(result.skipped.map(({ date }) => date), ["2026-09-11"]);
        assert.equal(result.retrying, true, "the caller is told a replay follows");
      }, "EACCES");
      for (let wait = 0; await exists(journalPath(root)); wait++) {
        assert.ok(wait < 500, "replayed within 5 s");
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      await retrying.replayReverts();
    } finally {
      retrying.close();
    }
    assert.deepEqual(await folder(dayDir(root, "2026-09-11")), before);
  });
});

test("a revert of a run whose abandon is journaled fails without changing anything", async (t) => {
  await withStore(async (store, root) => {
    // An abandon cut off partway.
    await halfRestored(t, store, root);
    await failing(t, "rename", (path) => path === join(dayDir(root), ".pending"), () => assert.rejects(store.abandonRevert("run")));
    const journal = await readJsonFile(journalPath(root));
    const state = await folder(dayDir(root));
    await assert.rejects(store.revert("run", { hostIds: [HOST] }), RevertAbandoningError);
    assert.deepEqual(await readJsonFile(journalPath(root)), journal);
    assert.deepEqual(await folder(dayDir(root)), state);
    await store.replayReverts();
    assert.deepEqual((await store.revert("run", { hostIds: [HOST] })).restored, [at(DATE), at("2026-09-11")]);
  });
  await withStore(async (store, root) => {
    // A retry waiting for its locks when the abandon comes in: it fails under the locks, and the abandon stands.
    await halfRestored(t, store, root);
    const retry = store.revert("run", { hostIds: [HOST] });
    const abandon = store.abandonRevert("run");
    await assert.rejects(retry, RevertAbandoningError);
    assert.deepEqual((await abandon).abandoned, [at(DATE)]);
    assert.equal(await exists(journalPath(root)), false);
    await store.replayReverts();
    assert.equal((await readJsonFile(entryPath(root, "run"))).revertPhase, "abandoned");
  });
});

test("a replay asked for while one runs reads the journal again once that one is done", async (t) => {
  await withStore(async (store, root) => {
    await halfRestored(t, store, root);
    // Another run's revert on another date, which will fail while the first replay waits for 2026-09-11.
    await store.ingest(cold("old", [["codex", 1]], { date: "2026-09-13", generatedAt: "2026-09-17T00:00:00.000Z" }));
    const otherBefore = await folder(dayDir(root, "2026-09-13"));
    await store.ingest(cold("run-2", [["codex", 4]], { date: "2026-09-13" }));
    const go = join(root, "go");
    await writeFile(`${go}.tmp`, "");
    await gated(t, join(dayDir(root, "2026-09-11"), ".pending"), go, async ({ held }) => {
      const ingest = store.ingest(cold("other", [["codex", 8]], { date: "2026-09-11" }));
      await held;
      const first = store.replayReverts();
      await failing(t, "rename", (path) => path === join(dayDir(root, "2026-09-13"), "raw.json"), () => assert.rejects(store.revert("run-2", { hostIds: [HOST] })));
      const second = store.replayReverts();
      await fs.rename(`${go}.tmp`, go);
      await Promise.all([ingest, first, second]);
    });
    assert.deepEqual(await folder(dayDir(root, "2026-09-13")), otherBefore, "run-2's revert finished by the second pass");
    assert.equal(await exists(journalPath(root)), false);
  });
});

test("a revert whose journal entry cannot be removed fails, and the replay finishes it", async (t) => {
  await withStore(async (store, root, logs) => {
    // Run b wrote the date after run a; b's revert is cut off, so a's revert finds the date busy.
    await store.ingest(cold("old", [["codex", 1]], { generatedAt: "2026-09-17T00:00:00.000Z" }));
    const before = await folder(dayDir(root));
    await store.ingest(cold("a", [["codex", 2]]));
    await store.ingest(cold("b", [["codex", 3]]));
    await failing(t, "rename", (path) => path === join(dayDir(root), "raw.json"), () => assert.rejects(store.revert("b", { hostIds: [HOST] })));
    // a's entry goes in (the first journal write) and cannot come out (the second): the call fails instead of
    // reporting the date busy, since the replay will revert it once b's revert is done.
    let journalWrites = 0;
    await failing(t, "rename", (path) => path === journalPath(root) && ++journalWrites === 2, () => assert.rejects(store.revert("a", { hostIds: [HOST] }), /rename failed/));
    assert.deepEqual((await readJsonFile(journalPath(root))).reverts.map((entry: { runId: string }) => entry.runId), ["b", "a"]);
    assert.ok(logs.some((line) => line.startsWith("Could not remove the revert of run a from the revert journal")), logs.join("\n"));
    await store.replayReverts();
    assert.deepEqual(await folder(dayDir(root)), before, "b's revert, then a's");
    assert.equal(await exists(journalPath(root)), false);
  });
  await withStore(async (store, root) => {
    // The same for a refusal: the caller gets the error, not the 409.
    await store.ingest(cold("old", [["codex", 1]], { generatedAt: "2026-09-17T00:00:00.000Z" }));
    await store.ingest(cold("a", [["codex", 2]]));
    await store.ingest(hot("hot-1", [["codex", 3]], { generatedAt: "2026-09-18T11:00:00.000Z" }));
    let journalWrites = 0;
    await failing(t, "rm", (path) => path === journalPath(root) && ++journalWrites === 1, () => assert.rejects(store.revert("a", { hostIds: [HOST] }), /rm failed/));
    assert.equal((await readJsonFile(journalPath(root))).reverts.length, 1);
  });
});

test("a journal with a repeated host is invalid", async () => {
  await withStore(async (store, root) => {
    await store.ingest(cold("run", [["codex", 5]]));
    await mkdir(join(root, ".snapshots"), { recursive: true });
    await writeFile(journalPath(root), JSON.stringify({ reverts: [{ runId: "run", hostIds: [HOST, HOST], skipConflicts: false, attempts: 0 }] }));
    await assert.rejects(store.revert("run", { hostIds: [HOST] }), /Invalid revert journal/);
  });
});

test("a journal that cannot be read is tried again after a doubling wait", async () => {
  await withStore(async (store, root, logs) => {
    await mkdir(join(root, ".snapshots"), { recursive: true });
    await writeFile(journalPath(root), "{broken");
    await store.replayReverts();
    for (let wait = 0; !logs.some((line) => line.startsWith("Could not read the revert journal (attempt 3)")); wait++) {
      assert.ok(wait < 500, logs.join("\n"));
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.ok(logs.some((line) => line.startsWith("Could not read the revert journal (attempt 1)")));
  }, { revertReplayDelayMs: 5 });
});

test("the wait between replays doubles with each failure up to the cap", () => {
  assert.deepEqual([1, 2, 3, 4].map((attempts) => revertReplayDelay(30_000, attempts)), [30_000, 60_000, 120_000, 240_000]);
  assert.equal(revertReplayDelay(30_000, 0), 30_000);
  assert.equal(revertReplayDelay(30_000, 50), REVERT_REPLAY_MAX_DELAY_MS);
});

test("failed replays count up even when the journal cannot record them", async (t) => {
  await withStore(async (store, root, logs) => {
    await halfRestored(t, store, root);
    store.close();
    await failing(t, "rename", (path) => path === join(dayDir(root), "raw.json") || path === journalPath(root), async () => {
      for (let pass = 0; pass < 3; pass++) await store.replayReverts();
    });
    assert.equal((await readJsonFile(journalPath(root))).reverts[0].attempts, 0, "the journal recorded none");
    assert.ok(logs.some((line) => line.endsWith("failed: rename failed (attempt 3)")), logs.join("\n"));
  });
});

/**
 * A revert waits for its locks while an abandon of the run comes and finishes. With `fault`, the abandon's journal write
 * lands and then fails, and the replay finishes the abandon.
 */
async function revertWaitsOutAnAbandon(t: import("node:test").TestContext, fault: boolean): Promise<void> {
  await withStore(async (store, root) => {
    // DATE was abandoned once already, so its phase reads "abandoned" before and after the second abandon below.
    await halfRestored(t, store, root);
    await store.abandonRevert("run");
    // The run then wrote a date on another host, which sorts first, and two identical reverts of the run start.
    const desk = "desk";
    const deskDate = "2026-09-12";
    await store.ingest(cold("old", [["codex", 1]], { hostId: desk, date: deskDate, generatedAt: "2026-09-17T00:00:00.000Z" }));
    await store.ingest(cold("run", [["codex", 5]], { hostId: desk, date: deskDate }));
    const go = join(root, "go");
    await writeFile(`${go}.tmp`, "");
    let ingest!: Promise<unknown>;
    let retry!: Promise<unknown>;
    await failing(t, "rename", (path) => path === join(dayDir(root), "raw.json"), async () => {
      // The second revert's first check reads the desk date's entry after the first's: the ingest queues on the desk date
      // between them. The first restores the desk date and fails on DATE, leaving its marker there.
      let reads = 0;
      let first!: Promise<unknown>;
      await afterCall(t, "readFile", (path) => path === entryPath(root, "run", deskDate, desk) && ++reads === 2, async (read) => {
        first = store.revert("run", { hostIds: [desk, HOST] });
        retry = store.revert("run", { hostIds: [desk, HOST] });
        await read;
        ingest = store.ingest(cold("other", [["codex", 8]], { hostId: desk, date: deskDate }));
      });
      await assert.rejects(first, /rename failed/);
    });
    // The gate goes on only now, so that it holds the ingest's marker and not the first revert's.
    await gated(t, join(dayDir(root, deskDate, desk), ".pending"), go, async ({ held }) => {
      await held;
      // The retry waits for the desk date behind the ingest, holding no lock, while an abandon ends the first revert.
      assert.equal((await readJsonFile(entryPath(root, "run", deskDate, desk))).revertPhase, "done");
      if (fault) {
        await failing(t, "chmod", (path) => path === journalPath(root), () => assert.rejects(store.abandonRevert("run")));
        await store.replayReverts();
        assert.deepEqual(await readJsonFile(join(dayDir(root), ".pending")), ABANDONED);
      } else {
        assert.deepEqual((await store.abandonRevert("run")).abandoned, [{ hostId: HOST, date: DATE }]);
      }
      assert.equal(await exists(journalPath(root)), false);
      const state = await folder(dayDir(root));
      await fs.rename(`${go}.tmp`, go);
      await assert.rejects(retry, RevertAbandoningError);
      await ingest;
      assert.deepEqual(await folder(dayDir(root)), state, "not restored");
    });
    assert.equal((await readJsonFile(entryPath(root, "run"))).revertPhase, "abandoned");
    assert.equal(await exists(journalPath(root)), false);
  });
}

test("a revert that waited for its locks while an abandon came and finished fails without undoing it, also on a date abandoned before", (t) => revertWaitsOutAnAbandon(t, false));

test("a revert that waited for its locks fails also when the abandon's journal write landed and then failed", (t) => revertWaitsOutAnAbandon(t, true));

test("an abandon replay that waited for its locks while its abandon finished leaves a newer revert alone", async (t) => {
  await withStore(async (store, root) => {
    // An abandon cut off before it replaced the marker: its record stays for the replay.
    await halfRestored(t, store, root);
    await failing(t, "rename", (path) => path === join(dayDir(root), ".pending"), () => assert.rejects(store.abandonRevert("run")));
    const go = join(root, "go");
    await writeFile(`${go}.tmp`, "");
    await gated(t, join(dayDir(root, "2026-09-11"), ".pending"), go, async ({ held }) => {
      const ingest = store.ingest(cold("other", [["codex", 8]], { date: "2026-09-11" }));
      await held;
      await afterCall(t, "readFile", (path) => path === entryPath(root, "run", "2026-09-11"), async (read) => {
        const replay = store.replayReverts();
        await read;
        // Meanwhile the abandon finished and a new revert of the run started on the date and failed: its marker and its
        // journal entry are there, and the date is no longer "abandoned".
        const live = { runId: "run", hostIds: [HOST], skipConflicts: true, attempts: 0 };
        await writeFile(journalPath(root), JSON.stringify({ reverts: [live] }));
        const { revertPhase: _phase, ...entry } = await readJsonFile(entryPath(root, "run"));
        await writeFile(entryPath(root, "run"), JSON.stringify(entry));
        await fs.rename(`${go}.tmp`, go);
        await Promise.all([replay, ingest]);
        assert.deepEqual(await readJsonFile(join(dayDir(root), ".pending")), { kind: "revert", runId: "run" }, "the new revert's marker stays");
        assert.equal((await readJsonFile(entryPath(root, "run"))).revertPhase, undefined);
        assert.deepEqual((await readJsonFile(journalPath(root))).reverts, [live]);
      });
    });
    // The new revert's replay then finishes the date.
    await store.replayReverts();
    assert.equal((await readJsonFile(entryPath(root, "run"))).revertPhase, "done");
  });
});

/**
 * A stale abandon replay waits for its locks while a newer abandon of the run starts. With `fault`, the newer abandon's
 * journal write lands and then fails, and a later replay finishes it.
 */
async function staleAbandonReplay(t: import("node:test").TestContext, fault: boolean): Promise<void> {
  await withStore(async (store, root) => {
    // An abandon cut off before it replaced the marker: its record stays for the replay.
    await halfRestored(t, store, root);
    await failing(t, "rename", (path) => path === join(dayDir(root), ".pending"), () => assert.rejects(store.abandonRevert("run")));
    const desk = "desk";
    const deskDate = "2026-09-12";
    const go = join(root, "go");
    await writeFile(`${go}.tmp`, "");
    await gated(t, join(dayDir(root, "2026-09-11"), ".pending"), go, async ({ held }) => {
      const ingest = store.ingest(cold("other", [["codex", 8]], { date: "2026-09-11" }));
      await held;
      let replay!: Promise<void>;
      await afterCall(t, "readFile", (path) => path === entryPath(root, "run", "2026-09-11"), async (read) => {
        replay = store.replayReverts();
        await read;
      });
      // While the replay waits: the abandon finishes, the run writes a date on another host, a revert of it there fails
      // with its marker on that date, and a second abandon starts. It waits for the replay's dates after taking its own.
      await rm(join(dayDir(root), ".pending"));
      await rm(journalPath(root));
      await store.ingest(cold("old", [["codex", 1]], { hostId: desk, date: deskDate, generatedAt: "2026-09-17T00:00:00.000Z" }));
      await store.ingest(cold("run", [["codex", 5]], { hostId: desk, date: deskDate }));
      await failing(t, "rename", (path) => path === join(dayDir(root, deskDate, desk), "raw.json"), () => assert.rejects(store.revert("run", { hostIds: [desk] })));
      if (fault) {
        await failing(t, "chmod", (path) => path === journalPath(root), () => assert.rejects(store.abandonRevert("run")));
        await fs.rename(`${go}.tmp`, go);
        await Promise.all([replay, ingest]);
        assert.equal(await exists(journalPath(root)), true, "the stale replay leaves the record");
        await store.replayReverts();
      } else {
        const second = store.abandonRevert("run");
        await fs.rename(`${go}.tmp`, go);
        await Promise.all([replay, ingest]);
        assert.deepEqual((await second).abandoned, [{ hostId: desk, date: deskDate }]);
      }
    });
    assert.deepEqual(await readJsonFile(join(dayDir(root, deskDate, desk), ".pending")), ABANDONED, "the desk date can be written");
    assert.equal(await exists(journalPath(root)), false);
  });
}

test("an abandon replay that waited for its locks leaves the record of a newer abandon to that abandon", (t) => staleAbandonReplay(t, false));

test("an abandon replay that waited for its locks leaves the record also when the newer abandon's journal write landed and then failed", (t) => staleAbandonReplay(t, true));

test("an old failure does not hold back the replay of a new one", async (t) => {
  await withStore(async (store, root) => {
    await halfRestored(t, store, root);
    await store.ingest(cold("old", [["codex", 1]], { date: "2026-09-13", generatedAt: "2026-09-17T00:00:00.000Z" }));
    await store.ingest(cold("run-2", [["codex", 4]], { date: "2026-09-13" }));
    const failingRaw = (path: string) => path === join(dayDir(root), "raw.json") || path === join(dayDir(root, "2026-09-13"), "raw.json");
    await failing(t, "rename", failingRaw, () => assert.rejects(store.revert("run-2", { hostIds: [HOST] })));
    // The first revert has failed many times before.
    const journal = await readJsonFile(journalPath(root));
    journal.reverts[0].attempts = 12;
    await writeFile(journalPath(root), JSON.stringify(journal));
    store.close();
    const logs: string[] = [];
    const restarted = new FilesystemUsageStore({ dataRoot: root, now: () => new Date("2026-09-18T12:00:00.000Z"), log: (line) => logs.push(line), revertReplayDelayMs: 5 });
    try {
      await failing(t, "rename", failingRaw, async () => {
        await restarted.replayReverts();
        // The next replay is due after the new failure's wait, not the old one's (about 20 seconds by now).
        for (let wait = 0; !logs.some((line) => line.includes("run-2") && line.endsWith("(attempt 3)")); wait++) {
          assert.ok(wait < 300, logs.join("\n"));
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        // Nor do the new one's passes bring the old one back before its own wait has run out.
        assert.deepEqual(logs.filter((line) => line.startsWith("Replay of the revert of run run on")).map((line) => line.slice(-12)), ["(attempt 13)"]);
      });
    } finally {
      restarted.close();
    }
  });
});

test("an abandon finishes every date it can read, on every host and journal entry of the run, and stays journaled for the rest", async (t) => {
  await withStore(async (store, root, logs) => {
    await halfRestored(t, store, root);
    // The run also wrote two dates on another host; its revert there is cut off too, under its own journal entry.
    const desk = "desk";
    for (const date of ["2026-09-12", "2026-09-13"]) {
      await store.ingest(cold("old", [["codex", 1]], { hostId: desk, date, generatedAt: "2026-09-17T00:00:00.000Z" }));
      await store.ingest(cold("run", [["codex", 5]], { hostId: desk, date }));
    }
    await failing(t, "rename", (path) => path === join(dayDir(root, "2026-09-12", desk), "raw.json"), () => assert.rejects(store.revert("run", { hostIds: [desk] })));
    assert.equal((await readJsonFile(journalPath(root))).reverts.length, 2);
    const brokenPath = entryPath(root, "run", "2026-09-13", desk);
    const intact = await readFile(brokenPath, "utf8");
    await rm(brokenPath);
    await writeFile(brokenPath, "{broken");
    // Cut off first: both entries become abandon records, and the replay finishes every date it can read.
    await failing(t, "rename", (path) => path === join(dayDir(root), ".pending"), () => assert.rejects(store.abandonRevert("run")));
    assert.deepEqual((await readJsonFile(journalPath(root))).reverts.map((entry: { abandoning?: boolean }) => entry.abandoning), [true, true]);
    await store.replayReverts();
    for (const [hostId, date] of [[HOST, DATE], [desk, "2026-09-12"]]) {
      assert.deepEqual(await readJsonFile(join(dayDir(root, date, hostId), ".pending")), ABANDONED, `${hostId} ${date}`);
      assert.equal((await readJsonFile(entryPath(root, "run", date, hostId))).revertPhase, "abandoned", `${hostId} ${date}`);
    }
    assert.ok(logs.some((line) => line.startsWith(`Could not abandon the revert of run run on ${desk} for 2026-09-13`)), logs.join("\n"));
    assert.ok(logs.some((line) => line.startsWith("Replay of the abandon of the revert of run run left 1 date(s) it could not read (attempt 1)")), logs.join("\n"));
    assert.equal(logs.some((line) => line.startsWith("Finished the abandon")), false);
    assert.equal(logs.filter((line) => line.startsWith("Replay of the abandon")).length, 1, "abandoned once a pass");
    // The record stays for the date not done, so the revert stays locked out, and an explicit abandon reports the date.
    assert.equal((await readJsonFile(journalPath(root))).reverts.length, 2);
    await assert.rejects(store.revert("run", { hostIds: [desk] }), RevertAbandoningError);
    const result = await store.abandonRevert("run");
    assert.deepEqual([result.abandoned, result.unreadable], [[], [{ hostId: desk, date: "2026-09-13" }]]);
    assert.equal(await exists(journalPath(root)), true);
    // Once the date can be read, the replay finishes the abandon.
    await rm(brokenPath);
    await writeFile(brokenPath, intact);
    await store.replayReverts();
    assert.equal(await exists(journalPath(root)), false);
    assert.ok(logs.some((line) => line.startsWith("Finished the abandon of the revert of run run")), logs.join("\n"));
  });
});

test("an abandon that could not read a date's marker is finished by the replay on its own", async (t) => {
  await withStore(async (store, root, logs) => {
    await halfRestored(t, store, root);
    // A new store, so that no replay is scheduled yet: the one that comes is the abandon's own.
    store.close();
    const fresh = new FilesystemUsageStore({ dataRoot: root, now: () => new Date("2026-09-18T12:00:00.000Z"), log: (line) => logs.push(line), revertReplayDelayMs: 5 });
    try {
      const marker = join(dayDir(root), ".pending");
      let result!: Awaited<ReturnType<typeof fresh.abandonRevert>>;
      await failing(t, "readFile", (path) => path === marker, async () => {
        result = await fresh.abandonRevert("run");
      });
      assert.deepEqual([result.abandoned, result.unreadable], [[], [{ hostId: HOST, date: DATE }]]);
      assert.equal(await exists(marker), true);
      for (let wait = 0; await exists(journalPath(root)); wait++) {
        assert.ok(wait < 300, logs.join("\n"));
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      // The replay removes the journal before it logs that it is done, so wait for its end too.
      await fresh.replayReverts();
      assert.deepEqual(await readJsonFile(marker), ABANDONED);
      assert.equal((await readJsonFile(entryPath(root, "run"))).revertPhase, "abandoned");
      assert.ok(logs.some((line) => line.startsWith("Finished the abandon of the revert of run run")), logs.join("\n"));
    } finally {
      fresh.close();
    }
  });
});

test("a failure count starts afresh for a new journal entry of the same request", async (t) => {
  await withStore(async (store, root, logs) => {
    await halfRestored(t, store, root);
    store.close();
    const replaying = new FilesystemUsageStore({ dataRoot: root, now: () => new Date("2026-09-18T12:00:00.000Z"), log: (line) => logs.push(line) });
    try {
      const failRaw = (path: string) => path === join(dayDir(root), "raw.json");
      await failing(t, "rename", (path) => failRaw(path) || path === journalPath(root), async () => {
        for (let pass = 0; pass < 3; pass++) await replaying.replayReverts();
      });
      // An explicit retry finishes the revert and takes the entry out; a new revert of the same request then fails.
      await replaying.revert("run", { hostIds: [HOST] });
      // No replay runs in between, so only the removal itself can reset the count.
      await rm(join(hostDir(root, "run"), "reverted.json"));
      await writeFile(join(dayDir(root), ".pending"), JSON.stringify({ kind: "revert", runId: "run" }));
      await writeFile(journalPath(root), JSON.stringify({ reverts: [{ runId: "run", hostIds: [HOST], skipConflicts: false, attempts: 0 }] }));
      const entry = await readJsonFile(entryPath(root, "run"));
      await writeFile(entryPath(root, "run"), JSON.stringify({ ...entry, revertPhase: undefined }));
      logs.length = 0;
      await failing(t, "rename", failRaw, () => replaying.replayReverts());
      assert.ok(logs.some((line) => line.endsWith("(attempt 1)")), logs.join("\n"));
    } finally {
      replaying.close();
    }
  });
});

/**
 * Failed replays counted in memory, then an abandon that takes the request out of the journal. With `fault`, the
 * abandon's journal write lands and then fails, and the abandon asked for again finishes it (no replay pass runs, which
 * would also clear counts of entries no longer journaled).
 */
async function countAfterAbandon(t: import("node:test").TestContext, fault: boolean): Promise<void> {
  await withStore(async (store, root, logs) => {
    await halfRestored(t, store, root);
    store.close();
    const replaying = new FilesystemUsageStore({ dataRoot: root, now: () => new Date("2026-09-18T12:00:00.000Z"), log: (line) => logs.push(line) });
    try {
      // Three failed replays, counted only in memory.
      await failing(t, "rename", (path) => path === join(dayDir(root), "raw.json") || path === journalPath(root), async () => {
        for (let pass = 0; pass < 3; pass++) await replaying.replayReverts();
      });
      // An abandon turns the entry into its own record and ends it; no replay of the revert runs after that.
      if (fault) {
        await failing(t, "chmod", (path) => path === journalPath(root), () => assert.rejects(replaying.abandonRevert("run")));
        await replaying.abandonRevert("run");
      } else {
        await replaying.abandonRevert("run");
      }
      assert.equal(await exists(journalPath(root)), false);
      // The same request is journaled again (the write lands, then the call fails), and its first replay fails.
      await failing(t, "chmod", (path) => path === journalPath(root), () => assert.rejects(replaying.revert("run", { hostIds: [HOST] })));
      logs.length = 0;
      await failing(t, "readFile", (path) => path === entryPath(root, "run"), () => replaying.replayReverts());
      assert.ok(logs.some((line) => line.startsWith("Replay of the revert of run run") && line.endsWith("(attempt 1)")), logs.join("\n"));
    } finally {
      replaying.close();
    }
  });
}

test("a failure count starts afresh also when an abandon took the request out of the journal", (t) => countAfterAbandon(t, false));

test("a failure count starts afresh also when the abandon's journal write landed and then failed", (t) => countAfterAbandon(t, true));

test("an abandon whose journal write did not land leaves the revert's failure count as it was", async (t) => {
  await withStore(async (store, root, logs) => {
    await halfRestored(t, store, root);
    store.close();
    const replaying = new FilesystemUsageStore({ dataRoot: root, now: () => new Date("2026-09-18T12:00:00.000Z"), log: (line) => logs.push(line) });
    try {
      const failRaw = (path: string) => path === join(dayDir(root), "raw.json");
      // Three failed replays, counted only in memory.
      await failing(t, "rename", (path) => failRaw(path) || path === journalPath(root), async () => {
        for (let pass = 0; pass < 3; pass++) await replaying.replayReverts();
      });
      // The abandon fails before its journal write lands: the revert is still journaled, and keeps its count.
      await failing(t, "rename", (path) => path === journalPath(root), () => assert.rejects(replaying.abandonRevert("run")), "ENOSPC");
      assert.equal((await readJsonFile(journalPath(root))).reverts[0].abandoning, undefined);
      logs.length = 0;
      await failing(t, "rename", (path) => failRaw(path) || path === journalPath(root), () => replaying.replayReverts());
      assert.ok(logs.some((line) => line.startsWith("Replay of the revert of run run") && line.endsWith("(attempt 4)")), logs.join("\n"));
    } finally {
      replaying.close();
    }
  });
});

test("an abandon record journaled again starts its failure count afresh, also when the old one's removal landed and then failed", async (t) => {
  await withStore(async (store, root, logs) => {
    await halfRestored(t, store, root);
    store.close();
    // A second entry keeps the journal file when the record leaves it, so that the removal is a write that can land and
    // then fail. It is stuck: no replay runs it.
    const journal = await readJsonFile(journalPath(root));
    journal.reverts.push({ runId: "other", hostIds: [HOST], skipConflicts: false, attempts: 0, stuck: true });
    await rm(journalPath(root));
    await writeFile(journalPath(root), JSON.stringify(journal));
    const replaying = new FilesystemUsageStore({ dataRoot: root, now: () => new Date("2026-09-18T12:00:00.000Z"), log: (line) => logs.push(line) });
    try {
      const unreadable = (path: string) => path === entryPath(root, "run");
      // An abandon that cannot read the date, and three failed replays of it.
      await failing(t, "readFile", unreadable, async () => {
        assert.deepEqual((await replaying.abandonRevert("run")).unreadable, [{ hostId: HOST, date: DATE }]);
        for (let pass = 0; pass < 3; pass++) await replaying.replayReverts();
      });
      assert.ok(logs.some((line) => line.endsWith("(attempt 3)")), logs.join("\n"));
      // The abandon asked for again finishes the date; the record's removal lands, then the chmod after it fails.
      await failing(t, "chmod", (path) => path === journalPath(root), () => assert.rejects(replaying.abandonRevert("run")));
      assert.deepEqual((await readJsonFile(journalPath(root))).reverts.map((entry: { runId: string }) => entry.runId), ["other"]);
      // A new abandon of the run cannot read the date either, and its first replay fails.
      await failing(t, "readFile", unreadable, async () => {
        await replaying.abandonRevert("run");
        logs.length = 0;
        await replaying.replayReverts();
      });
      assert.ok(logs.some((line) => line.startsWith("Replay of the abandon of the revert of run run") && line.endsWith("(attempt 1)")), logs.join("\n"));
    } finally {
      replaying.close();
    }
  });
});

test("an entry journaled again while a replay pass waits starts its failure count afresh in that pass", async (t) => {
  await withStore(async (store, root, logs) => {
    // Run a on DATE and run b on 2026-09-11, each left half-restored and journaled, a first; b has failed three times.
    const other = "2026-09-11";
    await store.ingest(cold("old", [["codex", 1]], { generatedAt: "2026-09-17T00:00:00.000Z" }));
    await store.ingest(cold("old", [["codex", 2]], { date: other, generatedAt: "2026-09-17T00:00:00.000Z" }));
    await store.ingest(cold("a", [["codex", 5]]));
    await store.ingest(cold("b", [["codex", 6]], { date: other }));
    await failing(t, "rename", (path) => path === join(dayDir(root), "raw.json"), () => assert.rejects(store.revert("a", { hostIds: [HOST] })));
    await failing(t, "rename", (path) => path === join(dayDir(root, other), "raw.json"), () => assert.rejects(store.revert("b", { hostIds: [HOST] })));
    const journal = await readJsonFile(journalPath(root));
    assert.deepEqual(journal.reverts.map((entry: { runId: string }) => entry.runId), ["a", "b"]);
    journal.reverts[1].attempts = 3;
    await rm(journalPath(root));
    await writeFile(journalPath(root), JSON.stringify(journal));
    store.close();
    const replaying = new FilesystemUsageStore({ dataRoot: root, now: () => new Date("2026-09-18T12:00:00.000Z"), log: (line) => logs.push(line) });
    try {
      // a's date is held, so the pass, having read both entries, waits on a.
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const holding = (replaying as unknown as { withDateLocks(dates: Array<{ hostId: string; date: string }>, run: () => Promise<void>): Promise<void> })
        .withDateLocks([{ hostId: HOST, date: DATE }], () => gate);
      let pass!: Promise<void>;
      await afterCall(t, "readFile", (path) => path === journalPath(root), async (read) => {
        pass = replaying.replayReverts();
        await read;
      });
      // Meanwhile b leaves the journal and the same request joins it again; the replay of the new entry fails.
      await replaying.abandonRevert("b");
      await failing(t, "readFile", (path) => path === entryPath(root, "b", other), async () => {
        await assert.rejects(replaying.revert("b", { hostIds: [HOST] }));
        assert.deepEqual((await readJsonFile(journalPath(root))).reverts.map((entry: { runId: string; attempts: number }) => [entry.runId, entry.attempts]), [["a", 0], ["b", 0]]);
        logs.length = 0;
        release();
        await holding;
        await pass;
      });
      assert.ok(logs.some((line) => line.startsWith("Replay of the revert of run b") && line.endsWith("(attempt 1)")), logs.join("\n"));
    } finally {
      replaying.close();
    }
  });
});

test("a failed replay's count is not written to an entry journaled again before the write", async (t) => {
  await withStore(async (store, root, logs) => {
    await halfRestored(t, store, root);
    store.close();
    let replaced: Promise<void> | undefined;
    const replaying: FilesystemUsageStore = new FilesystemUsageStore({
      dataRoot: root,
      now: () => new Date("2026-09-18T12:00:00.000Z"),
      log: (line) => {
        logs.push(line);
        // As the failure is logged, before its count is written to the journal: the request leaves the journal and
        // joins it again, ahead of that write on the snapshot lock.
        if (!replaced && line.startsWith("Replay of the revert of run run")) {
          const internals = replaying as unknown as {
            withSnapshotLock(run: () => Promise<void>): Promise<void>;
            journalRemove(request: object): Promise<void>;
            journalHas(request: object, replay: boolean): Promise<boolean>;
          };
          const request = { runId: "run", hostIds: [HOST], skipConflicts: false, attempts: 0 };
          replaced = internals.withSnapshotLock(async () => {
            await internals.journalRemove(request);
            await internals.journalHas(request, false);
          });
        }
      },
    });
    try {
      const unreadable = (path: string) => path === entryPath(root, "run");
      await failing(t, "readFile", unreadable, () => replaying.replayReverts());
      await replaced;
      assert.equal((await readJsonFile(journalPath(root))).reverts[0].attempts, 0, "the new entry is not charged");
      logs.length = 0;
      await failing(t, "readFile", unreadable, () => replaying.replayReverts());
      assert.ok(logs.some((line) => line.startsWith("Replay of the revert of run run") && line.endsWith("(attempt 1)")), logs.join("\n"));
    } finally {
      replaying.close();
    }
  });
});

test("an explicit attempt that fails is replayed after the base wait, whatever wait its failed replays left", async (t) => {
  await withStore(async (store, root, logs) => {
    await halfRestored(t, store, root);
    const journal = await readJsonFile(journalPath(root));
    journal.reverts[0].attempts = 6;
    await rm(journalPath(root));
    await writeFile(journalPath(root), JSON.stringify(journal));
    store.close();
    const fresh = new FilesystemUsageStore({ dataRoot: root, now: () => new Date("2026-09-18T12:00:00.000Z"), log: (line) => logs.push(line), revertReplayDelayMs: 20 });
    try {
      const failRaw = (path: string) => path === join(dayDir(root), "raw.json");
      // A failed replay: the entry is next due in 20 ms x 2^6, over a second.
      await failing(t, "rename", failRaw, () => fresh.replayReverts());
      assert.ok(logs.some((line) => line.endsWith("(attempt 7)")), logs.join("\n"));
      await failing(t, "rename", failRaw, () => assert.rejects(fresh.revert("run", { hostIds: [HOST] })));
      for (let wait = 0; await exists(journalPath(root)); wait++) {
        assert.ok(wait < 60, logs.join("\n"));
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.equal((await readJsonFile(entryPath(root, "run"))).revertPhase, "done");
    } finally {
      fresh.close();
    }
  });
});

test("a revert that leaves a date to the replay is replayed within the base wait, whatever wait its failed replays left", async (t) => {
  await withStore(async (store, root, logs) => {
    // DATE is restored; 2026-09-11 is left half-restored with the revert's marker.
    const second = dayDir(root, "2026-09-11");
    await store.ingest(cold("old", [["codex", 1]], { generatedAt: "2026-09-17T00:00:00.000Z" }));
    await store.ingest(cold("old", [["codex", 2]], { date: "2026-09-11", generatedAt: "2026-09-17T00:00:00.000Z" }));
    await store.ingest(cold("run", [["codex", 5]]));
    await store.ingest(cold("run", [["codex", 6]], { date: "2026-09-11" }));
    const failRaw = (path: string) => path === join(second, "raw.json");
    await failing(t, "rename", failRaw, () => assert.rejects(store.revert("run", { hostIds: [HOST] })));
    const journal = await readJsonFile(journalPath(root));
    journal.reverts[0].attempts = 6;
    await rm(journalPath(root));
    await writeFile(journalPath(root), JSON.stringify(journal));
    store.close();
    const fresh = new FilesystemUsageStore({ dataRoot: root, now: () => new Date("2026-09-18T12:00:00.000Z"), log: (line) => logs.push(line), revertReplayDelayMs: 20 });
    try {
      // A failed replay: the entry is next due in 20 ms x 2^6, over a second.
      await failing(t, "rename", failRaw, () => fresh.replayReverts());
      assert.ok(logs.some((line) => line.endsWith("(attempt 7)")), logs.join("\n"));
      await failing(t, "readFile", (path) => path === join(second, ".pending"), async () => {
        assert.equal((await fresh.revert("run", { hostIds: [HOST] })).retrying, true);
      }, "EACCES");
      for (let wait = 0; await exists(journalPath(root)); wait++) {
        assert.ok(wait < 60, logs.join("\n"));
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    } finally {
      fresh.close();
    }
  });
});

/**
 * An abandon record that failed its replay several times, so it is next due in over a second; then an explicit abandon
 * that fails (`throws`) or leaves a date it cannot read (`unreadable`) has it replayed within the base wait.
 */
async function abandonReplayedSoon(t: import("node:test").TestContext, how: "throws" | "unreadable"): Promise<void> {
  await withStore(async (store, root, logs) => {
    await halfRestored(t, store, root);
    const marker = join(dayDir(root), ".pending");
    const journal = await readJsonFile(journalPath(root));
    journal.reverts[0].attempts = 6;
    await rm(journalPath(root));
    await writeFile(journalPath(root), JSON.stringify(journal));
    // Cut off before it replaced the marker: the record stays, and starts its own count (C5-1).
    await failing(t, "rename", (path) => path === marker, () => assert.rejects(store.abandonRevert("run")));
    assert.deepEqual((await readJsonFile(journalPath(root))).reverts.map((entry: { attempts: number; abandoning?: boolean }) => [entry.attempts, entry.abandoning]), [[0, true]]);
    const record = await readJsonFile(journalPath(root));
    record.reverts[0].attempts = 6;
    await rm(journalPath(root));
    await writeFile(journalPath(root), JSON.stringify(record));
    store.close();
    const fresh = new FilesystemUsageStore({ dataRoot: root, now: () => new Date("2026-09-18T12:00:00.000Z"), log: (line) => logs.push(line), revertReplayDelayMs: 20 });
    try {
      await failing(t, "rename", (path) => path === marker, () => fresh.replayReverts());
      assert.ok(logs.some((line) => line.startsWith("Replay of the abandon") && line.endsWith("(attempt 7)")), logs.join("\n"));
      if (how === "throws") {
        await failing(t, "rename", (path) => path === marker, () => assert.rejects(fresh.abandonRevert("run")));
      } else {
        await failing(t, "readFile", (path) => path === marker, async () => {
          assert.deepEqual((await fresh.abandonRevert("run")).unreadable, [at(DATE)]);
        });
      }
      for (let wait = 0; await exists(journalPath(root)); wait++) {
        assert.ok(wait < 60, logs.join("\n"));
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.deepEqual(await readJsonFile(marker), ABANDONED);
    } finally {
      fresh.close();
    }
  });
}

test("an abandon that fails is replayed within the base wait, whatever wait its failed replays left", (t) => abandonReplayedSoon(t, "throws"));

test("an abandon that leaves a date it cannot read is replayed within the base wait, whatever wait its failed replays left", (t) => abandonReplayedSoon(t, "unreadable"));

test("a replay asked for by a call during a timed pass runs every entry, also one not due yet", async (t) => {
  await withStore(async (store, root) => {
    await halfRestored(t, store, root);
    // A failed replay leaves the entry due in a minute.
    await failing(t, "rename", (path) => path === join(dayDir(root), "raw.json"), () => store.replayReverts());
    // A timed pass, as the timer starts it, and a call while it runs.
    const timed = (store as unknown as { replay(timed: boolean): Promise<void> }).replay(true);
    const asked = store.replayReverts();
    await Promise.all([timed, asked]);
    assert.equal(await exists(journalPath(root)), false);
  }, { revertReplayDelayMs: 60_000 });
});

test("a revert whose entry cannot be marked stuck fails", async (t) => {
  await withStore(async (store, root, logs) => {
    await halfRestored(t, store, root);
    const captured = join(hostDir(root, "run"), DATE, (await readJsonFile(entryPath(root, "run"))).dir);
    await rm(join(captured, "codex.json"));
    // The mark is written and then the write fails: the caller is not told the request is done.
    await failing(t, "chmod", (path) => path === journalPath(root), () => assert.rejects(store.revert("run", { hostIds: [HOST] })));
    assert.ok(logs.some((line) => line.startsWith("Could not record the revert of run run as stuck")), logs.join("\n"));
  });
});

test("a replay that read the journal before an explicit attempt marked the revert stuck leaves it alone", async (t) => {
  await withStore(async (store, root, logs) => {
    await halfRestored(t, store, root);
    const captured = join(hostDir(root, "run"), DATE, (await readJsonFile(entryPath(root, "run"))).dir);
    await rm(join(captured, "codex.json"));
    logs.length = 0;
    // The replay reads the journal while the explicit attempt holds its locks, then waits for the snapshot lock behind it.
    const explicit = store.revert("run", { hostIds: [HOST] });
    const replay = store.replayReverts();
    await Promise.all([explicit, replay]);
    assert.equal((await readJsonFile(journalPath(root))).reverts[0].stuck, true);
    assert.equal(logs.some((line) => line.startsWith("Replayed the revert of run run")), false, logs.join("\n"));
  });
});

test("close() cancels a replay already scheduled", async (t) => {
  await withStore(async (store, root) => {
    await halfRestored(t, store, root);
    store.close();
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal((await readJsonFile(journalPath(root))).reverts.length, 1, "no replay ran");
    assert.deepEqual(await readJsonFile(join(dayDir(root), ".pending")), { kind: "revert", runId: "run" });
  }, { revertReplayDelayMs: 5 });
});

// Force and undo runs.

const UNDO = "undo:run:2026-09-18T12:00:00.000Z";
/** A date folder's files without raw.hot.json, which no revert touches. */
const withoutHot = ({ "raw.hot.json": _hot, ...files }: Record<string, string>) => files;

test("force saves conflicting dates in an undo run and restores them; reverting the undo run puts them back", async () => {
  await withStore(async (store, root) => {
    const dates = [DATE, "2026-09-11", "2026-09-12", "2026-09-13"];
    for (const date of dates) await store.ingest(cold("old", [["codex", 1]], { date, generatedAt: "2026-09-17T00:00:00.000Z" }));
    const before = await Promise.all(dates.map((date) => folder(dayDir(root, date))));
    for (const date of dates) await store.ingest(cold("run", [["codex", 5]], { date }));
    // Since the run: a newer cold run, a newer hot run, and another run's interrupted write.
    await store.ingest(cold("newer", [["codex", 6]], { date: "2026-09-11" }));
    await store.ingest(hot("hot-2", [["codex", 7]], { date: "2026-09-12" }));
    await writeFile(join(dayDir(root, "2026-09-13"), ".pending"), JSON.stringify({ kind: "ingest", runId: "other", generatedAt: "2026-09-18T11:00:00.000Z", category: "cold" }));
    const conflicted = await Promise.all(dates.map((date) => folder(dayDir(root, date))));

    // skipConflicts first: only the free date. Force then takes the skipped dates and leaves the restored one alone.
    assert.deepEqual((await store.revert("run", { hostIds: [HOST], skipConflicts: true })).restored, [at(DATE)]);
    const forced = await store.revert("run", { hostIds: [HOST], skipConflicts: true, force: true });
    assert.deepEqual([forced.refused, forced.restored, forced.skipped, forced.conflicts], [false, dates.map((date) => at(date)), [], []]);
    assert.deepEqual(forced.undoRunIds, [UNDO]);
    assert.deepEqual((await Promise.all(dates.map((date) => folder(dayDir(root, date))))).map(withoutHot), before);
    assert.equal((await readJsonFile(entryPath(root, "run"))).forced, undefined, "the free date was not forced");
    for (const date of dates.slice(1)) assert.deepEqual((await readJsonFile(entryPath(root, "run", date))).forced, { undoRunId: UNDO });
    assert.equal(await exists(journalPath(root)), false);
    // Asked again: the forced dates are done, and the result still names their undo run.
    assert.deepEqual((await store.revert("run", { hostIds: [HOST], force: true })).undoRunIds, [UNDO]);

    const undone = await store.revert(UNDO, { hostIds: [HOST] });
    assert.deepEqual([undone.refused, undone.restored, undone.undoRunIds], [false, dates.slice(1).map((date) => at(date)), []]);
    assert.deepEqual(await Promise.all(dates.slice(1).map((date) => folder(dayDir(root, date)))), conflicted.slice(1));
  });
});

test("force restores a date the run found empty and one with an interrupted write's marker, and the undo run puts both back", async () => {
  await withStore(async (store, root) => {
    // DATE was empty before the run; 2026-09-11 had another write's marker.
    const marker = JSON.stringify({ kind: "ingest", runId: "crashed", generatedAt: "2026-09-17T05:00:00.000Z", category: "cold" });
    await store.ingest(cold("old", [["codex", 1]], { date: "2026-09-11", generatedAt: "2026-09-17T00:00:00.000Z" }));
    await writeFile(join(dayDir(root, "2026-09-11"), ".pending"), marker);
    const before = await folder(dayDir(root, "2026-09-11"));
    for (const date of [DATE, "2026-09-11"]) await store.ingest(cold("run", [["codex", 5]], { date }));
    for (const date of [DATE, "2026-09-11"]) await store.ingest(cold("newer", [["codex", 6]], { date }));
    const conflicted = await Promise.all([DATE, "2026-09-11"].map((date) => folder(dayDir(root, date))));

    const forced = await store.revert("run", { hostIds: [HOST], force: true });
    assert.deepEqual([forced.restored, forced.undoRunIds], [[at(DATE), at("2026-09-11")], [UNDO]]);
    assert.equal(await exists(dayDir(root)), false, "raw.json and the folder are gone");
    assert.deepEqual(await folder(dayDir(root, "2026-09-11")), before);

    // The undo run finds each date as the forced restore left it, the captured marker included.
    const undone = await store.revert(UNDO, { hostIds: [HOST] });
    assert.deepEqual([undone.refused, undone.restored], [false, [at(DATE), at("2026-09-11")]]);
    assert.deepEqual(await Promise.all([DATE, "2026-09-11"].map((date) => folder(dayDir(root, date)))), conflicted);
  });
});

test("force saves an unparsable write marker as it is, and the undo run puts it back", async () => {
  await withStore(async (store, root) => {
    await store.ingest(cold("old", [["codex", 1]], { generatedAt: "2026-09-17T00:00:00.000Z" }));
    const before = await folder(dayDir(root));
    await store.ingest(cold("run", [["codex", 5]]));
    await store.ingest(cold("newer", [["codex", 6], ["claude", 2]]));
    await writeFile(join(dayDir(root), ".pending"), "{broken");
    const conflicted = await folder(dayDir(root));
    assert.equal((await store.revert("run", { hostIds: [HOST] })).refused, true);

    assert.deepEqual((await store.revert("run", { hostIds: [HOST], force: true })).restored, [at(DATE)]);
    assert.deepEqual(await folder(dayDir(root)), before);
    assert.deepEqual((await store.revert(UNDO, { hostIds: [HOST] })).restored, [at(DATE)]);
    assert.deepEqual(await folder(dayDir(root)), conflicted);
    assert.equal(await readFile(join(dayDir(root), ".pending"), "utf8"), "{broken");
  });
});

test("force leaves a date whose marker cannot be read, one that cannot be checked, and one another revert is restoring", async (t) => {
  await withStore(async (store, root) => {
    const dates = [DATE, "2026-09-11", "2026-09-12", "2026-09-13"];
    for (const date of dates) await store.ingest(cold("old", [["codex", 1]], { date, generatedAt: "2026-09-17T00:00:00.000Z" }));
    // 2026-09-11 is checked by its bytes: a copied capture, then a write of the run that changed nothing.
    await failing(t, "link", () => true, () =>
      failing(t, "rename", (path) => path.startsWith(dayDir(root, "2026-09-11")) && path.endsWith("codex.json"), () =>
        assert.rejects(store.ingest(cold("run", [["codex", 5]], { date: "2026-09-11" })))), "EXDEV");
    for (const date of [DATE, "2026-09-12", "2026-09-13"]) await store.ingest(cold("run", [["codex", 5]], { date }));
    for (const date of [DATE, "2026-09-13"]) await store.ingest(cold("newer", [["codex", 6]], { date }));
    await writeFile(join(dayDir(root, "2026-09-12"), ".pending"), JSON.stringify({ kind: "revert", runId: "other" }));
    const states = await Promise.all(dates.slice(0, 3).map((date) => folder(dayDir(root, date))));
    let reads = 0;
    const unreadable = (path: string) => path === join(dayDir(root), ".pending") || (path === join(dayDir(root, "2026-09-11"), "raw.json") && ++reads === 2);
    await failing(t, "readFile", unreadable, async () => {
      const result = await store.revert("run", { hostIds: [HOST], force: true });
      assert.deepEqual(result.skipped, [
        { ...at(DATE), reason: "interrupted-write", runId: null, category: null },
        { ...at("2026-09-11"), reason: "newer-write", runId: null, category: null },
      ]);
      assert.deepEqual(result.busy, [{ ...at("2026-09-12"), runId: "other" }]);
      assert.deepEqual([result.restored, result.undoRunIds, result.retrying], [[at("2026-09-13")], [UNDO], true]);
    }, "EACCES");
    assert.deepEqual(await Promise.all(dates.slice(0, 3).map((date) => folder(dayDir(root, date)))), states);
    assert.deepEqual((await readJsonFile(journalPath(root))).reverts, [{ runId: "run", hostIds: [HOST], skipConflicts: false, force: true, attempts: 0 }]);
  });
});

/**
 * A forced revert that saved DATE in its undo run and stopped before its marker; then `between` runs, and the replay
 * finishes the revert.
 */
async function forcedThenStopped(t: import("node:test").TestContext, between: (store: FilesystemUsageStore, root: string) => Promise<void>): Promise<{ root: string; before: Record<string, string>; between: Record<string, string>; result: Awaited<ReturnType<FilesystemUsageStore["revert"]>> }> {
  const root = await mkdtemp(join(tmpdir(), "quota-dashboard-revert-"));
  const store = new FilesystemUsageStore({ dataRoot: root, now: () => new Date("2026-09-18T12:00:00.000Z"), log: () => undefined });
  try {
    await store.ingest(cold("old", [["codex", 1]], { generatedAt: "2026-09-17T00:00:00.000Z" }));
    const before = await folder(dayDir(root));
    await store.ingest(cold("run", [["codex", 5]]));
    await store.ingest(cold("newer", [["codex", 6]]));
    await failing(t, "rename", (path) => path === join(dayDir(root), ".pending"), () => assert.rejects(store.revert("run", { hostIds: [HOST], force: true })));
    assert.deepEqual((await readJsonFile(entryPath(root, "run"))).forced, { undoRunId: UNDO, provisional: true });
    assert.equal(await exists(join(dayDir(root), ".pending")), false, "the date was not changed");
    await between(store, root);
    const state = await folder(dayDir(root));
    await store.replayReverts();
    // The replay ran the journaled request, force included; a call now finds it done and reports the same.
    const result = await store.revert("run", { hostIds: [HOST], force: true });
    return { root, before, between: state, result };
  } finally {
    store.close();
  }
}

test("a forced revert stopped before its marker reuses its undo run while the date is unchanged", async (t) => {
  const { root, before, between, result } = await forcedThenStopped(t, async () => undefined);
  try {
    assert.deepEqual([result.restored, result.undoRunIds], [[at(DATE)], [UNDO]]);
    assert.deepEqual(await folder(dayDir(root)), before);
    assert.equal(await exists(runDir(root, `${UNDO}:2`)), false, "no second undo run");
    const store = new FilesystemUsageStore({ dataRoot: root, now: () => new Date("2026-09-18T12:00:00.000Z"), log: () => undefined });
    try {
      assert.deepEqual((await store.revert(UNDO, { hostIds: [HOST] })).restored, [at(DATE)]);
      assert.deepEqual(await folder(dayDir(root)), between);
    } finally {
      store.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a forced revert stopped before its marker saves a partial write that came since in a new undo run", async (t) => {
  // Another run's write changed a tool file and stopped before raw.json: raw.json is still what the undo run saved.
  const { root, before, between, result } = await forcedThenStopped(t, (store, root) =>
    failing(t, "rename", (path) => path === join(dayDir(root), "raw.json"), () =>
      assert.rejects(store.ingest(cold("partial", [["codex", 7], ["claude", 3]], { generatedAt: "2026-09-18T11:30:00.000Z" })))));
  try {
    assert.equal(JSON.parse(between[".pending"]).runId, "partial");
    assert.equal(JSON.parse(between["raw.json"]).runId, "newer");
    assert.deepEqual([result.restored, result.undoRunIds], [[at(DATE)], [`${UNDO}:2`]]);
    assert.deepEqual(await folder(dayDir(root)), before);
    assert.equal(await exists(join(hostDir(root, UNDO), DATE)), false, "the stale save is gone");
    const store = new FilesystemUsageStore({ dataRoot: root, now: () => new Date("2026-09-18T12:00:00.000Z"), log: () => undefined });
    try {
      assert.deepEqual((await store.revert(`${UNDO}:2`, { hostIds: [HOST] })).restored, [at(DATE)]);
      assert.deepEqual(await folder(dayDir(root)), between, "the partial write is back, its marker included");
    } finally {
      store.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a forced revert stopped before its marker does not name its undo run once the date needs no force", async (t) => {
  // The newer run is reverted itself, so the date is the run's own write again: a plain restore.
  const { root, before, result } = await forcedThenStopped(t, async (store) => {
    assert.deepEqual((await store.revert("newer", { hostIds: [HOST] })).restored, [at(DATE)]);
  });
  try {
    assert.deepEqual([result.restored, result.undoRunIds], [[at(DATE)], []]);
    assert.deepEqual(await folder(dayDir(root)), before);
    assert.equal(await exists(join(hostDir(root, UNDO), DATE)), false, "the stale save is gone");
    assert.equal((await readJsonFile(entryPath(root, "run"))).forced, undefined);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

for (const how of ["saved again", "restored plainly"] as const) {
  test(`a stale save is gone before its date is ${how}, also when the restore then fails`, async (t) => {
    await withStore(async (store, root) => {
      await store.ingest(cold("old", [["codex", 1]], { generatedAt: "2026-09-17T00:00:00.000Z" }));
      const before = await folder(dayDir(root));
      await store.ingest(cold("run", [["codex", 5]]));
      await store.ingest(cold("newer", [["codex", 6]]));
      await failing(t, "rename", (path) => path === join(dayDir(root), ".pending"), () => assert.rejects(store.revert("run", { hostIds: [HOST], force: true })));
      assert.equal(await exists(entryPath(root, UNDO)), true);
      if (how === "saved again") {
        // A write since the save makes it stale.
        await store.ingest(cold("later", [["codex", 7]], { generatedAt: "2026-09-18T11:30:00.000Z" }));
      } else {
        // The newer run is reverted itself, so the date no longer conflicts.
        assert.deepEqual((await store.revert("newer", { hostIds: [HOST] })).restored, [at(DATE)]);
      }
      await failing(t, "rename", (path) => path === join(dayDir(root), "raw.json"), () => assert.rejects(store.revert("run", { hostIds: [HOST], force: true })));
      assert.equal(await exists(entryPath(root, UNDO)), false, "removed before the date's entry stopped naming it");
      const result = await store.revert("run", { hostIds: [HOST], force: true });
      assert.deepEqual([result.restored, result.undoRunIds], [[at(DATE)], how === "saved again" ? [`${UNDO}:2`] : []]);
      assert.deepEqual(await folder(dayDir(root)), before);
      assert.equal(await exists(entryPath(root, UNDO)), false);
    });
  });
}

test("an undo run leaves a date alone while the forced revert that saved it has not started to restore it", async (t) => {
  await withStore(async (store, root) => {
    const B = "2026-09-11";
    for (const date of [DATE, B]) {
      await store.ingest(cold("old", [["codex", 1]], { date, generatedAt: "2026-09-17T00:00:00.000Z" }));
      await store.ingest(cold("run", [["codex", 5]], { date }));
      await store.ingest(cold("newer", [["codex", 6]], { date }));
    }
    const conflicted = await Promise.all([DATE, B].map((date) => folder(dayDir(root, date))));
    await failing(t, "rename", (path) => path === join(dayDir(root, B), ".pending"), () => assert.rejects(store.revert("run", { hostIds: [HOST], force: true })));
    assert.equal((await readJsonFile(entryPath(root, UNDO, B))).left.runId, "run");

    // B's save is provisional: the undo run restores DATE and reports B busy, even with force.
    const undone = await store.revert(UNDO, { hostIds: [HOST], force: true });
    assert.deepEqual([undone.restored, undone.busy, undone.undoRunIds], [[at(DATE)], [{ ...at(B), runId: "run" }], []]);
    assert.deepEqual(await Promise.all([DATE, B].map((date) => folder(dayDir(root, date)))), conflicted);
    assert.equal((await readJsonFile(entryPath(root, UNDO, B))).revertPhase, undefined);

    // The abandon then removes B's save, and B takes writes again.
    await store.abandonRevert("run");
    assert.equal(await exists(entryPath(root, UNDO, B)), false);
    assert.equal((await store.ingest(cold("latest", [["codex", 7]], { date: B, generatedAt: "2026-09-18T11:30:00.000Z" }))).written, true);
    assert.deepEqual((await store.revert(UNDO, { hostIds: [HOST] })).restored, [at(DATE)], "nothing new for B");
  });
});

test("an undo run leaves a date alone when it cannot read the forced revert's entry for it", async (t) => {
  await withStore(async (store, root) => {
    await store.ingest(cold("old", [["codex", 1]], { generatedAt: "2026-09-17T00:00:00.000Z" }));
    await store.ingest(cold("run", [["codex", 5]]));
    await store.ingest(cold("newer", [["codex", 6]]));
    assert.deepEqual((await store.revert("run", { hostIds: [HOST], force: true })).undoRunIds, [UNDO]);
    const state = await folder(dayDir(root));
    await failing(t, "readFile", (path) => path === entryPath(root, "run"), async () => {
      const result = await store.revert(UNDO, { hostIds: [HOST] });
      assert.deepEqual([result.restored, result.busy], [[], [{ ...at(DATE), runId: "run" }]]);
    }, "EACCES");
    assert.deepEqual(await folder(dayDir(root)), state);
  });
});

test("a stale save that cannot be read fails the attempt and stays, and the next one removes it", async (t) => {
  await withStore(async (store, root) => {
    await store.ingest(cold("old", [["codex", 1]], { generatedAt: "2026-09-17T00:00:00.000Z" }));
    const before = await folder(dayDir(root));
    await store.ingest(cold("run", [["codex", 5]]));
    await store.ingest(cold("newer", [["codex", 6]]));
    await failing(t, "rename", (path) => path === join(dayDir(root), ".pending"), () => assert.rejects(store.revert("run", { hostIds: [HOST], force: true })));
    await store.ingest(cold("later", [["codex", 7]], { generatedAt: "2026-09-18T11:30:00.000Z" }));
    const state = await folder(dayDir(root));
    await failing(t, "readFile", (path) => path === entryPath(root, UNDO), () => assert.rejects(store.revert("run", { hostIds: [HOST], force: true })));
    assert.equal(await exists(entryPath(root, UNDO)), true);
    assert.deepEqual(await folder(dayDir(root)), state, "nothing changed");
    assert.deepEqual((await store.revert("run", { hostIds: [HOST], force: true })).undoRunIds, [`${UNDO}:2`]);
    assert.deepEqual(await folder(dayDir(root)), before);
    assert.equal(await exists(entryPath(root, UNDO)), false);
  });
});

test("a replay names the undo runs it made in its log", async (t) => {
  await withStore(async (store, root, logs) => {
    await store.ingest(cold("old", [["codex", 1]], { generatedAt: "2026-09-17T00:00:00.000Z" }));
    await store.ingest(cold("run", [["codex", 5]]));
    await store.ingest(cold("newer", [["codex", 6]]));
    await failing(t, "rename", (path) => path === join(dayDir(root), ".pending"), () => assert.rejects(store.revert("run", { hostIds: [HOST], force: true })));
    await store.replayReverts();
    assert.ok(logs.some((line) => line.startsWith("Replayed the revert of run run") && line.endsWith(`; undo runs ${UNDO}`)), logs.join("\n"));
  });
});

test("a stale save that cannot be removed fails the attempt, and the next one removes it", async (t) => {
  await withStore(async (store, root) => {
    await store.ingest(cold("old", [["codex", 1]], { generatedAt: "2026-09-17T00:00:00.000Z" }));
    const before = await folder(dayDir(root));
    await store.ingest(cold("run", [["codex", 5]]));
    await store.ingest(cold("newer", [["codex", 6]]));
    await failing(t, "rename", (path) => path === join(dayDir(root), ".pending"), () => assert.rejects(store.revert("run", { hostIds: [HOST], force: true })));
    await store.ingest(cold("later", [["codex", 7]], { generatedAt: "2026-09-18T11:30:00.000Z" }));
    const state = await folder(dayDir(root));
    await failing(t, "rm", (path) => path === entryPath(root, UNDO), () => assert.rejects(store.revert("run", { hostIds: [HOST], force: true })));
    assert.deepEqual((await readJsonFile(entryPath(root, "run"))).forced, { undoRunId: UNDO, provisional: true }, "the date still names the stale save");
    assert.deepEqual(await folder(dayDir(root)), state, "nothing changed");
    assert.equal(await exists(runDir(root, `${UNDO}:2`)), false, "no empty undo run");
    assert.deepEqual((await store.revert("run", { hostIds: [HOST], force: true })).undoRunIds, [`${UNDO}:2`]);
    assert.deepEqual(await folder(dayDir(root)), before);
    assert.equal(await exists(entryPath(root, UNDO)), false);
  });
});

test("a date saved again after its first save went stale is left out of the first undo run, so every undo run can be reverted in turn", async (t) => {
  await withStore(async (store, root) => {
    const B = "2026-09-11";
    for (const date of [DATE, B]) {
      await store.ingest(cold("old", [["codex", 1]], { date, generatedAt: "2026-09-17T00:00:00.000Z" }));
      await store.ingest(cold("run", [["codex", 5]], { date }));
      await store.ingest(cold("newer", [["codex", 6]], { date }));
    }
    const conflictedA = await folder(dayDir(root));
    // Both dates saved in the first undo run; DATE restored, B stopped before its marker. A write on B makes its save
    // stale; the next attempt saves B again and stops at the same place.
    const failB = (path: string) => path === join(dayDir(root, B), ".pending");
    await failing(t, "rename", failB, () => assert.rejects(store.revert("run", { hostIds: [HOST], force: true })));
    await store.ingest(cold("latest", [["codex", 7]], { date: B, generatedAt: "2026-09-18T11:30:00.000Z" }));
    const latest = await folder(dayDir(root, B));
    await failing(t, "rename", failB, () => assert.rejects(store.revert("run", { hostIds: [HOST], force: true })));
    await store.replayReverts();
    const result = await store.revert("run", { hostIds: [HOST], force: true });
    assert.deepEqual([result.restored, result.undoRunIds], [[at(DATE), at(B)], [UNDO, `${UNDO}:2`]]);
    assert.equal(await exists(entryPath(root, UNDO, B)), false);

    assert.deepEqual((await store.revert(UNDO, { hostIds: [HOST] })).restored, [at(DATE)]);
    assert.deepEqual((await store.revert(`${UNDO}:2`, { hostIds: [HOST] })).restored, [at(B)]);
    assert.deepEqual(await folder(dayDir(root)), conflictedA);
    assert.deepEqual(await folder(dayDir(root, B)), latest);
  });
});

test("an abandon takes a forced save whose restore never started out of its undo run; a plain retry still names the undo run", async (t) => {
  await withStore(async (store, root) => {
    const B = "2026-09-11";
    for (const date of [DATE, B]) {
      await store.ingest(cold("old", [["codex", 1]], { date, generatedAt: "2026-09-17T00:00:00.000Z" }));
      await store.ingest(cold("run", [["codex", 5]], { date }));
      await store.ingest(cold("newer", [["codex", 6]], { date }));
    }
    const conflicted = await Promise.all([DATE, B].map((date) => folder(dayDir(root, date))));
    await failing(t, "rename", (path) => path === join(dayDir(root, B), ".pending"), () => assert.rejects(store.revert("run", { hostIds: [HOST], force: true })));
    assert.equal(await exists(entryPath(root, UNDO, B)), true);
    // B was never changed, so nothing is abandoned on it; its save goes all the same.
    assert.deepEqual((await store.abandonRevert("run")).abandoned, []);
    assert.equal(await exists(entryPath(root, UNDO, B)), false);
    assert.equal((await readJsonFile(entryPath(root, "run", B))).forced, undefined);

    // Without force: DATE is done and its undo run named, B is skipped.
    const plain = await store.revert("run", { hostIds: [HOST], skipConflicts: true });
    assert.deepEqual([plain.restored, plain.skipped.map(({ hostId, date }) => ({ hostId, date })), plain.undoRunIds], [[at(DATE)], [at(B)], [UNDO]]);
    // The undo run puts DATE back and leaves B, which it never overwrote, alone.
    assert.deepEqual((await store.revert(UNDO, { hostIds: [HOST] })).restored, [at(DATE)]);
    assert.deepEqual(await Promise.all([DATE, B].map((date) => folder(dayDir(root, date)))), conflicted);
  });
});

test("an abandon takes out a second forced save whose restore never started and keeps the first, whose restore did", async (t) => {
  await withStore(async (store, root) => {
    await store.ingest(cold("old", [["codex", 1], ["claude", 2]], { generatedAt: "2026-09-17T00:00:00.000Z" }));
    await store.ingest(cold("run", [["codex", 5]]));
    await store.ingest(cold("newer", [["codex", 6]]));
    const conflicted = await folder(dayDir(root));
    await failing(t, "rename", (path) => path === join(dayDir(root), "raw.json"), () => assert.rejects(store.revert("run", { hostIds: [HOST], force: true })));
    assert.deepEqual((await store.abandonRevert("run")).abandoned, [at(DATE)]);
    // A second forced attempt saves the half-restored date and stops before its marker; it is abandoned too.
    await failing(t, "rename", (path) => path === join(dayDir(root), ".pending"), () => assert.rejects(store.revert("run", { hostIds: [HOST], force: true })));
    assert.equal(await exists(entryPath(root, `${UNDO}:2`)), true);
    assert.deepEqual((await readJsonFile(entryPath(root, "run"))).forced, { undoRunId: `${UNDO}:2`, provisional: true, replaces: UNDO });
    // The first save may yet be named again, so its undo run leaves the date alone meanwhile.
    assert.deepEqual((await store.revert(UNDO, { hostIds: [HOST], force: true })).busy, [{ ...at(DATE), runId: "run" }]);
    await store.abandonRevert("run");
    assert.equal(await exists(entryPath(root, `${UNDO}:2`)), false);
    assert.deepEqual((await readJsonFile(entryPath(root, "run"))).forced, { undoRunId: UNDO }, "it names the first save again");
    // The first save holds what the first restore overwrote.
    assert.deepEqual((await store.revert(UNDO, { hostIds: [HOST], force: true })).restored, [at(DATE)]);
    assert.deepEqual(await folder(dayDir(root)), conflicted);
  });
});

test("a forced request that finishes without restoring a date names the save its removed one would have replaced", async (t) => {
  await withStore(async (store, root) => {
    await store.ingest(cold("old", [["codex", 1], ["claude", 2]], { generatedAt: "2026-09-17T00:00:00.000Z" }));
    await store.ingest(cold("run", [["codex", 5]]));
    await store.ingest(cold("newer", [["codex", 6]]));
    await failing(t, "rename", (path) => path === join(dayDir(root), "raw.json"), () => assert.rejects(store.revert("run", { hostIds: [HOST], force: true })));
    await store.abandonRevert("run");
    await failing(t, "rename", (path) => path === join(dayDir(root), ".pending"), () => assert.rejects(store.revert("run", { hostIds: [HOST], force: true })));
    assert.deepEqual((await readJsonFile(entryPath(root, "run"))).forced, { undoRunId: `${UNDO}:2`, provisional: true, replaces: UNDO });
    // Another revert takes the date; the replay leaves the journal without restoring it.
    await writeFile(join(dayDir(root), ".pending"), JSON.stringify({ kind: "revert", runId: "other" }));
    await store.replayReverts();
    assert.equal(await exists(entryPath(root, `${UNDO}:2`)), false);
    assert.deepEqual((await readJsonFile(entryPath(root, "run"))).forced, { undoRunId: UNDO }, "the first save is named again");
  });
});

test("a plain request of the run leaves a forced request's provisional save alone", async (t) => {
  await withStore(async (store, root) => {
    await store.ingest(cold("old", [["codex", 1]], { generatedAt: "2026-09-17T00:00:00.000Z" }));
    const before = await folder(dayDir(root));
    await store.ingest(cold("run", [["codex", 5]]));
    await store.ingest(cold("newer", [["codex", 6]]));
    await failing(t, "rename", (path) => path === join(dayDir(root), ".pending"), () => assert.rejects(store.revert("run", { hostIds: [HOST], force: true })));
    const plain = await store.revert("run", { hostIds: [HOST], skipConflicts: true });
    assert.deepEqual(plain.skipped.map(({ hostId, date }) => ({ hostId, date })), [at(DATE)]);
    assert.deepEqual((await readJsonFile(entryPath(root, "run"))).forced, { undoRunId: UNDO, provisional: true });
    await store.replayReverts();
    assert.deepEqual((await store.revert("run", { hostIds: [HOST], force: true })).undoRunIds, [UNDO]);
    assert.deepEqual(await folder(dayDir(root)), before);
  });
});

test("an abandoned forced date that a finished write replaced since conflicts as that write", async (t) => {
  await withStore(async (store, root) => {
    await store.ingest(cold("old", [["codex", 1], ["claude", 2]], { generatedAt: "2026-09-17T00:00:00.000Z" }));
    await store.ingest(cold("run", [["codex", 5]]));
    await store.ingest(cold("newer", [["codex", 6]]));
    await failing(t, "rename", (path) => path === join(dayDir(root), "raw.json"), () => assert.rejects(store.revert("run", { hostIds: [HOST], force: true })));
    await store.abandonRevert("run");
    // Before that write, the abandon's marker decides the reason, though raw.json is still newer's.
    const mixed = await store.revert("run", { hostIds: [HOST] });
    assert.deepEqual(mixed.conflicts, [{ ...at(DATE), reason: "interrupted-write", runId: "newer", category: "cold" }]);
    await store.ingest(cold("latest", [["codex", 7]], { generatedAt: "2026-09-18T11:30:00.000Z" }));
    const plain = await store.revert("run", { hostIds: [HOST] });
    assert.deepEqual([plain.refused, plain.conflicts], [true, [{ ...at(DATE), reason: "newer-write", runId: "latest", category: "cold" }]]);
  });
});

test("an abandon keeps a second forced save once its restore started, as the one that holds the date", async (t) => {
  await withStore(async (store, root) => {
    await store.ingest(cold("old", [["codex", 1], ["claude", 2]], { generatedAt: "2026-09-17T00:00:00.000Z" }));
    const before = await folder(dayDir(root));
    await store.ingest(cold("run", [["codex", 5]]));
    await store.ingest(cold("newer", [["codex", 6]]));
    const failRaw = (path: string) => path === join(dayDir(root), "raw.json");
    await failing(t, "rename", failRaw, () => assert.rejects(store.revert("run", { hostIds: [HOST], force: true })));
    await store.abandonRevert("run");
    // The second forced restore starts and stops at the same place: abandoned again.
    await failing(t, "rename", failRaw, () => assert.rejects(store.revert("run", { hostIds: [HOST], force: true })));
    assert.deepEqual((await store.abandonRevert("run")).abandoned, [at(DATE)]);
    const entry = await readJsonFile(entryPath(root, "run"));
    assert.deepEqual([entry.forced, entry.revertPhase], [{ undoRunId: `${UNDO}:2` }, "abandoned"]);
    // The date is still what the second save holds (both restores stopped at raw.json), so a third reuses it.
    assert.deepEqual((await store.revert("run", { hostIds: [HOST], force: true })).undoRunIds, [`${UNDO}:2`]);
    assert.deepEqual(await folder(dayDir(root)), before);
    for (const undo of [UNDO, `${UNDO}:2`]) assert.equal(await exists(entryPath(root, undo)), true);
  });
});

test("a forced request that finishes without restoring a date removes its provisional save", async (t) => {
  await withStore(async (store, root) => {
    await store.ingest(cold("old", [["codex", 1]], { generatedAt: "2026-09-17T00:00:00.000Z" }));
    await store.ingest(cold("run", [["codex", 5]]));
    await store.ingest(cold("newer", [["codex", 6]]));
    await failing(t, "rename", (path) => path === join(dayDir(root), ".pending"), () => assert.rejects(store.revert("run", { hostIds: [HOST], force: true })));
    // Another revert takes the date before the replay: the replay reports it busy and leaves the journal. The marker is
    // read once: a read after the first one fails, and nothing depends on it.
    await writeFile(join(dayDir(root), ".pending"), JSON.stringify({ kind: "revert", runId: "other" }));
    let reads = 0;
    await failing(t, "readFile", (path) => path === join(dayDir(root), ".pending") && ++reads >= 2, () => store.replayReverts());
    assert.equal(await exists(journalPath(root)), false);
    assert.equal(await exists(entryPath(root, UNDO)), false);
    assert.equal((await readJsonFile(entryPath(root, "run"))).forced, undefined);
    await rm(join(dayDir(root), ".pending"));
    assert.deepEqual((await store.revert(UNDO, { hostIds: [HOST] })).busy, [], "nothing left for the undo run");
  });
});

for (const when of ["before raw.json", "after its files"] as const) {
  test(`a forced restore stopped ${when} whose capture is then lost keeps its save, and the undo run recovers the date after an abandon`, async (t) => {
    await withStore(async (store, root) => {
      await store.ingest(cold("old", [["codex", 1]], { generatedAt: "2026-09-17T00:00:00.000Z" }));
      // After its files, the captured marker is what goes missing: the date had another write's marker.
      if (when === "after its files") await writeFile(join(dayDir(root), ".pending"), JSON.stringify({ kind: "ingest", runId: "crashed", generatedAt: "2026-09-17T05:00:00.000Z", category: "cold" }));
      await store.ingest(cold("run", [["codex", 5]]));
      await store.ingest(cold("newer", [["codex", 6]]));
      const conflicted = await folder(dayDir(root));
      const captured = join(hostDir(root, "run"), DATE, (await readJsonFile(entryPath(root, "run"))).dir);
      if (when === "before raw.json") {
        await failing(t, "rename", (path) => path === join(dayDir(root), "raw.json"), () => assert.rejects(store.revert("run", { hostIds: [HOST], force: true })));
        await rm(join(captured, "raw.json"));
      } else {
        // The first marker rename is this revert's own; the second is the swap back to the captured one.
        let renames = 0;
        await failing(t, "rename", (path) => path === join(dayDir(root), ".pending") && ++renames === 2, () => assert.rejects(store.revert("run", { hostIds: [HOST], force: true })));
        assert.equal((await readJsonFile(entryPath(root, "run"))).revertPhase, "files");
        await rm(join(captured, ".pending"));
      }
      await store.replayReverts();
      assert.equal((await readJsonFile(journalPath(root))).reverts[0].stuck, true);
      assert.equal(await exists(entryPath(root, UNDO)), true, "the save of a started restore stays");
      assert.equal((await readJsonFile(entryPath(root, "run"))).forced.undoRunId, UNDO);
      assert.deepEqual((await store.abandonRevert("run")).abandoned, [at(DATE)]);
      assert.deepEqual((await store.revert(UNDO, { hostIds: [HOST], force: true })).restored, [at(DATE)]);
      assert.deepEqual(await folder(dayDir(root)), conflicted);
    });
  });
}

test("after an abandon and a recovery through the undo run, a forced revert saves the date afresh", async (t) => {
  await withStore(async (store, root) => {
    await store.ingest(cold("old", [["codex", 1], ["claude", 2]], { generatedAt: "2026-09-17T00:00:00.000Z" }));
    const before = await folder(dayDir(root));
    await store.ingest(cold("run", [["codex", 5]]));
    await store.ingest(cold("newer", [["codex", 6]]));
    const conflicted = await folder(dayDir(root));
    await failing(t, "rename", (path) => path === join(dayDir(root), "raw.json"), () => assert.rejects(store.revert("run", { hostIds: [HOST], force: true })));
    assert.deepEqual((await store.abandonRevert("run")).abandoned, [at(DATE)]);
    // The undo run puts the date back as the forced restore found it; it needs force, the date being half-restored.
    assert.deepEqual((await store.revert(UNDO, { hostIds: [HOST], force: true })).restored, [at(DATE)]);
    assert.deepEqual(await folder(dayDir(root)), conflicted);

    const again = await store.revert("run", { hostIds: [HOST], force: true });
    assert.deepEqual([again.restored, again.undoRunIds], [[at(DATE)], [`${UNDO}:2`]]);
    assert.deepEqual(await folder(dayDir(root)), before);
    assert.deepEqual((await store.revert(`${UNDO}:2`, { hostIds: [HOST] })).restored, [at(DATE)]);
    assert.deepEqual(await folder(dayDir(root)), conflicted);
  });
});

test("a date a forced restore left half-restored conflicts, and force saves it again so its undo run puts back the exact mix", async (t) => {
  await withStore(async (store, root) => {
    await store.ingest(cold("old", [["codex", 1], ["claude", 2]], { generatedAt: "2026-09-17T00:00:00.000Z" }));
    const before = await folder(dayDir(root));
    await store.ingest(cold("run", [["codex", 5], ["claude", 6]]));
    // Another run's write changed both tool files and stopped before raw.json, which is still the run's.
    await failing(t, "rename", (path) => path === join(dayDir(root), "raw.json"), () =>
      assert.rejects(store.ingest(cold("partial", [["codex", 7], ["claude", 8]], { generatedAt: "2026-09-18T11:00:00.000Z" }))));
    // The forced restore puts claude back and stops at codex; the abandon removes its marker.
    await failing(t, "rename", (path) => path === join(dayDir(root), "codex.json"), () => assert.rejects(store.revert("run", { hostIds: [HOST], force: true })));
    assert.deepEqual((await store.abandonRevert("run")).abandoned, [at(DATE)]);
    const mixed = await folder(dayDir(root));
    assert.deepEqual(JSON.parse(mixed[".pending"]), { kind: "abandoned", runId: "run" }, "the abandon marks the mix");
    assert.equal(JSON.parse(mixed["raw.json"]).runId, "run", "raw.json alone looks like the run's own write");

    const plain = await store.revert("run", { hostIds: [HOST] });
    assert.deepEqual([plain.refused, plain.conflicts], [true, [{ ...at(DATE), reason: "interrupted-write", runId: "run", category: "cold" }]]);
    const forced = await store.revert("run", { hostIds: [HOST], force: true });
    assert.deepEqual([forced.restored, forced.undoRunIds], [[at(DATE)], [`${UNDO}:2`]]);
    assert.deepEqual(await folder(dayDir(root)), before);
    assert.deepEqual((await store.revert(`${UNDO}:2`, { hostIds: [HOST] })).restored, [at(DATE)]);
    assert.deepEqual(await folder(dayDir(root)), mixed);
    assert.equal(await exists(entryPath(root, UNDO)), true, "the first save stays");
  });
});

test("another run's revert finds the mix an abandoned forced restore left, and its forced replay saves it", async (t) => {
  await withStore(async (store, root) => {
    await store.ingest(cold("old", [["codex", 1], ["claude", 2]], { generatedAt: "2026-09-17T00:00:00.000Z" }));
    await store.ingest(cold("a", [["codex", 3], ["claude", 4]], { generatedAt: "2026-09-18T09:00:00.000Z" }));
    await store.ingest(cold("b", [["codex", 5], ["claude", 6]]));
    await failing(t, "rename", (path) => path === join(dayDir(root), "raw.json"), () =>
      assert.rejects(store.ingest(cold("partial", [["codex", 7], ["claude", 8]], { generatedAt: "2026-09-18T11:00:00.000Z" }))));
    const undoB = "undo:b:2026-09-18T12:00:00.000Z";
    // b's forced revert saves the date and stops before its marker; a's restores claude and stops at codex.
    await failing(t, "rename", (path) => path === join(dayDir(root), ".pending"), () => assert.rejects(store.revert("b", { hostIds: [HOST], force: true })));
    await failing(t, "rename", (path) => path === join(dayDir(root), "codex.json"), () => assert.rejects(store.revert("a", { hostIds: [HOST], force: true })));
    assert.deepEqual((await store.abandonRevert("a")).abandoned, [at(DATE)]);
    const mixed = await folder(dayDir(root));
    assert.equal(JSON.parse(mixed["raw.json"]).runId, "b", "raw.json alone looks like b's own write");

    // b's replay finds a's marker: the mix is saved in a new undo run, and b's stale save goes.
    await store.replayReverts();
    const done = await store.revert("b", { hostIds: [HOST], force: true });
    assert.deepEqual([done.restored, done.undoRunIds], [[at(DATE)], [`${undoB}:2`]]);
    assert.equal(await exists(entryPath(root, undoB)), false);
    assert.deepEqual((await store.revert(`${undoB}:2`, { hostIds: [HOST] })).restored, [at(DATE)]);
    assert.deepEqual(await folder(dayDir(root)), mixed);
  });
});

test("another run's revert finds the mix an abandoned undo left, and force saves it", async (t) => {
  await withStore(async (store, root) => {
    await store.ingest(cold("old", [["codex", 1], ["claude", 2]], { generatedAt: "2026-09-17T00:00:00.000Z" }));
    await store.ingest(cold("run", [["codex", 3], ["claude", 4]]));
    await store.ingest(cold("newer", [["codex", 5], ["claude", 6]]));
    assert.deepEqual((await store.revert("run", { hostIds: [HOST], force: true })).undoRunIds, [UNDO]);
    // The undo puts newer's claude.json back and stops; codex.json and raw.json are old's.
    await failing(t, "rename", (path) => path === join(dayDir(root), "codex.json"), () => assert.rejects(store.revert(UNDO, { hostIds: [HOST] })));
    assert.deepEqual((await store.abandonRevert(UNDO)).abandoned, [at(DATE)]);
    const mix = await folder(dayDir(root));
    assert.deepEqual(JSON.parse(String(mix[".pending"])), { kind: "abandoned", runId: UNDO });

    const plain = await store.revert("old", { hostIds: [HOST] });
    assert.deepEqual([plain.refused, plain.conflicts.map(({ reason }) => reason)], [true, ["interrupted-write"]]);
    const undoOld = "undo:old:2026-09-18T12:00:00.000Z";
    const forced = await store.revert("old", { hostIds: [HOST], force: true });
    assert.deepEqual([forced.restored, forced.undoRunIds], [[at(DATE)], [undoOld]]);
    assert.deepEqual((await store.revert(undoOld, { hostIds: [HOST] })).restored, [at(DATE)]);
    assert.deepEqual(await folder(dayDir(root)), mix);
  });
});

for (const kind of ["ingest", "abandoned"] as const) {
  test(`an abandon before the captured ${kind} marker is back leaves a marker, so another run's revert finds the mix`, async (t) => {
    await withStore(async (store, root) => {
      await store.ingest(cold("old", [["codex", 1], ["claude", 2]], { generatedAt: "2026-09-17T00:00:00.000Z" }));
      // Something stopped partway: one tool file is not old's, raw.json is, and only the marker says so. It is a valid
      // tool file, since the run's cold merge reads it.
      await writeFile(join(dayDir(root), "codex.json"), `${JSON.stringify({ hostId: HOST, date: DATE, toolId: "codex", records: [] })}\n`);
      await writeFile(join(dayDir(root), ".pending"), JSON.stringify(kind === "ingest" ? { kind, runId: "crashed", generatedAt: "2026-09-17T05:00:00.000Z", category: "cold" } : { kind, runId: "other" }));
      const captured = await folder(dayDir(root));
      await store.ingest(cold("run", [["codex", 5], ["claude", 6]]));
      // The plain restore puts every file back and stops before the marker.
      await failing(t, "rename", (path) => path === entryPath(root, "run"), () => assert.rejects(store.revert("run", { hostIds: [HOST] })));
      assert.deepEqual((await store.abandonRevert("run")).abandoned, [at(DATE)]);
      const mix = await folder(dayDir(root));
      assert.deepEqual(JSON.parse(String(mix[".pending"])), ABANDONED);
      const plain = await store.revert("old", { hostIds: [HOST] });
      assert.deepEqual([plain.refused, plain.conflicts.map(({ reason }) => reason)], [true, ["interrupted-write"]]);
      const forced = await store.revert("old", { hostIds: [HOST], force: true });
      assert.equal(forced.undoRunIds.length, 1);
      assert.deepEqual((await store.revert(forced.undoRunIds[0], { hostIds: [HOST] })).restored, [at(DATE)]);
      assert.deepEqual(await folder(dayDir(root)), mix);
      // The abandoned run captured all the mix holds, so its own retry needs no force.
      const again = await store.revert("run", { hostIds: [HOST] });
      assert.deepEqual([again.restored, again.undoRunIds], [[at(DATE)], []]);
      assert.deepEqual(await folder(dayDir(root)), captured);
    });
  });
}

test("an abandoned plain revert of an interrupted ingest leaves a marker, so another run's revert finds the mix", async (t) => {
  await withStore(async (store, root) => {
    await store.ingest(cold("old", [["codex", 1], ["claude", 2]], { generatedAt: "2026-09-17T00:00:00.000Z" }));
    const before = await folder(dayDir(root));
    // The run's ingest stops before raw.json, and its revert between the tool files: raw.json is old's throughout.
    await failing(t, "rename", (path) => path === join(dayDir(root), "raw.json"), () => assert.rejects(store.ingest(cold("run", [["codex", 5], ["claude", 6]]))));
    // A forced revert of old saves the date and stops before its marker, so that it is replayed.
    await failing(t, "rename", (path) => path === join(dayDir(root), ".pending"), () => assert.rejects(store.revert("old", { hostIds: [HOST], force: true })));
    await failing(t, "rename", (path) => path === join(dayDir(root), "codex.json"), () => assert.rejects(store.revert("run", { hostIds: [HOST] })));
    assert.deepEqual((await store.abandonRevert("run")).abandoned, [at(DATE)]);
    const mix = await folder(dayDir(root));
    assert.deepEqual(JSON.parse(String(mix[".pending"])), ABANDONED);
    assert.equal(mix["raw.json"], before["raw.json"]);
    assert.notEqual(mix["codex.json"], before["codex.json"]);

    const plain = await store.revert("old", { hostIds: [HOST], skipConflicts: true });
    assert.deepEqual([plain.restored, plain.skipped.map(({ reason }) => reason)], [[], ["interrupted-write"]]);
    await store.replayReverts();
    const forced = await store.revert("old", { hostIds: [HOST], force: true });
    assert.deepEqual([forced.restored, forced.undoRunIds.length], [[at(DATE)], 1]);
    assert.deepEqual((await store.revert(forced.undoRunIds[0], { hostIds: [HOST] })).restored, [at(DATE)]);
    assert.deepEqual(await folder(dayDir(root)), mix);
    // The abandoned run itself still reverts without force.
    assert.deepEqual((await store.revert("run", { hostIds: [HOST] })).restored, [at(DATE)]);
    assert.deepEqual(await folder(dayDir(root)), before);
  });
});

for (const what of ["its entry", "a file it expects"]) {
  test(`a retry that cannot read a spent save (${what}) leaves the date, and the next one still names the save`, async (t) => {
    await withStore(async (store, root) => {
      await store.ingest(cold("old", [["codex", 1], ["claude", 2]], { generatedAt: "2026-09-17T00:00:00.000Z" }));
      await store.ingest(cold("run", [["codex", 5]]));
      await store.ingest(cold("newer", [["codex", 6]]));
      const conflicted = await folder(dayDir(root));
      await failing(t, "rmdir", (path) => path === dayDir(root), () => assert.rejects(store.revert("run", { hostIds: [HOST], force: true })));
      await store.abandonRevert("run");
      const left = join(hostDir(root, UNDO), DATE, "left", "codex.json");
      const entry = await readJsonFile(entryPath(root, "run"));
      const [call, unreadable] = what === "its entry" ? ["readFile" as const, entryPath(root, UNDO)] : ["lstat" as const, left];
      await failing(t, call, (path) => path === unreadable, async () => {
        const result = await store.revert("run", { hostIds: [HOST], skipConflicts: true });
        assert.deepEqual([result.restored, result.skipped.length, result.undoRunIds], [[], 1, []]);
      });
      assert.deepEqual(await readJsonFile(entryPath(root, "run")), entry);
      const again = await store.revert("run", { hostIds: [HOST] });
      assert.deepEqual([again.restored, again.undoRunIds], [[at(DATE)], [UNDO]]);
      assert.deepEqual((await store.revert(UNDO, { hostIds: [HOST] })).restored, [at(DATE)]);
      assert.deepEqual(await folder(dayDir(root)), conflicted);
    });
  });
}

test("a plain restore of an abandoned forced date names no save, so the old save cannot bring back a run reverted since", async (t) => {
  await withStore(async (store, root) => {
    await store.ingest(cold("old", [["codex", 1], ["claude", 2]], { generatedAt: "2026-09-17T00:00:00.000Z" }));
    const before = await folder(dayDir(root));
    await store.ingest(cold("a", [["codex", 3], ["claude", 4]], { generatedAt: "2026-09-18T09:00:00.000Z" }));
    await store.ingest(cold("b", [["codex", 5], ["claude", 6]]));
    const undoA = "undo:a:2026-09-18T12:00:00.000Z";
    // a's forced restore stops at codex and is abandoned; b's forced revert then puts a's write back, marker gone.
    await failing(t, "rename", (path) => path === join(dayDir(root), "codex.json"), () => assert.rejects(store.revert("a", { hostIds: [HOST], force: true })));
    await store.abandonRevert("a");
    assert.deepEqual((await store.revert("b", { hostIds: [HOST], force: true })).restored, [at(DATE)]);
    const afterB = await folder(dayDir(root));

    const again = await store.revert("a", { hostIds: [HOST], force: true });
    assert.deepEqual([again.restored, again.undoRunIds], [[at(DATE)], []]);
    assert.equal((await readJsonFile(entryPath(root, "a"))).forced, undefined);
    assert.deepEqual(await folder(dayDir(root)), before);
    // a's old save held b's write; its undo run skips the date instead of putting b back.
    const undone = await store.revert(undoA, { hostIds: [HOST] });
    assert.deepEqual([undone.restored, undone.skipped.map(({ reason }) => reason)], [[], ["superseded"]]);
    assert.deepEqual(await folder(dayDir(root)), before);
    assert.notDeepEqual(afterB, before);
  });
});

for (const second of [false, true]) {
  const after = second ? ", also after a second save that never started" : "";
  test(`a plain restore keeps naming the save of an abandoned forced restore that left the date as it is${after}`, async (t) => {
    await withStore(async (store, root) => {
      await store.ingest(cold("old", [["codex", 1], ["claude", 2]], { generatedAt: "2026-09-17T00:00:00.000Z" }));
      const before = await folder(dayDir(root));
      await store.ingest(cold("run", [["codex", 5]]));
      await store.ingest(cold("newer", [["codex", 6]]));
      const conflicted = await folder(dayDir(root));
      // The files and the marker are back; only the "done" write is missing when the revert is abandoned.
      await failing(t, "rmdir", (path) => path === dayDir(root), () => assert.rejects(store.revert("run", { hostIds: [HOST], force: true })));
      assert.deepEqual((await store.abandonRevert("run")).abandoned, [at(DATE)]);
      assert.deepEqual(await folder(dayDir(root)), before);
      if (second) {
        // Another write comes, a forced attempt saves it and stops before its marker, and the write is reverted.
        await store.ingest(cold("later", [["codex", 7]], { generatedAt: "2026-09-18T11:00:00.000Z" }));
        await failing(t, "rename", (path) => path === join(dayDir(root), ".pending"), () => assert.rejects(store.revert("run", { hostIds: [HOST], force: true })));
        assert.deepEqual((await readJsonFile(entryPath(root, "run"))).forced, { undoRunId: `${UNDO}:2`, provisional: true, replaces: UNDO });
        assert.deepEqual((await store.revert("later", { hostIds: [HOST] })).restored, [at(DATE)]);
        assert.deepEqual(await folder(dayDir(root)), before);
      }

      // Also when an attempt stops after its marker: the entry names the save by then.
      await failing(t, "rename", (path) => path === join(dayDir(root), "codex.json"), () => assert.rejects(store.revert("run", { hostIds: [HOST], force: true })));
      const again = await store.revert("run", { hostIds: [HOST], force: true });
      assert.deepEqual([again.restored, again.undoRunIds], [[at(DATE)], [UNDO]]);
      assert.deepEqual((await readJsonFile(entryPath(root, "run"))).forced, { undoRunId: UNDO });
      assert.equal(await exists(entryPath(root, `${UNDO}:2`)), false);
      const undone = await store.revert(UNDO, { hostIds: [HOST] });
      assert.deepEqual([undone.restored, undone.skipped], [[at(DATE)], []]);
      assert.deepEqual(await folder(dayDir(root)), conflicted);
    });
  });
}

test("a retry of an abandoned forced undo that had restored the date names its save, which brings the latest write back", async (t) => {
  await withStore(async (store, root) => {
    await store.ingest(cold("old", [["codex", 1]], { generatedAt: "2026-09-17T00:00:00.000Z" }));
    await store.ingest(cold("run", [["codex", 5]]));
    await store.ingest(cold("newer", [["codex", 6]]));
    const newer = await folder(dayDir(root));
    assert.deepEqual((await store.revert("run", { hostIds: [HOST], force: true })).undoRunIds, [UNDO]);
    await store.ingest(cold("latest", [["codex", 7]], { generatedAt: "2026-09-18T11:30:00.000Z" }));
    const latest = await folder(dayDir(root));
    // Undone by force over the latest write; only the "done" write is missing when it is abandoned.
    await failing(t, "rmdir", (path) => path === dayDir(root), () => assert.rejects(store.revert(UNDO, { hostIds: [HOST], force: true })));
    assert.deepEqual((await store.abandonRevert(UNDO)).abandoned, [at(DATE)]);
    assert.deepEqual(await folder(dayDir(root)), newer);

    const nested = `undo:${UNDO}:2026-09-18T12:00:00.000Z`;
    const again = await store.revert(UNDO, { hostIds: [HOST], force: true });
    assert.deepEqual([again.restored, again.undoRunIds], [[at(DATE)], [nested]]);
    assert.deepEqual(await folder(dayDir(root)), newer);
    assert.deepEqual((await store.revert(nested, { hostIds: [HOST] })).restored, [at(DATE)]);
    assert.deepEqual(await folder(dayDir(root)), latest);
  });
});

test("a plain retry of an abandoned forced restore that kept a link names its save", async (t) => {
  await withStore(async (store, root) => {
    await store.ingest(cold("old", [["codex", 1]], { generatedAt: "2026-09-17T00:00:00.000Z" }));
    // No content when the run captures the date, so the capture does not list it; a hot write fills it later.
    await symlink(join(dayDir(root), "raw.hot.json"), join(dayDir(root), "alias.json"));
    await store.ingest(cold("run", [["codex", 5]]));
    await store.ingest(cold("newer", [["codex", 6]]));
    const codex = (await folder(dayDir(root)))["codex.json"];
    await store.ingest(hot("hot-1", [["codex", 9]], { generatedAt: "2026-09-18T11:00:00.000Z" }));
    const conflicted = await folder(dayDir(root));
    await failing(t, "rmdir", (path) => path === dayDir(root), () => assert.rejects(store.revert("run", { hostIds: [HOST], force: true })));
    await store.abandonRevert("run");
    const again = await store.revert("run", { hostIds: [HOST] });
    assert.deepEqual([again.refused, again.restored, again.undoRunIds], [false, [at(DATE)], [UNDO]]);
    assert.notEqual((await folder(dayDir(root)))["codex.json"], codex);
    assert.deepEqual((await store.revert(UNDO, { hostIds: [HOST] })).restored, [at(DATE)]);
    const { "alias.json": _alias, ...rest } = await folder(dayDir(root));
    const { "alias.json": _link, ...expected } = conflicted;
    assert.deepEqual(rest, expected);
  });
});

test("a plain restore names no save whose undo entry is invalid, and still restores the date", async (t) => {
  await withStore(async (store, root) => {
    await store.ingest(cold("old", [["codex", 1], ["claude", 2]], { generatedAt: "2026-09-17T00:00:00.000Z" }));
    const before = await folder(dayDir(root));
    await store.ingest(cold("run", [["codex", 5]]));
    await store.ingest(cold("newer", [["codex", 6]]));
    await failing(t, "rmdir", (path) => path === dayDir(root), () => assert.rejects(store.revert("run", { hostIds: [HOST], force: true })));
    await store.abandonRevert("run");
    await rm(entryPath(root, UNDO));
    await writeFile(entryPath(root, UNDO), "{broken");
    const again = await store.revert("run", { hostIds: [HOST] });
    assert.deepEqual([again.restored, again.undoRunIds], [[at(DATE)], []]);
    assert.deepEqual(await folder(dayDir(root)), before);
  });
});

test("a plain restore names no save once the save's undo run was reverted, even if the date is as the restore left it", async (t) => {
  await withStore(async (store, root) => {
    await store.ingest(cold("old", [["codex", 1], ["claude", 2]], { generatedAt: "2026-09-17T00:00:00.000Z" }));
    const before = await folder(dayDir(root));
    await store.ingest(cold("run", [["codex", 5]]));
    await store.ingest(cold("newer", [["codex", 6]]));
    await failing(t, "rmdir", (path) => path === dayDir(root), () => assert.rejects(store.revert("run", { hostIds: [HOST], force: true })));
    await store.abandonRevert("run");
    assert.deepEqual((await store.revert(UNDO, { hostIds: [HOST] })).restored, [at(DATE)]);
    // Put back by hand to what the first restore left.
    for (const name of Object.keys(await folder(dayDir(root)))) if (!(name in before)) await rm(join(dayDir(root), name), { recursive: true });
    for (const [name, content] of Object.entries(before)) await writeFile(join(dayDir(root), name), content);
    assert.deepEqual(await folder(dayDir(root)), before);
    const again = await store.revert("run", { hostIds: [HOST], force: true });
    assert.deepEqual([again.restored, again.undoRunIds], [[at(DATE)], []]);
  });
});

test("reverting every undo run a forced revert names, in order, skips a save a later one superseded", async (t) => {
  await withStore(async (store, root) => {
    const B = "2026-09-11";
    for (const date of [DATE, B]) {
      await store.ingest(cold("old", [["codex", 1], ["claude", 2]], { date, generatedAt: "2026-09-17T00:00:00.000Z" }));
      await store.ingest(cold("run", [["codex", 5]], { date }));
      await store.ingest(cold("newer", [["codex", 6]], { date }));
    }
    const conflictedA = await folder(dayDir(root));
    // DATE is restored; B's restore stops at raw.json and is abandoned. Then a write on B, and force again.
    await failing(t, "rename", (path) => path === join(dayDir(root, B), "raw.json"), () => assert.rejects(store.revert("run", { hostIds: [HOST], force: true })));
    assert.deepEqual((await store.abandonRevert("run")).abandoned, [at(B)]);
    await store.ingest(cold("latest", [["codex", 7]], { date: B, generatedAt: "2026-09-18T11:30:00.000Z" }));
    const latest = await folder(dayDir(root, B));
    const forced = await store.revert("run", { hostIds: [HOST], force: true });
    assert.deepEqual([forced.restored, forced.undoRunIds], [[at(DATE), at(B)], [UNDO, `${UNDO}:2`]]);
    const restoredB = await folder(dayDir(root, B));
    assert.deepEqual((await readJsonFile(entryPath(root, "run", B))).forced, { undoRunId: `${UNDO}:2` });

    // The first undo run restores DATE and skips B, whose save the second superseded, without refusing.
    const first = await store.revert(UNDO, { hostIds: [HOST] });
    assert.deepEqual([first.refused, first.restored, first.skipped], [false, [at(DATE)], [{ ...at(B), reason: "superseded", runId: "old", category: "cold" }]]);
    assert.deepEqual((await store.revert(`${UNDO}:2`, { hostIds: [HOST] })).restored, [at(B)]);
    assert.deepEqual(await folder(dayDir(root)), conflictedA);
    assert.deepEqual(await folder(dayDir(root, B)), latest);

    // With force, the superseded save is put back on purpose, after B is saved in an undo run of its own.
    const nested = `undo:${UNDO}:2026-09-18T12:00:00.000Z`;
    const deliberate = await store.revert(UNDO, { hostIds: [HOST], force: true });
    assert.deepEqual([deliberate.restored, deliberate.skipped, deliberate.undoRunIds], [[at(DATE), at(B)], [], [nested]]);
    assert.notDeepEqual(await folder(dayDir(root, B)), restoredB);
    assert.deepEqual((await store.revert(nested, { hostIds: [HOST] })).restored, [at(B)]);
    assert.deepEqual(await folder(dayDir(root, B)), latest);
  });
});

test("an abandon leaves a save it cannot read for the replay and still releases the other dates", async (t) => {
  await withStore(async (store, root) => {
    // A sorts before DATE, so the abandon meets its unreadable save first; DATE still restores first, as forced dates
    // come after plain ones in the plan.
    const A = "2026-09-09";
    for (const date of [DATE, A]) {
      await store.ingest(cold("old", [["codex", 1]], { date, generatedAt: "2026-09-17T00:00:00.000Z" }));
      await store.ingest(cold("run", [["codex", 5]], { date }));
    }
    await store.ingest(cold("newer", [["codex", 6]], { date: A }));
    // DATE restores plainly first and stops at raw.json; A was saved and never started.
    await failing(t, "rename", (path) => path === join(dayDir(root), "raw.json"), () => assert.rejects(store.revert("run", { hostIds: [HOST], force: true })));
    assert.equal(await exists(entryPath(root, UNDO, A)), true);
    await failing(t, "readFile", (path) => path === entryPath(root, UNDO, A), async () => {
      assert.deepEqual(await store.abandonRevert("run"), { abandoned: [at(DATE)], unreadable: [at(A)] });
    });
    assert.equal((await store.ingest(cold("later", [["codex", 7]], { generatedAt: "2026-09-18T11:30:00.000Z" }))).written, true);
    assert.deepEqual((await readJsonFile(entryPath(root, "run", A))).forced, { undoRunId: UNDO, provisional: true }, "left for the replay");
    await store.replayReverts();
    assert.equal(await exists(entryPath(root, UNDO, A)), false);
    assert.equal((await readJsonFile(entryPath(root, "run", A))).forced, undefined);
    assert.equal(await exists(journalPath(root)), false);
  });
});

test("an undo run expects a link to raw.json as the forced restore leaves it: without content when raw.json goes", async () => {
  await withStore(async (store, root) => {
    // The date is empty before the run but for a link to its raw.json, so the restore removes raw.json.
    await mkdir(dayDir(root), { recursive: true });
    await symlink(join(dayDir(root), "raw.json"), join(dayDir(root), "alias.json"));
    await store.ingest(cold("run", [["codex", 5]]));
    await store.ingest(hot("hot-2", [["codex", 7]], { generatedAt: "2026-09-18T11:00:00.000Z" }));
    assert.deepEqual((await store.revert("run", { hostIds: [HOST], force: true })).restored, [at(DATE)]);
    assert.equal(await exists(join(dayDir(root), "raw.json")), false);
    const undone = await store.revert(UNDO, { hostIds: [HOST] });
    assert.deepEqual([undone.refused, undone.restored], [false, [at(DATE)]]);
  });
});

test("an undo run expects a link to .pending as the forced restore leaves it", async () => {
  await withStore(async (store, root) => {
    await store.ingest(cold("old", [["codex", 1]], { generatedAt: "2026-09-17T00:00:00.000Z" }));
    await symlink(join(dayDir(root), ".pending"), join(dayDir(root), "alias.json"));
    await store.ingest(cold("run", [["codex", 5]]));
    // Another write stops before raw.json: its marker is what the alias shows until the restore removes it.
    await writeFile(join(dayDir(root), ".pending"), JSON.stringify({ kind: "ingest", runId: "crashed", generatedAt: "2026-09-18T11:00:00.000Z", category: "cold" }));
    assert.deepEqual((await store.revert("run", { hostIds: [HOST], force: true })).restored, [at(DATE)]);
    assert.equal(await exists(join(dayDir(root), ".pending")), false);
    const undone = await store.revert(UNDO, { hostIds: [HOST] });
    assert.deepEqual([undone.refused, undone.restored], [false, [at(DATE)]]);
  });
});

test("an undo run expects a link to a captured usage file as the forced restore leaves it: the captured copy", async () => {
  await withStore(async (store, root) => {
    await store.ingest(cold("old", [["codex", 1]], { generatedAt: "2026-09-17T00:00:00.000Z" }));
    await store.ingest(cold("run", [["codex", 5]]));
    // A link made after the capture, to a file the capture holds and a newer write changes.
    await symlink(join(dayDir(root), "codex.json"), join(dayDir(root), "alias.json"));
    await store.ingest(cold("newer", [["codex", 6]]));
    assert.deepEqual((await store.revert("run", { hostIds: [HOST], force: true })).restored, [at(DATE)]);
    const undone = await store.revert(UNDO, { hostIds: [HOST] });
    assert.deepEqual([undone.refused, undone.restored], [false, [at(DATE)]]);
  });
});

test("an undo run expects a link to .pending that the forced restore's captured marker gives content", async () => {
  await withStore(async (store, root) => {
    await store.ingest(cold("old", [["codex", 1]], { generatedAt: "2026-09-17T00:00:00.000Z" }));
    await writeFile(join(dayDir(root), ".pending"), JSON.stringify({ kind: "ingest", runId: "crashed", generatedAt: "2026-09-17T05:00:00.000Z", category: "cold" }));
    // The run captures that marker and removes it with its write; a link to .pending made then has no content.
    await store.ingest(cold("run", [["codex", 5]]));
    await symlink(join(dayDir(root), ".pending"), join(dayDir(root), "alias.json"));
    await store.ingest(cold("newer", [["codex", 6]]));
    assert.deepEqual((await store.revert("run", { hostIds: [HOST], force: true })).restored, [at(DATE)]);
    assert.equal(JSON.parse(await readFile(join(dayDir(root), "alias.json"), "utf8")).runId, "crashed", "the restore gave it content");
    const undone = await store.revert(UNDO, { hostIds: [HOST] });
    assert.deepEqual([undone.refused, undone.restored], [false, [at(DATE)]]);
  });
});

test("an undo run expects a chain of links the forced restore keeps", async () => {
  await withStore(async (store, root) => {
    await store.ingest(cold("old", [["codex", 1]], { generatedAt: "2026-09-17T00:00:00.000Z" }));
    // Both links have no content when the run captures the date; a hot write fills the end of the chain later.
    await symlink(join(dayDir(root), "raw.hot.json"), join(dayDir(root), "hop.json"));
    await symlink(join(dayDir(root), "hop.json"), join(dayDir(root), "alias.json"));
    await store.ingest(cold("run", [["codex", 5]]));
    await store.ingest(cold("newer", [["codex", 6]]));
    await store.ingest(hot("hot-1", [["codex", 9]], { generatedAt: "2026-09-18T11:00:00.000Z" }));
    assert.deepEqual((await store.revert("run", { hostIds: [HOST], force: true })).restored, [at(DATE)]);
    const undone = await store.revert(UNDO, { hostIds: [HOST] });
    assert.deepEqual([undone.refused, undone.restored], [false, [at(DATE)]]);
  });
});

test("an undo run expects a link to a .pending that is itself a link as the forced restore leaves it", async () => {
  await withStore(async (store, root) => {
    await store.ingest(cold("old", [["codex", 1]], { generatedAt: "2026-09-17T00:00:00.000Z" }));
    await store.ingest(cold("run", [["codex", 5]]));
    await store.ingest(cold("newer", [["codex", 6]]));
    // The restore removes the .pending link, so the alias has no content afterwards.
    await writeFile(join(root, "outside"), JSON.stringify({ kind: "ingest", runId: "crashed", generatedAt: "2026-09-18T11:00:00.000Z", category: "cold" }));
    await symlink(join(root, "outside"), join(dayDir(root), ".pending"));
    await symlink(join(dayDir(root), ".pending"), join(dayDir(root), "alias.json"));
    assert.deepEqual((await store.revert("run", { hostIds: [HOST], force: true })).restored, [at(DATE)]);
    assert.equal(await exists(join(dayDir(root), ".pending")), false);
    const undone = await store.revert(UNDO, { hostIds: [HOST] });
    assert.deepEqual([undone.refused, undone.restored], [false, [at(DATE)]]);
  });
});

test("an undo run expects a link that comes back into the folder through outside links as the forced restore leaves it", async () => {
  await withStore(async (store, root) => {
    await store.ingest(cold("old", [["codex", 1]], { generatedAt: "2026-09-17T00:00:00.000Z" }));
    await store.ingest(cold("run", [["codex", 5]]));
    const outside = join(root, "outside");
    await mkdir(join(outside, "deep", "er"), { recursive: true });
    // alias.json: an outside link back to a file the restore replaces. parent.json: the same by `..` after a linked
    // folder, which leads to the parent of the folder that link points to.
    await symlink(join(dayDir(root), "codex.json"), join(outside, "back"));
    await symlink(join(outside, "back"), join(dayDir(root), "alias.json"));
    await symlink(join(outside, "deep", "er"), join(dayDir(root), "folder"));
    await symlink(join("..", "back"), join(outside, "deep", "hop"));
    await symlink("folder/../hop", join(dayDir(root), "parent.json"));
    await store.ingest(cold("newer", [["codex", 6]]));
    assert.deepEqual((await store.revert("run", { hostIds: [HOST], force: true })).restored, [at(DATE)]);
    assert.deepEqual((await readJsonFile(entryPath(root, UNDO))).left.links, { "alias.json": base64(join(outside, "back")), "parent.json": base64("folder/../hop") });
    const undone = await store.revert(UNDO, { hostIds: [HOST] });
    assert.deepEqual([undone.refused, undone.restored], [false, [at(DATE)]]);
  });
});

test("an undo run expects a link to a restored file that is itself a link now as the forced restore leaves it", async () => {
  await withStore(async (store, root) => {
    await store.ingest(cold("old", [["codex", 1]], { generatedAt: "2026-09-17T00:00:00.000Z" }));
    await store.ingest(cold("run", [["codex", 5]]));
    await store.ingest(cold("newer", [["codex", 6]]));
    // The restore replaces the codex.json link by the captured file, which the alias then shows.
    await writeFile(join(root, "outside"), "{}\n");
    await rm(join(dayDir(root), "codex.json"));
    await symlink(join(root, "outside"), join(dayDir(root), "codex.json"));
    await symlink(join(dayDir(root), "codex.json"), join(dayDir(root), "alias.json"));
    assert.deepEqual((await store.revert("run", { hostIds: [HOST], force: true })).restored, [at(DATE)]);
    const undone = await store.revert(UNDO, { hostIds: [HOST] });
    assert.deepEqual([undone.refused, undone.restored], [false, [at(DATE)]]);
  });
});

test("an undo run expects no content from links that use a restored file as a folder", async () => {
  await withStore(async (store, root) => {
    await store.ingest(cold("old", [["codex", 1]], { generatedAt: "2026-09-17T00:00:00.000Z" }));
    await store.ingest(cold("run", [["codex", 5]]));
    await store.ingest(cold("newer", [["codex", 6]]));
    // codex.json is a link to a folder now; the restore puts the captured file in its place.
    await mkdir(join(root, "outside"));
    await writeFile(join(root, "outside", "inside"), "{}\n");
    await rm(join(dayDir(root), "codex.json"));
    await symlink(join(root, "outside"), join(dayDir(root), "codex.json"));
    await symlink("codex.json/inside", join(dayDir(root), "inside.json"));
    await symlink("codex.json/", join(dayDir(root), "slash.json"));
    assert.deepEqual((await store.revert("run", { hostIds: [HOST], force: true })).restored, [at(DATE)]);
    assert.deepEqual((await readJsonFile(entryPath(root, UNDO))).left.files, ["codex.json", "raw.json"]);
    const undone = await store.revert(UNDO, { hostIds: [HOST] });
    assert.deepEqual([undone.refused, undone.restored], [false, [at(DATE)]]);
  });
});

test("a forced revert that cannot read a link it keeps fails before it changes the date, and a retry restores it", async (t) => {
  await withStore(async (store, root) => {
    await store.ingest(cold("old", [["codex", 1]], { generatedAt: "2026-09-17T00:00:00.000Z" }));
    await symlink(join(dayDir(root), "raw.hot.json"), join(dayDir(root), "hop.json"));
    await symlink(join(dayDir(root), "hop.json"), join(dayDir(root), "alias.json"));
    await store.ingest(cold("run", [["codex", 5]]));
    await store.ingest(cold("newer", [["codex", 6]]));
    await store.ingest(hot("hot-1", [["codex", 9]], { generatedAt: "2026-09-18T11:00:00.000Z" }));
    const conflicted = await folder(dayDir(root));
    await failing(t, "readlink", (path) => path === join(dayDir(root), "hop.json"), () => assert.rejects(store.revert("run", { hostIds: [HOST], force: true })));
    assert.deepEqual(await folder(dayDir(root)), conflicted);
    const again = await store.revert("run", { hostIds: [HOST], force: true });
    assert.deepEqual([again.restored, again.undoRunIds.length], [[at(DATE)], 1]);
    const undone = await store.revert(again.undoRunIds[0], { hostIds: [HOST] });
    assert.deepEqual([undone.refused, undone.restored], [false, [at(DATE)]]);
  });
});

test("an undo run expects a link into another date that the same forced revert restores", async () => {
  await withStore(async (store, root) => {
    const B = "2026-09-11";
    for (const date of [DATE, B]) {
      await store.ingest(cold("old", [["codex", 1]], { date, generatedAt: "2026-09-17T00:00:00.000Z" }));
      await store.ingest(cold("run", [["codex", 5]], { date }));
      await store.ingest(cold("newer", [["codex", 6]], { date }));
    }
    const conflictedB = await folder(dayDir(root, B));
    await symlink(join(dayDir(root, B), "codex.json"), join(dayDir(root), "alias.json"));
    assert.deepEqual((await store.revert("run", { hostIds: [HOST], force: true })).restored, [at(DATE), at(B)]);
    const undone = await store.revert(UNDO, { hostIds: [HOST] });
    assert.deepEqual([undone.refused, undone.restored], [false, [at(DATE), at(B)]]);
    assert.deepEqual(await folder(dayDir(root, B)), conflictedB);
  });
});

test("an undo run conflicts once a link the forced restore kept was changed, replaced or removed", async () => {
  await withStore(async (store, root) => {
    await store.ingest(cold("old", [["codex", 1]], { generatedAt: "2026-09-17T00:00:00.000Z" }));
    await store.ingest(cold("run", [["codex", 5]]));
    await store.ingest(cold("newer", [["codex", 6]]));
    const alias = join(dayDir(root), "alias.json");
    await symlink("codex.json", alias);
    assert.deepEqual((await store.revert("run", { hostIds: [HOST], force: true })).restored, [at(DATE)]);
    const changes: Array<() => Promise<unknown>> = [
      () => symlink("raw.json", alias),
      async () => writeFile(alias, await readFile(join(dayDir(root), "codex.json"))),
      async () => {},
    ];
    for (const change of changes) {
      await rm(alias);
      await change();
      const refused = await store.revert(UNDO, { hostIds: [HOST] });
      assert.deepEqual([refused.refused, refused.conflicts.map(({ reason }) => reason)], [true, ["newer-write"]]);
      await rm(alias, { force: true });
      await symlink("codex.json", alias);
    }
    assert.deepEqual((await store.revert(UNDO, { hostIds: [HOST] })).restored, [at(DATE)]);
  });
});

test("an undo run conflicts over a link that was not there after the forced restore, with content or without", async () => {
  await withStore(async (store, root) => {
    await store.ingest(cold("old", [["codex", 1]], { generatedAt: "2026-09-17T00:00:00.000Z" }));
    await store.ingest(cold("run", [["codex", 5]]));
    await store.ingest(cold("newer", [["codex", 6]]));
    assert.deepEqual((await store.revert("run", { hostIds: [HOST], force: true })).restored, [at(DATE)]);
    const refuses = async (what: string) => {
      const state = await folder(dayDir(root));
      const refused = await store.revert(UNDO, { hostIds: [HOST] });
      assert.deepEqual([refused.refused, refused.conflicts.map(({ reason }) => reason)], [true, ["newer-write"]], what);
      assert.deepEqual(await folder(dayDir(root)), state, what);
    };
    await symlink("not-yet-present", join(dayDir(root), "alias.json"));
    await refuses("a new link without content");
    await rm(join(dayDir(root), "alias.json"));
    const codex = join(dayDir(root), "codex.json");
    await fs.rename(codex, join(root, "outside"));
    await symlink(join(root, "outside"), codex);
    await refuses("a restored file that is a link to the same bytes now");
    await rm(codex);
    await fs.rename(join(root, "outside"), codex);
    assert.deepEqual((await store.revert(UNDO, { hostIds: [HOST] })).restored, [at(DATE)]);
  });
});

test("an undo run tells link targets apart that differ only in bytes that are not UTF-8", async () => {
  await withStore(async (store, root) => {
    await store.ingest(cold("old", [["codex", 1]], { generatedAt: "2026-09-17T00:00:00.000Z" }));
    await store.ingest(cold("run", [["codex", 5]]));
    await store.ingest(cold("newer", [["codex", 6]]));
    const alias = join(dayDir(root), "alias.json");
    await symlink(Buffer.from([0x61, 0xfe]), alias);
    assert.deepEqual((await store.revert("run", { hostIds: [HOST], force: true })).restored, [at(DATE)]);
    await rm(alias);
    await symlink(Buffer.from([0x61, 0xff]), alias);
    assert.equal((await store.revert(UNDO, { hostIds: [HOST] })).refused, true);
    await rm(alias);
    await symlink(Buffer.from([0x61, 0xfe]), alias);
    assert.deepEqual((await store.revert(UNDO, { hostIds: [HOST] })).restored, [at(DATE)]);
  });
});

for (const how of ["became a file with the same content", "points elsewhere to the same content"]) {
  test(`a forced revert stopped before its marker saves the date again once a link it keeps ${how}`, async (t) => {
    await withStore(async (store, root) => {
      await store.ingest(cold("old", [["codex", 1]], { generatedAt: "2026-09-17T00:00:00.000Z" }));
      await store.ingest(cold("run", [["codex", 5]]));
      await store.ingest(cold("newer", [["codex", 6]]));
      const alias = join(dayDir(root), "alias.json");
      await symlink("codex.json", alias);
      await failing(t, "rename", (path) => path === join(dayDir(root), ".pending"), () => assert.rejects(store.revert("run", { hostIds: [HOST], force: true })));
      assert.equal(await exists(entryPath(root, UNDO)), true);
      const content = await readFile(alias, "utf8");
      if (how.startsWith("became")) {
        await store.ingest(cold("later", [["codex", 7]], { generatedAt: "2026-09-18T11:00:00.000Z" }));
        assert.deepEqual((await store.revert("later", { hostIds: [HOST] })).restored, [at(DATE)]);
        assert.equal((await lstat(alias)).isFile(), true);
      } else {
        await rm(alias);
        await symlink("./codex.json", alias);
      }
      assert.equal(await readFile(alias, "utf8"), content);
      const { "alias.json": _alias, ...state } = await folder(dayDir(root));
      const forced = await store.revert("run", { hostIds: [HOST], force: true });
      assert.deepEqual([forced.restored, forced.undoRunIds], [[at(DATE)], [`${UNDO}:2`]]);
      assert.equal(await exists(entryPath(root, UNDO)), false, "the stale save is gone");
      const undone = await store.revert(`${UNDO}:2`, { hostIds: [HOST] });
      assert.deepEqual([undone.refused, undone.restored], [false, [at(DATE)]]);
      assert.equal(await readFile(alias, "utf8"), content);
      const { "alias.json": _after, ...after } = await folder(dayDir(root));
      assert.deepEqual(after, state);
    });
  });
}

test("a forced revert stopped before its marker reuses its undo run when a file it restores is a link now", async (t) => {
  await withStore(async (store, root) => {
    await store.ingest(cold("old", [["codex", 1]], { generatedAt: "2026-09-17T00:00:00.000Z" }));
    await store.ingest(cold("run", [["codex", 5]]));
    await store.ingest(cold("newer", [["codex", 6]]));
    const conflicted = await folder(dayDir(root));
    const codex = join(dayDir(root), "codex.json");
    await fs.rename(codex, join(root, "outside"));
    await symlink(join(root, "outside"), codex);
    await failing(t, "rename", (path) => path === join(dayDir(root), ".pending"), () => assert.rejects(store.revert("run", { hostIds: [HOST], force: true })));
    const again = await store.revert("run", { hostIds: [HOST], force: true });
    assert.deepEqual([again.restored, again.undoRunIds], [[at(DATE)], [UNDO]]);
    assert.deepEqual((await store.revert(UNDO, { hostIds: [HOST] })).restored, [at(DATE)]);
    assert.deepEqual(await folder(dayDir(root)), conflicted);
  });
});

test("force leaves a date alone when a linked file of it cannot be looked up for the comparison", async (t) => {
  await withStore(async (store, root) => {
    await store.ingest(cold("old", [["codex", 1]], { generatedAt: "2026-09-17T00:00:00.000Z" }));
    const before = await folder(dayDir(root));
    await store.ingest(cold("run", [["codex", 5]]));
    // Back to the captured state by hand, but for codex.json, now a link to the captured bytes.
    for (const name of Object.keys(await folder(dayDir(root)))) await rm(join(dayDir(root), name), { recursive: true });
    for (const [name, content] of Object.entries(before)) await writeFile(join(dayDir(root), name), content);
    const codex = join(dayDir(root), "codex.json");
    await fs.rename(codex, join(root, "outside"));
    await symlink(join(root, "outside"), codex);
    // The first lookup says that the link has content, the second one is for the comparison.
    let lookups = 0;
    await failing(t, "stat", (path) => path === codex && ++lookups === 2, async () => {
      const result = await store.revert("run", { hostIds: [HOST], force: true });
      assert.deepEqual([result.restored, result.skipped.length, result.undoRunIds], [[], 1, []]);
    });
    assert.equal(lookups, 2);
    const again = await store.revert("run", { hostIds: [HOST], force: true });
    assert.deepEqual([again.restored, again.undoRunIds], [[at(DATE)], []]);
  });
});

test("a retry after a kept link became a file conflicts, and force saves that file in a new undo run", async (t) => {
  await withStore(async (store, root) => {
    await store.ingest(cold("old", [["codex", 1]], { generatedAt: "2026-09-17T00:00:00.000Z" }));
    await store.ingest(cold("run", [["codex", 5]]));
    await store.ingest(cold("newer", [["codex", 6]]));
    await symlink("codex.json", join(dayDir(root), "alias.json"));
    await failing(t, "rmdir", (path) => path === dayDir(root), () => assert.rejects(store.revert("run", { hostIds: [HOST], force: true })));
    await store.abandonRevert("run");
    // A write and its revert put the link's content back as a regular file, which a restore of the date deletes.
    await store.ingest(cold("later", [["codex", 7]], { generatedAt: "2026-09-18T11:00:00.000Z" }));
    assert.deepEqual((await store.revert("later", { hostIds: [HOST] })).restored, [at(DATE)]);
    const state = await folder(dayDir(root));
    assert.equal(state["alias.json"], state["codex.json"]);
    assert.equal((await store.revert("run", { hostIds: [HOST] })).refused, true);
    assert.deepEqual(await folder(dayDir(root)), state);
    const forced = await store.revert("run", { hostIds: [HOST], force: true });
    assert.deepEqual([forced.restored, forced.undoRunIds], [[at(DATE)], [`${UNDO}:2`]]);
    assert.deepEqual((await store.revert(`${UNDO}:2`, { hostIds: [HOST] })).restored, [at(DATE)]);
    assert.deepEqual(await folder(dayDir(root)), state);
  });
});

test("an undo run expects a link the forced restore keeps", async () => {
  await withStore(async (store, root) => {
    await store.ingest(cold("old", [["codex", 1]], { generatedAt: "2026-09-17T00:00:00.000Z" }));
    // A link with no content when the run captured the date, which a hot write fills later.
    await symlink(join(dayDir(root), "raw.hot.json"), join(dayDir(root), "alias.json"));
    await store.ingest(cold("run", [["codex", 5]]));
    await store.ingest(cold("newer", [["codex", 6]]));
    await store.ingest(hot("hot-1", [["codex", 9]], { generatedAt: "2026-09-18T11:00:00.000Z" }));
    const conflicted = await folder(dayDir(root));
    assert.deepEqual((await store.revert("run", { hostIds: [HOST], force: true })).restored, [at(DATE)]);
    assert.equal((await lstat(join(dayDir(root), "alias.json"))).isSymbolicLink(), true, "the restore keeps the link");
    const undone = await store.revert(UNDO, { hostIds: [HOST] });
    assert.deepEqual([undone.refused, undone.restored], [false, [at(DATE)]]);
    // Put back as captures put back any link: its content, as a file.
    const { "alias.json": alias, ...rest } = await folder(dayDir(root));
    const { "alias.json": _link, ...expected } = conflicted;
    assert.deepEqual([alias, rest], [conflicted["raw.hot.json"], expected]);
  });
});

test("force saves a write marker read through a link, and the undo run puts its bytes back", async () => {
  await withStore(async (store, root) => {
    await store.ingest(cold("old", [["codex", 1]], { generatedAt: "2026-09-17T00:00:00.000Z" }));
    await store.ingest(cold("run", [["codex", 5]]));
    await store.ingest(cold("newer", [["codex", 6]]));
    await writeFile(join(root, "marker"), "{oops");
    await symlink(join(root, "marker"), join(dayDir(root), ".pending"));
    assert.deepEqual((await store.revert("run", { hostIds: [HOST], force: true })).restored, [at(DATE)]);
    assert.equal(await exists(join(dayDir(root), ".pending")), false);
    assert.deepEqual((await store.revert(UNDO, { hostIds: [HOST] })).restored, [at(DATE)]);
    assert.equal(await readFile(join(dayDir(root), ".pending"), "utf8"), "{oops");
  });
});

test("reverting an undo run conflicts once the date was written after the forced restore", async () => {
  await withStore(async (store, root) => {
    for (const date of [DATE, "2026-09-11"]) {
      await store.ingest(cold("old", [["codex", 1]], { date, generatedAt: "2026-09-17T00:00:00.000Z" }));
      await store.ingest(cold("run", [["codex", 5]], { date }));
      await store.ingest(cold("newer", [["codex", 6]], { date }));
    }
    assert.deepEqual((await store.revert("run", { hostIds: [HOST], force: true })).undoRunIds, [UNDO]);
    await store.ingest(cold("later", [["codex", 8]], { generatedAt: "2026-09-18T12:30:00.000Z" }));
    await writeFile(join(dayDir(root, "2026-09-11"), ".pending"), JSON.stringify({ kind: "ingest", runId: "crashed", generatedAt: "2026-09-18T12:30:00.000Z", category: "cold" }));
    const refused = await store.revert(UNDO, { hostIds: [HOST] });
    assert.deepEqual([refused.refused, refused.conflicts], [true, [
      { ...at(DATE), reason: "newer-write", runId: "later", category: "cold" },
      { ...at("2026-09-11"), reason: "interrupted-write", runId: "old", category: "cold" },
    ]]);
  });
});

test("an ingest cannot use an undo run's ID, and an invalid force in the journal fails a revert", async () => {
  await withStore(async (store, root) => {
    await assert.rejects(store.ingest(cold(UNDO, [["codex", 5]])), /kept for undo runs/);
    await assert.rejects(store.ingest(hot(UNDO, [["codex", 5]])), /kept for undo runs/);
    assert.equal(await exists(dayDir(root)), false);
    await mkdir(join(root, ".snapshots"), { recursive: true });
    await writeFile(journalPath(root), JSON.stringify({ reverts: [{ runId: "run", hostIds: [HOST], skipConflicts: false, force: false, attempts: 0 }] }));
    await assert.rejects(store.revert("run", { hostIds: [HOST] }), /Invalid revert journal/);
  });
});

test("a forced and a plain revert of the same run are separate journal entries", async (t) => {
  await withStore(async (store, root) => {
    await store.ingest(cold("old", [["codex", 1]], { generatedAt: "2026-09-17T00:00:00.000Z" }));
    await store.ingest(cold("run", [["codex", 5]]));
    for (const force of [false, true]) {
      await failing(t, "rename", (path) => path === join(dayDir(root), "raw.json"), () => assert.rejects(store.revert("run", { hostIds: [HOST], force })));
    }
    assert.deepEqual((await readJsonFile(journalPath(root))).reverts.map((entry: { force?: boolean }) => entry.force), [undefined, true]);
  });
});

test("two forced reverts of the same run at once both name the one undo run that saved the date", async () => {
  await withStore(async (store, root) => {
    await store.ingest(cold("old", [["codex", 1]], { generatedAt: "2026-09-17T00:00:00.000Z" }));
    const before = await folder(dayDir(root));
    await store.ingest(cold("run", [["codex", 5]]));
    await store.ingest(cold("newer", [["codex", 6]]));
    // The second finds the date open, waits for its lock, and finds it done by the first.
    const results = await Promise.all([1, 2].map(() => store.revert("run", { hostIds: [HOST], force: true })));
    assert.deepEqual(results.map((result) => [result.restored, result.undoRunIds]), [[[at(DATE)], [UNDO]], [[at(DATE)], [UNDO]]]);
    assert.deepEqual(await folder(dayDir(root)), before);
    assert.equal(await exists(runDir(root, `${UNDO}:2`)), false);
  });
});

test("a forced revert that fails at any file operation is finished by a retry, and its undo runs put the dates back", async (t) => {
  // Every file operation a forced revert makes, the undo run's links included; each must be failed at least once.
  const names = ["rename", "rm", "writeFile", "chmod", "rmdir", "mkdir", "readFile", "stat", "lstat", "readdir", "link"] as const;
  const failedNames = new Set<string>();
  let k = 0;
  for (;;) {
    k++;
    let failed = false;
    await withStore(async (store, root) => {
      // One free date, one with a newer write, and one with another write's unparsable marker.
      const dates = [DATE, "2026-09-11", "2026-09-12"];
      for (const date of dates) await store.ingest(cold("old", [["codex", 1], ["claude", 2]], { date, generatedAt: "2026-09-17T00:00:00.000Z" }));
      const before = await Promise.all(dates.map((date) => folder(dayDir(root, date))));
      for (const date of dates) await store.ingest(cold("run", [["codex", 5]], { date }));
      await store.ingest(cold("newer", [["codex", 6]], { date: "2026-09-11" }));
      await writeFile(join(dayDir(root, "2026-09-12"), ".pending"), "{broken");
      const conflicted = await Promise.all(dates.map((date) => folder(dayDir(root, date))));
      let calls = 0;
      const mocks = names.map((name) => {
        const original = fs[name] as (...args: unknown[]) => Promise<unknown>;
        return t.mock.method(fs, name, async (...args: unknown[]) => {
          if (++calls === k) {
            failed = true;
            failedNames.add(name);
            throw Object.assign(new Error(`${name} failed`), { code: "EIO" });
          }
          return original(...args);
        });
      });
      syncBuiltinESMExports();
      try {
        await store.revert("run", { hostIds: [HOST], force: true }).catch(() => undefined);
      } finally {
        for (const mock of mocks) mock.mock.restore();
        syncBuiltinESMExports();
      }
      const retry = await store.revert("run", { hostIds: [HOST], force: true });
      assert.deepEqual(retry.restored, dates.map((date) => at(date)), `call ${k}`);
      assert.deepEqual(await Promise.all(dates.map((date) => folder(dayDir(root, date)))), before, `call ${k}`);
      assert.equal(await exists(journalPath(root)), false, `call ${k}: nothing left in the journal`);
      // Each forced date is named once: by the undo run its entry records.
      const named = await Promise.all(dates.slice(1).map(async (date) => (await readJsonFile(entryPath(root, "run", date))).forced.undoRunId));
      assert.deepEqual(retry.undoRunIds, [...new Set(named)].sort(), `call ${k}`);
      for (const undoRunId of retry.undoRunIds) assert.equal((await store.revert(undoRunId, { hostIds: [HOST] })).refused, false, `call ${k}`);
      assert.deepEqual(await Promise.all(dates.slice(1).map((date) => folder(dayDir(root, date)))), conflicted.slice(1), `call ${k}`);
    });
    if (!failed) break;
  }
  assert.deepEqual([...failedNames].sort(), [...names].sort());
});

test("after an abandon, a forced revert saves the half-restored date in a new undo run and keeps the old one's save", async (t) => {
  await withStore(async (store, root) => {
    await store.ingest(cold("old", [["codex", 1], ["claude", 2]], { generatedAt: "2026-09-17T00:00:00.000Z" }));
    const before = await folder(dayDir(root));
    await store.ingest(cold("run", [["codex", 5]]));
    await store.ingest(cold("newer", [["codex", 6]]));
    const conflicted = await folder(dayDir(root));
    // The forced restore stops after its first file: the date is half-restored, then abandoned.
    await failing(t, "rename", (path) => path === join(dayDir(root), "raw.json"), () => assert.rejects(store.revert("run", { hostIds: [HOST], force: true })));
    assert.deepEqual((await store.abandonRevert("run")).abandoned, [at(DATE)]);
    const half = await folder(dayDir(root));
    assert.notDeepEqual(half, conflicted);

    const again = await store.revert("run", { hostIds: [HOST], force: true });
    assert.deepEqual([again.restored, again.undoRunIds], [[at(DATE)], [`${UNDO}:2`]]);
    assert.deepEqual(await folder(dayDir(root)), before);
    // The first save holds what the abandoned restore overwrote: it stays, and puts the date back once the second is undone.
    assert.equal(await exists(entryPath(root, UNDO)), true);
    assert.deepEqual((await store.revert(`${UNDO}:2`, { hostIds: [HOST] })).restored, [at(DATE)]);
    assert.deepEqual(await folder(dayDir(root)), half);
  });
});

test("every attempt of a revert reports the run's stopped hosts once their markers are there, before any date changes", async (t) => {
  const calls: Array<{ runId: string; hostIds: string[]; stopped: boolean[]; state: Record<string, string> }> = [];
  let current!: { store: FilesystemUsageStore; root: string };
  await withStore(async (store, root) => {
    current = { store, root };
    await store.ingest(cold("old", [["codex", 1]], { generatedAt: "2026-09-17T00:00:00.000Z" }));
    await store.ingest(cold("run", [["codex", 5]]));
    await store.ingest(cold("newer", [["codex", 6]]));
    const state = await folder(dayDir(root));
    // Refused: the run is stopped all the same.
    assert.equal((await store.revert("run", { hostIds: [HOST, "desk"] })).refused, true);
    assert.deepEqual(calls, [{ runId: "run", hostIds: ["desk", HOST], stopped: [true, true], state }]);
    assert.equal(await store.isRunStopped("run", "other"), false);
    assert.equal(await store.isRunStopped("newer", HOST), false);
    // Cut off partway: the replay reports them again.
    await failing(t, "rename", (path) => path === join(dayDir(root), "raw.json"), () => assert.rejects(store.revert("run", { hostIds: [HOST], force: true })));
    await store.replayReverts();
    assert.deepEqual(calls.slice(1).map(({ runId, hostIds }) => [runId, hostIds]), [["run", [HOST]], ["run", [HOST]]]);
    assert.equal(await exists(journalPath(root)), false);
    // A run with nothing captured there, which returns early.
    assert.deepEqual((await store.revert("unseen", { hostIds: ["desk"] })).restored, []);
    assert.deepEqual(calls.at(-1)!.stopped, [true]);
  }, {
    onRunStopped: async (runId, hostIds) => {
      calls.push({ runId, hostIds, stopped: await Promise.all(hostIds.map((hostId) => current.store.isRunStopped(runId, hostId))), state: await folder(dayDir(current.root)) });
    },
  });
});

test("a revert that fails once the run is stopped still reports the stopped hosts, on every replay", async (t) => {
  const calls: string[][] = [];
  await withStore(async (store, root, logs) => {
    await store.ingest(cold("run", [["codex", 5]]));
    const entry = entryPath(root, "run");
    const saved = await readFile(entry);
    await writeFile(entry, "{");
    await assert.rejects(store.revert("run", { hostIds: [HOST] }), SyntaxError);
    await store.replayReverts();
    assert.deepEqual(calls, [[HOST], [HOST]]);
    assert.equal(await exists(journalPath(root)), true, "still journaled");
    await writeFile(entry, saved);
    await store.replayReverts();
    assert.equal(await exists(journalPath(root)), false);
    // Stopped on the first host only: that one is reported, and the revert's own error comes out.
    calls.length = 0;
    await failing(t, "rename", (path) => path.endsWith(join("laptop-b", "reverted.json")), () => assert.rejects(store.revert("run-2", { hostIds: ["laptop-a", "laptop-b"] }), /rename failed/));
    assert.deepEqual(calls, [["laptop-a"]]);
    // The marker is there, but setting its mode failed: stopped all the same.
    calls.length = 0;
    await failing(t, "chmod", (path) => path.endsWith("reverted.json"), () => assert.rejects(store.revert("run-4", { hostIds: ["laptop-a"] }), /chmod failed/));
    assert.deepEqual(calls, [["laptop-a"]]);
    // Stopped on both, so no marker needs to be checked again: one that cannot be does not hide its host.
    calls.length = 0;
    const isMarker = (hostId: string) => (path: string) => path.endsWith(join(hostId, "reverted.json"));
    await failing(t, "stat", isMarker("laptop-b"), () => store.revert("run-5", { hostIds: ["laptop-a", "laptop-b"] }));
    assert.deepEqual(calls, [["laptop-a", "laptop-b"]]);
    // Stopped partway, and one host cannot be checked: the other is reported, and the log says which is left.
    calls.length = 0;
    await failing(t, "stat", isMarker("laptop-b"), () => failing(t, "rename", isMarker("laptop-c"), () => assert.rejects(store.revert("run-6", { hostIds: ["laptop-a", "laptop-b", "laptop-c"] }), /rename failed/)));
    assert.deepEqual(calls, [["laptop-a"]]);
    assert.ok(logs.includes("Could not check whether the run run-6 is stopped on laptop-b: stat failed"), logs.join("\n"));
    // Stopped on none: nothing to report.
    calls.length = 0;
    await failing(t, "rename", (path) => path.endsWith("reverted.json"), () => assert.rejects(store.revert("run-3", { hostIds: ["laptop-a"] }), /rename failed/));
    assert.deepEqual(calls, []);
  }, { onRunStopped: async (_runId, hostIds) => { calls.push([...hostIds]); } });
});

test("a revert goes on when the run's queued commands cannot be removed, and logs it", async () => {
  await withStore(async (store, root, logs) => {
    await store.ingest(cold("old", [["codex", 1]], { generatedAt: "2026-09-17T00:00:00.000Z" }));
    const before = await folder(dayDir(root));
    await store.ingest(cold("run", [["codex", 5]]));
    assert.deepEqual((await store.revert("run", { hostIds: [HOST] })).restored, [at(DATE)]);
    assert.deepEqual(await folder(dayDir(root)), before);
    assert.equal(await exists(journalPath(root)), false);
    assert.ok(logs.includes(`Could not remove the queued commands of the stopped run run on ${HOST}: queue not written`), logs.join("\n"));
  }, { onRunStopped: async () => { throw new Error("queue not written"); } });
});

// With a timeout: if the removal were called under a lock the upload waits for, neither would ever finish.
test("a revert removes the run's queued command while the host is uploading, and the run cannot be queued again", { timeout: 10_000 }, async () => {
  let hosts!: RemoteHostStore;
  await withStore(async (store, root) => {
    hosts = new RemoteHostStore({ directory: join(root, ".remote-hosts"), runState: (requestId, hostId) => store.runState(requestId, hostId) });
    await hosts.touch(HOST);
    const command = { requestId: "run", category: "cold" as const, from: DATE, to: DATE, mode: "offline" as const };
    assert.equal((await hosts.enqueue(HOST, command)).result, "queued");
    await store.ingest(cold("run", [["codex", 5]]));
    // A chunk of the run holds the host's lock and then wants the date's, as the server stores one.
    let revert!: ReturnType<typeof store.revert>;
    const chunk = await hosts.withHost(HOST, async () => {
      revert = store.revert("run", { hostIds: [HOST] });
      while (!(await store.isRunStopped("run", HOST))) await new Promise((resolve) => setImmediate(resolve));
      return store.ingest(cold("run", [["codex", 7]], { generatedAt: "2026-09-18T11:00:00.000Z" }));
    });
    assert.equal(chunk.skipped, "run-stopped");
    assert.deepEqual((await revert).restored, [at(DATE)]);
    assert.deepEqual(hosts.get(HOST)!.commands, []);
    assert.deepEqual(await folder(dayDir(root)), {});
    assert.equal((await hosts.enqueue(HOST, command)).result, "stopped");
    assert.equal((await hosts.enqueue(HOST, { ...command, requestId: "run-2" })).result, "queued");
  }, { onRunStopped: (runId, hostIds) => hosts.removeRunFrom(hostIds, runId) });
});

test("every ingest, revert and replay that changes usage files reports it, and nothing else does", async (t) => {
  // What a reader finds when it is told: the revision, and the date's cost.
  const seen: Array<[number, string]> = [];
  let store!: FilesystemUsageStore;
  let data = "";
  const onChange = () => {
    let cost = "none";
    try { cost = String(JSON.parse(readFileSync(join(dayDir(data), "codex.json"), "utf8")).records[0].costUsd); } catch { /* no usage */ }
    seen.push([store.revision, cost]);
  };
  const changes = async (run: () => Promise<unknown>) => {
    const before = seen.length;
    await run();
    return seen.slice(before);
  };
  await withStore(async (opened, root) => {
    store = opened;
    data = root;
    assert.deepEqual(await changes(() => store.ingest(cold("old", [["codex", 1]], { generatedAt: "2026-09-17T00:00:00.000Z" }))), [[1, "1"]]);
    assert.deepEqual(await changes(() => store.ingest(cold("run", [["codex", 5]]))), [[2, "5"]]);
    // Not written: an older upload, and one that fails before it replaces a file.
    assert.deepEqual(await changes(() => store.ingest(cold("late", [["codex", 7]]), { skipIfStoredAfter: 0 })), []);
    assert.deepEqual(await changes(() => failing(t, "rename", (path) => path.endsWith("codex.json"), () => assert.rejects(store.ingest(cold("failed", [["codex", 8]]))))), []);
    assert.deepEqual(await changes(() => failing(t, "rename", (path) => path === join(dayDir(root), "raw.json"), () => assert.rejects(store.ingest(cold("partway", [["codex", 9]]))))), [[3, "9"]], "failed after a usage file was replaced");
    assert.deepEqual(await changes(() => store.ingest(cold("run", [["codex", 5]]))), [[4, "5"]]);

    // A refused revert changes nothing. One cut off partway, and the replay that finishes it, both do.
    await store.ingest(cold("newer", [["codex", 6]], { generatedAt: "2026-09-18T11:00:00.000Z" }));
    assert.deepEqual(await changes(async () => assert.equal((await store.revert("run", { hostIds: [HOST] })).refused, true)), []);
    assert.deepEqual(await changes(() => store.revert("newer", { hostIds: [HOST] })), [[6, "5"]]);
    const partway = await changes(() => failing(t, "rename", (path) => path === join(dayDir(root), "raw.json"), () => assert.rejects(store.revert("partway", { hostIds: [HOST], force: true }))));
    assert.equal(partway.length, 1);
    // One that fails before it changes a file reports a change all the same.
    const untouched = await folder(dayDir(root));
    assert.equal((await changes(() => failing(t, "rename", (path) => path === join(dayDir(root), ".pending"), () => store.replayReverts()))).length, 1);
    assert.deepEqual(await folder(dayDir(root)), untouched);
    const replayed = await changes(() => store.replayReverts());
    assert.equal(replayed.length, 1, "the replay");
    assert.deepEqual(await changes(() => store.replayReverts()), [], "nothing left to replay");
  }, { onChange });
});

test("the snapshot list shows each run's dates and how far its reverts got, newest run first", async (t) => {
  let now = "2026-09-18T12:00:00.000Z";
  await withStore(async (store, root) => {
    assert.deepEqual(await store.listSnapshots(), { runs: [], reverts: [], unreadable: [] });
    const dates = [DATE, "2026-09-11", "2026-09-12"];
    for (const date of dates) await store.ingest(cold("old", [["codex", 1]], { date, generatedAt: "2026-09-17T00:00:00.000Z" }));
    now = "2026-09-18T13:00:00.000Z";
    for (const date of dates) await store.ingest(cold("run", [["codex", 5]], { date }));
    await store.ingest(cold("run", [["codex", 5]], { hostId: "desk" }));
    await store.ingest(hot("hot-2", [["codex", 7]], { date: "2026-09-11" }));
    const captured = (names: string[]) => names.map((date) => ({ date, state: "captured" }));
    const listed = async (runId: string) => (await store.listSnapshots()).runs.find((run) => run.runId === runId)!;
    assert.deepEqual(await listed("run"), { runId: "run", createdAt: now, scheduled: false, hosts: [
      { hostId: "desk", lastWriteAt: now, status: "active", dates: captured([DATE]), prunedDates: [] },
      { hostId: HOST, lastWriteAt: now, status: "active", dates: captured(dates), prunedDates: [] },
    ] });

    // Refused: stopped, nothing restored. The other host, and a run that never captured anything, are listed as they are.
    const onHost = async () => (await listed("run")).hosts.find((host) => host.hostId === HOST)!;
    assert.equal((await store.revert("run", { hostIds: [HOST] })).refused, true);
    assert.deepEqual([(await onHost()).status, (await onHost()).dates], ["stopped", captured(dates)]);
    assert.equal((await listed("run")).hosts[0].status, "active");
    now = "2026-09-18T14:00:00.000Z";
    await store.revert("nothing", { hostIds: [HOST] });
    assert.deepEqual(await listed("nothing"), { runId: "nothing", createdAt: now, scheduled: false, hosts: [{ hostId: HOST, lastWriteAt: now, status: "stopped", dates: [], prunedDates: [] }] });

    // Some dates back, then all of them, with the undo run that holds the forced one.
    await store.revert("run", { hostIds: [HOST], skipConflicts: true });
    assert.deepEqual([(await onHost()).status, (await onHost()).dates.map(({ state }) => state)], ["stopped", ["restored", "captured", "restored"]]);
    const [undoRunId] = (await store.revert("run", { hostIds: [HOST], force: true })).undoRunIds;
    assert.deepEqual([(await onHost()).status, (await onHost()).dates], ["reverted", [{ date: DATE, state: "restored" }, { date: "2026-09-11", state: "restored", undoRunId }, { date: "2026-09-12", state: "restored" }]]);
    assert.deepEqual((await listed(undoRunId)).hosts.map(({ status, dates }) => [status, dates]), [["active", captured(["2026-09-11"])]]);
    const all = await store.listSnapshots();
    assert.deepEqual(all.runs.map((run) => run.runId).slice(-2), ["run", "old"]);
    assert.deepEqual([...all.runs].map((run) => run.createdAt), all.runs.map((run) => run.createdAt).sort().reverse());
    assert.deepEqual([all.reverts, all.unreadable], [[], []]);
    assert.deepEqual([await store.snapshotHostIds("run"), await store.snapshotHostIds("nobody")], [["desk", HOST], []]);

    // Cut off between the files and the marker, and then given up.
    await failing(t, "rename", (path) => path === entryPath(root, "run", DATE, "desk"), async () => {
      await assert.rejects(store.revert("run", { hostIds: ["desk"] }));
    });
    assert.deepEqual((await store.listSnapshots()).reverts.map(({ runId, hostIds, attempts }) => ({ runId, hostIds, attempts })), [{ runId: "run", hostIds: ["desk"], attempts: 0 }]);
  }, { now: () => new Date(now) });
});

test("the snapshot list names pruned, half-restored and abandoned dates", async (t) => {
  await withStore(async (store, root) => {
    await halfRestored(t, store, root);
    const dates = async () => Object.fromEntries((await store.listSnapshots()).runs.find((run) => run.runId === "run")!.hosts[0].dates.map(({ date, state }) => [date, state]));
    const { reverts } = await store.listSnapshots();
    assert.deepEqual(reverts.map(({ runId }) => runId), ["run"]);
    assert.notEqual((await dates())[DATE], "restored");
    // As a restore whose files are back, and then one that was given up.
    const entry = await readJsonFile(entryPath(root, "run"));
    await writeFile(entryPath(root, "run"), JSON.stringify({ ...entry, revertPhase: "files" }));
    assert.equal((await dates())[DATE], "restoring");
    await writeFile(entryPath(root, "run"), JSON.stringify({ ...entry, revertPhase: "abandoned" }));
    assert.equal((await dates())[DATE], "abandoned");
    const host = join(hostDir(root, "run"), "host.json");
    await writeFile(host, JSON.stringify({ ...(await readJsonFile(host)), prunedAt: "2026-09-18T11:00:00.000Z", prunedDates: [DATE] }));
    const pruned = (await store.listSnapshots()).runs.find((run) => run.runId === "run")!.hosts[0];
    assert.deepEqual([pruned.prunedAt, pruned.prunedDates, pruned.dates.map(({ date }) => date)], ["2026-09-18T11:00:00.000Z", [DATE], ["2026-09-11"]]);
  });
});

test("the snapshot list leaves out a save whose restore has not started, and names the parts it cannot read", async () => {
  await withStore(async (store, root, logs) => {
    for (const runId of ["run", "broken"]) for (const date of [DATE, "2026-09-11"]) await store.ingest(cold(runId, [["codex", 5]], { date }));
    const entry = await readJsonFile(entryPath(root, "run"));
    await writeFile(entryPath(root, "run"), JSON.stringify({ ...entry, forced: { undoRunId: UNDO, provisional: true } }));
    await writeFile(entryPath(root, "run", "2026-09-11"), "{");
    await writeFile(join(hostDir(root, "run"), "host.json"), "{");
    await writeFile(join(runDir(root, "broken"), "run.json"), "{}");
    await writeFile(journalPath(root), "{");
    const { runs, reverts, unreadable } = await store.listSnapshots();
    const base = snapshotRunFolder("run");
    assert.deepEqual(runs.map(({ runId, hosts }) => ({ runId, hosts })), [{ runId: "run", hosts: [{ hostId: HOST, lastWriteAt: null, status: "active", dates: [{ date: DATE, state: "captured" }], prunedDates: [] }] }]);
    assert.deepEqual(reverts, []);
    assert.deepEqual(unreadable, [join(base, "hosts", HOST, "2026-09-11", "entry.json"), join(base, "hosts", HOST, "host.json"), join(snapshotRunFolder("broken"), "run.json"), "reverts.json"].sort());
    assert.equal(logs.filter((line) => line.startsWith("Could not list the snapshot file ")).length, 4);
  });
});

test("the undo run of a long run ID, and of its own undo, gets an ID short enough to be reverted", async () => {
  await withStore(async (store) => {
    let runId = "r".repeat(128);
    await store.ingest(cold("old", [["codex", 1]], { generatedAt: "2026-09-17T00:00:00.000Z" }));
    await store.ingest(cold(runId, [["codex", 5]]));
    const seen = new Set([runId]);
    for (let round = 0; round < 4; round += 1) {
      await store.ingest(cold(`newer-${round}`, [["codex", 6 + round]], { generatedAt: `2026-09-18T11:0${round}:00.000Z` }));
      const result = await store.revert(runId, { hostIds: [HOST], force: true });
      assert.deepEqual(result.restored, [at(DATE)]);
      [runId] = result.undoRunIds;
      assert.ok(runId.startsWith("undo:") && runId.length <= 128 && !seen.has(runId), runId);
      seen.add(runId);
    }
    assert.equal((await store.revert(runId, { hostIds: [HOST] })).restored.length, 1);
  });
});

test("a host is not listed as reverted while a date of it is pruned or cannot be read, nor a run by another run's record", async () => {
  await withStore(async (store, root) => {
    for (const runId of ["old", "run"]) for (const date of [DATE, "2026-09-11"]) await store.ingest(cold(runId, [["codex", runId === "old" ? 1 : 5]], { date, generatedAt: runId === "old" ? "2026-09-17T00:00:00.000Z" : "2026-09-18T10:00:00.000Z" }));
    await store.revert("run", { hostIds: [HOST] });
    const status = async () => (await store.listSnapshots()).runs.find((run) => run.runId === "run")!.hosts[0].status;
    assert.equal(await status(), "reverted");
    for (const path of [entryPath(root, "run", "2026-09-11"), join(hostDir(root, "run"), "host.json")]) {
      const bytes = await readFile(path);
      await writeFile(path, "{");
      assert.equal(await status(), "stopped", path);
      await writeFile(path, bytes);
    }
    const host = join(hostDir(root, "run"), "host.json");
    await writeFile(host, JSON.stringify({ ...(await readJsonFile(host)), prunedAt: "2026-09-18T11:00:00.000Z", prunedDates: ["2026-09-11"] }));
    assert.equal(await status(), "stopped");
    await writeFile(join(runDir(root, "run"), "run.json"), await readFile(join(runDir(root, "old"), "run.json")));
    const { runs, unreadable } = await store.listSnapshots();
    assert.deepEqual([runs.map((run) => run.runId), unreadable], [["old"], [join(snapshotRunFolder("run"), "run.json")]]);
  });
});

test("a host whose stop marker cannot be read is listed without a status", async (t) => {
  await withStore(async (store) => {
    await store.ingest(cold("run", [["codex", 5]]));
    await failing(t, "stat", (path) => path.endsWith("reverted.json"), async () => {
      assert.equal((await store.listSnapshots()).runs[0].hosts[0].status, null);
    });
  });
});

test("the hosts of an undo run are read only once the forced revert has saved all of them", async (t) => {
  await withStore(async (store, root) => {
    for (const hostId of ["desk", HOST]) {
      await store.ingest(cold("run", [["codex", 5]], { hostId }));
      await store.ingest(cold("newer", [["codex", 6]], { hostId, generatedAt: "2026-09-18T11:00:00.000Z" }));
    }
    let asked: Promise<string[]> | undefined;
    const original = fs.rename as (from: string, to: string) => Promise<void>;
    t.mock.method(fs, "rename", async (from: string, to: string) => {
      await original(from, to);
      if (to === entryPath(root, UNDO, DATE, "desk")) asked = store.snapshotHostIds(UNDO);
    });
    syncBuiltinESMExports();
    try {
      assert.deepEqual((await store.revert("run", { hostIds: ["desk", HOST], force: true })).undoRunIds, [UNDO]);
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }
    assert.deepEqual(await asked, ["desk", HOST]);
  });
});

test("a run counts as stopping on a host from the moment its revert is journaled until the revert is abandoned", async () => {
  await withStore(async (store, root) => {
    const answers = () => Promise.all([store.runState("run", HOST), store.runState("run", "desk"), store.runState("other", HOST)]);
    assert.deepEqual(await answers(), ["live", "live", "live"]);
    await mkdir(join(root, ".snapshots"), { recursive: true });
    const entry = { runId: "run", hostIds: [HOST], skipConflicts: false, attempts: 0 };
    await writeFile(journalPath(root), JSON.stringify({ reverts: [entry] }));
    assert.deepEqual(await answers(), ["stopping", "live", "live"]);
    await writeFile(journalPath(root), JSON.stringify({ reverts: [{ ...entry, abandoning: true }] }));
    assert.deepEqual(await answers(), ["live", "live", "live"]);
    await rm(journalPath(root));
    await store.revert("run", { hostIds: [HOST] });
    assert.deepEqual(await answers(), ["stopped", "live", "live"]);
    // A journal that cannot be read leaves only the marker to go by.
    await writeFile(journalPath(root), "{");
    assert.equal(await store.runState("run", HOST), "stopped");
    await assert.rejects(store.runState("run", "desk"));
  });
});

test("an undo run whose only save was taken back by an abandon is not listed and has no hosts", async (t) => {
  await withStore(async (store, root) => {
    await store.ingest(cold("old", [["codex", 1]], { generatedAt: "2026-09-17T00:00:00.000Z" }));
    await store.ingest(cold("run", [["codex", 5]]));
    await store.ingest(cold("newer", [["codex", 6]]));
    await failing(t, "rename", (path) => path === join(dayDir(root), ".pending"), () => assert.rejects(store.revert("run", { hostIds: [HOST], force: true })));
    assert.deepEqual(await store.snapshotHostIds(UNDO), [HOST]);
    assert.ok((await store.listSnapshots()).runs.some((run) => run.runId === UNDO));
    await store.abandonRevert("run");
    assert.equal(await exists(join(hostDir(root, UNDO), "host.json")), true, "its folder is still there");
    assert.deepEqual(await store.snapshotHostIds(UNDO), []);
    assert.deepEqual((await store.listSnapshots()).runs.map((run) => run.runId).sort(), ["newer", "old", "run"]);
    // Unless something there cannot be read: what it holds is not known.
    await writeFile(join(hostDir(root, UNDO), "host.json"), "{");
    assert.deepEqual(await store.snapshotHostIds(UNDO), [HOST]);
    assert.ok((await store.listSnapshots()).runs.some((run) => run.runId === UNDO));
  });
});

test("a finished revert or abandon leaves nothing in memory for its run", async (t) => {
  await withStore(async (store, root) => {
    for (let index = 0; index < 3; index += 1) await store.abandonRevert(`unknown-${index}`);
    await halfRestored(t, store, root);
    await store.abandonRevert("run");
    await store.revert("run", { hostIds: [HOST] });
    assert.equal(store["attempts"].size, 0);
  });
});
