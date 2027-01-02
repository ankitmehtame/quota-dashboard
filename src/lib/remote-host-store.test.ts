import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CoveringRunUnreadError, COMMAND_LEASE_MS, COMMAND_TTL_MS, MAX_COMMAND_DELIVERIES, RemoteHostStore, type RemoteHostStoreOptions } from "./remote-host-store.js";
import { REMOTE_SCHEMA_VERSION, type IngestRequest, type RemoteCommand } from "../remote/protocol.js";

async function withStore(run: (store: RemoteHostStore, context: { directory: string; logs: string[]; advance: (milliseconds: number) => void; reopen: () => Promise<RemoteHostStore> }) => Promise<void>, maxHosts?: number, isRunStopped?: (requestId: string, hostId: string) => Promise<boolean>, runState: RemoteHostStoreOptions["runState"] = isRunStopped && (async (requestId, hostId) => await isRunStopped(requestId, hostId) ? "stopped" : "live")): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "quota-remote-hosts-"));
  let now = Date.parse("2026-09-13T12:00:00.000Z");
  const logs: string[] = [];
  const options = { directory, now: () => now, maxHosts, runState, log: (message: string) => { logs.push(message); } };
  try {
    await run(new RemoteHostStore(options), {
      directory,
      logs,
      advance: (milliseconds) => { now += milliseconds; },
      reopen: async () => { const store = new RemoteHostStore(options); await store.load(); return store; },
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

function checkIn(overrides: Partial<IngestRequest> = {}): IngestRequest {
  return { schemaVersion: REMOTE_SCHEMA_VERSION, hostId: "laptop", publisherId: "p1", sequence: 1, sentAt: "2026-09-13T12:00:00.000Z", timezone: "UTC", ...overrides };
}

const hot: RemoteCommand = { requestId: "hot-1", category: "hot", from: "2026-09-12", to: "2026-09-13", mode: "online" };
const cold: RemoteCommand = { requestId: "cold-1", category: "cold", from: "2026-08-01", to: "2026-08-31", mode: "offline" };

test("a check-in records presence, status and trigger URL, and survives a restart", async () => {
  await withStore(async (store, { reopen }) => {
    assert.equal(await store.recordContact(checkIn({ status: "error", error: "ccusage failed", triggerUrl: "http://192.168.1.5:4174/trigger" }), null), "recorded");
    const reopened = await reopen();
    const host = reopened.get("laptop")!;
    assert.equal(host.lastSeen, "2026-09-13T12:00:00.000Z");
    assert.equal(host.status, "error");
    assert.equal(host.error, "ccusage failed");
    assert.equal(host.triggerUrl, "http://192.168.1.5:4174/trigger");
    assert.equal(host.timezone, "UTC");
  });
});

test("status only moves forward within one agent process, but a new process always wins", async () => {
  await withStore(async (store) => {
    await store.recordContact(checkIn({ sequence: 5, status: "ok" }), null);
    await store.recordContact(checkIn({ sequence: 4, status: "error", error: "old" }), null);
    assert.equal(store.get("laptop")!.status, "ok");
    await store.recordContact(checkIn({ publisherId: "p2", sequence: 1, status: "online" }), null);
    assert.equal(store.get("laptop")!.status, "online");
    // A check-in without a status keeps the last one.
    await store.recordContact(checkIn({ publisherId: "p2", sequence: 2 }), null);
    assert.equal(store.get("laptop")!.status, "online");
    // A status-less acknowledgement that overtakes a status report does not make that report look stale.
    await store.recordContact(checkIn({ publisherId: "p2", sequence: 4, status: "error", error: "boom" }), null);
    await store.recordContact(checkIn({ publisherId: "p2", sequence: 6, completed: ["x"] }), null);
    await store.recordContact(checkIn({ publisherId: "p2", sequence: 5, status: "ok" }), null);
    assert.equal(store.get("laptop")!.status, "ok");
    assert.equal(store.get("laptop")!.error, null);
  });
});

test("a pricing warning changes only with a stored hot run, and survives a restart", async () => {
  const warning = "Pricing fetch failed; using cached pricing";
  await withStore(async (store, { reopen }) => {
    await store.recordContact(checkIn({ sequence: 1, status: "ok" }), null);
    const stored: string[] = [];
    const hotRun = (sequence: number, value: string | null | undefined, outcome: boolean | Error = true, publisherId = "p1", generatedAt = `2026-09-13T12:0${sequence}:00.000Z`) =>
      store.storeHotRun("laptop", { publisherId, sequence, generatedAt, ...(value === undefined ? {} : { warning: value }) }, async () => {
        if (outcome instanceof Error) throw outcome;
        stored.push(`${publisherId}:${sequence}`);
        return outcome;
      });
    assert.equal(await hotRun(2, warning), "stored");
    assert.equal(store.get("laptop")!.warning, warning);
    // Statuses never touch it, even an ok one that says null: only a stored run does.
    await store.recordContact(checkIn({ sequence: 3, status: "error", error: "boom" }), null);
    await store.recordContact(checkIn({ sequence: 4, status: "ok", warning: null }), null);
    await store.recordContact(checkIn({ publisherId: "p2", sequence: 1, status: "offline" }), null);
    assert.equal((await reopen()).get("laptop")!.warning, warning);
    // A superseded run changes nothing.
    assert.equal(await hotRun(1, null), "superseded");
    assert.equal(store.get("laptop")!.warning, warning);
    // A run whose usage failed to store, or that the usage store did not record as the hot run, leaves it.
    await assert.rejects(hotRun(3, null, new Error("disk full")));
    assert.equal(store.get("laptop")!.warning, warning);
    assert.equal(await hotRun(4, null, false), "stored");
    assert.equal(store.get("laptop")!.warning, warning);
    // A stored run without the field (an explicit offline run) keeps it; one with null (an online success) clears it.
    assert.equal(await hotRun(5, undefined), "stored");
    assert.equal(store.get("laptop")!.warning, warning);
    assert.equal(await hotRun(6, null), "stored");
    assert.equal(store.get("laptop")!.warning, null);
    assert.equal((await reopen()).get("laptop")!.warning, null);
    assert.deepEqual(stored, ["p1:2", "p1:4", "p1:5", "p1:6"]);
  });
});

test("a warning write that fails after the run is recorded still takes effect, and is saved by the next write", async () => {
  const warning = "Pricing fetch failed; using cached pricing";
  await withStore(async (store, { directory, reopen }) => {
    await store.recordContact(checkIn({ status: "ok" }), null);
    const run = { publisherId: "p1", sequence: 2, generatedAt: "2026-09-13T12:02:00.000Z", warning };
    // The usage is stored and recorded, then a directory where the host file goes makes the warning write fail.
    await assert.rejects(store.storeHotRun("laptop", run, async () => {
      await rm(join(directory, "laptop.json"));
      await mkdir(join(directory, "laptop.json"));
      return true;
    }));
    // The run is recorded, so its warning shows at once: the agent does not resend a failed hot upload.
    assert.equal(store.get("laptop")!.warning, warning);
    await rm(join(directory, "laptop.json"), { recursive: true });
    // The agent retries the same run; the usage store still holds it as the hot run.
    assert.equal(await store.storeHotRun("laptop", run, async () => true), "stored");
    assert.equal(store.get("laptop")!.warning, warning);
    assert.equal((await reopen()).get("laptop")!.warning, warning, "the retry's write saves the warning");
  });
});

test("queued commands are on disk before enqueue resolves, and survive a restart", async () => {
  await withStore(async (store, { directory, reopen }) => {
    await store.recordContact(checkIn(), null);
    assert.equal((await store.enqueue("laptop", hot)).result, "queued");
    assert.equal((await store.enqueue("laptop", hot)).result, "duplicate");
    const saved = JSON.parse(await readFile(join(directory, "laptop.json"), "utf8")) as { commands: Array<{ requestId: string }> };
    assert.deepEqual(saved.commands.map((command) => command.requestId), ["hot-1"]);
    const reopened = await reopen();
    assert.deepEqual((await reopened.lease("laptop")).map((command) => command.requestId), ["hot-1"]);
  });
});

test("a leased command is held back until its lease ends, and an acknowledgement removes it", async () => {
  await withStore(async (store, { advance }) => {
    await store.recordContact(checkIn(), null);
    await store.enqueue("laptop", cold);
    assert.deepEqual(await store.lease("laptop"), [cold]);
    assert.deepEqual(await store.lease("laptop"), []);
    advance(COMMAND_LEASE_MS.cold - 1);
    assert.deepEqual(await store.lease("laptop"), []);
    advance(1);
    assert.deepEqual(await store.lease("laptop"), [cold]);
    await store.recordContact(checkIn({ sequence: 2, completed: ["cold-1"] }), null);
    advance(COMMAND_LEASE_MS.cold);
    assert.deepEqual(await store.lease("laptop"), []);
    assert.equal(store.get("laptop")!.commands.length, 0);
  });
});

test("commands expire by category, and one that keeps failing is dropped after its last delivery", async () => {
  await withStore(async (store, { advance }) => {
    await store.recordContact(checkIn(), null);
    await store.enqueue("laptop", hot);
    await store.enqueue("laptop", cold);
    advance(COMMAND_TTL_MS.hot);
    assert.deepEqual((await store.lease("laptop")).map((command) => command.requestId), ["cold-1"]);
    for (let delivery = 1; delivery < MAX_COMMAND_DELIVERIES; delivery += 1) {
      advance(COMMAND_LEASE_MS.cold);
      assert.deepEqual((await store.lease("laptop")).map((command) => command.requestId), ["cold-1"], `delivery ${delivery + 1}`);
    }
    advance(COMMAND_LEASE_MS.cold);
    assert.deepEqual(await store.lease("laptop"), []);
    assert.equal(store.get("laptop")!.commands.length, 0);
  });
});

test("only known hosts get commands, and new hosts stop at the limit", async () => {
  await withStore(async (store) => {
    assert.equal((await store.enqueue("ghost", hot)).result, "unknown");
    assert.equal(await store.recordContact(checkIn({ hostId: "one" }), null), "recorded");
    assert.equal(await store.touch("two"), true);
    assert.equal(store.full, true);
    assert.equal(await store.recordContact(checkIn({ hostId: "three" }), null), "full");
    assert.deepEqual(store.hostIds().sort(), ["one", "two"]);
  }, 2);
});

test("unreadable or misnamed host files are skipped on load", async () => {
  await withStore(async (_store, { directory, reopen }) => {
    await writeFile(join(directory, "broken.json"), "{");
    await writeFile(join(directory, "other.json"), JSON.stringify({ hostId: "laptop", commands: [] }));
    await writeFile(join(directory, "good.json"), JSON.stringify({ hostId: "good", lastSeen: "2026-09-13T11:00:00.000Z", commands: [{ requestId: "x", category: "warm" }] }));
    const store = await reopen();
    assert.deepEqual(store.hostIds(), ["good"]);
    assert.deepEqual(store.get("good")!.commands, []);
  });
});

test("a command whose write fails is taken back out, so a retry queues it", async () => {
  await withStore(async (store, { directory }) => {
    await store.recordContact(checkIn(), null);
    // A directory where the host file goes makes the atomic rename fail.
    await rm(join(directory, "laptop.json"));
    await mkdir(join(directory, "laptop.json"));
    await assert.rejects(store.enqueue("laptop", hot));
    assert.equal(store.get("laptop")!.commands.length, 0);
    await rm(join(directory, "laptop.json"), { recursive: true });
    assert.equal((await store.enqueue("laptop", hot)).result, "queued");
  });
});

test("the same work waiting for its first delivery is not queued twice", async () => {
  await withStore(async (store, { reopen }) => {
    await store.recordContact(checkIn(), null);
    assert.equal((await store.enqueue("laptop", cold)).result, "queued");
    assert.equal((await store.enqueue("laptop", { ...cold, requestId: "cold-2" })).result, "coalesced");
    await store.lease("laptop");
    // A retry of the coalesced request is still a duplicate after the work went out, and after a restart.
    assert.equal((await store.enqueue("laptop", { ...cold, requestId: "cold-2" })).result, "duplicate");
    assert.equal((await (await reopen()).enqueue("laptop", { ...cold, requestId: "cold-2" })).result, "duplicate");
    // Once the first is out, a new request for the same range is real new work.
    assert.equal((await store.enqueue("laptop", { ...cold, requestId: "cold-3" })).result, "queued");
  });
});

test("a request learns the run its usage is written as: its own, or the queued one that covers it", async () => {
  const { stopped, isRunStopped } = stops();
  await withStore(async (store, { reopen }) => {
    await store.recordContact(checkIn(), null);
    assert.deepEqual(await store.enqueue("laptop", cold), { result: "queued", runId: "cold-1" });
    assert.deepEqual(await store.enqueue("laptop", cold), { result: "duplicate", runId: "cold-1" });
    assert.deepEqual(await store.enqueue("laptop", { ...cold, requestId: "cold-2" }), { result: "coalesced", runId: "cold-1" });
    await store.lease("laptop");
    assert.deepEqual(await (await reopen()).enqueue("laptop", { ...cold, requestId: "cold-2" }), { result: "duplicate", runId: "cold-1" }, "a retry after the work went out, and after a restart");
    stopped.add("cold-1");
    assert.deepEqual(await store.enqueue("laptop", { ...cold, requestId: "cold-2" }), { result: "queued", runId: "cold-2" }, "on its own once that run is stopped");
    assert.deepEqual(await store.enqueue("laptop", cold), { result: "stopped" });
    assert.deepEqual(await store.enqueue("ghost", cold), { result: "unknown" });
  }, undefined, isRunStopped);
});

test("a concurrent enqueue of the same command waits for the first write, and queues it if that write failed", async () => {
  await withStore(async (store, { directory }) => {
    await store.recordContact(checkIn(), null);
    await rm(join(directory, "laptop.json"));
    await mkdir(join(directory, "laptop.json"));
    const first = store.enqueue("laptop", hot);
    const second = store.enqueue("laptop", hot);
    await assert.rejects(first);
    await assert.rejects(second, "the second does not report a duplicate of a command that never reached disk");
    await rm(join(directory, "laptop.json"), { recursive: true });
    const [third, fourth] = await Promise.all([store.enqueue("laptop", hot), store.enqueue("laptop", hot)]);
    assert.deepEqual([third, fourth], [{ result: "queued", runId: "hot-1" }, { result: "duplicate", runId: "hot-1" }]);
  });
});

test("a failed write does not start the poll throttle", async () => {
  await withStore(async (store, { directory, advance }) => {
    await store.recordContact(checkIn(), null);
    advance(60_000);
    await rm(join(directory, "laptop.json"));
    await mkdir(join(directory, "laptop.json"));
    await assert.rejects(store.touch("laptop"));
    advance(1_000);
    await assert.rejects(store.touch("laptop"), "the next poll tries the write again");
  });
});

test("polls refresh lastSeen in memory every time, but write it at most once a minute", async () => {
  await withStore(async (store, { directory, advance }) => {
    await store.recordContact(checkIn(), null);
    const file = join(directory, "laptop.json");
    const written = (await stat(file)).mtimeMs;
    await new Promise((resolve) => setTimeout(resolve, 20));
    advance(15_000);
    await store.touch("laptop");
    assert.equal(store.get("laptop")!.lastSeen, "2026-09-13T12:00:15.000Z");
    assert.equal((await stat(file)).mtimeMs, written);
    advance(60_000);
    await store.touch("laptop");
    assert.equal((JSON.parse(await readFile(file, "utf8")) as { lastSeen: string }).lastSeen, "2026-09-13T12:01:15.000Z");
  });
});

test("a lease that cannot be written hands nothing out, and leaves the command due for the next poll", async () => {
  await withStore(async (store, { directory }) => {
    await store.recordContact(checkIn(), null);
    assert.equal((await store.enqueue("laptop", hot)).result, "queued");
    await rm(join(directory, "laptop.json"));
    await mkdir(join(directory, "laptop.json"));
    await assert.rejects(store.lease("laptop"));
    assert.equal(store.get("laptop")!.commands[0].deliveries, 0);
    await rm(join(directory, "laptop.json"), { recursive: true });
    assert.deepEqual((await store.lease("laptop")).map((command) => command.requestId), ["hot-1"]);
  });
});

test("a lease running alongside a failed enqueue never hands out the rejected command", async () => {
  await withStore(async (store, { directory }) => {
    await store.recordContact(checkIn(), null);
    await rm(join(directory, "laptop.json"));
    await mkdir(join(directory, "laptop.json"));
    const enqueued = store.enqueue("laptop", hot);
    const leased = store.lease("laptop");
    await assert.rejects(enqueued);
    assert.deepEqual(await leased, []);
    assert.equal(store.get("laptop")!.commands.length, 0);
  });
});

test("merging never stops, and merged work lives as long as the newest request asks", async () => {
  await withStore(async (store, { advance }) => {
    await store.recordContact(checkIn(), null);
    assert.equal((await store.enqueue("laptop", cold)).result, "queued");
    for (let index = 0; index < 40; index += 1) assert.equal((await store.enqueue("laptop", { ...cold, requestId: `again-${index}` })).result, "coalesced");
    const [only] = store.get("laptop")!.commands;
    assert.equal(store.get("laptop")!.commands.length, 1);
    assert.equal(only.aliases!.length, 16);
    assert.equal(only.aliases!.at(-1), "again-39");
    advance(COMMAND_TTL_MS.cold - 60_000);
    assert.equal((await store.enqueue("laptop", { ...cold, requestId: "late" })).result, "coalesced");
    advance(120_000);
    assert.deepEqual((await store.lease("laptop")).map((command) => command.requestId), ["cold-1"], "still queued past the first request's 7 days");
  });
});

test("two new hosts racing for the last place: only one is recorded", async () => {
  await withStore(async (store) => {
    const [first, second] = await Promise.all([store.recordContact(checkIn({ hostId: "one" }), null), store.recordContact(checkIn({ hostId: "two" }), null)]);
    assert.deepEqual([first, second].sort(), ["full", "recorded"]);
    assert.equal(store.hostIds().length, 1);
  }, 1);
});

test("a hot run older than the newest stored is not stored, within one agent process or across a restart", async () => {
  await withStore(async (store, { reopen }) => {
    await store.recordContact(checkIn(), null);
    const stored: string[] = [];
    const run = (publisherId: string, sequence: number, generatedAt: string) => store.storeHotRun("laptop", { publisherId, sequence, generatedAt }, async () => { stored.push(`${publisherId}#${sequence}`); });
    assert.equal(await run("p1", 5, "2026-09-13T11:55:00.000Z"), "stored");
    assert.equal(await run("p1", 4, "2026-09-13T11:56:00.000Z"), "superseded", "same process: the sequence decides");
    assert.equal(await (await reopen()).storeHotRun("laptop", { publisherId: "p1", sequence: 3, generatedAt: "2026-09-13T11:59:00.000Z" }, async () => undefined), "superseded", "survives a restart");
    // A late upload from the previous agent process, generated before the newest stored run.
    assert.equal(await run("p0", 99, "2026-09-13T11:50:00.000Z"), "superseded", "another process: generatedAt decides");
    assert.equal(await run("p2", 1, "2026-09-13T11:58:00.000Z"), "stored", "a newer run from a new process wins");
    assert.deepEqual(stored, ["p1#5", "p2#1"]);
    assert.equal(await store.storeHotRun("ghost", { publisherId: "p1", sequence: 9, generatedAt: "2026-09-13T12:00:00.000Z" }, async () => undefined), "unknown");
  });
});

test("a hot run whose store failed can be stored by a retry", async () => {
  await withStore(async (store) => {
    await store.recordContact(checkIn(), null);
    const hot = { publisherId: "p1", sequence: 2, generatedAt: "2026-09-13T11:59:00.000Z" };
    await assert.rejects(store.storeHotRun("laptop", hot, async () => { throw new Error("disk full"); }));
    let stored = false;
    assert.equal(await store.storeHotRun("laptop", hot, async () => { stored = true; }), "stored");
    assert.equal(stored, true);
  });
});

test("the newest-run marker is on disk before the usage it protects, and survives a restart", async () => {
  await withStore(async (store, { directory, reopen }) => {
    await store.recordContact(checkIn(), null);
    const stored: number[] = [];
    // A marker that cannot be written stores nothing, so an older run may still be stored afterwards.
    await rm(join(directory, "laptop.json"));
    await mkdir(join(directory, "laptop.json"));
    await assert.rejects(store.storeHotRun("laptop", { publisherId: "p1", sequence: 2, generatedAt: "2026-09-13T11:59:00.000Z" }, async () => { stored.push(2); }));
    assert.equal(stored.length, 0);
    await rm(join(directory, "laptop.json"), { recursive: true });
    // A usage store that fails after the marker is saved: after a restart, an older run is still refused.
    await assert.rejects(store.storeHotRun("laptop", { publisherId: "p1", sequence: 3, generatedAt: "2026-09-13T11:59:30.000Z" }, async () => { throw new Error("disk full"); }));
    const restarted = await reopen();
    assert.equal(await restarted.storeHotRun("laptop", { publisherId: "p1", sequence: 1, generatedAt: "2026-09-13T11:58:00.000Z" }, async () => { stored.push(1); }), "superseded");
    assert.equal(stored.length, 0);
  });
});

test("a stored hot run more than a minute ahead of the dashboard's clock does not block corrected runs", async () => {
  await withStore(async (store) => {
    await store.recordContact(checkIn(), null);
    // Three minutes ahead of the store's 12:00Z: the usage store and the freshness check already treat this as ahead.
    assert.equal(await store.storeHotRun("laptop", { publisherId: "p1", sequence: 1, generatedAt: "2026-09-13T12:03:00.000Z" }, async () => undefined), "stored");
    assert.equal(await store.storeHotRun("laptop", { publisherId: "p2", sequence: 1, generatedAt: "2026-09-13T11:59:30.000Z" }, async () => undefined), "stored");
  });
});

test("a stored hot run dated ahead of the dashboard's clock does not lock out corrected runs", async () => {
  await withStore(async (store) => {
    await store.recordContact(checkIn(), null);
    // The store's clock is 2026-09-13T12:00Z; this host's clock was two days ahead.
    assert.equal(await store.storeHotRun("laptop", { publisherId: "p1", sequence: 1, generatedAt: "2026-09-15T12:00:00.000Z" }, async () => undefined), "stored");
    assert.equal(await store.storeHotRun("laptop", { publisherId: "p2", sequence: 1, generatedAt: "2026-09-13T11:59:00.000Z" }, async () => undefined), "stored");
  });
});

test("a late request from the agent process that was replaced does not take over", async () => {
  await withStore(async (store, { advance }) => {
    await store.recordContact(checkIn({ publisherId: "p2", sequence: 1, sentAt: "2026-09-13T12:00:00.000Z", status: "online" }), null);
    // The previous process's offline check-in, sent before p2 started, arrives late.
    assert.equal(await store.recordContact(checkIn({ publisherId: "p1", sequence: 39, sentAt: "2026-09-13T11:59:57.000Z" }), null), "superseded");
    await store.recordContact(checkIn({ publisherId: "p1", sequence: 40, sentAt: "2026-09-13T11:59:58.000Z", status: "offline" }), null);
    assert.equal(store.get("laptop")!.status, "online");
    assert.equal(store.get("laptop")!.publisherId, "p2");
    advance(60_000);
    // A genuinely newer process still takes over.
    await store.recordContact(checkIn({ publisherId: "p3", sequence: 1, sentAt: "2026-09-13T12:01:00.000Z", status: "offline" }), null);
    assert.equal(store.get("laptop")!.status, "offline");
  });
});

test("a late request from a replaced agent process leaves the host's ingest error alone", async () => {
  await withStore(async (store) => {
    await store.recordContact(checkIn({ publisherId: "p2", sequence: 1, sentAt: "2026-09-13T12:00:00.000Z", status: "ok" }), null);
    await store.recordContact(checkIn({ publisherId: "p1", sequence: 9, sentAt: "2026-09-13T11:59:00.000Z", timezone: "Asia/Tokyo" }), "Timezone Asia/Tokyo does not match UTC");
    assert.equal(store.get("laptop")!.ingestError, null);
    assert.equal(store.get("laptop")!.status, "ok");
  });
});

test("a lease for an agent process that has since been replaced hands out nothing", async () => {
  await withStore(async (store) => {
    await store.recordContact(checkIn({ publisherId: "p1", sentAt: "2026-09-13T11:59:00.000Z" }), null);
    await store.enqueue("laptop", cold);
    await store.recordContact(checkIn({ publisherId: "p2", sentAt: "2026-09-13T12:00:00.000Z" }), null);
    assert.deepEqual(await store.lease("laptop", "p1"), []);
    assert.deepEqual((await store.lease("laptop", "p2")).map((command) => command.requestId), ["cold-1"]);
  });
});

test("after a clean offline check-in, a restarted agent is accepted even with its clock set back", async () => {
  await withStore(async (store) => {
    await store.recordContact(checkIn({ publisherId: "p1", sequence: 3, sentAt: "2026-09-13T12:00:00.000Z", status: "offline" }), null);
    assert.equal(await store.recordContact(checkIn({ publisherId: "p2", sequence: 1, sentAt: "2026-09-13T11:55:00.000Z", status: "online" }), null), "recorded");
    assert.equal(store.get("laptop")!.status, "online");
    assert.equal(store.get("laptop")!.publisherId, "p2");
    // A delayed request from the stopped process, stamped later than p2's clock reads, cannot take the host back.
    assert.equal(await store.recordContact(checkIn({ publisherId: "p1", sequence: 2, sentAt: "2026-09-13T11:59:59.000Z", status: "ok" }), null), "superseded");
    assert.equal(store.get("laptop")!.publisherId, "p2");
    assert.equal(store.get("laptop")!.status, "online");
  });
});

/** Run IDs stopped on "laptop", as a revert's markers would say; `asked` runs inside every question. */
function stops(asked: (requestId: string) => void | Promise<void> = () => undefined) {
  const stopped = new Set<string>();
  return { stopped, isRunStopped: async (requestId: string, hostId: string) => { const answer = hostId === "laptop" && stopped.has(requestId); await asked(requestId); return answer; } };
}

const ids = (store: RemoteHostStore, hostId = "laptop") => store.get(hostId)!.commands.map((command) => `${command.category}:${command.requestId}`);

test("removing a stopped run drops its cold command, delivered or not, and nothing else", async () => {
  await withStore(async (store, { reopen, directory }) => {
    await store.recordContact(checkIn(), null);
    await store.recordContact(checkIn({ hostId: "desk" }), null);
    await store.enqueue("laptop", cold);
    await store.lease("laptop");
    await store.enqueue("laptop", { ...cold, requestId: "cold-2", to: "2026-08-30" });
    await store.enqueue("laptop", { ...hot, requestId: "cold-3" });
    await store.enqueue("desk", cold);
    assert.equal(await store.removeRun("laptop", "cold-1"), true, "already delivered");
    assert.equal(await store.removeRun("laptop", "cold-2"), true, "not delivered yet");
    assert.equal(await store.removeRun("laptop", "cold-3"), false, "a hot command is not part of a cold run");
    assert.deepEqual([ids(store), ids(store, "desk")], [["hot:cold-3"], ["cold:cold-1"]]);
    assert.deepEqual(ids(await reopen()), ["hot:cold-3"]);
    // Nothing to remove: not written, and an unknown host is not created.
    const { mtimeMs } = await stat(join(directory, "laptop.json"));
    assert.equal(await store.removeRun("laptop", "cold-1"), false);
    assert.equal((await stat(join(directory, "laptop.json"))).mtimeMs, mtimeMs);
    assert.equal(await store.removeRun("ghost", "cold-1"), false);
    assert.equal(store.has("ghost"), false);
  });
});

test("a removal that cannot be written keeps the command and logs no drop, so a later one removes it", async () => {
  await withStore(async (store, { directory, logs }) => {
    await store.recordContact(checkIn(), null);
    await store.enqueue("laptop", cold);
    await rm(join(directory, "laptop.json"));
    await mkdir(join(directory, "laptop.json"));
    await assert.rejects(store.removeRun("laptop", "cold-1"));
    assert.deepEqual([ids(store), logs], [["cold:cold-1"], []]);
    await rm(join(directory, "laptop.json"), { recursive: true });
    assert.equal(await store.removeRun("laptop", "cold-1"), true);
    assert.deepEqual(logs, ["[cold] [remote] [cold-1] command dropped target=laptop reason=run-stopped"]);
  });
});

test("removing a run from several hosts tries every one and names those that failed", async () => {
  await withStore(async (store, { directory }) => {
    for (const hostId of ["desk", "laptop", "server"]) {
      await store.recordContact(checkIn({ hostId }), null);
      await store.enqueue(hostId, cold);
    }
    await rm(join(directory, "desk.json"));
    await mkdir(join(directory, "desk.json"));
    await assert.rejects(store.removeRunFrom(["desk", "laptop", "ghost"], "cold-1"), (error: Error) => /^desk \(EISDIR.*\)$/.test(error.message) && !/laptop|ghost/.test(error.message));
    assert.deepEqual([ids(store, "desk"), ids(store), ids(store, "server")], [["cold:cold-1"], [], ["cold:cold-1"]]);
  });
});

test("a stopped run's command that could not be removed is dropped instead of delivered", async () => {
  const { stopped, isRunStopped } = stops();
  await withStore(async (store, { reopen, logs, advance }) => {
    await store.recordContact(checkIn(), null);
    await store.enqueue("laptop", cold);
    await store.enqueue("laptop", { ...cold, requestId: "cold-2", to: "2026-08-30" });
    stopped.add("cold-1");
    assert.deepEqual((await store.lease("laptop")).map((command) => command.requestId), ["cold-2"]);
    assert.deepEqual(ids(await reopen()), ["cold:cold-2"]);
    assert.deepEqual(logs, ["[cold] [remote] [cold-1] command dropped target=laptop reason=run-stopped"]);
    // Stopped while out on a lease, and nothing else due: dropped when the lease runs out, on disk too.
    stopped.add("cold-2");
    assert.deepEqual(await store.lease("laptop"), []);
    assert.deepEqual(ids(store), ["cold:cold-2"]);
    advance(COMMAND_LEASE_MS.cold);
    assert.deepEqual(await store.lease("laptop"), []);
    assert.deepEqual(ids(await reopen()), []);
    await store.enqueue("laptop", { ...hot, requestId: "cold-1" });
    assert.equal((await store.lease("laptop")).length, 1, "a hot command is never stopped");
  }, undefined, isRunStopped);
});

test("commands are delivered when a stop marker cannot be read", async () => {
  let unreadable = false;
  const { isRunStopped } = stops(() => { if (unreadable) throw new Error("EIO"); });
  await withStore(async (store, { logs }) => {
    await store.recordContact(checkIn(), null);
    await store.enqueue("laptop", cold);
    await store.enqueue("laptop", hot);
    unreadable = true;
    assert.deepEqual((await store.lease("laptop")).map((command) => command.requestId), ["cold-1", "hot-1"]);
    assert.deepEqual(logs, ["[cold] [remote] [cold-1] run state not read target=laptop error=EIO"]);
  }, undefined, isRunStopped);
});

test("a cold command of a stopped run is not queued; a hot one with its ID is, and so is the run on another host", async () => {
  const { stopped, isRunStopped } = stops();
  await withStore(async (store) => {
    await store.recordContact(checkIn(), null);
    await store.recordContact(checkIn({ hostId: "desk" }), null);
    stopped.add("cold-1");
    assert.equal((await store.enqueue("laptop", cold)).result, "stopped");
    assert.deepEqual(ids(store), []);
    assert.equal((await store.enqueue("laptop", { ...hot, requestId: "cold-1" })).result, "queued");
    assert.equal((await store.enqueue("desk", cold)).result, "queued");
    assert.equal((await store.enqueue("ghost", cold)).result, "unknown");
  }, undefined, isRunStopped);
});

test("a request is never merged into a stopped run's command, nor a duplicate of it: it replaces the command", async () => {
  const { stopped, isRunStopped } = stops();
  await withStore(async (store, { reopen }) => {
    await store.recordContact(checkIn(), null);
    await store.enqueue("laptop", cold);
    assert.equal((await store.enqueue("laptop", { ...cold, requestId: "cold-2" })).result, "coalesced");
    // Stopped, and its command not removed yet.
    stopped.add("cold-1");
    assert.equal((await store.enqueue("laptop", { ...cold, requestId: "cold-2" })).result, "queued", "its own ID was merged into the stopped run");
    assert.deepEqual(ids(store), ["cold:cold-2"]);
    assert.equal((await store.enqueue("laptop", { ...cold, requestId: "cold-3" })).result, "coalesced", "into the live one");
    stopped.add("cold-2");
    assert.equal((await store.enqueue("laptop", { ...cold, requestId: "cold-4" })).result, "queued", "the same work, but only a stopped run has it");
    assert.deepEqual(ids(await reopen()), ["cold:cold-4"]);
  }, undefined, isRunStopped);
});

test("a stopped command dropped by a request that queues nothing itself is gone from disk too", async () => {
  const { stopped, isRunStopped } = stops();
  await withStore(async (store, { reopen }) => {
    await store.recordContact(checkIn(), null);
    await store.enqueue("laptop", cold);
    await store.enqueue("laptop", { ...cold, requestId: "cold-2", to: "2026-08-30" });
    stopped.add("cold-1");
    // The stopped run has the same work, and a live command the same ID.
    assert.equal((await store.enqueue("laptop", { ...cold, requestId: "cold-2" })).result, "duplicate");
    assert.deepEqual([ids(store), ids(await reopen())], [["cold:cold-2"], ["cold:cold-2"]]);
  }, undefined, isRunStopped);
});

test("an enqueue waiting behind the host's lock sees a run stopped meanwhile", async () => {
  const { stopped, isRunStopped } = stops();
  await withStore(async (store) => {
    await store.recordContact(checkIn(), null);
    let release!: () => void;
    const upload = store.withHost("laptop", () => new Promise<void>((resolve) => { release = resolve; }));
    const waiting = store.enqueue("laptop", cold);
    await new Promise((resolve) => setImmediate(resolve));
    stopped.add("cold-1");
    release();
    await upload;
    assert.equal((await waiting).result, "stopped");
    assert.deepEqual(ids(store), []);
  }, undefined, isRunStopped);
});

test("a command that passed the check just before its run was stopped is removed by the revert's removal", async () => {
  let removal: Promise<boolean> | undefined;
  // The run is stopped and its removal asked for while the enqueue holds the host, after it read "not stopped".
  const { stopped, isRunStopped } = stops((requestId) => {
    if (removal) return;
    stopped.add(requestId);
    removal = hosts.removeRun("laptop", requestId);
  });
  let hosts!: RemoteHostStore;
  await withStore(async (store) => {
    hosts = store;
    await store.recordContact(checkIn(), null);
    assert.equal((await store.enqueue("laptop", cold)).result, "queued");
    assert.equal(await removal, true);
    assert.deepEqual(ids(store), []);
  }, undefined, isRunStopped);
});

test("a run stopped while its own retry is being checked is not queued again", async () => {
  const { stopped, isRunStopped } = stops((requestId) => { if (armed) stopped.add(requestId); });
  let armed = false;
  await withStore(async (store, { reopen }) => {
    await store.recordContact(checkIn(), null);
    await store.enqueue("laptop", cold);
    await store.lease("laptop");
    // The first answer is still "not stopped"; the marker lands right after it.
    armed = true;
    assert.equal((await store.enqueue("laptop", cold)).result, "stopped");
    // Also when the queued command is already seen stopped. It stays for the revert's own removal, which waits behind
    // this, or for the next poll: refusing a request changes nothing.
    assert.equal((await store.enqueue("laptop", cold)).result, "stopped");
    assert.deepEqual([ids(store), ids(await reopen())], [["cold:cold-1"], ["cold:cold-1"]]);
  }, undefined, isRunStopped);
});

test("a request of a stopped run is refused as such when the queue cannot be written, and changes nothing", async () => {
  const { stopped, isRunStopped } = stops();
  await withStore(async (store, { directory, advance, logs }) => {
    await store.recordContact(checkIn(), null);
    await store.enqueue("laptop", cold);
    await store.enqueue("laptop", hot);
    advance(COMMAND_TTL_MS.hot);
    stopped.add("cold-1");
    const before = store.get("laptop");
    await rm(join(directory, "laptop.json"));
    await mkdir(join(directory, "laptop.json"));
    // There is a command of its run to drop and an expired hot one to prune, and neither is touched.
    assert.equal((await store.enqueue("laptop", cold)).result, "stopped");
    assert.deepEqual([store.get("laptop"), logs], [before, []]);
  }, undefined, isRunStopped);
});

test("an expired command's unreadable stop marker blocks nothing", async () => {
  let unreadable = false;
  const { isRunStopped } = stops((requestId) => { if (unreadable && requestId === "cold-1") throw new Error("ENOTDIR"); });
  await withStore(async (store, { advance }) => {
    await store.recordContact(checkIn(), null);
    await store.enqueue("laptop", cold);
    advance(COMMAND_TTL_MS.cold);
    unreadable = true;
    assert.equal((await store.enqueue("laptop", { ...cold, requestId: "cold-2" })).result, "queued", "the same work");
    assert.deepEqual(ids(store), ["cold:cold-2"]);
  }, undefined, isRunStopped);
});

test("a clock set back during the check does not keep a stopped run's expired command", async () => {
  let setBack: (() => void) | null = null;
  const { stopped, isRunStopped } = stops(() => { setBack?.(); setBack = null; });
  await withStore(async (store, { advance }) => {
    await store.recordContact(checkIn(), null);
    await store.enqueue("laptop", cold);
    stopped.add("cold-1");
    advance(COMMAND_TTL_MS.cold);
    setBack = () => advance(-1);
    assert.equal((await store.enqueue("laptop", { ...cold, requestId: "cold-2" })).result, "queued", "the same work");
    assert.deepEqual(ids(store), ["cold:cold-2"]);
  }, undefined, isRunStopped);
});

test("a stop marker that cannot be read blocks only the requests that match its command", async () => {
  let unreadable = false;
  const { isRunStopped } = stops((requestId) => { if (unreadable && requestId === "cold-1") throw new Error("ENOTDIR"); });
  await withStore(async (store) => {
    await store.recordContact(checkIn(), null);
    await store.enqueue("laptop", cold);
    unreadable = true;
    assert.equal((await store.enqueue("laptop", hot)).result, "queued");
    assert.equal((await store.enqueue("laptop", { ...cold, requestId: "cold-2", to: "2026-08-30" })).result, "queued", "other work");
    await assert.rejects(store.enqueue("laptop", { ...cold, requestId: "cold-3" }), /ENOTDIR/, "the same work");
    assert.deepEqual(ids(store), ["cold:cold-1", "hot:hot-1", "cold:cold-2"]);
  }, undefined, isRunStopped);
});

test("a request covered by a run that is stopped before that is saved is queued on its own", async () => {
  for (const removes of [true, false]) for (const merged of [false, true]) {
    let hosts!: RemoteHostStore;
    let armed = false;
    let removal: Promise<boolean> | undefined;
    // The marker lands right after the request read "not stopped", and the revert's removal waits behind the request.
    const { stopped, isRunStopped } = stops((requestId) => {
      if (!armed || requestId !== "cold-1") return;
      armed = false;
      stopped.add("cold-1");
      if (removes) removal = hosts.removeRun("laptop", "cold-1");
    });
    await withStore(async (store, { reopen }) => {
      hosts = store;
      await store.recordContact(checkIn(), null);
      await store.enqueue("laptop", cold);
      // Merged before: the request is a retry, so it is a duplicate rather than merged now.
      if (merged) assert.equal((await store.enqueue("laptop", { ...cold, requestId: "cold-2" })).result, "coalesced");
      armed = true;
      assert.equal((await store.enqueue("laptop", { ...cold, requestId: "cold-2" })).result, "queued");
      await removal;
      assert.deepEqual([ids(store), ids(await reopen())], [["cold:cold-2"], ["cold:cold-2"]]);
    }, undefined, isRunStopped);
  }
});

test("a request whose covering run cannot be checked again fails, and a retry settles it", async () => {
  for (const reverted of [false, true]) {
    let asked = 0;
    const { stopped, isRunStopped } = stops((requestId) => {
      if (requestId !== "cold-1") return;
      asked += 1;
      // The marker, if any, lands right after the first answer; the second one cannot be read.
      if (asked === 1 && reverted) stopped.add("cold-1");
      if (asked === 2) throw new Error("EIO");
    });
    await withStore(async (store) => {
      await store.recordContact(checkIn(), null);
      await store.enqueue("laptop", cold);
      stopped.clear();
      asked = 0;
      await assert.rejects(store.enqueue("laptop", { ...cold, requestId: "cold-2" }), (error) => error instanceof CoveringRunUnreadError && error.runId === "cold-1" && /EIO/.test(error.message));
      if (reverted) assert.equal(await store.removeRun("laptop", "cold-1"), true);
      assert.equal((await store.enqueue("laptop", { ...cold, requestId: "cold-2" })).result, reverted ? "queued" : "duplicate");
      assert.deepEqual(ids(store), [reverted ? "cold:cold-2" : "cold:cold-1"]);
    }, undefined, isRunStopped);
  }
});

test("one answer that a run is stopped is enough to refuse its request, but not a hot one with its ID", async () => {
  let asked = 0;
  const { stopped, isRunStopped } = stops(() => { asked += 1; if (asked === 2) throw new Error("EIO"); });
  await withStore(async (store) => {
    await store.recordContact(checkIn(), null);
    await store.enqueue("laptop", cold);
    stopped.add("cold-1");
    asked = 0;
    assert.equal((await store.enqueue("laptop", cold)).result, "stopped");
    asked = 0;
    assert.equal((await store.enqueue("laptop", { ...hot, requestId: "cold-1" })).result, "queued");
    assert.deepEqual(ids(store), ["hot:cold-1"]);
  }, undefined, isRunStopped);
});

test("a request merged into a run that was delivered and then stopped is queued on its own when retried", async () => {
  const { stopped, isRunStopped } = stops();
  await withStore(async (store) => {
    await store.recordContact(checkIn(), null);
    await store.enqueue("laptop", cold);
    await store.enqueue("laptop", { ...cold, requestId: "cold-2" });
    await store.lease("laptop");
    assert.equal((await store.enqueue("laptop", { ...cold, requestId: "cold-2" })).result, "duplicate");
    stopped.add("cold-1");
    assert.equal((await store.enqueue("laptop", { ...cold, requestId: "cold-2" })).result, "queued");
    assert.deepEqual((await store.lease("laptop")).map((command) => command.requestId), ["cold-2"]);
  }, undefined, isRunStopped);
});

test("a request of a stopped run is refused even if a matching command's stop marker cannot be read", async () => {
  const { stopped, isRunStopped } = stops((requestId) => { if (unreadable && requestId === "cold-1") throw new Error("ENOTDIR"); });
  let unreadable = false;
  await withStore(async (store) => {
    await store.recordContact(checkIn(), null);
    await store.enqueue("laptop", cold);
    unreadable = true;
    await assert.rejects(store.enqueue("laptop", { ...cold, requestId: "cold-2" }), /ENOTDIR/);
    stopped.add("cold-2");
    assert.equal((await store.enqueue("laptop", { ...cold, requestId: "cold-2" })).result, "stopped");
    assert.deepEqual(ids(store), ["cold:cold-1"]);
  }, undefined, isRunStopped);
});

test("an enqueue that cannot tell whether a run is stopped fails and changes nothing", async () => {
  let failing: string | null = null;
  const { isRunStopped } = stops((requestId) => { if (requestId === failing) throw new Error("EIO"); });
  await withStore(async (store) => {
    await store.recordContact(checkIn(), null);
    await store.enqueue("laptop", cold);
    for (const unreadable of ["cold-1", "cold-2"]) {
      failing = unreadable;
      await assert.rejects(store.enqueue("laptop", { ...cold, requestId: "cold-2" }), /EIO/);
      assert.deepEqual([ids(store), store.get("laptop")!.commands[0].aliases], [["cold:cold-1"], undefined]);
    }
    failing = null;
    assert.equal((await store.enqueue("laptop", { ...cold, requestId: "cold-2" })).result, "coalesced");
  }, undefined, isRunStopped);
});

test("a run about to be stopped keeps its command and is handed out, but takes no new work and covers no other request", async () => {
  const stopping = new Set<string>();
  await withStore(async (store) => {
    await store.recordContact(checkIn(), null);
    const queued = () => store.get("laptop")!.commands.map(({ requestId, aliases }) => [requestId, aliases ?? []]);
    await store.enqueue("laptop", cold);
    assert.deepEqual(await store.enqueue("laptop", { ...cold, requestId: "joined" }), { result: "coalesced", runId: "cold-1" });
    stopping.add("cold-1");
    assert.deepEqual(await store.enqueue("laptop", cold), { result: "stopping" });
    // Merged into it before: a retry is queued on its own now, and the next one finds it there.
    assert.deepEqual(await store.enqueue("laptop", { ...cold, requestId: "joined" }), { result: "queued", runId: "joined" });
    assert.deepEqual(await store.enqueue("laptop", { ...cold, requestId: "late" }), { result: "coalesced", runId: "joined" });
    assert.deepEqual(queued(), [["cold-1", []], ["joined", ["late"]]]);
    // The revert is abandoned: the run goes on, and the retry is still where it was queued.
    stopping.clear();
    assert.deepEqual(await store.enqueue("laptop", { ...cold, requestId: "joined" }), { result: "duplicate", runId: "joined" });
    stopping.add("cold-1");
    assert.deepEqual((await store.lease("laptop")).map((command) => command.requestId), ["cold-1", "joined"]);
  }, undefined, undefined, async (requestId) => stopping.has(requestId) ? "stopping" : "live");
});

test("a run about to be stopped is refused also with nothing queued, and one whose revert starts while a request is merged into it does not keep it", async () => {
  const stopping = new Set(["not-queued"]);
  await withStore(async (store) => {
    await store.recordContact(checkIn(), null);
    assert.deepEqual(await store.enqueue("laptop", { ...cold, requestId: "not-queued" }), { result: "stopping" });
    await store.enqueue("laptop", cold);
    assert.deepEqual(await store.enqueue("laptop", { ...cold, requestId: "merging" }), { result: "queued", runId: "merging" });
    assert.deepEqual(store.get("laptop")!.commands.map(({ requestId, aliases }) => [requestId, aliases ?? []]), [["cold-1", []], ["merging", []]]);
  }, undefined, undefined, async (requestId) => {
    const state = stopping.has(requestId) ? "stopping" : "live";
    // Asked last before the merge: the revert is journaled right after.
    if (requestId === "merging") stopping.add("cold-1");
    return state;
  });
});

test("hasActiveColdCommand reports only live cold commands, ignoring hot, expired and exhausted ones", async () => {
  await withStore(async (store, { advance }) => {
    await store.recordContact(checkIn(), null);
    assert.equal(store.hasActiveColdCommand("unknown", "cold-1"), false);
    assert.equal(store.hasActiveColdCommand("laptop", "cold-1"), false);

    // A hot command with the same ID does not count as an active cold command.
    await store.enqueue("laptop", { requestId: "same-id", category: "hot", from: "2026-09-01", to: "2026-09-01", mode: "online" });
    assert.equal(store.hasActiveColdCommand("laptop", "same-id"), false);

    // Live cold command: active while queued and while leased.
    await store.enqueue("laptop", { ...cold, requestId: "cold-live" });
    assert.equal(store.hasActiveColdCommand("laptop", "cold-live"), true);

    // Exhaust deliveries and advance past the last lease.
    for (let i = 0; i < MAX_COMMAND_DELIVERIES; i++) {
      assert.equal((await store.lease("laptop")).some((c) => c.requestId === "cold-live"), true);
      assert.equal(store.hasActiveColdCommand("laptop", "cold-live"), true, "active during lease");
      advance(COMMAND_LEASE_MS.cold + 1);
    }
    assert.equal(store.hasActiveColdCommand("laptop", "cold-live"), false, "inactive once delivery limit and lease passed");

    // Expired cold command is inactive even before lazy prune runs.
    await store.enqueue("laptop", { ...cold, requestId: "cold-exp" });
    assert.equal(store.hasActiveColdCommand("laptop", "cold-exp"), true);
    advance(COMMAND_TTL_MS.cold);
    assert.equal(store.hasActiveColdCommand("laptop", "cold-exp"), false, "inactive once expired");
  });
});

test("a new host's first backfill is queued once, also when asked for together and after a restart", async () => {
  await withStore(async (store, { reopen }) => {
    assert.equal(await store.queueFirstBackfill("laptop", cold, "p1"), false, "a host that never checked in gets none");
    await store.recordContact(checkIn(), null);
    const pending = await reopen();
    assert.equal(pending.get("laptop")!.historyPending, true, "a restart before it is queued does not lose it");
    assert.deepEqual(await Promise.all([pending.queueFirstBackfill("laptop", cold, "p1"), pending.queueFirstBackfill("laptop", { ...cold, requestId: "cold-2" }, "p1")]), [true, false]);
    assert.deepEqual(await pending.lease("laptop"), [cold]);
    await pending.recordContact(checkIn({ sequence: 2, completed: ["cold-1"] }), null);
    const done = await reopen();
    assert.equal(await done.queueFirstBackfill("laptop", cold, "p1"), false);
    assert.deepEqual(done.get("laptop")!.commands, []);
  });
});

test("a host first seen through a poll is new; one saved before first backfills existed is not", async () => {
  await withStore(async (store, { directory, reopen }) => {
    await store.touch("polled");
    await store.recordContact(checkIn({ hostId: "polled" }), null);
    assert.equal(await store.queueFirstBackfill("polled", cold, "p1"), true);
    await writeFile(join(directory, "old.json"), JSON.stringify({ hostId: "old", lastSeen: "2026-09-01T00:00:00.000Z", commands: [] }));
    assert.equal(await (await reopen()).queueFirstBackfill("old", cold, "p1"), false);
  });
});

test("a first backfill that could not be saved stays pending", async () => {
  await withStore(async (store, { directory }) => {
    await store.recordContact(checkIn(), null);
    const file = join(directory, "laptop.json");
    await rm(file);
    await mkdir(file);
    await assert.rejects(store.queueFirstBackfill("laptop", cold, "p1"));
    await rm(file, { recursive: true });
    assert.equal(await store.queueFirstBackfill("laptop", cold, "p1"), true);
  });
});

test("a host that had usage stored before its first check-in is not new", async () => {
  const directory = await mkdtemp(join(tmpdir(), "quota-remote-hosts-"));
  try {
    const store = new RemoteHostStore({ directory, hasStoredUsage: async (hostId) => hostId === "from-mqtt" });
    for (const hostId of ["from-mqtt", "laptop"]) await store.recordContact(checkIn({ hostId }), null);
    assert.equal(await store.queueFirstBackfill("from-mqtt", cold, "p1"), false);
    assert.equal(await store.queueFirstBackfill("laptop", cold, "p1"), true);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a first backfill is never merged with an identical manual one, so reverting that one does not lose it", async () => {
  for (const manualFirst of [true, false]) {
    await withStore(async (store, { reopen }) => {
      await store.recordContact(checkIn(), null);
      if (manualFirst) await store.enqueue("laptop", cold);
      assert.equal(await store.queueFirstBackfill("laptop", { ...cold, requestId: "first" }, "p1"), true);
      const reopened = await reopen();
      if (!manualFirst) assert.deepEqual(await reopened.enqueue("laptop", cold), { result: "queued", runId: "cold-1" });
      await reopened.removeRun("laptop", "cold-1");
      assert.deepEqual((await reopened.lease("laptop")).map((command) => command.requestId), ["first"]);
    });
  }
});

test("a host whose stored usage cannot be read still checks in, without a first backfill", async () => {
  const directory = await mkdtemp(join(tmpdir(), "quota-remote-hosts-"));
  const logs: string[] = [];
  try {
    const store = new RemoteHostStore({ directory, hasStoredUsage: async () => { throw new Error("EACCES"); }, log: (message) => { logs.push(message); } });
    assert.equal(await store.recordContact(checkIn(), null), "recorded");
    assert.equal(await store.touch("polled"), true);
    assert.equal(await store.queueFirstBackfill("laptop", cold, "p1"), false);
    assert.match(logs.join("\n"), /target=laptop reason=stored-usage-unreadable/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("cold commands wait, without using a delivery, while the host's timezone is not the controller's", async () => {
  const directory = await mkdtemp(join(tmpdir(), "quota-remote-hosts-"));
  const open = async (timezone: string) => { const store = new RemoteHostStore({ directory, timezone }); await store.load(); return store; };
  try {
    const before = await open("UTC");
    await before.recordContact(checkIn(), null);
    await before.enqueue("laptop", cold);
    await before.enqueue("laptop", hot);
    // The controller restarts in another timezone, and the host polls before it checks in again.
    const moved = await open("Asia/Tokyo");
    assert.deepEqual(await moved.lease("laptop"), [hot]);
    assert.equal(moved.get("laptop")!.commands.find((command) => command.category === "cold")!.deliveries, 0);
    assert.deepEqual(await (await open("UTC")).lease("laptop"), [cold]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("only the host's current agent process, in the controller's timezone, gets the first backfill queued", async () => {
  const directory = await mkdtemp(join(tmpdir(), "quota-remote-hosts-"));
  try {
    const store = new RemoteHostStore({ directory, timezone: "UTC" });
    await store.recordContact(checkIn(), null);
    await store.recordContact(checkIn({ publisherId: "p2", sentAt: "2026-09-13T12:01:00.000Z", timezone: "Asia/Tokyo" }), "Timezone Asia/Tokyo does not match UTC");
    assert.equal(await store.queueFirstBackfill("laptop", cold, "p1"), false, "replaced");
    assert.equal(await store.queueFirstBackfill("laptop", cold, "p2"), false, "other timezone");
    assert.equal(store.get("laptop")!.historyPending, true);
    await store.recordContact(checkIn({ publisherId: "p2", sequence: 2, sentAt: "2026-09-13T12:02:00.000Z" }), null);
    await store.recordContact(checkIn({ publisherId: "p2", sequence: 4, sentAt: "2026-09-13T12:04:00.000Z", status: "offline" }), null);
    // A hot upload sent before the check-out, and received after it.
    await store.recordContact(checkIn({ publisherId: "p2", sequence: 3, sentAt: "2026-09-13T12:03:00.000Z", status: "ok" }), null);
    assert.equal(await store.queueFirstBackfill("laptop", cold, "p2"), false, "checked out");
    await store.recordContact(checkIn({ publisherId: "p3", sentAt: "2026-09-13T12:05:00.000Z" }), null);
    assert.equal(await store.queueFirstBackfill("laptop", cold, "p3"), true);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
