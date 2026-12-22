import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fs from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";

import { DateBusyError, FilesystemUsageStore, normalizeUsageToolId, type RawUsageContainer } from "./usage-store.js";

async function withStore(run: (store: FilesystemUsageStore, root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "quota-dashboard-store-"));
  try {
    await run(new FilesystemUsageStore({ dataRoot: root, now: () => new Date("2026-09-18T12:00:00.000Z") }), root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function container(data: unknown, overrides: Partial<RawUsageContainer> = {}): RawUsageContainer {
  return {
    schemaVersion: 1,
    hostId: "my-laptop",
    date: "2026-09-18",
    timezone: "UTC",
    category: "daily",
    runId: "run-1",
    generatedAt: "2026-09-18T12:00:00.000Z",
    data,
    ...overrides,
  };
}

function row(agent: string, cost: number, model = "model-a") {
  return { date: "2026-09-18", agent, modelBreakdowns: [{ modelName: model, inputTokens: 1, outputTokens: 2, cost }] };
}

test("normalizes tool IDs and rejects empty or traversal values", () => {
  assert.equal(normalizeUsageToolId(" Open Code "), "open-code");
  assert.throws(() => normalizeUsageToolId(""), /non-empty/);
  assert.throws(() => normalizeUsageToolId("../outside"), /Unsafe/);
  assert.throws(() => normalizeUsageToolId("a/b"), /Unsafe/);
  assert.throws(() => normalizeUsageToolId("raw"), /Reserved/);
});

test("stores the raw document exactly and derives normalized tool files", async () => {
  await withStore(async (store, root) => {
    const data = { daily: [row("Codex", 1)], metadata: { keep: [null, false, { value: "as-is" }] } };
    await store.ingest(container(data, { ccusageVersion: "ccusage 20" }));

    const directory = join(root, "my-laptop", "2026", "09", "18");
    const raw = JSON.parse(await readFile(join(directory, "raw.json"), "utf8"));
    assert.deepEqual(raw.data, data);
    assert.deepEqual(raw, container(data, { ccusageVersion: "ccusage 20" }));

    const normalized = await store.readNormalized("my-laptop", "2026-09-18", "2026-09-18");
    assert.equal(normalized.length, 1);
    assert.equal(normalized[0].toolId, "codex");
    assert.equal(normalized[0].runId, "run-1");
    assert.equal(normalized[0].rawFile, "raw.json");
    assert.equal(normalized[0].records[0].costUsd, 1);
  });
});

test("counts an empty raw result as a stored date", async () => {
  await withStore(async (store) => {
    await store.ingest(container({ daily: [] }));
    assert.deepEqual([...await store.readStoredDates("my-laptop", "2026-09-18", "2026-09-18")], ["2026-09-18"]);
    assert.deepEqual(await store.readNormalized("my-laptop", "2026-09-18", "2026-09-18"), []);
  });
});

test("persists missing pricing flags and reported subtotals in normalized records", async () => {
  await withStore(async (store) => {
    await store.ingest(container({ totals: { unpricedModels: ["unpriced"] }, daily: [
      row("codex", 0, "unpriced"), row("codex", 0, "free"),
      { date: "2026-09-18", agent: "opencode", modelBreakdowns: [{ modelName: "partial", cost: 1.75, missingPricing: true }] },
    ] }));
    const records = await store.readAllRecords("2026-09-18", "2026-09-18");
    assert.deepEqual(records.map((record) => [record.model, record.costUsd, record.missingPricing]), [
      ["unpriced", 0, true], ["free", 0, false], ["partial", 1.75, true],
    ]);
  });
});

test("lists hosts and reads normalized records across the configured range", async () => {
  await withStore(async (store) => {
    await store.ingest(container({ daily: [row("codex", 1)] }, { hostId: "my-laptop", date: "2026-09-18" }));
    await store.ingest(container({ daily: [row("opencode", 2)] }, { hostId: "remote-box", date: "2026-09-18" }));
    assert.deepEqual(await store.listHostIds(), ["my-laptop", "remote-box"]);
    const records = await store.readAllRecords("2026-09-17", "2026-09-18");
    assert.deepEqual(records.map((record) => [record.hostId, record.provider]), [["my-laptop", "codex"], ["remote-box", "opencode"]]);
  });
});

test("tool discovery caches scans, coalesces requests, expires, and invalidates after ingest", async (t) => {
  await withStore(async (_store, root) => {
    let now = Date.parse("2026-09-18T12:00:00Z");
    const store = new FilesystemUsageStore({ dataRoot: root, now: () => new Date(now) });
    await store.ingest(container({ daily: [row("codex", 1)] }));
    const reads = t.mock.method(fs, "readdir");
    syncBuiltinESMExports();
    t.after(() => { reads.mock.restore(); syncBuiltinESMExports(); });
    const results = await Promise.all([store.listToolIds(), store.listToolIds(), store.listToolIds()]);
    assert.deepEqual(results, [["codex"], ["codex"], ["codex"]]);
    assert.equal(reads.mock.callCount(), 5);
    results[0].push("not-a-tool");
    assert.deepEqual(await store.listToolIds(), ["codex"]);
    assert.equal(reads.mock.callCount(), 5);
    const externalStore = new FilesystemUsageStore({ dataRoot: root });
    await externalStore.ingest(container({ daily: [row("external-tool", 2)] }, { hostId: "other-host" }));
    const beforeCacheHit = reads.mock.callCount();
    assert.deepEqual(await store.listToolIds(), ["codex"]);
    assert.equal(reads.mock.callCount(), beforeCacheHit);
    now += 30_000;
    assert.deepEqual(await store.listToolIds(), ["codex", "external-tool"]);
    await store.ingest(container({ daily: [row("new-tool", 3)] }));
    assert.deepEqual(await store.listToolIds(), ["codex", "external-tool", "new-tool"]);
  });
});

test("tool discovery tolerates a day directory pruned after enumeration", async (t) => {
  await withStore(async (store, root) => {
    await store.ingest(container({ daily: [row("codex", 1)] }));
    const month = join(root, "my-laptop", "2026", "09");
    const original = fs.readdir;
    const reads = t.mock.method(fs, "readdir", async (...args: Parameters<typeof fs.readdir>) => {
      const result = await original(...args);
      if (String(args[0]) === month) await rm(join(month, "18"), { recursive: true });
      return result;
    });
    syncBuiltinESMExports();
    t.after(() => { reads.mock.restore(); syncBuiltinESMExports(); });
    assert.deepEqual(await store.listToolIds(), []);
  });
});

test("an in-flight discovery cannot cache a stale snapshot after ingest", async (t) => {
  await withStore(async (store, root) => {
    await store.ingest(container({ daily: [row("codex", 1)] }));
    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const original = fs.readdir;
    let paused = false;
    const reads = t.mock.method(fs, "readdir", async (...args: Parameters<typeof fs.readdir>) => {
      const result = await original(...args);
      if (!paused && String(args[0]) === root) {
        paused = true;
        entered();
        await gate;
      }
      return result;
    });
    syncBuiltinESMExports();
    t.after(() => { reads.mock.restore(); syncBuiltinESMExports(); });
    const pending = store.listToolIds();
    try {
      await started;
      await store.ingest(container({ daily: [row("new-tool", 2)] }, { hostId: "new-host" }));
    } finally { release(); }
    assert.deepEqual(await pending, ["codex"]);
    assert.deepEqual(await store.listToolIds(), ["codex", "new-tool"]);
  });
});

test("discovers distinct tools across hosts and historical dates, including empty tool files", async () => {
  await withStore(async (store, root) => {
    assert.deepEqual(await store.listToolIds(), []);
    await store.ingest(container({ daily: [row("New Tool", 2), row("codex", 1)] }));
    const date = "2025-01-02";
    await store.ingest(container({ daily: [{ ...row("another-agent", 0), date, modelBreakdowns: [] }, { ...row("new-tool", 3), date }] }, { hostId: "remote-box", date }));
    await store.ingest(container({ daily: [{ ...row("all", 1), metadata: { agents: ["new-tool", "codex"] } }] }));
    const directory = join(root, "my-laptop", "2026", "09", "18");
    await writeFile(join(directory, ".tmp-incomplete"), "{}");
    await writeFile(join(directory, "raw.archive.json"), "{}");
    await writeFile(join(directory, "constructor.json"), "{}");
    assert.deepEqual(await store.listToolIds(), ["another-agent", "codex", "new-tool"]);
    const persisted = new FilesystemUsageStore({ dataRoot: root });
    assert.deepEqual(await persisted.listToolIds(), ["another-agent", "codex", "new-tool"]);
    assert.equal((await store.readRecords("my-laptop", "2026-09-18", "2026-09-18")).find((record) => record.costUsd === 2)?.provider, "new-tool");
  });
});

test("replaces present tools, retains missing tools, and archives a shrinking raw set", async () => {
  await withStore(async (store, root) => {
    await store.ingest(container({ daily: [row("codex", 1), row("opencode", 2)] }));
    await store.ingest(container({ daily: [row("codex", 3, "new-model")] }, { runId: "run-2" }));

    const records = await store.readRecords("my-laptop", "2026-09-18", "2026-09-18");
    assert.deepEqual(records.map((record) => [record.provider, record.costUsd]), [["codex", 3], ["opencode", 2]]);
    const names = await readdir(join(root, "my-laptop", "2026", "09", "18"));
    assert.equal(names.filter((name) => /^raw\..+\.json$/.test(name)).length, 1);
    const retained = JSON.parse(await readFile(join(root, "my-laptop", "2026", "09", "18", "opencode.json"), "utf8"));
    assert.equal(retained.runId, "run-1");
    assert.match(retained.rawFile, /^raw\..+\.json$/);
  });
});

test("archives and retargets retained provenance when an equal-size tool set changes", async () => {
  await withStore(async (store, root) => {
    await store.ingest(container({ daily: [row("codex", 1), row("opencode", 2)] }));
    await store.ingest(container({ daily: [row("codex", 3), row("hermes", 4)] }, { runId: "run-2" }));

    const directory = join(root, "my-laptop", "2026", "09", "18");
    const opencode = JSON.parse(await readFile(join(directory, "opencode.json"), "utf8"));
    const codex = JSON.parse(await readFile(join(directory, "codex.json"), "utf8"));
    const hermes = JSON.parse(await readFile(join(directory, "hermes.json"), "utf8"));
    assert.match(opencode.rawFile, /^raw\..+\.json$/);
    assert.equal(opencode.runId, "run-1");
    assert.equal(opencode.records[0].costUsd, 2);
    assert.equal(codex.rawFile, "raw.json");
    assert.equal(hermes.rawFile, "raw.json");
    assert.equal((await readdir(directory)).filter((name) => /^raw\..+\.json$/.test(name)).length, 1);
  });
});

test("does not archive when only values inside a present tool change, and rotates backups", async () => {
  await withStore(async (store, root) => {
    await store.ingest(container({ daily: [row("codex", 1)] }));
    await store.ingest(container({ daily: [row("codex", 2)] }, { runId: "run-2" }));
    let names = await readdir(join(root, "my-laptop", "2026", "09", "18"));
    assert.equal(names.filter((name) => /^raw\..+\.json$/.test(name)).length, 0);

    await store.ingest(container({ daily: [row("codex", 5), row("opencode", 6)] }, { runId: "run-3" }));
    await store.ingest(container({ daily: [row("codex", 7)] }, { runId: "run-4" }));
    await store.ingest(container({ daily: [row("codex", 8), row("opencode", 9)] }, { runId: "run-5" }));
    await store.ingest(container({ daily: [row("codex", 10)] }, { runId: "run-6" }));
    names = await readdir(join(root, "my-laptop", "2026", "09", "18"));
    assert.equal(names.filter((name) => /^raw\..+\.json$/.test(name)).length, 2);
    await store.ingest(container({ daily: [row("codex", 11), row("opencode", 12)] }, { runId: "run-7" }));
    await store.ingest(container({ daily: [row("codex", 13)] }, { runId: "run-8" }));
    names = await readdir(join(root, "my-laptop", "2026", "09", "18"));
    assert.equal(names.filter((name) => /^raw\..+\.json$/.test(name)).length, 3);
  });
});

/** A store whose clock moves one second per call, so each archive gets its own timestamp. */
async function withTickingStore(run: (store: FilesystemUsageStore, directory: string, messages: string[]) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "quota-dashboard-store-"));
  const messages: string[] = [];
  let tick = 0;
  try {
    const now = () => new Date(Date.parse("2026-09-18T12:00:00.000Z") + 1000 * tick++);
    await run(new FilesystemUsageStore({ dataRoot: root, now, log: (message) => messages.push(message) }), join(root, "my-laptop", "2026", "09", "18"), messages);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function rawArchives(directory: string): Promise<string[]> {
  return (await readdir(directory)).filter((name) => /^raw\.\d{4}-.+\.json$/.test(name)).sort();
}

test("never prunes a raw archive that a retained tool file names, and caps only the unreferenced archives", async () => {
  await withTickingStore(async (store, directory) => {
    const rawFileOf = async (toolId: string) => JSON.parse(await readFile(join(directory, `${toolId}.json`), "utf8")).rawFile as string;
    // Each pair adds a tool and then drops it, so each dropped tool keeps its own archive.
    const dropped = ["opencode", "claude", "hermes", "gemini"];
    for (const [index, toolId] of dropped.entries()) {
      await store.ingest(container({ daily: [row("codex", 1), row(toolId, 2)] }, { runId: `add-${index}` }));
      await store.ingest(container({ daily: [row("codex", 1)] }, { runId: `drop-${index}` }));
    }
    const referenced = await Promise.all(dropped.map(rawFileOf));
    assert.equal(new Set(referenced).size, 4);
    assert.deepEqual(await rawArchives(directory), [...referenced].sort());
    const opencode = (await store.readRecords("my-laptop", "2026-09-18", "2026-09-18")).find((record) => record.provider === "opencode");
    assert.equal(opencode?.costUsd, 2);

    // Bringing the tools back leaves their archives unreferenced. Only the newest three of those stay.
    await store.ingest(container({ daily: [row("codex", 1), ...dropped.map((toolId) => row(toolId, 3))] }, { runId: "all-back" }));
    // That run made no archive of its own, and it still prunes the oldest of the four.
    assert.deepEqual(await rawArchives(directory), referenced.slice(1).sort());
    await store.ingest(container({ daily: [row("codex", 1), row("opencode", 3), row("claude", 3), row("hermes", 3)] }, { runId: "drop-gemini" }));
    const geminiArchive = await rawFileOf("gemini");
    const kept = await rawArchives(directory);
    assert.ok(kept.includes(geminiArchive));
    assert.deepEqual(kept.filter((name) => name !== geminiArchive), referenced.slice(1).sort());
  });
});

test("skips raw archive pruning when a tool file cannot be read", async () => {
  await withTickingStore(async (store, directory, messages) => {
    for (let index = 0; index < 4; index += 1) {
      await store.ingest(container({ daily: [row("codex", 1), row("opencode", 2)] }, { runId: `add-${index}` }));
      await store.ingest(container({ daily: [row("codex", 1)] }, { runId: `drop-${index}` }));
    }
    // opencode names only the newest archive, and the three newest unreferenced ones stay.
    assert.equal((await rawArchives(directory)).length, 4);
    await writeFile(join(directory, "broken.json"), "not json");
    await store.ingest(container({ daily: [row("codex", 1), row("opencode", 2)] }, { runId: "add-4" }));
    await store.ingest(container({ daily: [row("codex", 1)] }, { runId: "drop-4" }));
    assert.equal((await rawArchives(directory)).length, 5);
    assert.ok(messages.some((message) => message.includes("Raw archive pruning skipped") && message.includes("broken.json")));
  });
});

test("a failed ingest removes its raw archive until a renamed file needs it", async (t) => {
  await withTickingStore(async (store, directory) => {
    await store.ingest(container({ daily: [row("codex", 1), row("claude", 2)] }));
    // A corrupt retained file fails the ingest before raw.json changes, so every retry would archive again.
    await writeFile(join(directory, "claude.json"), "not json");
    for (let attempt = 0; attempt < 4; attempt += 1) {
      await assert.rejects(store.ingest(container({ daily: [row("codex", 1)] }, { runId: `retry-${attempt}` })));
    }
    assert.deepEqual(await rawArchives(directory), []);

    // A failure after the archive is made, while the retained file is rewritten, removes the archive too.
    await store.ingest(container({ daily: [row("codex", 1), row("claude", 2)] }, { runId: "repaired" }));
    const original = fs.writeFile;
    const writes = t.mock.method(fs, "writeFile", async (...args: Parameters<typeof fs.writeFile>) => {
      if (String(args[1]).includes('"rawFile":"raw.2')) throw new Error("disk full");
      return original(...args);
    });
    syncBuiltinESMExports();
    t.after(() => { writes.mock.restore(); syncBuiltinESMExports(); });
    await assert.rejects(store.ingest(container({ daily: [row("codex", 1)] }, { runId: "disk-full" })), /disk full/);
    writes.mock.restore();
    syncBuiltinESMExports();
    assert.deepEqual(await rawArchives(directory), []);

    // A chmod that fails after a retained file is renamed keeps the archive that file now names.
    await store.ingest(container({ daily: [row("codex", 1), row("claude", 2)] }, { runId: "restored" }));
    const originalChmod = fs.chmod;
    let failChmodOn = "/claude.json";
    const chmods = t.mock.method(fs, "chmod", async (...args: Parameters<typeof fs.chmod>) => {
      if (String(args[0]).endsWith(failChmodOn)) throw new Error("chmod failed");
      return originalChmod(...args);
    });
    syncBuiltinESMExports();
    t.after(() => { chmods.mock.restore(); syncBuiltinESMExports(); });
    await assert.rejects(store.ingest(container({ daily: [row("codex", 1)] }, { runId: "chmod-fails" })), /chmod failed/);
    const claudeArchive = JSON.parse(await readFile(join(directory, "claude.json"), "utf8")).rawFile;
    assert.deepEqual(await rawArchives(directory), [claudeArchive]);
    failChmodOn = "/no-such-file";
    await store.ingest(container({ daily: [row("codex", 1), row("claude", 2)] }, { runId: "restored-again" }));
    await rm(join(directory, claudeArchive));

    // With no retained file, a chmod that fails after raw.json is replaced keeps the archive: it is the only copy left.
    await rm(join(directory, "claude.json"));
    failChmodOn = "/raw.json";
    await assert.rejects(store.ingest(container({ daily: [row("codex", 1)] }, { runId: "raw-chmod-fails" })), /chmod failed/);
    chmods.mock.restore();
    syncBuiltinESMExports();
    const [rawArchive] = await rawArchives(directory);
    assert.ok(rawArchive);
    assert.ok(JSON.parse(await readFile(join(directory, rawArchive), "utf8")).data.daily.some((entry: { agent: string }) => entry.agent === "claude"));
    await store.ingest(container({ daily: [row("codex", 1), row("claude", 2)] }, { runId: "restored-third" }));
    await rm(join(directory, rawArchive));

    // A failed rename of a present tool's file, before any retained file names the archive, removes it too.
    await rm(join(directory, "codex.json"));
    await mkdir(join(directory, "codex.json"));
    await assert.rejects(store.ingest(container({ daily: [row("codex", 1)] }, { runId: "blocked-rename" })));
    assert.deepEqual(await rawArchives(directory), []);
    await rm(join(directory, "codex.json"), { recursive: true });

    await store.ingest(container({ daily: [row("codex", 1)] }, { runId: "recovered" }));
    assert.equal((await rawArchives(directory)).length, 1);
  });
});

test("a failed second rename removes the raw archive, and a failed ingest that keeps its archive still prunes", async (t) => {
  await withTickingStore(async (store, directory) => {
    await store.ingest(container({ daily: [row("codex", 1), row("opencode", 2), row("claude", 3)] }));

    // opencode.json is renamed after codex.json. Its failure comes after a successful rename, but before any file
    // names the archive, so the archive goes.
    await rm(join(directory, "opencode.json"));
    await mkdir(join(directory, "opencode.json"));
    await assert.rejects(store.ingest(container({ daily: [row("codex", 1), row("opencode", 2)] }, { runId: "blocked-second" })));
    assert.deepEqual(await rawArchives(directory), []);
    await rm(join(directory, "opencode.json"), { recursive: true });

    // A rename onto raw.json that keeps failing comes after claude.json names the first attempt's archive. claude.json
    // keeps that name on later attempts, so their archives are named by nothing and each failed attempt removes its own.
    const originalRename = fs.rename;
    const renames = t.mock.method(fs, "rename", async (...args: Parameters<typeof fs.rename>) => {
      if (String(args[1]).endsWith("/raw.json")) throw new Error("rename failed");
      return originalRename(...args);
    });
    syncBuiltinESMExports();
    t.after(() => { renames.mock.restore(); syncBuiltinESMExports(); });
    for (let attempt = 0; attempt < 6; attempt += 1) {
      await assert.rejects(store.ingest(container({ daily: [row("codex", 1), row("opencode", 2)] }, { runId: `retry-${attempt}` })), /rename failed/);
    }
    renames.mock.restore();
    syncBuiltinESMExports();
    const archives = await rawArchives(directory);
    assert.deepEqual(archives, [JSON.parse(await readFile(join(directory, "claude.json"), "utf8")).rawFile]);
  });
});

test("archiveRaw removes an archive whose chmod fails", async (t) => {
  await withTickingStore(async (store, directory) => {
    await store.ingest(container({ daily: [row("codex", 1), row("claude", 2)] }));
    const originalChmod = fs.chmod;
    const chmods = t.mock.method(fs, "chmod", async (...args: Parameters<typeof fs.chmod>) => {
      if (/\/raw\.\d{4}-.+\.json$/.test(String(args[0]))) throw new Error("chmod failed");
      return originalChmod(...args);
    });
    syncBuiltinESMExports();
    t.after(() => { chmods.mock.restore(); syncBuiltinESMExports(); });
    await assert.rejects(store.ingest(container({ daily: [row("codex", 1)] }, { runId: "archive-chmod" })), /chmod failed/);
    chmods.mock.restore();
    syncBuiltinESMExports();
    assert.deepEqual(await rawArchives(directory), []);
  });
});

test("an ingest never prunes the raw archive it made, even when the clock went back", async (t) => {
  await withTickingStore(async (store, directory) => {
    await store.ingest(container({ daily: [row("codex", 1), row("claude", 2)] }));
    await rm(join(directory, "claude.json"));
    // Unreferenced archives stamped later than the clock now reads, as after a clock rollback.
    for (const suffix of ["", "-1", "-2"]) await writeFile(join(directory, `raw.2099-01-01T00-00-00-000Z${suffix}.json`), "{}");
    const isNewArchive = (name: string) => !name.startsWith("raw.2099");

    // Successful ingest: with no retained file, the new archive is the only copy of the replaced raw.json.
    await store.ingest(container({ daily: [row("codex", 1)] }, { runId: "drop-claude" }));
    // The new archive takes one of the three places for unreferenced archives, ahead of the later-stamped ones.
    assert.equal((await rawArchives(directory)).length, 3);
    const kept = (await rawArchives(directory)).filter(isNewArchive);
    assert.equal(kept.length, 1);
    assert.ok(JSON.parse(await readFile(join(directory, kept[0]), "utf8")).data.daily.some((entry: { agent: string }) => entry.agent === "claude"));

    // Failed ingest: raw.json is replaced, then its chmod fails, so the catch prunes.
    await store.ingest(container({ daily: [row("codex", 1), row("hermes", 2)] }, { runId: "add-hermes" }));
    await rm(join(directory, "hermes.json"));
    const originalChmod = fs.chmod;
    const chmods = t.mock.method(fs, "chmod", async (...args: Parameters<typeof fs.chmod>) => {
      if (String(args[0]).endsWith("/raw.json")) throw new Error("chmod failed");
      return originalChmod(...args);
    });
    syncBuiltinESMExports();
    t.after(() => { chmods.mock.restore(); syncBuiltinESMExports(); });
    await assert.rejects(store.ingest(container({ daily: [row("codex", 1)] }, { runId: "drop-hermes" })), /chmod failed/);
    chmods.mock.restore();
    syncBuiltinESMExports();
    const archived = await Promise.all((await rawArchives(directory)).filter(isNewArchive).map(async (name) => JSON.parse(await readFile(join(directory, name), "utf8"))));
    assert.ok(archived.some((raw) => raw.data.daily.some((entry: { agent: string }) => entry.agent === "hermes")));
    assert.equal((await rawArchives(directory)).length, 3);
  });
});

test("skips corrupted normalized files while reading the remaining records", async () => {
  await withStore(async (store, root) => {
    await store.ingest(container({ daily: [row("codex", 1)] }));
    await writeFile(join(root, "my-laptop", "2026", "09", "18", "broken.json"), "not json");
    const records = await store.readRecords("my-laptop", "2026-09-18", "2026-09-18");
    assert.deepEqual(records.map((record) => record.costUsd), [1]);
  });
});

test("a present zero-usage result replaces the old normalized record on a hot run", async () => {
  await withStore(async (store) => {
    await store.ingest(container({ daily: [row("codex", 4)] }));
    await store.ingest(container({ daily: [{ date: "2026-09-18", agent: "codex", totalCost: 0 }] }, { runId: "zero" }));
    const records = await store.readRecords("my-laptop", "2026-09-18", "2026-09-18");
    assert.equal(records.length, 1);
    assert.equal(records[0].costUsd, 0);
    assert.equal(records[0].model, "unknown");
  });
});

test("a present zero-usage result on a cold run keeps the stored record", async () => {
  await withStore(async (store) => {
    await store.ingest(container({ daily: [row("codex", 4)] }, { category: "cold" }));
    await store.ingest(container({ daily: [{ date: "2026-09-18", agent: "codex", totalCost: 0 }] }, { category: "cold", runId: "zero" }));
    // The stored model is missing from the run, so it is kept; the run's zero row is a model the date did not have.
    const records = await store.readRecords("my-laptop", "2026-09-18", "2026-09-18");
    assert.deepEqual(records.map((record) => [record.model, record.costUsd]), [["unknown", 0], ["model-a", 4]]);
  });
});

test("keeps an explicit tool with an empty breakdown present", async () => {
  await withStore(async (store) => {
    await store.ingest(container({ daily: [row("codex", 4)] }));
    await store.ingest(container({ daily: [{ date: "2026-09-18", agent: "codex", modelBreakdowns: [] }] }, { runId: "empty-breakdown" }));
    const normalized = await store.readNormalized("my-laptop", "2026-09-18", "2026-09-18");
    assert.deepEqual(normalized.map((file) => [file.toolId, file.records]), [["codex", []]]);
  });
});

test("missing messages and dates do not touch the store, while unsafe tools fail before writing", async () => {
  await withStore(async (store, root) => {
    assert.deepEqual(await store.ingest(null), { written: false });
    assert.deepEqual(await store.ingest({} as RawUsageContainer), { written: false });
    await assert.rejects(store.ingest(container({ daily: [row("../escape", 1)] })), /Unsafe/);
    assert.deepEqual(await readdir(root), []);
  });
});

test("rejects records outside the container date before writing", async () => {
  await withStore(async (store, root) => {
    await assert.rejects(
      store.ingest(container({ daily: [{ ...row("codex", 1), date: "2026-09-17" }] })),
      /must all use container date/,
    );
    assert.deepEqual(await readdir(root), []);
  });
});

test("reads only normalized files across an inclusive date range", async () => {
  await withStore(async (store, root) => {
    await store.ingest(container({ daily: [row("codex", 1)] }));
    await store.ingest(container({ daily: [{ ...row("codex", 2), date: "2026-09-19" }] }, { date: "2026-09-19", runId: "run-2" }));
    await writeFile(join(root, "my-laptop", "2026", "09", "18", "raw.json"), "not json");
    const records = await store.readRecords("my-laptop", "2026-09-18", "2026-09-19");
    assert.deepEqual(records.map((record) => record.costUsd), [1, 2]);
  });
});

test("readLatestSnapshot checks newest date directories first and skips dates without a snapshot", async () => {
  await withStore(async (store, root) => {
    await store.ingest(container({ daily: [{ ...row("codex", 1), date: "2026-09-16" }] }, { date: "2026-09-16", generatedAt: "2026-09-16T12:00:00.000Z" }));
    await mkdir(join(root, "my-laptop", "2026", "09", "18"), { recursive: true });
    await mkdir(join(root, "my-laptop", "2026", "09", "17"), { recursive: true });
    await writeFile(join(root, "my-laptop", "2026", "09", "17", "raw.json"), "not json");
    assert.equal((await store.readLatestSnapshot("my-laptop", "2026-09-18"))?.date, "2026-09-16");
    assert.equal(await store.readLatestSnapshot("other-host", "2026-09-18"), null);
  });
});

test("readLatestSnapshot reports a run that found no usage", async () => {
  await withStore(async (store) => {
    await store.ingest(container({ daily: [{ ...row("codex", 1), date: "2026-09-16" }] }, { date: "2026-09-16", category: "cold", generatedAt: "2026-09-17T00:00:00.000Z" }));
    await store.ingest(container({ daily: [] }, { date: "2026-09-18", category: "hot", runId: "run-hot", generatedAt: "2026-09-18T11:59:00.000Z", range: { from: "2026-09-17", to: "2026-09-18" } }));
    assert.deepEqual(await store.readRecords("my-laptop", "2026-09-18", "2026-09-18"), []);
    assert.deepEqual(await store.readLatestSnapshot("my-laptop", "2026-09-18"), {
      hostId: "my-laptop", date: "2026-09-18", timezone: "UTC", category: "hot", generatedAt: "2026-09-18T11:59:00.000Z",
      range: { from: "2026-09-17", to: "2026-09-18" }, lastGeneratedAt: "2026-09-18T11:59:00.000Z",
    });
  });
});

test("readLatestSnapshot keeps the newest date when an older date is backfilled later", async () => {
  await withStore(async (store) => {
    await store.ingest(container({ daily: [] }, { date: "2026-09-18", category: "hot", generatedAt: "2026-09-18T11:00:00.000Z" }));
    await store.ingest(container({ daily: [{ ...row("codex", 1), date: "2026-09-16" }] }, { date: "2026-09-16", category: "cold", generatedAt: "2026-09-18T11:30:00.000Z" }));
    const snapshot = await store.readLatestSnapshot("my-laptop", "2026-09-18");
    assert.equal(snapshot?.category, "hot");
    assert.equal(snapshot?.generatedAt, "2026-09-18T11:00:00.000Z");
  });
});

test("readLatestSnapshot skips dates after the given day", async () => {
  await withStore(async (store) => {
    await store.ingest(container({ daily: [] }, { date: "2026-09-18", category: "hot", generatedAt: "2026-09-18T11:00:00.000Z" }));
    await store.ingest(container({ daily: [] }, { date: "2026-09-19", category: "cold", generatedAt: "2026-09-18T11:30:00.000Z" }));
    assert.equal((await store.readLatestSnapshot("my-laptop", "2026-09-18"))?.category, "hot");
    assert.equal((await store.readLatestSnapshot("my-laptop", "2026-09-19"))?.category, "cold");
    await assert.rejects(store.readLatestSnapshot("my-laptop", "not-a-date"), /Invalid usage date/);
  });
});

test("readLatestSnapshot falls back past a snapshot with invalid metadata", async () => {
  await withStore(async (store, root) => {
    await store.ingest(container({ daily: [] }, { date: "2026-09-17", category: "hot", generatedAt: "2026-09-17T12:00:00.000Z" }));
    const directory = join(root, "my-laptop", "2026", "09", "18");
    await mkdir(directory, { recursive: true });
    const valid = { schemaVersion: 2, hostId: "my-laptop", date: "2026-09-18", timezone: "UTC", category: "hot", runId: "run", generatedAt: "2026-09-18T12:00:00.000Z", data: { daily: [] } };
    for (const invalid of [{ generatedAt: "invalid" }, { generatedAt: "" }, { category: "" }, { timezone: "" }]) {
      await writeFile(join(directory, "raw.json"), JSON.stringify({ ...valid, ...invalid }));
      assert.equal(await store.readSnapshot("my-laptop", "2026-09-18"), null, JSON.stringify(invalid));
      assert.equal((await store.readLatestSnapshot("my-laptop", "2026-09-18"))?.date, "2026-09-17", JSON.stringify(invalid));
    }
  });
});

test("readSnapshot keeps a date's hot run when a later cold run replaces raw.json", async () => {
  await withStore(async (store, root) => {
    await store.ingest(container({ daily: [] }, { category: "hot", runId: "hot", generatedAt: "2026-09-18T11:00:00.000Z" }));
    // With usage: a cold run that changes nothing writes nothing.
    await store.ingest(container({ daily: [row("codex", 1)] }, { category: "cold", runId: "cold", generatedAt: "2026-09-18T11:30:00.000Z" }));
    const raw = JSON.parse(await readFile(join(root, "my-laptop", "2026", "09", "18", "raw.json"), "utf8"));
    assert.equal(raw.category, "cold");
    const snapshot = await store.readSnapshot("my-laptop", "2026-09-18");
    assert.equal(snapshot?.category, "hot");
    assert.equal(snapshot?.generatedAt, "2026-09-18T11:00:00.000Z");
    assert.equal(snapshot?.lastGeneratedAt, "2026-09-18T11:30:00.000Z");
    assert.equal((await store.readLatestSnapshot("my-laptop", "2026-09-18"))?.category, "hot");
  });
});

test("readSnapshot falls back to per-tool files when raw.json is unreadable", async () => {
  await withStore(async (store, root) => {
    await store.ingest(container({ daily: [row("codex", 1)] }, { category: "cold", generatedAt: "2026-09-18T11:00:00.000Z" }));
    await writeFile(join(root, "my-laptop", "2026", "09", "18", "raw.json"), "not json");
    const snapshot = await store.readSnapshot("my-laptop", "2026-09-18");
    assert.equal(snapshot?.category, "cold");
    assert.equal(snapshot?.generatedAt, "2026-09-18T11:00:00.000Z");
  });
});

test("readSnapshot ignores per-tool files on a date without raw.json", async () => {
  await withStore(async (store, root) => {
    await store.ingest(container({ daily: [row("codex", 1)] }, { category: "hot", generatedAt: "2026-09-18T11:00:00.000Z" }));
    const directory = join(root, "my-laptop", "2026", "09", "18");
    await rm(join(directory, "raw.json"));
    await rm(join(directory, "raw.hot.json"));
    assert.equal(await store.readSnapshot("my-laptop", "2026-09-18"), null);
  });
});

test("the per-tool fallback skips a file with an invalid timestamp", async () => {
  await withStore(async (store, root) => {
    await store.ingest(container({ daily: [row("claude", 1), row("codex", 2)] }, { category: "cold", generatedAt: "2026-09-18T11:00:00.000Z" }));
    const directory = join(root, "my-laptop", "2026", "09", "18");
    await writeFile(join(directory, "raw.json"), "not json");
    const first = (await readdir(directory)).filter((name) => name.endsWith(".json") && !name.startsWith("raw")).sort()[0];
    const file = JSON.parse(await readFile(join(directory, first), "utf8"));
    await writeFile(join(directory, first), JSON.stringify({ ...file, generatedAt: "invalid" }));
    assert.equal((await store.readSnapshot("my-laptop", "2026-09-18"))?.generatedAt, "2026-09-18T11:00:00.000Z");
  });
});

test("the hot snapshot file is neither a tool nor a raw archive", async () => {
  await withStore(async (store, root) => {
    const directory = join(root, "my-laptop", "2026", "09", "18");
    for (let index = 0; index < 5; index += 1) {
      // Dropping a tool archives raw.json, so this cycles through more archives than the store keeps.
      await store.ingest(container({ daily: [row(index % 2 ? "codex" : "claude", 1)] }, { category: "hot", runId: `run-${index}`, generatedAt: `2026-09-18T11:0${index}:00.000Z` }));
    }
    const names = await readdir(directory);
    assert.ok(names.includes("raw.hot.json"));
    // codex.json names the newest archive, which is kept on top of the three newest unreferenced ones.
    assert.equal(names.filter((name) => /^raw\.\d{4}-/.test(name)).length, 4);
    assert.deepEqual(await store.listToolIds(), ["claude", "codex"]);
    assert.equal((await store.readSnapshot("my-laptop", "2026-09-18"))?.generatedAt, "2026-09-18T11:04:00.000Z");
  });
});

test("readLatestSnapshot uses the newest date even when the date before has a newer hot run", async () => {
  await withStore(async (store) => {
    // A hot run ingests yesterday, then today. Between the two, yesterday's files are newer than today's.
    await store.ingest(container({ daily: [] }, { date: "2026-09-18", category: "hot", generatedAt: "2026-09-18T11:00:00.000Z" }));
    await store.ingest(container({ daily: [] }, { date: "2026-09-17", category: "hot", generatedAt: "2026-09-18T11:10:00.000Z" }));
    const snapshot = await store.readLatestSnapshot("my-laptop", "2026-09-18");
    assert.equal(snapshot?.date, "2026-09-18");
    assert.equal(snapshot?.generatedAt, "2026-09-18T11:00:00.000Z");
  });
});

test("ingest writes raw.json, the hot snapshot and then the hot run after the usage files", async (t) => {
  await withStore(async (store) => {
    await store.ingest(container({ daily: [row("codex", 1), row("claude", 2)] }, { category: "hot" }));
    const renames = t.mock.method(fs, "rename");
    syncBuiltinESMExports();
    t.after(() => { renames.mock.restore(); syncBuiltinESMExports(); });
    await store.ingest(container({ daily: [row("codex", 3)] }, { category: "hot", runId: "run-2", generatedAt: "2026-09-18T12:30:00.000Z" }));
    // The second run drops claude, so raw.json is archived and claude.json is rewritten too.
    const targets = renames.mock.calls.map((call) => String(call.arguments[1]).split("/").at(-1)).filter((name) => !/^raw\.\d{4}-/.test(name!));
    assert.deepEqual(targets.slice(-3), ["raw.json", "raw.hot.json", "hot-run.json"]);
    assert.ok(targets.includes("codex.json") && targets.includes("claude.json"));
  });
});

function hotDay(date: string, runId: string, generatedAt: string, range: { from: string; to: string } | null = { from: "2026-09-17", to: "2026-09-18" }) {
  return container({ daily: [] }, { date, category: "hot", runId, generatedAt, ...(range ? { range } : {}) });
}

test("readHotRun reports a hot run only after every date in its range is stored", async () => {
  await withStore(async (store) => {
    await store.ingest(hotDay("2026-09-17", "run-1", "2026-09-18T10:00:00.000Z"));
    await store.ingest(hotDay("2026-09-18", "run-1", "2026-09-18T10:00:01.000Z"));
    assert.deepEqual(await store.readHotRun("my-laptop"), {
      hostId: "my-laptop", timezone: "UTC", runId: "run-1", generatedAt: "2026-09-18T10:00:01.000Z", range: { from: "2026-09-17", to: "2026-09-18" },
    });
    // The next run's first date leaves the previous run in place.
    await store.ingest(hotDay("2026-09-17", "run-2", "2026-09-18T11:00:00.000Z"));
    assert.equal((await store.readHotRun("my-laptop"))?.runId, "run-1");
    await store.ingest(hotDay("2026-09-18", "run-2", "2026-09-18T11:00:01.000Z"));
    assert.equal((await store.readHotRun("my-laptop"))?.runId, "run-2");
  });
});

test("readHotRun waits for yesterday when today is stored first", async () => {
  await withStore(async (store) => {
    await store.ingest(hotDay("2026-09-18", "run-1", "2026-09-18T10:00:01.000Z"));
    assert.equal(await store.readHotRun("my-laptop"), null);
    await store.ingest(hotDay("2026-09-17", "run-1", "2026-09-18T10:00:00.000Z"));
    const run = await store.readHotRun("my-laptop");
    assert.equal(run?.runId, "run-1");
    // The newest date timestamp in the run, whichever date was stored last.
    assert.equal(run?.generatedAt, "2026-09-18T10:00:01.000Z");
  });
});

test("a hot run on the first day of a new date is not reported until today is stored", async () => {
  await withStore(async (store) => {
    // Yesterday's run covered 16..17. The first run of the 18th stores the 17th before the 18th exists.
    await store.ingest(hotDay("2026-09-16", "run-1", "2026-09-17T23:50:00.000Z", { from: "2026-09-16", to: "2026-09-17" }));
    await store.ingest(hotDay("2026-09-17", "run-1", "2026-09-17T23:50:01.000Z", { from: "2026-09-16", to: "2026-09-17" }));
    await store.ingest(hotDay("2026-09-17", "run-2", "2026-09-18T00:10:00.000Z"));
    assert.equal((await store.readHotRun("my-laptop"))?.runId, "run-1");
    await store.ingest(hotDay("2026-09-18", "run-2", "2026-09-18T00:10:01.000Z"));
    assert.equal((await store.readHotRun("my-laptop"))?.runId, "run-2");
  });
});

test("a hot run without a range covers only its own date", async () => {
  await withStore(async (store) => {
    const result = await store.ingest(hotDay("2026-09-18", "run-1", "2026-09-18T10:00:00.000Z", null));
    assert.equal(result.hotRunRecorded, true);
    assert.deepEqual(await store.readHotRun("my-laptop"), {
      hostId: "my-laptop", timezone: "UTC", runId: "run-1", generatedAt: "2026-09-18T10:00:00.000Z", range: { from: "2026-09-18", to: "2026-09-18" },
    });
  });
});

test("a hot run with an unusable range is never recorded", async () => {
  const logs: string[] = [];
  const root = await mkdtemp(join(tmpdir(), "quota-dashboard-store-"));
  try {
    const store = new FilesystemUsageStore({ dataRoot: root, now: () => new Date("2026-09-18T12:00:00.000Z"), log: (message) => logs.push(message) });
    // The range doesn't contain the date.
    assert.equal((await store.ingest(hotDay("2026-09-18", "run-1", "2026-09-18T10:00:00.000Z", { from: "2026-09-19", to: "2026-09-20" }))).hotRunRecorded, undefined);
    // The range is longer than a hot run can be, so its other dates would never be checked.
    assert.equal((await store.ingest(hotDay("2026-09-18", "run-2", "2026-09-18T11:00:00.000Z", { from: "2026-01-01", to: "2026-09-18" }))).hotRunRecorded, undefined);
    assert.equal(await store.readHotRun("my-laptop"), null);
    assert.equal(logs.filter((line) => line.startsWith("Not recording hot run")).length, 2);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("an older publisher's run is recorded once its newest date is stored", async () => {
  await withStore(async (store) => {
    // Older publishers send no range but share one runId across yesterday and today.
    await store.ingest(hotDay("2026-09-17", "run-0", "2026-09-18T09:00:00.000Z", null));
    await store.ingest(hotDay("2026-09-18", "run-0", "2026-09-18T09:00:01.000Z", null));
    assert.equal((await store.readHotRun("my-laptop"))?.generatedAt, "2026-09-18T09:00:01.000Z");
    // Yesterday ends before the recorded run, so it doesn't move the record while today is still the previous run's.
    await store.ingest(hotDay("2026-09-17", "run-1", "2026-09-18T10:00:00.000Z", null));
    assert.equal((await store.readHotRun("my-laptop"))?.runId, "run-0");
    await store.ingest(hotDay("2026-09-18", "run-1", "2026-09-18T10:00:01.000Z", null));
    assert.deepEqual(await store.readHotRun("my-laptop"), {
      hostId: "my-laptop", timezone: "UTC", runId: "run-1", generatedAt: "2026-09-18T10:00:01.000Z", range: { from: "2026-09-18", to: "2026-09-18" },
    });
  });
});

test("retained messages from older runs replayed after a restart do not move the record back", async () => {
  await withStore(async (store) => {
    await store.ingest(hotDay("2026-09-17", "run-9", "2026-09-18T10:00:00.000Z"));
    await store.ingest(hotDay("2026-09-18", "run-9", "2026-09-18T10:00:01.000Z"));
    // A complete two-day run from days ago: nothing newer overwrote its dates.
    const old = { from: "2026-09-09", to: "2026-09-10" };
    await store.ingest(hotDay("2026-09-09", "run-1", "2026-09-10T10:00:00.000Z", old));
    assert.equal((await store.ingest(hotDay("2026-09-10", "run-1", "2026-09-10T10:00:01.000Z", old))).hotRunRecorded, undefined);
    // An older publisher's message for an old date is a complete single-date run.
    await store.ingest(hotDay("2026-09-05", "run-0", "2026-09-05T10:00:00.000Z", null));
    // The same run delivered again.
    await store.ingest(hotDay("2026-09-18", "run-9", "2026-09-18T10:00:01.000Z"));
    assert.equal((await store.readHotRun("my-laptop"))?.runId, "run-9");
  });
});

test("a hot run recorded from a clock a day ahead is replaced by the next run", async () => {
  await withStore(async (store) => {
    // The store's clock reads 2026-09-18T12:00Z. The host's clock read a day later, so its run ends on the 19th.
    const ahead = { from: "2026-09-18", to: "2026-09-19" };
    await store.ingest(hotDay("2026-09-18", "run-1", "2026-09-19T10:00:00.000Z", ahead));
    await store.ingest(hotDay("2026-09-19", "run-1", "2026-09-19T10:00:01.000Z", ahead));
    assert.equal((await store.readHotRun("my-laptop"))?.runId, "run-1");
    await store.ingest(hotDay("2026-09-17", "run-2", "2026-09-18T11:00:00.000Z"));
    await store.ingest(hotDay("2026-09-18", "run-2", "2026-09-18T11:00:01.000Z"));
    assert.equal((await store.readHotRun("my-laptop"))?.runId, "run-2");
    // Two days ahead, the host's run no longer covers the store's today, so it is not recorded.
    const further = { from: "2026-09-19", to: "2026-09-20" };
    await store.ingest(hotDay("2026-09-19", "run-3", "2026-09-20T10:00:00.000Z", further));
    await store.ingest(hotDay("2026-09-20", "run-3", "2026-09-20T10:00:01.000Z", further));
    assert.equal((await store.readHotRun("my-laptop"))?.runId, "run-2");
  });
});

test("a host whose clock is minutes ahead keeps the ordering", async () => {
  await withStore(async (store) => {
    // The store's clock reads 12:00Z; the host's reads 12:05Z.
    await store.ingest(hotDay("2026-09-17", "run-2", "2026-09-18T12:05:00.000Z"));
    await store.ingest(hotDay("2026-09-18", "run-2", "2026-09-18T12:05:01.000Z"));
    const old = { from: "2026-09-09", to: "2026-09-10" };
    await store.ingest(hotDay("2026-09-09", "run-1", "2026-09-10T12:05:00.000Z", old));
    await store.ingest(hotDay("2026-09-10", "run-1", "2026-09-10T12:05:01.000Z", old));
    assert.equal((await store.readHotRun("my-laptop"))?.runId, "run-2");
    // An older publisher's yesterday ends before the record, so it waits for today.
    await store.ingest(hotDay("2026-09-17", "run-3", "2026-09-18T12:10:00.000Z", null));
    assert.equal((await store.readHotRun("my-laptop"))?.runId, "run-2");
  });
});

test("a same-day clock correction replaces a record stamped ahead", async () => {
  await withStore(async (store) => {
    // The store's clock reads 12:00Z. The host's clock read 17:00Z, then was corrected.
    await store.ingest(hotDay("2026-09-17", "run-1", "2026-09-18T17:00:00.000Z"));
    await store.ingest(hotDay("2026-09-18", "run-1", "2026-09-18T17:00:01.000Z"));
    await store.ingest(hotDay("2026-09-17", "run-2", "2026-09-18T12:01:00.000Z"));
    assert.equal((await store.readHotRun("my-laptop"))?.runId, "run-1", "the corrected run still waits for all its dates");
    await store.ingest(hotDay("2026-09-18", "run-2", "2026-09-18T12:01:01.000Z"));
    assert.equal((await store.readHotRun("my-laptop"))?.runId, "run-2");
  });
});

test("a hot run whose range is after the store's today is never recorded", async () => {
  await withStore(async (store) => {
    await store.ingest(hotDay("2026-09-17", "run-1", "2026-09-18T10:00:00.000Z"));
    await store.ingest(hotDay("2026-09-18", "run-1", "2026-09-18T10:00:01.000Z"));
    // A command for future dates ran on the 18th. Those dates had no files, so its run is otherwise complete.
    const future = { from: "2026-09-23", to: "2026-09-24" };
    await store.ingest(hotDay("2026-09-23", "run-2", "2026-09-18T11:00:00.000Z", future));
    assert.equal((await store.ingest(hotDay("2026-09-24", "run-2", "2026-09-18T11:00:01.000Z", future))).hotRunRecorded, undefined);
    assert.equal((await store.readHotRun("my-laptop"))?.runId, "run-1");
    // A range of tomorrow alone doesn't cover today.
    await store.ingest(hotDay("2026-09-19", "run-5", "2026-09-18T11:15:00.000Z", { from: "2026-09-19", to: "2026-09-19" }));
    assert.equal((await store.readHotRun("my-laptop"))?.runId, "run-1");
    // The server's command crossed midnight before the publisher's clock did: the range ends tomorrow but covers today.
    const early = { from: "2026-09-18", to: "2026-09-19" };
    await store.ingest(hotDay("2026-09-18", "run-4", "2026-09-18T11:30:00.000Z", early));
    assert.equal((await store.ingest(hotDay("2026-09-19", "run-4", "2026-09-18T11:30:01.000Z", early))).hotRunRecorded, true);
    // A run that crossed midnight while it ran ends on the day before its messages, which is fine.
    const late = { from: "2026-09-17", to: "2026-09-18" };
    await store.ingest(hotDay("2026-09-17", "run-3", "2026-09-19T00:00:10.000Z", late));
    assert.equal((await store.ingest(hotDay("2026-09-18", "run-3", "2026-09-19T00:00:11.000Z", late))).hotRunRecorded, true, "a record ending tomorrow yields to a run ending today");
  });
});

test("a host minutes ahead across midnight can't be rolled back by a retained older run", async () => {
  const root = await mkdtemp(join(tmpdir(), "quota-dashboard-store-"));
  try {
    // The store's clock reads 23:57Z on the 18th; the host's already reads 00:02Z on the 19th.
    const store = new FilesystemUsageStore({ dataRoot: root, now: () => new Date("2026-09-18T23:57:00.000Z"), log: () => undefined });
    const ahead = { from: "2026-09-18", to: "2026-09-19" };
    await store.ingest(hotDay("2026-09-18", "run-2", "2026-09-19T00:02:00.000Z", ahead));
    await store.ingest(hotDay("2026-09-19", "run-2", "2026-09-19T00:02:01.000Z", ahead));
    assert.equal((await store.readHotRun("my-laptop"))?.runId, "run-2");
    // The record ends after the store's today, but a retained run that ended days ago still can't replace it.
    const old = { from: "2026-09-09", to: "2026-09-10" };
    await store.ingest(hotDay("2026-09-09", "run-1", "2026-09-10T12:00:00.000Z", old));
    await store.ingest(hotDay("2026-09-10", "run-1", "2026-09-10T12:00:01.000Z", old));
    assert.equal((await store.readHotRun("my-laptop"))?.runId, "run-2");
    // Nor can one that ended today: run-2 covers the 18th and overwrote it, so run-0 can't complete again.
    await store.ingest(hotDay("2026-09-17", "run-0", "2026-09-18T12:00:00.000Z"));
    assert.equal((await store.readHotRun("my-laptop"))?.runId, "run-2");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a command for tomorrow alone from a publisher ahead across midnight is not recorded", async () => {
  const root = await mkdtemp(join(tmpdir(), "quota-dashboard-store-"));
  try {
    // The store's clock reads 23:58Z on the 18th; the publisher's reads 00:03Z on the 19th.
    const store = new FilesystemUsageStore({ dataRoot: root, now: () => new Date("2026-09-18T23:58:00.000Z"), log: () => undefined });
    await store.ingest(hotDay("2026-09-17", "run-1", "2026-09-18T12:00:00.000Z"));
    await store.ingest(hotDay("2026-09-18", "run-1", "2026-09-18T12:00:01.000Z"));
    const tomorrow = { from: "2026-09-19", to: "2026-09-19" };
    assert.equal((await store.ingest(hotDay("2026-09-19", "run-2", "2026-09-19T00:03:00.000Z", tomorrow))).hotRunRecorded, undefined);
    // Recording it would leave run-1 complete behind it, and a retained replay of run-1 would roll the record back.
    assert.equal((await store.readHotRun("my-laptop"))?.runId, "run-1");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a retained run ending today can't replace a record that ends tomorrow", async () => {
  await withStore(async (store) => {
    // The store's clock reads 12:00Z on the 18th. A run recorded at 11:00 covers the 17th and 18th.
    await store.ingest(hotDay("2026-09-17", "run-1", "2026-09-18T11:00:00.000Z"));
    await store.ingest(hotDay("2026-09-18", "run-1", "2026-09-18T11:00:01.000Z"));
    // A command for the 19th alone is not recorded, so it can't leave run-1 complete behind a record ending tomorrow.
    await store.ingest(hotDay("2026-09-19", "run-2", "2026-09-18T11:30:00.000Z", { from: "2026-09-19", to: "2026-09-19" }));
    assert.equal((await store.readHotRun("my-laptop"))?.runId, "run-1");
    // A run that ends tomorrow and covers today overwrites today, so replaying run-1 can't complete it again.
    const early = { from: "2026-09-18", to: "2026-09-19" };
    await store.ingest(hotDay("2026-09-18", "run-3", "2026-09-18T11:45:00.000Z", early));
    await store.ingest(hotDay("2026-09-19", "run-3", "2026-09-18T11:45:01.000Z", early));
    await store.ingest(hotDay("2026-09-17", "run-1", "2026-09-18T11:00:00.000Z"));
    assert.equal((await store.readHotRun("my-laptop"))?.runId, "run-3");
  });
});

test("a run for future dates replayed after midnight is still not recorded", async () => {
  const root = await mkdtemp(join(tmpdir(), "quota-dashboard-store-"));
  try {
    // The store's clock reads 00:01Z on the 19th. The snapshot came from a command for the 19th that ran at noon on the 18th.
    const store = new FilesystemUsageStore({ dataRoot: root, now: () => new Date("2026-09-19T00:01:00.000Z"), log: () => undefined });
    await store.ingest(hotDay("2026-09-17", "run-1", "2026-09-18T23:00:00.000Z"));
    await store.ingest(hotDay("2026-09-18", "run-1", "2026-09-18T23:00:01.000Z"));
    const future = { from: "2026-09-19", to: "2026-09-19" };
    assert.equal((await store.ingest(hotDay("2026-09-19", "run-0", "2026-09-18T12:00:00.000Z", future))).hotRunRecorded, undefined);
    assert.equal((await store.readHotRun("my-laptop"))?.runId, "run-1");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a store clock stepping back across midnight doesn't let an older run replace the record", async () => {
  const root = await mkdtemp(join(tmpdir(), "quota-dashboard-store-"));
  try {
    let now = new Date("2026-09-19T00:03:00.000Z");
    const store = new FilesystemUsageStore({ dataRoot: root, now: () => now, log: () => undefined });
    await store.ingest(hotDay("2026-09-17", "run-1", "2026-09-18T12:00:00.000Z"));
    await store.ingest(hotDay("2026-09-18", "run-1", "2026-09-18T12:00:01.000Z"));
    // An older publisher's run for the 19th alone, recorded just after midnight.
    await store.ingest(hotDay("2026-09-19", "run-2", "2026-09-19T00:03:00.000Z", null));
    assert.equal((await store.readHotRun("my-laptop"))?.runId, "run-2");
    // The store's clock steps back to the 18th; the record now ends after its today. run-1 is replayed and is complete.
    now = new Date("2026-09-18T23:58:00.000Z");
    await store.ingest(hotDay("2026-09-17", "run-1", "2026-09-18T12:00:00.000Z"));
    assert.equal((await store.readHotRun("my-laptop"))?.runId, "run-2");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a record from a store clock days ahead yields once the clock is corrected", async () => {
  const root = await mkdtemp(join(tmpdir(), "quota-dashboard-store-"));
  try {
    // The server's own clock read the 21st while the real date was the 18th, so its local hot run covers the 20th and 21st.
    let now = new Date("2026-09-21T12:00:00.000Z");
    const store = new FilesystemUsageStore({ dataRoot: root, now: () => now, log: () => undefined });
    const ahead = { from: "2026-09-20", to: "2026-09-21" };
    await store.ingest(hotDay("2026-09-20", "run-1", "2026-09-21T12:00:00.000Z", ahead));
    await store.ingest(hotDay("2026-09-21", "run-1", "2026-09-21T12:00:01.000Z", ahead));
    assert.equal((await store.readHotRun("my-laptop"))?.runId, "run-1");
    // The clock is corrected. The next run ends before the record's first date, but replaces it.
    now = new Date("2026-09-18T12:05:00.000Z");
    await store.ingest(hotDay("2026-09-17", "run-2", "2026-09-18T12:05:00.000Z"));
    await store.ingest(hotDay("2026-09-18", "run-2", "2026-09-18T12:05:01.000Z"));
    assert.equal((await store.readHotRun("my-laptop"))?.runId, "run-2");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("an I/O error reading the hot run record fails the ingest", async (t) => {
  await withStore(async (store) => {
    await store.ingest(hotDay("2026-09-17", "run-2", "2026-09-18T11:00:00.000Z"));
    await store.ingest(hotDay("2026-09-18", "run-2", "2026-09-18T11:00:01.000Z"));
    const old = { from: "2026-09-09", to: "2026-09-10" };
    await store.ingest(hotDay("2026-09-09", "run-1", "2026-09-10T12:00:00.000Z", old));
    const readFile = fs.readFile;
    const reads = t.mock.method(fs, "readFile", async (...args: Parameters<typeof fs.readFile>) => {
      if (String(args[0]).endsWith(join("my-laptop", "hot-run.json"))) throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
      return readFile(...args);
    });
    syncBuiltinESMExports();
    t.after(() => { reads.mock.restore(); syncBuiltinESMExports(); });
    // Treating the error as "no record" would let this older run replace the newest one.
    await assert.rejects(store.ingest(hotDay("2026-09-10", "run-1", "2026-09-10T12:00:01.000Z", old)), /EIO/);
    reads.mock.restore();
    syncBuiltinESMExports();
    assert.equal((await store.readHotRun("my-laptop"))?.runId, "run-2");
  });
});

test("an unreadable date fails the ingest instead of silently leaving the run unrecorded", async (t) => {
  await withStore(async (store) => {
    await store.ingest(hotDay("2026-09-17", "run-1", "2026-09-18T10:00:00.000Z"));
    const readFile = fs.readFile;
    const reads = t.mock.method(fs, "readFile", async (...args: Parameters<typeof fs.readFile>) => {
      if (String(args[0]).endsWith(join("2026", "09", "17", "raw.hot.json"))) throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
      return readFile(...args);
    });
    syncBuiltinESMExports();
    t.after(() => { reads.mock.restore(); syncBuiltinESMExports(); });
    await assert.rejects(store.ingest(hotDay("2026-09-18", "run-1", "2026-09-18T10:00:01.000Z")), /EIO/);
    reads.mock.restore();
    syncBuiltinESMExports();
    assert.equal(await store.readHotRun("my-laptop"), null);
  });
});

test("a corrupt hot snapshot on another date leaves the run unrecorded", async () => {
  await withStore(async (store, root) => {
    await store.ingest(hotDay("2026-09-17", "run-1", "2026-09-18T10:00:00.000Z"));
    await writeFile(join(root, "my-laptop", "2026", "09", "17", "raw.hot.json"), "{");
    assert.equal((await store.ingest(hotDay("2026-09-18", "run-1", "2026-09-18T10:00:01.000Z"))).hotRunRecorded, undefined);
    assert.equal(await store.readHotRun("my-laptop"), null);
  });
});

test("a cold run neither records nor replaces the hot run", async () => {
  await withStore(async (store) => {
    await store.ingest(hotDay("2026-09-17", "run-1", "2026-09-18T10:00:00.000Z"));
    await store.ingest(hotDay("2026-09-18", "run-1", "2026-09-18T10:00:01.000Z"));
    await store.ingest(container({ daily: [] }, { date: "2026-09-18", category: "cold", runId: "cold-1", generatedAt: "2026-09-18T11:00:00.000Z", range: { from: "2026-09-17", to: "2026-09-18" } }));
    assert.equal((await store.readHotRun("my-laptop"))?.runId, "run-1");
  });
});

test("an older run replayed after a newer one does not replace it", async () => {
  await withStore(async (store) => {
    await store.ingest(hotDay("2026-09-17", "run-2", "2026-09-18T11:00:00.000Z"));
    await store.ingest(hotDay("2026-09-18", "run-2", "2026-09-18T11:00:01.000Z"));
    // A late copy of one date of an earlier run can't complete it: the other date holds the newer run.
    await store.ingest(hotDay("2026-09-18", "run-1", "2026-09-18T10:00:01.000Z"));
    assert.equal((await store.readHotRun("my-laptop"))?.runId, "run-2");
  });
});

test("readHotRun returns null for a missing or invalid file", async () => {
  await withStore(async (store, root) => {
    assert.equal(await store.readHotRun("my-laptop"), null);
    await mkdir(join(root, "my-laptop"), { recursive: true });
    await writeFile(join(root, "my-laptop", "hot-run.json"), JSON.stringify({ runId: "run-1" }));
    assert.equal(await store.readHotRun("my-laptop"), null);
    await writeFile(join(root, "my-laptop", "hot-run.json"), "{");
    assert.equal(await store.readHotRun("my-laptop"), null);
  });
});

test("the hot run file is not a host, tool or date", async () => {
  await withStore(async (store) => {
    await store.ingest(hotDay("2026-09-17", "run-1", "2026-09-18T10:00:00.000Z"));
    await store.ingest(hotDay("2026-09-18", "run-1", "2026-09-18T10:00:01.000Z"));
    assert.deepEqual(await store.listHostIds(), ["my-laptop"]);
    assert.deepEqual(await store.listToolIds(), []);
    assert.equal((await store.readLatestSnapshot("my-laptop", "2026-09-18"))?.date, "2026-09-18");
  });
});

test("readSnapshot returns null for a missing or invalid snapshot", async () => {
  await withStore(async (store, root) => {
    assert.equal(await store.readSnapshot("my-laptop", "2026-09-18"), null);
    await mkdir(join(root, "my-laptop", "2026", "09", "18"), { recursive: true });
    await writeFile(join(root, "my-laptop", "2026", "09", "18", "raw.json"), JSON.stringify({ date: "2026-09-18" }));
    assert.equal(await store.readSnapshot("my-laptop", "2026-09-18"), null);
    await assert.rejects(store.readSnapshot("my-laptop", "2026-02-30"), /Invalid usage date/);
  });
});

test("creates private store files and directories", async () => {
  await withStore(async (store, root) => {
    await store.ingest(container({ daily: [row("codex", 1)] }));
    assert.equal((await stat(root)).mode & 0o777, 0o700);
    const directory = join(root, "my-laptop", "2026", "09", "18");
    assert.equal((await stat(directory)).mode & 0o777, 0o700);
    assert.equal((await stat(join(directory, "raw.json"))).mode & 0o777, 0o600);
    assert.equal((await stat(join(directory, "codex.json"))).mode & 0o777, 0o600);
    await chmod(root, 0o700);
  });
});

test("newestStoredAt leaves out snapshots stamped ahead, so they cannot hide a corrected one", async () => {
  await withStore(async (store) => {
    assert.equal(await store.newestStoredAt("my-laptop", "2026-09-18", Date.parse("2026-09-18T12:01:00.000Z")), null);
    // A hot run from a clock three minutes ahead, then a corrected cold run written after it.
    await store.ingest(container({ daily: [row("Codex", 1)] }, { category: "hot", runId: "ahead", generatedAt: "2026-09-18T12:03:00.000Z", range: { from: "2026-09-17", to: "2026-09-18" } }));
    // More tokens, so the cold merge takes it.
    await store.ingest(container({ daily: [{ date: "2026-09-18", agent: "Codex", modelBreakdowns: [{ modelName: "model-a", inputTokens: 2, outputTokens: 2, cost: 2 }] }] }, { category: "cold", runId: "corrected", generatedAt: "2026-09-18T11:59:30.000Z" }));
    assert.equal(await store.newestStoredAt("my-laptop", "2026-09-18", Date.parse("2026-09-18T12:01:00.000Z")), Date.parse("2026-09-18T11:59:30.000Z"));
    assert.equal(await store.newestStoredAt("my-laptop", "2026-09-18", Date.parse("2026-09-18T12:05:00.000Z")), Date.parse("2026-09-18T12:03:00.000Z"));
  });
});

test("newestStoredAt fails closed on a read error, but treats a missing or unparsable file as no usage", async () => {
  await withStore(async (store, root) => {
    const directory = join(root, "my-laptop", "2026", "09", "18");
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, "raw.json"), "{ not json");
    assert.equal(await store.newestStoredAt("my-laptop", "2026-09-18", Date.parse("2026-09-18T12:01:00.000Z")), null);
    // A directory where the snapshot should be makes the read fail with EISDIR.
    await mkdir(join(directory, "raw.hot.json"));
    await assert.rejects(store.newestStoredAt("my-laptop", "2026-09-18", Date.parse("2026-09-18T12:01:00.000Z")), /EISDIR/);
  });
});

function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => { open = resolve; });
  return { opened, open };
}

test("ingests for one host and date run one at a time, in call order, and other dates do not wait", async (t) => {
  await withTickingStore(async (store, directory) => {
    const otherDate = join(directory, "..", "17");
    const hold = gate();
    let held = false;
    const reached = gate();
    const originalRename = fs.rename;
    const renames = t.mock.method(fs, "rename", async (...args: Parameters<typeof fs.rename>) => {
      // The first ingest stops at its first rename into the 18th until the test lets it go.
      if (!held && String(args[1]).startsWith(directory)) {
        held = true;
        reached.open();
        await hold.opened;
      }
      return originalRename(...args);
    });
    syncBuiltinESMExports();
    t.after(() => { renames.mock.restore(); syncBuiltinESMExports(); });

    const first = store.ingest(container({ daily: [row("codex", 1), row("claude", 2)] }, { runId: "first" }));
    await reached.opened;
    const second = store.ingest(container({ daily: [row("codex", 3)] }, { runId: "second" }));
    // Another date of the same host goes ahead while the 18th is held.
    await store.ingest(container({ daily: [{ ...row("codex", 4), date: "2026-09-17" }] }, { runId: "other", date: "2026-09-17" }));
    assert.ok((await readdir(otherDate)).includes("raw.json"));
    // The first ingest is held at its first rename, its marker's, and the second has not started: the 18th holds only
    // the first ingest's temp files.
    assert.deepEqual((await readdir(directory)).filter((name) => !name.startsWith(".tmp-")), []);
    hold.open();
    await Promise.all([first, second]);
    assert.equal(JSON.parse(await readFile(join(directory, "raw.json"), "utf8")).runId, "second");
    // The second ingest saw the first one's raw.json, so it archived it for the dropped claude.
    assert.equal(JSON.parse(await readFile(join(directory, "claude.json"), "utf8")).runId, "first");
    assert.equal((await rawArchives(directory)).length, 1);
  });
});

test("an ingest marks the date while it writes, and a completed one leaves no marker", async (t) => {
  await withTickingStore(async (store, directory) => {
    await store.ingest(container({ daily: [row("codex", 1), row("claude", 2)] }));
    const seen: Array<[string, unknown]> = [];
    const originalRename = fs.rename;
    const renames = t.mock.method(fs, "rename", async (...args: Parameters<typeof fs.rename>) => {
      const target = String(args[1]);
      if (target.startsWith(directory) && !target.endsWith("/.pending")) {
        seen.push([target.split("/").at(-1)!, JSON.parse(await readFile(join(directory, ".pending"), "utf8"))]);
      }
      return originalRename(...args);
    });
    syncBuiltinESMExports();
    t.after(() => { renames.mock.restore(); syncBuiltinESMExports(); });
    // A hot run that drops claude: the archive, the usage files, raw.json and raw.hot.json all land under the marker.
    await store.ingest(container({ daily: [row("codex", 3)] }, { category: "hot", runId: "hot-1", generatedAt: "2026-09-18T11:30:00.000Z" }));
    renames.mock.restore();
    syncBuiltinESMExports();
    const marker = { kind: "ingest", runId: "hot-1", generatedAt: "2026-09-18T11:30:00.000Z", category: "hot" };
    assert.match(seen[0][0], /^raw\.\d{4}-/, "the archive is the first change, and the marker is already there");
    assert.deepEqual(seen.map(([name]) => name).slice(-2), ["raw.json", "raw.hot.json"]);
    assert.ok(seen.every(([, value]) => JSON.stringify(value) === JSON.stringify(marker)));
    assert.ok(!(await readdir(directory)).includes(".pending"));
    assert.deepEqual(await store.listToolIds(), ["claude", "codex"]);
  });
});

test("an interrupted ingest leaves its marker, and one that changed nothing puts the previous marker back", async (t) => {
  await withTickingStore(async (store, directory) => {
    await store.ingest(container({ daily: [row("codex", 1), row("claude", 2)] }));
    const originalRename = fs.rename;
    const renames = t.mock.method(fs, "rename", async (...args: Parameters<typeof fs.rename>) => {
      if (String(args[1]).endsWith("/raw.json")) throw new Error("rename failed");
      return originalRename(...args);
    });
    syncBuiltinESMExports();
    t.after(() => { renames.mock.restore(); syncBuiltinESMExports(); });
    await assert.rejects(store.ingest(container({ daily: [row("codex", 3)] }, { runId: "cut-short", generatedAt: "2026-09-18T11:40:00.000Z" })), /rename failed/);
    renames.mock.restore();
    syncBuiltinESMExports();
    const interrupted = await readFile(join(directory, ".pending"), "utf8");
    assert.deepEqual(JSON.parse(interrupted), { kind: "ingest", runId: "cut-short", generatedAt: "2026-09-18T11:40:00.000Z", category: "daily" });

    // This ingest writes its own marker, then fails making its archive, so it changes nothing. The earlier marker goes
    // back exactly as it was.
    const originalChmod = fs.chmod;
    const chmods = t.mock.method(fs, "chmod", async (...args: Parameters<typeof fs.chmod>) => {
      if (/\/raw\.\d{4}-.+\.json$/.test(String(args[0]))) throw new Error("chmod failed");
      return originalChmod(...args);
    });
    syncBuiltinESMExports();
    t.after(() => { chmods.mock.restore(); syncBuiltinESMExports(); });
    await assert.rejects(store.ingest(container({ daily: [row("claude", 4)] }, { runId: "unchanged" })), /chmod failed/);
    assert.equal(await readFile(join(directory, ".pending"), "utf8"), interrupted);

    // The same failure on a date without a marker leaves none.
    await rm(join(directory, ".pending"));
    await assert.rejects(store.ingest(container({ daily: [row("claude", 4)] }, { runId: "unchanged-2" })), /chmod failed/);
    assert.ok(!(await readdir(directory)).includes(".pending"));
    chmods.mock.restore();
    syncBuiltinESMExports();

    // A corrupt retained file fails before the marker is written, so the earlier marker stays too.
    await writeFile(join(directory, ".pending"), interrupted);
    await writeFile(join(directory, "codex.json"), "not json");
    await assert.rejects(store.ingest(container({ daily: [row("claude", 4)] }, { runId: "unchanged-3" })));
    assert.equal(await readFile(join(directory, ".pending"), "utf8"), interrupted);

    // The next full ingest clears the marker.
    await rm(join(directory, "codex.json"));
    await store.ingest(container({ daily: [row("codex", 5), row("claude", 6)] }, { runId: "complete" }));
    assert.ok(!(await readdir(directory)).includes(".pending"));
  });
});

test("an ingest fails at once for a date a revert is restoring, and other dates go on", async () => {
  const messages: string[] = [];
  const root = await mkdtemp(join(tmpdir(), "quota-dashboard-store-"));
  try {
    const store = new FilesystemUsageStore({ dataRoot: root, now: () => new Date("2026-09-18T12:00:00.000Z"), log: (message) => messages.push(message) });
    const directory = join(root, "my-laptop", "2026", "09", "18");
    await store.ingest(container({ daily: [row("codex", 1)] }));
    const before = await readFile(join(directory, "raw.json"), "utf8");
    // A run ID that looks like a revert does not make an ingest marker one.
    await writeFile(join(directory, ".pending"), JSON.stringify({ kind: "ingest", runId: "revert:x", generatedAt: "2026-09-18T10:00:00.000Z" }));
    await store.ingest(container({ daily: [row("codex", 2)] }, { runId: "after-ingest-marker" }));
    assert.equal(JSON.parse(await readFile(join(directory, "raw.json"), "utf8")).runId, "after-ingest-marker");

    await writeFile(join(directory, ".pending"), JSON.stringify({ kind: "revert", runId: "cold-7" }));
    const restoring = await readFile(join(directory, "raw.json"), "utf8");
    const error = await store.ingest(container({ daily: [row("codex", 3)] }, { runId: "blocked" })).catch((caught: unknown) => caught);
    assert.ok(error instanceof DateBusyError);
    assert.equal(error.runId, "cold-7");
    assert.equal(await readFile(join(directory, "raw.json"), "utf8"), restoring);
    assert.deepEqual(JSON.parse(await readFile(join(directory, ".pending"), "utf8")), { kind: "revert", runId: "cold-7" });
    assert.notEqual(restoring, before);
    await store.ingest(container({ daily: [{ ...row("codex", 4), date: "2026-09-17" }] }, { date: "2026-09-17" }));

    // An unreadable marker is not a revert's: the ingest replaces it and says so.
    await writeFile(join(directory, ".pending"), "{ not json");
    await store.ingest(container({ daily: [row("codex", 5)] }, { runId: "over-unreadable" }));
    assert.ok(!(await readdir(directory)).includes(".pending"));
    assert.ok(messages.some((message) => message.includes("unreadable write marker")));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("skipIfStoredAfter skips a date holding newer usage, decided after the writes queued before it", async (t) => {
  await withTickingStore(async (store, directory) => {
    await store.ingest(container({ daily: [row("codex", 1)] }, { runId: "old", generatedAt: "2026-09-18T10:00:00.000Z" }));
    // The stored usage is older than this run: written.
    const written = await store.ingest(container({ daily: [row("codex", 2)] }, { runId: "newer", generatedAt: "2026-09-18T10:30:00.000Z" }), { skipIfStoredAfter: Date.parse("2026-09-18T10:30:00.000Z") });
    assert.equal(written.written, true);
    // A newer run is held at its first rename while a late upload of an older run waits behind it.
    const hold = gate();
    const reached = gate();
    let held = false;
    const originalRename = fs.rename;
    const renames = t.mock.method(fs, "rename", async (...args: Parameters<typeof fs.rename>) => {
      if (!held && String(args[1]).startsWith(directory)) { held = true; reached.open(); await hold.opened; }
      return originalRename(...args);
    });
    syncBuiltinESMExports();
    t.after(() => { renames.mock.restore(); syncBuiltinESMExports(); });
    const newest = store.ingest(container({ daily: [row("codex", 3)] }, { runId: "newest", generatedAt: "2026-09-18T11:00:00.000Z" }));
    await reached.opened;
    const late = store.ingest(container({ daily: [row("codex", 4)] }, { runId: "late", generatedAt: "2026-09-18T10:45:00.000Z" }), { skipIfStoredAfter: Date.parse("2026-09-18T10:45:00.000Z") });
    // Time for the late upload to check and write, if the lock did not hold it back.
    await new Promise((resolve) => setTimeout(resolve, 50));
    hold.open();
    await newest;
    assert.deepEqual(await late, { written: false, hostId: "my-laptop", date: "2026-09-18", skipped: "newer-usage-stored" });
    assert.equal(JSON.parse(await readFile(join(directory, "raw.json"), "utf8")).runId, "newest");
    assert.ok(!(await readdir(directory)).includes(".pending"));
  });
});

test("a marker whose chmod fails is still put back, and a skipped ingest leaves an unreadable marker unreported", async (t) => {
  const messages: string[] = [];
  const root = await mkdtemp(join(tmpdir(), "quota-dashboard-store-"));
  try {
    const store = new FilesystemUsageStore({ dataRoot: root, now: () => new Date("2026-09-18T12:00:00.000Z"), log: (message) => messages.push(message) });
    const directory = join(root, "my-laptop", "2026", "09", "18");
    await store.ingest(container({ daily: [row("codex", 1)] }, { generatedAt: "2026-09-18T11:00:00.000Z" }));
    const earlier = JSON.stringify({ kind: "ingest", runId: "earlier", generatedAt: "2026-09-18T09:00:00.000Z" });
    await writeFile(join(directory, ".pending"), earlier);
    // The new marker's rename lands and its chmod fails, once. The ingest changed nothing, so the earlier marker returns.
    let failed = false;
    const originalChmod = fs.chmod;
    const chmods = t.mock.method(fs, "chmod", async (...args: Parameters<typeof fs.chmod>) => {
      if (!failed && String(args[0]).endsWith("/.pending")) { failed = true; throw new Error("chmod failed"); }
      return originalChmod(...args);
    });
    syncBuiltinESMExports();
    t.after(() => { chmods.mock.restore(); syncBuiltinESMExports(); });
    await assert.rejects(store.ingest(container({ daily: [row("codex", 2)] }, { runId: "marker-chmod" })), /chmod failed/);
    chmods.mock.restore();
    syncBuiltinESMExports();
    assert.equal(await readFile(join(directory, ".pending"), "utf8"), earlier);

    await writeFile(join(directory, ".pending"), "{ not json");
    const skipped = await store.ingest(container({ daily: [row("codex", 3)] }, { runId: "late", generatedAt: "2026-09-18T10:00:00.000Z" }), { skipIfStoredAfter: Date.parse("2026-09-18T10:00:00.000Z") });
    assert.equal(skipped.skipped, "newer-usage-stored");
    assert.equal(await readFile(join(directory, ".pending"), "utf8"), "{ not json");
    assert.ok(!messages.some((message) => message.includes("unreadable write marker")));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("skipIfStoredAfter: equal times write, and only snapshots up to a minute ahead of the store's clock count", async () => {
  await withStore(async (store, root) => {
    const directory = join(root, "my-laptop", "2026", "09", "18");
    const at = (iso: string) => ({ skipIfStoredAfter: Date.parse(iso) });
    await store.ingest(container({ daily: [row("codex", 1)] }, { runId: "stored", generatedAt: "2026-09-18T11:00:00.000Z" }));
    // Stored at the same time as this run: not newer, so written.
    assert.equal((await store.ingest(container({ daily: [row("codex", 2)] }, { runId: "same", generatedAt: "2026-09-18T11:00:00.000Z" }), at("2026-09-18T11:00:00.000Z"))).written, true);
    // The store's clock reads 12:00. A snapshot stamped 12:01 still counts and blocks an older run...
    await store.ingest(container({ daily: [row("codex", 3)] }, { runId: "ahead-60s", generatedAt: "2026-09-18T12:01:00.000Z" }));
    assert.equal((await store.ingest(container({ daily: [row("codex", 4)] }, { runId: "older", generatedAt: "2026-09-18T11:30:00.000Z" }), at("2026-09-18T11:30:00.000Z"))).skipped, "newer-usage-stored");
    // ...but one stamped further ahead is left out, so it cannot block a corrected run.
    await store.ingest(container({ daily: [row("codex", 5)] }, { runId: "ahead-61s", generatedAt: "2026-09-18T12:01:01.000Z" }));
    assert.equal((await store.ingest(container({ daily: [row("codex", 6)] }, { runId: "corrected", generatedAt: "2026-09-18T11:45:00.000Z" }), at("2026-09-18T11:45:00.000Z"))).written, true);
    assert.equal(JSON.parse(await readFile(join(directory, "raw.json"), "utf8")).runId, "corrected");
  });
});

test("a failed ingest frees the date for the ingest queued behind it, and no lock is kept once the date is idle", async () => {
  await withStore(async (store, root) => {
    const directory = join(root, "my-laptop", "2026", "09", "18");
    await store.ingest(container({ daily: [row("codex", 1), row("claude", 2)] }));
    await writeFile(join(directory, "claude.json"), "not json");
    // The first drops claude and fails reading its corrupt file. The second, queued while the first holds the lock,
    // writes both tools and does not read it.
    const failing = store.ingest(container({ daily: [row("codex", 3)] }, { runId: "fails" }));
    const queued = store.ingest(container({ daily: [row("codex", 4), row("claude", 5)] }, { runId: "queued" }));
    await assert.rejects(failing);
    assert.equal((await queued).written, true);
    assert.equal(JSON.parse(await readFile(join(directory, "raw.json"), "utf8")).runId, "queued");
    const locks = (store as unknown as { dateLocks: Map<string, unknown> }).dateLocks;
    assert.equal(locks.size, 0);
  });
});

test("archive pruning waits for every deletion, even after one fails, before the date is released", async (t) => {
  await withTickingStore(async (store, directory, messages) => {
    await store.ingest(container({ daily: [row("codex", 1), row("claude", 2)] }));
    // Five unreferenced archives, all older than the one the next ingest makes. Pruning keeps that one and the two
    // newest of these, and deletes the other three.
    for (let day = 1; day <= 5; day += 1) await writeFile(join(directory, `raw.2020-01-0${day}T00-00-00-000Z.json`), "{}");
    let slowFinished = false;
    const originalRm = fs.rm;
    const rms = t.mock.method(fs, "rm", async (...args: Parameters<typeof fs.rm>) => {
      const path = String(args[0]);
      if (path.endsWith("raw.2020-01-01T00-00-00-000Z.json")) throw new Error("rm failed");
      if (path.endsWith("raw.2020-01-02T00-00-00-000Z.json")) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        await originalRm(...args);
        slowFinished = true;
        return;
      }
      return originalRm(...args);
    });
    syncBuiltinESMExports();
    t.after(() => { rms.mock.restore(); syncBuiltinESMExports(); });
    await store.ingest(container({ daily: [row("codex", 3)] }, { runId: "drop-claude" }));
    assert.equal(slowFinished, true, "the slow deletion finished before the ingest returned");
    rms.mock.restore();
    syncBuiltinESMExports();
    const left = await rawArchives(directory);
    assert.ok(left.includes("raw.2020-01-01T00-00-00-000Z.json"));
    assert.ok(!left.includes("raw.2020-01-02T00-00-00-000Z.json"));
    assert.ok(messages.some((message) => message.includes("rm failed")));
  });
});

test("an archive the failed ingest could not remove keeps the ingest's marker", async (t) => {
  await withTickingStore(async (store, directory, messages) => {
    await store.ingest(container({ daily: [row("codex", 1), row("claude", 2)] }));
    const originalRename = fs.rename;
    const renames = t.mock.method(fs, "rename", async (...args: Parameters<typeof fs.rename>) => {
      if (String(args[1]).endsWith("/codex.json")) throw new Error("rename failed");
      return originalRename(...args);
    });
    const originalRm = fs.rm;
    const rms = t.mock.method(fs, "rm", async (...args: Parameters<typeof fs.rm>) => {
      if (/\/raw\.\d{4}-.+\.json$/.test(String(args[0]))) throw new Error("rm failed");
      return originalRm(...args);
    });
    syncBuiltinESMExports();
    t.after(() => { renames.mock.restore(); rms.mock.restore(); syncBuiltinESMExports(); });
    await assert.rejects(store.ingest(container({ daily: [row("codex", 3)] }, { runId: "left-archive", generatedAt: "2026-09-18T11:50:00.000Z" })), /rename failed/);
    renames.mock.restore();
    rms.mock.restore();
    syncBuiltinESMExports();
    assert.equal((await rawArchives(directory)).length, 1);
    assert.deepEqual(JSON.parse(await readFile(join(directory, ".pending"), "utf8")), { kind: "ingest", runId: "left-archive", generatedAt: "2026-09-18T11:50:00.000Z", category: "daily" });
    assert.ok(messages.some((message) => message.includes("Could not remove the raw archive")));
  });
});

test("the busy check comes before the ingest touches the date folder", async (t) => {
  await withStore(async (store, root) => {
    const directory = join(root, "my-laptop", "2026", "09", "18");
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, ".pending"), JSON.stringify({ kind: "revert", runId: "cold-2" }));
    const originalChmod = fs.chmod;
    const chmods = t.mock.method(fs, "chmod", async (...args: Parameters<typeof fs.chmod>) => {
      if (String(args[0]) === directory) throw new Error("chmod failed");
      return originalChmod(...args);
    });
    syncBuiltinESMExports();
    t.after(() => { chmods.mock.restore(); syncBuiltinESMExports(); });
    await assert.rejects(store.ingest(container({ daily: [row("codex", 1)] })), DateBusyError);
    assert.equal(chmods.mock.calls.length, 0);
  });
});

test("a restored marker keeps its exact bytes, and an archive whose chmod and removal both fail keeps the new marker", async (t) => {
  await withTickingStore(async (store, directory, messages) => {
    await store.ingest(container({ daily: [row("codex", 1), row("claude", 2)] }));
    // Not valid UTF-8, so a text round trip would change it.
    const earlier = Buffer.from([0x7b, 0xff, 0x7d]);
    await writeFile(join(directory, ".pending"), earlier);
    const originalChmod = fs.chmod;
    const chmods = t.mock.method(fs, "chmod", async (...args: Parameters<typeof fs.chmod>) => {
      if (/\/raw\.\d{4}-.+\.json$/.test(String(args[0]))) throw new Error("chmod failed");
      return originalChmod(...args);
    });
    syncBuiltinESMExports();
    t.after(() => { chmods.mock.restore(); syncBuiltinESMExports(); });
    // The archive's chmod fails and the archive is removed: nothing changed, so the earlier marker returns byte for byte.
    await assert.rejects(store.ingest(container({ daily: [row("codex", 3)] }, { runId: "archive-chmod" })), /chmod failed/);
    assert.deepEqual(await readFile(join(directory, ".pending")), earlier);
    assert.deepEqual(await rawArchives(directory), []);

    // Now the removal fails too, so the archive stays, and so does this ingest's marker.
    const originalRm = fs.rm;
    const rms = t.mock.method(fs, "rm", async (...args: Parameters<typeof fs.rm>) => {
      if (/\/raw\.\d{4}-.+\.json$/.test(String(args[0]))) throw new Error("rm failed");
      return originalRm(...args);
    });
    syncBuiltinESMExports();
    t.after(() => { rms.mock.restore(); syncBuiltinESMExports(); });
    await assert.rejects(store.ingest(container({ daily: [row("codex", 4)] }, { runId: "archive-left", generatedAt: "2026-09-18T11:55:00.000Z" })), /chmod failed/);
    chmods.mock.restore();
    rms.mock.restore();
    syncBuiltinESMExports();
    assert.equal((await rawArchives(directory)).length, 1);
    assert.deepEqual(JSON.parse(await readFile(join(directory, ".pending"), "utf8")), { kind: "ingest", runId: "archive-left", generatedAt: "2026-09-18T11:55:00.000Z", category: "daily" });
    assert.ok(messages.some((message) => message.includes("Could not remove the raw archive")));
  });
});

test("a complete write whose marker cannot be removed still succeeds, and a skipped write leaves the folder alone", async (t) => {
  await withTickingStore(async (store, directory, messages) => {
    await store.ingest(container({ daily: [row("codex", 1)] }, { runId: "first", generatedAt: "2026-09-18T11:00:00.000Z" }));
    const originalRm = fs.rm;
    const rms = t.mock.method(fs, "rm", async (...args: Parameters<typeof fs.rm>) => {
      if (String(args[0]).endsWith("/.pending")) throw new Error("rm failed");
      return originalRm(...args);
    });
    const originalChmod = fs.chmod;
    const chmods = t.mock.method(fs, "chmod", async (...args: Parameters<typeof fs.chmod>) => originalChmod(...args));
    syncBuiltinESMExports();
    t.after(() => { rms.mock.restore(); chmods.mock.restore(); syncBuiltinESMExports(); });
    const result = await store.ingest(container({ daily: [row("codex", 2)] }, { category: "hot", runId: "hot-1", generatedAt: "2026-09-18T11:30:00.000Z", range: { from: "2026-09-18", to: "2026-09-18" } }));
    assert.equal(result.written, true);
    assert.equal(result.hotRunRecorded, true);
    assert.ok((await readdir(directory)).includes(".pending"));
    assert.ok(messages.some((message) => message.includes("Could not remove the write marker")));

    // An older upload is skipped before the date folder is touched.
    chmods.mock.resetCalls();
    const skipped = await store.ingest(container({ daily: [row("codex", 3)] }, { runId: "stale", generatedAt: "2026-09-18T10:00:00.000Z" }), { skipIfStoredAfter: Date.parse("2026-09-18T10:00:00.000Z") });
    assert.equal(skipped.skipped, "newer-usage-stored");
    assert.equal(chmods.mock.calls.length, 0);
  });
});

type Usage = { tool?: string; model?: string; input?: number; output?: number; cost: number; missing?: boolean };

/** One ccusage day row per entry. */
function usage(...entries: Usage[]) {
  return {
    daily: entries.map(({ tool = "codex", model = "model-a", input = 100, output = 10, cost, missing }) => ({
      date: "2026-09-18",
      agent: tool,
      modelBreakdowns: [{ modelName: model, inputTokens: input, outputTokens: output, cost, ...(missing ? { missingPricing: true } : {}) }],
    })),
  };
}

const coldRun = (runId: string, data: unknown, overrides: Partial<RawUsageContainer> = {}) =>
  container(data, { category: "cold", runId, generatedAt: "2026-09-18T11:00:00.000Z", ...overrides });

async function stored(store: FilesystemUsageStore) {
  return (await store.readRecords("my-laptop", "2026-09-18", "2026-09-18"))
    .map((record) => [record.provider, record.model, record.inputTokens, record.outputTokens, record.costUsd, record.missingPricing]);
}

const decisionsOf = (result: { decisions?: Array<{ toolId: string; model: string; label: string; action: string; flag?: string }> }) =>
  (result.decisions ?? []).map((decision) => [decision.toolId, decision.model, decision.label, decision.action, decision.flag ?? null]);

test("a cold run keeps what pruned logs lost: fewer tokens, a missing model or tool, and flags mixed tokens", async () => {
  await withStore(async (store) => {
    await store.ingest(coldRun("full", usage({ cost: 5 }, { model: "model-b", input: 50, output: 5, cost: 2 }, { tool: "claude", input: 10, output: 1, cost: 1 })));
    const before = await stored(store);
    const pruned = await store.ingest(coldRun("pruned", usage({ input: 20, output: 2, cost: 1 })));
    assert.equal(pruned.skipped, "unchanged");
    assert.deepEqual(decisionsOf(pruned), [
      ["claude", "model-a", "tool-missing", "kept", null],
      ["codex", "model-a", "tokens-decreased", "kept", null],
      ["codex", "model-b", "model-missing", "kept", null],
    ]);
    assert.deepEqual(await stored(store), before);
    const mixed = await store.ingest(coldRun("mixed", usage({ input: 90, output: 20, cost: 6 }, { model: "model-b", input: 50, output: 5, cost: 2 }, { tool: "claude", input: 10, output: 1, cost: 1 })));
    assert.deepEqual(decisionsOf(mixed)[1], ["codex", "model-a", "tokens-mixed", "kept", "tokens-mixed"]);
    assert.deepEqual(await stored(store), before);
  });
});

test("a cold run adopts more tokens, new prices for unpriced rows, and new tools and models", async () => {
  await withStore(async (store) => {
    await store.ingest(coldRun("first", usage({ cost: 0, missing: true })));
    await store.ingest(coldRun("priced", usage({ cost: 3 })));
    assert.deepEqual(await stored(store), [["codex", "model-a", 100, 10, 3, false]]);
    const more = await store.ingest(coldRun("more", usage({ output: 20, cost: 2 }, { model: "model-b", cost: 1 }, { tool: "claude", cost: 1 })));
    assert.deepEqual(decisionsOf(more), [
      ["claude", "model-a", "tool-added", "adopted", null],
      ["codex", "model-a", "tokens-increased", "adopted", "cost-decreased"],
      ["codex", "model-b", "model-added", "adopted", null],
    ]);
    assert.deepEqual(await stored(store), [["claude", "model-a", 100, 10, 1, false], ["codex", "model-a", 100, 20, 2, false], ["codex", "model-b", 100, 10, 1, false]]);
  });
});

test("a cold run keeps a stored price unless re-pricing is asked for", async () => {
  await withStore(async (store) => {
    await store.ingest(coldRun("first", usage({ cost: 5 })));
    assert.equal((await store.ingest(coldRun("cheaper", usage({ cost: 3 })))).skipped, "unchanged");
    assert.deepEqual(await stored(store), [["codex", "model-a", 100, 10, 5, false]]);
    const repriced = await store.ingest(coldRun("cheaper", usage({ cost: 3 })), { repriceHistorical: true });
    assert.equal(repriced.written, true);
    assert.deepEqual(await stored(store), [["codex", "model-a", 100, 10, 3, false]]);
  });
});

test("priced to unpriced keeps the stored cost on hot and cold runs, and takes more tokens as unpriced", async () => {
  for (const category of ["cold", "hot"]) {
    await withStore(async (store) => {
      await store.ingest(coldRun("priced", usage({ cost: 5 }), { category }));
      await store.ingest(coldRun("offline", usage({ cost: 0, missing: true }), { category }));
      assert.deepEqual(await stored(store), [["codex", "model-a", 100, 10, 5, false]], category);
      const more = await store.ingest(coldRun("offline-more", usage({ output: 20, cost: 0, missing: true }), { category }));
      assert.deepEqual(decisionsOf(more), [["codex", "model-a", "priced-to-unpriced", "kept-cost", "lost-pricing"]], category);
      assert.deepEqual(await stored(store), [["codex", "model-a", 100, 20, 5, true]], category);
      // Unpriced now, so a run that prices it takes its cost.
      await store.ingest(coldRun("online", usage({ output: 20, cost: 8 }), { category }));
      assert.deepEqual(await stored(store), [["codex", "model-a", 100, 20, 8, false]], category);
    });
  }
});

test("a lost price keeps the stored cost whatever the label", async () => {
  await withStore(async (store) => {
    // Hot, pricing lost and some tokens dropped: labelled tokens-decreased.
    await store.ingest(container(usage({ cost: 5 }), { category: "hot" }));
    const hot = await store.ingest(container(usage({ input: 90, cost: 0, missing: true }), { category: "hot", runId: "fallback" }));
    assert.deepEqual(decisionsOf(hot), [["codex", "model-a", "tokens-decreased", "kept-cost", "lost-pricing"]]);
    assert.deepEqual(await stored(store), [["codex", "model-a", 90, 10, 5, true]]);
  });
  await withStore(async (store) => {
    // Partly priced at $1, then $0 with more tokens: labelled tokens-increased.
    await store.ingest(coldRun("partly", usage({ cost: 1, missing: true })));
    const lost = await store.ingest(coldRun("lost", usage({ output: 20, cost: 0, missing: true })));
    assert.deepEqual(decisionsOf(lost), [["codex", "model-a", "tokens-increased", "kept-cost", "lost-pricing"]]);
    assert.deepEqual(await stored(store), [["codex", "model-a", 100, 20, 1, true]]);
  });
});

test("an old $0 row without missingPricing takes a new price; one with missingPricing false keeps $0", async () => {
  for (const legacy of [true, false]) {
    await withStore(async (store, root) => {
      await store.ingest(coldRun("old", usage({ cost: 0 })));
      const path = join(root, "my-laptop", "2026", "09", "18", "codex.json");
      const file = JSON.parse(await readFile(path, "utf8"));
      assert.equal(file.records[0].missingPricing, false);
      if (legacy) {
        delete file.records[0].missingPricing;
        await writeFile(path, JSON.stringify(file));
      }
      const result = await store.ingest(coldRun("priced", usage({ cost: 3 })));
      assert.deepEqual(decisionsOf(result), [["codex", "model-a", legacy ? "unpriced-to-priced" : "price-only", legacy ? "adopted" : "kept", null]]);
      assert.equal((await stored(store))[0][4], legacy ? 3 : 0);
    });
  }
});

test("a cold run that changes nothing writes nothing, the earlier run stays revertible, and a manual one ends the hold", async () => {
  await withStore(async (store, root) => {
    const directory = join(root, "my-laptop", "2026", "09", "18");
    await store.ingest(coldRun("old", usage({ cost: 1 }), { generatedAt: "2026-09-18T10:00:00.000Z" }));
    await store.ingest(coldRun("run", usage({ output: 20, cost: 2 })));
    const files = async () => Object.fromEntries(await Promise.all((await readdir(directory)).sort().map(async (name) => [name, await readFile(join(directory, name), "utf8")])));
    const before = await files();
    const snapshots = await readdir(join(root, ".snapshots"));
    const result = await store.ingest(coldRun("noop", usage({ output: 5, cost: 1 })));
    assert.deepEqual({ ...result, decisions: undefined }, { written: false, hostId: "my-laptop", date: "2026-09-18", skipped: "unchanged", decisions: undefined });
    assert.deepEqual(await files(), before, "no file changed");
    assert.deepEqual(await readdir(join(root, ".snapshots")), snapshots, "no snapshot taken");
    const reverted = await store.revert("run", { hostIds: ["my-laptop"] });
    assert.deepEqual([reverted.refused, reverted.restored.length], [false, 1]);
    assert.deepEqual([...await store.readRefillHold("my-laptop")], ["2026-09-18"]);
    // A manual run that changes nothing still ends the hold; a scheduled one is held off.
    assert.equal((await store.ingest(coldRun("scheduled-2026-09-18", usage({ cost: 1 })), { scheduled: true })).skipped, "refill-hold");
    assert.equal((await store.ingest(coldRun("manual", usage({ cost: 1 })))).skipped, "unchanged");
    assert.deepEqual([...await store.readRefillHold("my-laptop")], []);
  });
});

test("a cold run with nothing new still writes an empty date and finishes an interrupted write", async () => {
  await withStore(async (store, root) => {
    assert.equal((await store.ingest(coldRun("idle", { daily: [] }))).written, true, "an idle date is stored");
    assert.equal((await store.ingest(coldRun("idle-again", { daily: [] }))).skipped, "unchanged");
    await store.ingest(coldRun("run", usage({ cost: 1 })));
    const pending = join(root, "my-laptop", "2026", "09", "18", ".pending");
    await writeFile(pending, JSON.stringify({ kind: "ingest", runId: "run", generatedAt: "2026-09-18T11:00:00.000Z", category: "cold" }));
    assert.equal((await store.ingest(coldRun("run", usage({ cost: 1 })))).written, true);
    await assert.rejects(readFile(pending), /ENOENT/);
  });
});

test("a cold run adds no empty file for a tool it reports with no rows", async () => {
  await withStore(async (store, root) => {
    await store.ingest(coldRun("run", { daily: [{ date: "2026-09-18", agent: "codex", modelBreakdowns: [] }] }));
    assert.deepEqual((await readdir(join(root, "my-laptop", "2026", "09", "18"))).filter((name) => name === "codex.json"), []);
  });
});

test("forceReplace replaces the whole tool set, leaves other files alone, and can be reverted", async () => {
  await withStore(async (store, root) => {
    const directory = join(root, "my-laptop", "2026", "09", "18");
    await store.ingest(coldRun("old", usage({ cost: 5 }, { tool: "claude", cost: 2 }), { generatedAt: "2026-09-18T10:00:00.000Z" }));
    // Not a tool file, although it is for this host and date: it names no tool.
    await writeFile(join(directory, "notes.json"), JSON.stringify({ hostId: "my-laptop", date: "2026-09-18", records: [null] }));
    const usageBefore = await stored(store);
    const result = await store.ingest(coldRun("fix", usage({ input: 50, cost: 2 })), { forceReplace: true });
    assert.deepEqual(decisionsOf(result), [["claude", "model-a", "tool-missing", "dropped", null], ["codex", "model-a", "tokens-decreased", "adopted", null]]);
    assert.deepEqual(await stored(store), [["codex", "model-a", 50, 10, 2, false]]);
    assert.deepEqual((await readdir(directory)).filter((name) => !name.startsWith("raw")).sort(), ["codex.json", "notes.json"]);
    const reverted = await store.revert("fix", { hostIds: ["my-laptop"] });
    assert.deepEqual([reverted.refused, reverted.restored.length], [false, 1]);
    assert.deepEqual(await stored(store), usageBefore);
  });
});

test("a kept row names its raw file, keeps an older archive name across merges, and keeps it from pruning", async () => {
  await withTickingStore(async (store, directory) => {
    await store.ingest(coldRun("first", usage({ cost: 5 }, { model: "model-b", cost: 2 })));
    await store.ingest(coldRun("second", usage({ output: 20, cost: 6 })));
    let file = JSON.parse(await readFile(join(directory, "codex.json"), "utf8"));
    const [archive] = await rawArchives(directory);
    assert.ok(archive, "first's raw.json is archived for its kept row");
    assert.equal(file.runId, "second");
    assert.equal(file.rawFile, "raw.json");
    assert.deepEqual(file.records.map((record: Record<string, unknown>) => [record.model, record.runId, record.rawFile]), [
      ["model-a", undefined, undefined],
      ["model-b", "first", archive],
    ]);
    // Older unreferenced archives, more than pruning keeps.
    for (let day = 1; day <= 5; day += 1) await writeFile(join(directory, `raw.2020-01-0${day}T00-00-00-000Z.json`), "{}");
    await store.ingest(coldRun("third", usage({ output: 30, cost: 7 })));
    file = JSON.parse(await readFile(join(directory, "codex.json"), "utf8"));
    assert.deepEqual(file.records[1].rawFile, archive, "the row keeps its archive name");
    assert.ok((await rawArchives(directory)).includes(archive), "a row's archive survives pruning");
    assert.equal((await rawArchives(directory)).length, 4);
    // The API never sees the provenance fields.
    for (const record of await store.readRecords("my-laptop", "2026-09-18", "2026-09-18")) {
      for (const field of ["runId", "generatedAt", "pricingMode", "rawFile"]) assert.equal(field in record, false, field);
    }
    for (const normalized of await store.readNormalizedAll("2026-09-18", "2026-09-18")) {
      for (const record of normalized.records) assert.equal("rawFile" in record, false);
    }
  });
});

const codexFile = async (directory: string) => JSON.parse(await readFile(join(directory, "codex.json"), "utf8"));
const storedRow = (file: { records: Array<Record<string, unknown>> }, model: string) => file.records.find((record) => record.model === model)!;

test("a same-identity replay with other rows archives the raw file a kept row came from", async () => {
  await withTickingStore(async (store, directory) => {
    await store.ingest(coldRun("run", usage({ cost: 5 }, { model: "model-b", cost: 2 })));
    await store.ingest(coldRun("run", usage({ output: 20, cost: 6 })));
    const [archive] = await rawArchives(directory);
    assert.ok(archive);
    assert.equal(storedRow(await codexFile(directory), "model-b").rawFile, archive);
    assert.match(await readFile(join(directory, archive), "utf8"), /model-b/);
  });
});

test("a kept row whose raw file an interrupted write never stored names none, and a retry of that write keeps its name", async (t) => {
  for (const next of ["other", "retry"]) {
    await withTickingStore(async (store, directory) => {
      await store.ingest(coldRun("first", usage({ cost: 5 })));
      const second = coldRun("second", usage({ output: 20, cost: 6 }, { model: "model-b", cost: 2 }));
      const original = fs.rename;
      const renames = t.mock.method(fs, "rename", async (from: string, to: string) => {
        if (String(to).endsWith("/raw.json")) throw new Error("rename failed");
        return original(from, to);
      });
      syncBuiltinESMExports();
      try {
        await assert.rejects(store.ingest(second), /rename failed/);
      } finally {
        renames.mock.restore();
        syncBuiltinESMExports();
      }
      if (next === "retry") {
        await store.ingest(second);
        const file = await codexFile(directory);
        assert.deepEqual([file.runId, file.rawFile, storedRow(file, "model-b").rawFile], ["second", "raw.json", undefined]);
        assert.match(await readFile(join(directory, "raw.json"), "utf8"), /model-b/);
        return;
      }
      await store.ingest(coldRun("third", usage({ output: 30, cost: 7 })));
      const kept = storedRow(await codexFile(directory), "model-b");
      assert.deepEqual([kept.runId, "rawFile" in kept], ["second", false], "first's raw.json is not its source");
      // A tool file kept whole loses the name the same way.
      await store.ingest(coldRun("fourth", usage({ tool: "claude", cost: 1 })));
      assert.equal("rawFile" in storedRow(await codexFile(directory), "model-b"), false, "and it stays unknown");
    });
  }
});

test("a kept row never takes a field it lacks from a newer run's file", async () => {
  await withStore(async (store, root) => {
    const directory = join(root, "my-laptop", "2026", "09", "18");
    await store.ingest(coldRun("first", usage({ cost: 5 }, { model: "model-b", cost: 2 })));
    await store.ingest(coldRun("second", usage({ output: 20, cost: 6 })));
    await writeFile(join(directory, "codex.json"), JSON.stringify({ ...await codexFile(directory), pricingMode: "online" }));
    await store.ingest(coldRun("third", usage({ output: 30, cost: 7 })));
    const kept = storedRow(await codexFile(directory), "model-b");
    assert.deepEqual([kept.runId, "pricingMode" in kept], ["first", false]);
  });
});

test("a linked tool file is merged like the readers show it, and an unreadable one fails a cold run", async () => {
  await withStore(async (store, root) => {
    const directory = join(root, "my-laptop", "2026", "09", "18");
    const path = join(directory, "codex.json");
    await store.ingest(coldRun("full", usage({ cost: 10 })));
    await rename(path, join(root, "moved.json"));
    await symlink(join(root, "moved.json"), path);
    assert.equal((await store.ingest(coldRun("pruned", usage({ input: 1, cost: 1 })))).skipped, "unchanged");
    assert.equal((await lstat(path)).isSymbolicLink(), true);
    await store.ingest(container(usage({ cost: 0, missing: true }), { category: "hot", runId: "offline" }));
    assert.deepEqual(await stored(store), [["codex", "model-a", 100, 10, 10, false]]);
    await rm(path);
    await mkdir(path);
    await assert.rejects(store.ingest(coldRun("pruned", usage({ tool: "claude", cost: 1 }))), /EISDIR/);
  });
});

test("a tool path that leads to a named pipe fails a cold run instead of blocking it", async () => {
  await withStore(async (store, root) => {
    const path = join(root, "my-laptop", "2026", "09", "18", "codex.json");
    await store.ingest(coldRun("full", usage({ cost: 10 })));
    const pipe = join(root, "pipe");
    execFileSync("mkfifo", [pipe]);
    await rm(path);
    await symlink(pipe, path);
    const blocked = Symbol("blocked");
    let timer: NodeJS.Timeout | undefined;
    const outcome = await Promise.race([
      store.ingest(coldRun("next", usage({ output: 20, cost: 11 }))).catch((error: Error) => error.message),
      new Promise((resolve) => { timer = setTimeout(() => resolve(blocked), 5_000); }),
    ]);
    clearTimeout(timer);
    // Free a read that did block, so a failure here does not hang the suite.
    if (outcome === blocked) await writeFile(pipe, "{}");
    assert.match(String(outcome), /codex\.json is not a regular file/);
  });
});

test("a tool file that holds another tool's usage is not merged as its own", async () => {
  await withStore(async (store, root) => {
    const directory = join(root, "my-laptop", "2026", "09", "18");
    await store.ingest(coldRun("full", usage({ cost: 10 }, { tool: "claude", model: "opus", cost: 5 })));
    await rm(join(directory, "codex.json"));
    await symlink("claude.json", join(directory, "codex.json"));
    await assert.rejects(store.ingest(coldRun("next", usage({ output: 20, cost: 11 }))), /codex\.json holds the tool "claude"/);
    assert.equal((await lstat(join(directory, "codex.json"))).isSymbolicLink(), true, "the link is left alone");
  });
});

test("a same-identity replay without a tool points that tool's file at the archive too", async () => {
  await withTickingStore(async (store, directory) => {
    await store.ingest(coldRun("run", usage({ cost: 5 }, { tool: "claude", cost: 2 })));
    await store.ingest(coldRun("run", usage({ tool: "claude", output: 20, cost: 3 })));
    const [archive] = await rawArchives(directory);
    assert.ok(archive);
    const file = await codexFile(directory);
    assert.deepEqual([file.runId, file.rawFile, file.records[0].rawFile ?? file.rawFile], ["run", archive, archive]);
    assert.match(await readFile(join(directory, archive), "utf8"), /codex/);
  });
});

test("a kept cost that leaves the row as it was is no change, so the earlier run stays revertible", async () => {
  await withStore(async (store) => {
    await store.ingest(coldRun("run", usage({ cost: 10, missing: true })));
    const result = await store.ingest(coldRun("again", usage({ cost: 0, missing: true })), { repriceHistorical: true });
    assert.equal(result.skipped, "unchanged");
    assert.deepEqual(decisionsOf(result), [["codex", "model-a", "price-only", "kept", "lost-pricing"]]);
    assert.equal((await store.revert("run", { hostIds: ["my-laptop"] })).refused, false);
  });
});

test("a higher partial cost is adopted from the run that has it", async () => {
  await withStore(async (store, root) => {
    await store.ingest(coldRun("first", usage({ cost: 1 })));
    const result = await store.ingest(coldRun("second", usage({ output: 20, cost: 3, missing: true })));
    assert.deepEqual(decisionsOf(result), [["codex", "model-a", "priced-to-unpriced", "adopted", "lost-pricing"]]);
    const file = await codexFile(join(root, "my-laptop", "2026", "09", "18"));
    assert.deepEqual([file.runId, file.records[0].costUsd, file.records[0].runId, result.archivedRawFile], ["second", 3, undefined, undefined]);
  });
});

test("forceReplace deletes absent tools whose files the merge cannot read, listed by raw.json or not", async () => {
  await withStore(async (store, root) => {
    const directory = join(root, "my-laptop", "2026", "09", "18");
    await store.ingest(coldRun("old", usage({ cost: 5 }, { tool: "claude", cost: 2 }, { tool: "hermes", cost: 1 })));
    // hermes stays from an earlier run: the next raw.json does not list it.
    await store.ingest(coldRun("next", usage({ output: 20, cost: 6 }, { tool: "claude", cost: 2 })));
    for (const tool of ["claude", "hermes"]) {
      const file = JSON.parse(await readFile(join(directory, `${tool}.json`), "utf8"));
      delete file.records[0].reasoningTokens;
      await writeFile(join(directory, `${tool}.json`), JSON.stringify(file));
    }
    // Not listed either, with a valid row and one that is no row at all.
    const hermes = JSON.parse(await readFile(join(directory, "hermes.json"), "utf8"));
    await writeFile(join(directory, "amp.json"), JSON.stringify({ ...hermes, toolId: "amp", records: [{ ...hermes.records[0], reasoningTokens: 0 }, null] }));
    await store.ingest(coldRun("fix", usage({ cost: 3 })), { forceReplace: true });
    assert.deepEqual(await stored(store), [["codex", "model-a", 100, 10, 3, false]]);
    assert.equal((await store.revert("fix", { hostIds: ["my-laptop"] })).refused, false);
    assert.deepEqual((await readdir(directory)).filter((name) => !name.startsWith("raw") && name.endsWith(".json")).sort(), ["amp.json", "claude.json", "codex.json", "hermes.json"]);
  });
});

/** Run an ingest that fails when it replaces a file: raw.json, after its tool files are in place, unless told otherwise. */
async function failAtRaw(t: TestContext, run: () => Promise<unknown>, file = "/raw.json") {
  const original = fs.rename;
  const renames = t.mock.method(fs, "rename", async (from: string, to: string) => {
    if (String(to).endsWith(file)) throw new Error("rename failed");
    return original(from, to);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(run(), /rename failed/);
  } finally {
    renames.mock.restore();
    syncBuiltinESMExports();
  }
}

test("a row of a failed same-identity retry is not credited to the raw file that lacks it", async (t) => {
  await withTickingStore(async (store, directory) => {
    await store.ingest(coldRun("run", usage({ cost: 5 })));
    await failAtRaw(t, () => store.ingest(coldRun("run", usage({ cost: 5 }, { model: "model-b", cost: 2 }))));
    await store.ingest(coldRun("next", usage({ output: 20, cost: 6 })));
    const added = storedRow(await codexFile(directory), "model-b");
    assert.deepEqual([added.runId, "rawFile" in added], ["run", false]);
  });
  // The same when the retry changed a row's amounts, and the row it left alone keeps its source.
  await withTickingStore(async (store, directory) => {
    await store.ingest(coldRun("run", usage({ cost: 5 }, { model: "model-b", cost: 2 })));
    await failAtRaw(t, () => store.ingest(coldRun("run", usage({ output: 20, cost: 6 }, { model: "model-b", cost: 2 }))));
    await store.ingest(coldRun("next", usage({ tool: "claude", cost: 1 })));
    const file = await codexFile(directory);
    const [archive] = await rawArchives(directory);
    const source = (model: string) => {
      const row = storedRow(file, model);
      return row.runId === undefined ? file.rawFile : row.rawFile;
    };
    assert.deepEqual([source("model-a"), source("model-b")], [undefined, archive]);
  });
});

test("a retry of a write that kept a cost leaves the file's raw source in place", async (t) => {
  await withTickingStore(async (store, directory) => {
    await store.ingest(coldRun("first", usage({ cost: 5 })));
    const second = coldRun("second", usage({ output: 20, cost: 0, missing: true }));
    await failAtRaw(t, () => store.ingest(second));
    await store.ingest(second);
    const file = await codexFile(directory);
    assert.deepEqual([file.runId, file.rawFile, file.records[0].runId, file.records[0].costUsd], ["second", "raw.json", "first", 5]);
    assert.ok((await rawArchives(directory)).includes(file.records[0].rawFile));
  });
});

test("a file whose cost was kept keeps the source of its tokens after a failed retry", async (t) => {
  await withTickingStore(async (store, directory) => {
    await store.ingest(coldRun("first", usage({ cost: 5 })));
    const second = usage({ output: 20, cost: 0, missing: true });
    await store.ingest(coldRun("second", second));
    // The retry brings another tool, so it writes, and fails before it replaces raw.json.
    await failAtRaw(t, () => store.ingest(coldRun("second", { daily: [...second.daily, ...usage({ tool: "claude", cost: 1 }).daily] })));
    await store.ingest(coldRun("third", usage({ tool: "claude", output: 20, cost: 2 })));
    const file = await codexFile(directory);
    assert.deepEqual([file.runId, file.records[0].runId, file.records[0].costUsd], ["second", "first", 5]);
    assert.notEqual(file.rawFile, file.records[0].rawFile);
    assert.equal(JSON.parse(await readFile(join(directory, file.rawFile), "utf8")).runId, "second");
  });
});

test("a file of another host or date fails a cold run instead of being taken over", async () => {
  for (const other of [{ hostId: "other" }, { date: "2026-09-17" }]) {
    await withStore(async (store, root) => {
      const path = join(root, "my-laptop", "2026", "09", "18", "codex.json");
      await store.ingest(coldRun("old", usage({ cost: 5 })));
      const foreign = JSON.stringify({ ...JSON.parse(await readFile(path, "utf8")), ...other });
      await writeFile(path, foreign);
      await assert.rejects(store.ingest(coldRun("next", usage({ input: 1, cost: 1 }, { model: "model-b", cost: 2 }))), /codex\.json is not for my-laptop on 2026-09-18/);
      assert.equal(await readFile(path, "utf8"), foreign);
    });
  }
});

test("a run in another timezone replaces the tools it reports, so usage that moved to another date counts once", async () => {
  await withStore(async (store) => {
    const day = (runId: string, date: string, input: number, timezone: string, cost = 1) => {
      const data = usage({ input, cost }, { tool: "claude", cost: 2 });
      return coldRun(runId, { daily: data.daily.map((entry) => ({ ...entry, date })) }, { date, timezone });
    };
    await store.ingest(day("old", "2026-09-18", 100, "UTC"));
    await store.ingest(day("old", "2026-09-19", 80, "UTC"));
    for (const [date, input] of [["2026-09-18", 130], ["2026-09-19", 50]] as const) {
      assert.equal((await store.ingest(day("moved", date, input, "America/Los_Angeles"))).written, true);
    }
    const files = await store.readNormalizedAll("2026-09-18", "2026-09-19");
    assert.deepEqual(files.map((file) => [file.date, file.toolId, file.timezone, file.records[0].inputTokens]), [
      ["2026-09-18", "claude", "America/Los_Angeles", 100],
      ["2026-09-18", "codex", "America/Los_Angeles", 130],
      ["2026-09-19", "claude", "America/Los_Angeles", 100],
      ["2026-09-19", "codex", "America/Los_Angeles", 50],
    ], "claude's equal rows move too");
    // From here on the timezone is the same, so the merge keeps what pruned logs lost.
    assert.equal((await store.ingest(day("again", "2026-09-19", 10, "America/Los_Angeles"))).skipped, "unchanged");
  });
});

test("a run in another timezone that lost its pricing keeps the stored cost only for the same tokens", async () => {
  const timezone = "America/Los_Angeles";
  for (const category of ["cold", "hot"]) {
    await withStore(async (store) => {
      await store.ingest(coldRun("old", usage({ cost: 10 })));
      const result = await store.ingest(coldRun("moved", usage({ cost: 0, missing: true }), { timezone, category }));
      assert.deepEqual(decisionsOf(result).map((decision) => decision.slice(3)), [["kept-cost", "lost-pricing"]]);
      assert.deepEqual(await stored(store), [["codex", "model-a", 100, 10, 10, true]]);
      await store.ingest(coldRun("priced", usage({ cost: 6 }), { timezone, category }));
      assert.deepEqual(await stored(store), [["codex", "model-a", 100, 10, 6, false]], "until a run prices the row");
    });
    // The $10 session is on the 19th in UTC and on the 18th in Los Angeles. Only the 18th is priced again.
    await withStore(async (store) => {
      const day = (runId: string, date: string, entry: Usage, overrides = {}) =>
        coldRun(runId, { daily: usage(entry).daily.map((item) => ({ ...item, date })) }, { date, ...overrides });
      await store.ingest(day("old", "2026-09-19", { cost: 10 }));
      await store.ingest(day("priced", "2026-09-18", { cost: 10 }, { timezone, category }));
      const result = await store.ingest(day("unpriced", "2026-09-19", { input: 1, output: 0, cost: 0, missing: true }, { timezone, category }));
      assert.deepEqual(decisionsOf(result).map((decision) => decision.slice(3)), [["adopted", "lost-pricing"]]);
      const records = await store.readRecords("my-laptop", "2026-09-18", "2026-09-19");
      assert.deepEqual(records.map((record) => [record.date, record.costUsd, record.missingPricing]), [["2026-09-18", 10, false], ["2026-09-19", 0, true]]);
    });
  }
});

test("a row that an older version parsed differently keeps its raw file, also after another tool's failed write", async (t) => {
  for (const interrupted of [false, true]) await withTickingStore(async (store, directory) => {
    await store.ingest(coldRun("old", usage({ cost: 5 })));
    // Versions before commit 8488922 read a cost written as text; this one reads it as missing.
    const raw = JSON.parse(await readFile(join(directory, "raw.json"), "utf8"));
    raw.data.daily[0].modelBreakdowns[0].cost = "5";
    await writeFile(join(directory, "raw.json"), JSON.stringify(raw));
    if (interrupted) await failAtRaw(t, () => store.ingest(coldRun("other", usage({ tool: "claude", cost: 1 }))), "/codex.json");
    await store.ingest(coldRun("next", usage({ cost: 5 }, { model: "model-b", cost: 1 })));
    const kept = storedRow(await codexFile(directory), "model-a");
    assert.deepEqual([kept.runId, kept.costUsd], ["old", 5]);
    assert.equal(JSON.parse(await readFile(join(directory, String(kept.rawFile)), "utf8")).runId, "old");
  });
});

test("another name for the same timezone keeps the merge, and moves the file to the new name", async () => {
  for (const [before, after, kept] of [["UTC", "Etc/UTC", true], ["Asia/Calcutta", "Asia/Kolkata", true], ["Europe/London", "UTC", false]] as const) {
    await withStore(async (store) => {
      await store.ingest(coldRun("old", usage({ cost: 10 }), { timezone: before }));
      await store.ingest(coldRun("pruned", usage({ input: 40, cost: 4 }), { timezone: after }));
      const [file] = await store.readNormalizedAll("2026-09-18", "2026-09-18");
      assert.deepEqual([file.timezone, file.records[0].inputTokens, file.records[0].costUsd], [after, kept ? 100 : 40, kept ? 10 : 4], `${before} to ${after}`);
    });
  }
});

test("a row with its cost and tokens from different runs keeps the raw files of both", async () => {
  await withTickingStore(async (store, directory) => {
    await store.ingest(coldRun("first", usage({ cost: 10 })));
    await store.ingest(coldRun("second", usage({ input: 120, cost: 0, missing: true })));
    await store.ingest(coldRun("third", usage({ input: 50, cost: 5 }, { model: "model-b", cost: 1 })));
    const sources = async () => {
      const kept = storedRow(await codexFile(directory), "model-a") as { inputTokens: number; costUsd: number; rawFile: string; tokenSource: { runId: string; rawFile: string } };
      const runOf = async (name: string) => JSON.parse(await readFile(join(directory, name), "utf8")).runId;
      return [kept.inputTokens, kept.costUsd, await runOf(kept.rawFile), kept.tokenSource.runId, await runOf(kept.tokenSource.rawFile)];
    };
    assert.deepEqual(await sources(), [120, 10, "first", "second", "second"]);
    // More later writes than pruning keeps archives for, some of this file and some of another tool's.
    for (let index = 1; index <= 6; index += 1) {
      await store.ingest(coldRun(`later-${index}`, usage(index % 2 ? { tool: "claude", input: index, cost: index } : { model: "model-b", input: 100 + index, cost: 1 + index })));
    }
    assert.deepEqual(await sources(), [120, 10, "first", "second", "second"], "and pruning keeps them");
    for (const record of await store.readRecords("my-laptop", "2026-09-18", "2026-09-18")) assert.equal("tokenSource" in record, false);
  });
});

test("a second failed write does not hide that a row's raw file was never stored", async (t) => {
  await withTickingStore(async (store, directory) => {
    await store.ingest(coldRun("run", usage({ cost: 1 })));
    await failAtRaw(t, () => store.ingest(coldRun("run", usage({ input: 120, cost: 2 }))));
    // Fails once its own file is in place, so its marker replaces the first one.
    await failAtRaw(t, () => store.ingest(coldRun("other", usage({ tool: "claude", cost: 1 }))), "/codex.json");
    await store.ingest(coldRun("next", usage({ tool: "claude", output: 20, cost: 2 })));
    const file = await codexFile(directory);
    assert.deepEqual([file.records[0].inputTokens, file.runId, "rawFile" in file, "rawFile" in file.records[0]], [120, "run", false, false]);
  });
});

test("forceReplace removes an unlisted link that shows usage, and an unlisted file without rows", async () => {
  await withStore(async (store, root) => {
    const directory = join(root, "my-laptop", "2026", "09", "18");
    await store.ingest(coldRun("old", usage({ cost: 5 }, { tool: "claude", cost: 2 })));
    await store.ingest(coldRun("next", usage({ output: 20, cost: 6 })));
    const moved = join(root, "moved.json");
    await rename(join(directory, "claude.json"), moved);
    await symlink(moved, join(directory, "claude.json"));
    await writeFile(join(directory, "amp.json"), JSON.stringify({ hostId: "my-laptop", date: "2026-09-18", toolId: "amp", records: null }));
    await symlink(join(root, "nowhere"), join(directory, "dangling.json"));
    await symlink("loop.json", join(directory, "loop.json"));
    await store.ingest(coldRun("fix", usage({ cost: 3 })), { forceReplace: true });
    assert.deepEqual(await stored(store), [["codex", "model-a", 100, 10, 3, false]]);
    await assert.rejects(lstat(join(directory, "amp.json")), /ENOENT/);
    assert.match(await readFile(moved, "utf8"), /claude/, "only the link is removed");
  });
});

test("forceReplace fails before it writes when a folder is in the place of a tool file", async () => {
  await withStore(async (store, root) => {
    const directory = join(root, "my-laptop", "2026", "09", "18");
    await store.ingest(coldRun("old", usage({ cost: 5 }, { tool: "claude", cost: 2 })));
    await rm(join(directory, "claude.json"));
    await mkdir(join(directory, "claude.json"));
    const before = await readFile(join(directory, "codex.json"), "utf8");
    await assert.rejects(store.ingest(coldRun("fix", usage({ cost: 3 })), { forceReplace: true }), /EISDIR/);
    assert.equal(await readFile(join(directory, "codex.json"), "utf8"), before);
    await assert.rejects(lstat(join(directory, ".pending")), /ENOENT/);
  });
});

test("a stopped run and a held date are skipped before their tool files are read", async () => {
  await withStore(async (store, root) => {
    await store.ingest(coldRun("old", usage({ cost: 1 })));
    await store.ingest(coldRun("run", usage({ output: 20, cost: 2 })));
    await store.revert("run", { hostIds: ["my-laptop"] });
    await writeFile(join(root, "my-laptop", "2026", "09", "18", "codex.json"), "not json");
    assert.equal((await store.ingest(coldRun("run", usage({ output: 20, cost: 2 })))).skipped, "run-stopped");
    assert.equal((await store.ingest(coldRun("scheduled-2026-09-18", usage({ cost: 1 })), { scheduled: true })).skipped, "refill-hold");
    await assert.rejects(store.ingest(coldRun("manual", usage({ cost: 1 }))), SyntaxError);
  });
});
