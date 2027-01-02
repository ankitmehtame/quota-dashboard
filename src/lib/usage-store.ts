import { createHash, randomUUID } from "node:crypto";
import { chmod, copyFile, link, lstat, mkdir, readFile, readdir, readlink, rename, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { DEFAULT_ROLLING_DAYS, rollingDateRange } from "../remote/ccusage.js";
import { sanitizeHostId } from "../remote/protocol.js";
import { parseCcusage, type UsageRecord } from "./usage.js";
import { aggregateByModel, costsEqual, mergeDayUsage, sameTokens, type MergedUsageRow, type UsageMergeDecision } from "./usage-merge.js";
import { isUsageSourceId, normalizeUsageToolId } from "./usage-source-id.js";
export { normalizeUsageToolId } from "./usage-source-id.js";

const MAX_ID_LENGTH = 128;
const MAX_RAW_ARCHIVES = 3;
const RAW_ARCHIVE_NAME = /^raw\.\d{4}-.+\.json$/;
/** Metadata of the date's latest hot run. A later cold run can replace raw.json, so freshness reads this first. */
const HOT_SNAPSHOT_FILE = "raw.hot.json";
/** Per host: the newest hot run whose dates are all stored. Freshness comes from this file, not from one date. */
const HOT_RUN_FILE = "hot-run.json";
/** A hot run covers yesterday and today. A longer range is malformed, and such a run is never recorded. */
const MAX_HOT_RUN_DAYS = 31;

export type RawUsageContainer = {
  schemaVersion: number;
  hostId: string;
  date: string;
  timezone: string;
  category: string;
  runId: string;
  generatedAt: string;
  range?: { from: string; to: string };
  ccusageVersion?: string;
  data: unknown;
};

export type NormalizedToolUsage = {
  schemaVersion: number;
  hostId: string;
  date: string;
  timezone: string;
  category: string;
  runId: string;
  generatedAt: string;
  range?: { from: string; to: string };
  ccusageVersion?: string;
  toolId: string;
  /** The raw file that produced this normalized record. Absent when an interrupted write never stored it. */
  rawFile?: string;
  records: UsageRecord[];
};

/**
 * Where a row kept by a merge came from, when that is not the run its file names: the run, and the raw file it was read
 * from (`raw.json` while that is still the run's, else the archive of it, or none when an interrupted write never stored
 * it). A row whose cost was kept while its tokens are newer names the source of its cost here, and that of its tokens in
 * `tokenSource`. Only in the files: `readNormalized` drops these fields, so they never reach the API.
 */
export type RowProvenance = { runId?: string; generatedAt?: string; pricingMode?: string; rawFile?: string };

const PROVENANCE_FIELDS = ["runId", "generatedAt", "pricingMode", "rawFile"] as const;

function withoutProvenance(record: UsageRecord): UsageRecord {
  const copy: Record<string, unknown> = { ...record };
  for (const field of [...PROVENANCE_FIELDS, "tokenSource"]) delete copy[field];
  return copy as UsageRecord;
}

/** Metadata of a persisted run, without its usage data. */
export type StoredRunSnapshot = {
  hostId: string;
  date: string;
  timezone: string;
  category: string;
  generatedAt: string;
  range?: { from: string; to: string };
  /** When the host last ran anything for this date. A cold run can be newer than the hot run described above. */
  lastGeneratedAt: string;
};

/** A hot run whose every date is stored. Written once the run's last date lands, so it never describes a partial run. */
export type StoredHotRun = {
  hostId: string;
  timezone: string;
  runId: string;
  /** The newest `generatedAt` among the run's dates. */
  generatedAt: string;
  range: { from: string; to: string };
};

const DAY_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_SNAPSHOT_FINISHED_AGE_MS = 7 * DAY_MS;
export const DEFAULT_SNAPSHOT_MANUAL_MAX_AGE_DAYS = 30;
export const DEFAULT_SNAPSHOT_MAX_MANUAL_RUNS = 50;
export const DEFAULT_SNAPSHOT_MAX_SCHEDULED_RUNS = 14;
export const DEFAULT_SNAPSHOT_TOMBSTONE_DAYS = 30;

export type SnapshotRetentionOptions = {
  /** Minimum age of a host part's `lastWriteAt` before it counts as finished. Default: 7 days (`COMMAND_TTL_MS.cold`). */
  finishedAgeMs?: number;
  /** Maximum age of a finished manual run before its finished parts are pruned. Default: 30 days. */
  manualMaxAgeMs?: number;
  /** Maximum number of finished manual runs to keep. Default: 50. */
  maxManualRuns?: number;
  /** Maximum number of finished scheduled runs to keep. Default: 14. */
  maxScheduledRuns?: number;
  /** How long to keep tombstones and reverted host records after `prunedAt` or `revertedAt`. Default: 30 days. */
  tombstoneMaxAgeMs?: number;
};

type ResolvedSnapshotRetention = {
  finishedAgeMs: number;
  manualMaxAgeMs: number;
  maxManualRuns: number;
  maxScheduledRuns: number;
  tombstoneMaxAgeMs: number;
};

function resolveSnapshotRetention(options?: SnapshotRetentionOptions): ResolvedSnapshotRetention {
  const nonNegativeMs = (value: number | undefined, fallback: number) => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback;
  const nonNegativeInt = (value: number | undefined, fallback: number) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : fallback;
  return {
    finishedAgeMs: nonNegativeMs(options?.finishedAgeMs, DEFAULT_SNAPSHOT_FINISHED_AGE_MS),
    manualMaxAgeMs: nonNegativeMs(options?.manualMaxAgeMs, DEFAULT_SNAPSHOT_MANUAL_MAX_AGE_DAYS * DAY_MS),
    maxManualRuns: nonNegativeInt(options?.maxManualRuns, DEFAULT_SNAPSHOT_MAX_MANUAL_RUNS),
    maxScheduledRuns: nonNegativeInt(options?.maxScheduledRuns, DEFAULT_SNAPSHOT_MAX_SCHEDULED_RUNS),
    tombstoneMaxAgeMs: nonNegativeMs(options?.tombstoneMaxAgeMs, DEFAULT_SNAPSHOT_TOMBSTONE_DAYS * DAY_MS),
  };
}

export type UsageStoreOptions = {
  dataRoot: string;
  /** Used for archive names and to judge hot runs from a clock that ran ahead. Injecting it keeps tests deterministic. */
  now?: () => Date;
  log?: (message: string) => void;
  /**
   * The wait before replaying a revert that threw, doubled after each failed replay up to REVERT_REPLAY_MAX_DELAY_MS.
   * Default REVERT_REPLAY_DELAY_MS.
   */
  revertReplayDelayMs?: number;
  /**
   * Called by every revert attempt once the run's stop markers are on disk and before any date changes, to remove what
   * is still queued for the run on these hosts. An attempt that fails before it gets to the dates calls it too, for the
   * hosts whose marker is there. No lock of the store is held. A failure is logged and the revert goes on: the stop
   * marker already keeps out whatever the run still sends.
   */
  onRunStopped?: (runId: string, hostIds: string[]) => Promise<void>;
  /**
   * Called after every ingest, revert or replay that changed a date's usage files, one that failed partway included,
   * with `revision` already raised. A revert that fails before its first change may call it too. A date's lock may be
   * held: it must not wait for this store, and must not throw.
   */
  onChange?: () => void;
  /**
   * True while the local queue or RemoteHostStore still holds a live cold command for `runId` on `hostId`. Called
   * synchronously under the snapshot lock during pruning, so it must not wait on any lock or I/O.
   */
  hasActiveCommand?: (runId: string, hostId: string) => boolean;
  /**
   * Serialize snapshot retirement for `hostId` against cold command admission for that host. Called under the snapshot
   * lock, so it must never wait on a date lock or a host transaction lock (see RemoteHostStore.withAdmission).
   */
  withCommandAdmission?: <T>(hostId: string, run: () => Promise<T>) => Promise<T>;
  /**
   * The oldest calendar date (YYYY-MM-DD) still inside the rolling window for `hostId` at `now`. Refill holds older
   * than this date are removed during snapshot pruning. Defaults to `DEFAULT_ROLLING_DAYS` ending at `now` in UTC.
   */
  holdWindowStart?: (hostId: string, now: Date) => string;
  /** Retention limits for `.snapshots` pruning. */
  snapshotRetention?: SnapshotRetentionOptions;
};

/** The wait before the next replay after `attempts` failed ones in a row: `base`, doubled each time, at most the cap. */
export function revertReplayDelay(base: number, attempts: number): number {
  return Math.min(base * 2 ** Math.max(0, attempts - 1), REVERT_REPLAY_MAX_DELAY_MS);
}

/** The first wait before replaying a revert that threw. */
export const REVERT_REPLAY_DELAY_MS = 30_000;
/** The longest wait between replays. */
export const REVERT_REPLAY_MAX_DELAY_MS = 30 * 60_000;

export type IngestOptions = {
  /**
   * Skip the write when the date already holds usage generated after this time (ms since the epoch), so an upload that
   * arrives late cannot replace newer usage. Snapshots stamped more than a minute ahead of the store's clock are left out
   * of the comparison (see newestStoredAt). Checked under the date lock, so no other write can land in between.
   */
  skipIfStoredAfter?: number;
  /**
   * False keeps a hot ingest from recording its run (see commitHotRun). For an upload whose earlier date failed: a later
   * date could otherwise find every date holding the run (the failed one from an earlier attempt) and record it,
   * clearing the host's error although the upload failed.
   */
  recordHotRun?: boolean;
  /**
   * True for a scheduled cold run (the local scheduler's, or a remote `scheduled-<date>` run). Such a run takes no
   * snapshot of a date that held no usage before it, so routine backfills do not fill `.snapshots`.
   */
  scheduled?: boolean;
  /**
   * Replace the date's whole tool set with the run's, deleting the tool files it does not have, instead of merging.
   * For a decrease that is right (a timezone or double-count fix, a duplicated tool). The cold snapshot is still taken.
   */
  forceReplace?: boolean;
  /** Let a cold run replace the cost of a row whose tokens did not change (`price-only`). */
  repriceHistorical?: boolean;
};

export type IngestResult = {
  written: boolean;
  /**
   * Why nothing was written: newer usage is stored (`skipIfStoredAfter`), the run was stopped by a revert, or the date
   * is held against a scheduled refill after a revert, or a cold run would change nothing that is stored (`unchanged`).
   */
  skipped?: "newer-usage-stored" | "run-stopped" | "refill-hold" | "unchanged";
  hostId?: string;
  date?: string;
  toolIds?: string[];
  archivedRawFile?: string;
  /** True when this ingest completed a hot run and recorded it as the host's newest. */
  hotRunRecorded?: boolean;
  /** What the merge did with each tool and model, for a write and for a cold run skipped as `unchanged`. */
  decisions?: UsageMergeDecision[];
};

/**
 * `<date folder>/.pending` marks a write in progress. An ingest writes it before its first change to the folder and
 * removes it after its last rename. One left behind means the write it names was interrupted partway, or finished but
 * could not remove it (logged). The files cannot tell those two apart: a hot write whose last rename (raw.hot.json)
 * failed leaves a raw.json that matches the marker. A revert (a later change) writes its own. The name does not end in .json, so readers of usage files never see it.
 */
const PENDING_FILE = ".pending";
/** How far ahead of the store's clock a stored snapshot may be stamped and still count as newer usage. */
const STORED_AHEAD_TOLERANCE_MS = 60_000;

export type PendingMarker =
  /**
   * `category` tells a cold write from a hot one with the same run ID. Markers written before it existed have none.
   * `snapshotCaptured` marks a scheduled cold write that took a snapshot, so a retry after tombstone expiry knows it
   * was previously captured while pre-upgrade uncaptured scheduled writes (without the flag) keep their legacy behavior.
   */
  | { kind: "ingest"; runId: string; generatedAt: string; category?: string; snapshotCaptured?: true }
  | { kind: "revert"; runId: string }
  /**
   * Left by abandonRevert in place of the revert's own marker: the date may mix what that revert found with what it
   * restored, which no check of raw.json can see. It does not make the date busy. Like an interrupted ingest's marker,
   * it makes the date conflict for every revert until a write replaces it, and a forced one saves it with the date.
   * `plain`: the revert was neither forced nor an undo run's, so the mix holds only the run's own write and what the run
   * captured, and that run (only) may still be reverted over it without force.
   */
  | { kind: "abandoned"; runId: string; plain?: true };

/** An ingest for a date that a revert is restoring. It fails at once instead of waiting; the caller retries later. */
export class DateBusyError extends Error {
  constructor(readonly hostId: string, readonly date: string, readonly runId: string) {
    super(`Usage for ${hostId} on ${date} is being reverted (run ${runId}); try again later`);
    this.name = "DateBusyError";
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isCalendarDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function scheduledNamedDate(runId: string): string | null {
  const match = /^scheduled-(\d{4}-\d{2}-\d{2})$/.exec(runId);
  return match && isCalendarDate(match[1]) ? match[1] : null;
}

function assertText(value: unknown, name: string): asserts value is string {
  if (typeof value !== "string" || value.trim().length === 0 || value.length > MAX_ID_LENGTH) {
    throw new Error(`${name} must be a non-empty string no longer than ${MAX_ID_LENGTH} characters`);
  }
}

function validateTimezone(value: unknown): asserts value is string {
  assertText(value, "timezone");
  try {
    new Intl.DateTimeFormat("en-CA", { timeZone: value }).format();
  } catch {
    throw new Error(`Invalid timezone: ${value}`);
  }
}

function validateGeneratedAt(value: unknown): asserts value is string {
  assertText(value, "generatedAt");
  if (!Number.isFinite(Date.parse(value))) throw new Error("generatedAt must be a valid date");
}

function validateContainer(input: RawUsageContainer): RawUsageContainer {
  if (!isObject(input)) throw new Error("usage container must be an object");
  if (!Number.isSafeInteger(input.schemaVersion) || input.schemaVersion < 1) throw new Error("schemaVersion must be a positive integer");
  assertText(input.hostId, "hostId");
  assertText(input.date, "date");
  if (!isCalendarDate(input.date)) throw new Error(`Invalid date: ${input.date}`);
  validateTimezone(input.timezone);
  assertText(input.category, "category");
  assertText(input.runId, "runId");
  validateGeneratedAt(input.generatedAt);
  if (input.range !== undefined && (!isObject(input.range) || !isCalendarDate(input.range.from) || !isCalendarDate(input.range.to) || input.range.from > input.range.to)) {
    throw new Error("range must contain an ordered calendar date range");
  }
  if (input.ccusageVersion !== undefined) assertText(input.ccusageVersion, "ccusageVersion");
  if (!isObject(input.data)) throw new Error("data must be a ccusage document object");

  // JSON is the persistence format. Stringifying before any filesystem work
  // rejects cycles and values that could silently disappear on disk.
  JSON.stringify(input.data);
  return {
    schemaVersion: input.schemaVersion,
    hostId: sanitizeHostId(input.hostId),
    date: input.date,
    timezone: input.timezone,
    category: input.category,
    runId: input.runId,
    generatedAt: input.generatedAt,
    ...(input.range !== undefined ? { range: { from: input.range.from, to: input.range.to } } : {}),
    ...(input.ccusageVersion !== undefined ? { ccusageVersion: input.ccusageVersion } : {}),
    data: input.data,
  };
}

function toolRecords(records: UsageRecord[]): Map<string, UsageRecord[]> {
  const grouped = new Map<string, UsageRecord[]>();
  for (const record of records) {
    const toolId = normalizeUsageToolId(record.provider);
    const values = grouped.get(toolId) || [];
    values.push({ ...record, provider: toolId });
    grouped.set(toolId, values);
  }
  return grouped;
}

function ccusageRowToolId(row: Record<string, unknown>): string {
  const metadata = isObject(row.metadata) ? row.metadata : {};
  const agents = Array.isArray(metadata.agents)
    ? metadata.agents.filter((agent): agent is string => typeof agent === "string" && agent.trim().length > 0)
    : [];
  if (agents.length === 1) return agents[0].trim().toLowerCase();
  if (agents.length > 1) return "shared";
  return typeof row.agent === "string" && row.agent !== "all"
    ? row.agent.trim().toLowerCase()
    : "unknown";
}

/** Find tool presence even when ccusage reports an explicit empty breakdown. */
function documentToolIds(document: unknown): Set<string> {
  if (!isObject(document) || !Array.isArray(document.daily)) return new Set();
  const ids = new Set<string>();
  for (const parent of document.daily) {
    if (!isObject(parent)) continue;
    const rows = Array.isArray(parent.agents) && parent.agents.some(isObject)
      ? parent.agents.filter(isObject)
      : [parent];
    for (const row of rows) {
      const models = Array.isArray(row.modelBreakdowns) && row.modelBreakdowns.length > 0
        ? row.modelBreakdowns.filter(isObject)
        : [null];
      for (const model of models) {
        const candidate = model && (typeof model.provider === "string" || typeof model.source === "string")
          ? String(model.provider ?? model.source)
          : typeof row.provider === "string" || typeof row.source === "string"
            ? String(row.provider ?? row.source)
            : ccusageRowToolId(row);
        ids.add(normalizeUsageToolId(candidate));
      }
    }
  }
  return ids;
}

function containerForFile(container: RawUsageContainer, toolId: string, records: UsageRecord[]): NormalizedToolUsage {
  return {
    schemaVersion: container.schemaVersion,
    hostId: container.hostId,
    date: container.date,
    timezone: container.timezone,
    category: container.category,
    runId: container.runId,
    generatedAt: container.generatedAt,
    ...(container.range !== undefined ? { range: { ...container.range } } : {}),
    ...(container.ccusageVersion !== undefined ? { ccusageVersion: container.ccusageVersion } : {}),
    toolId,
    rawFile: "raw.json",
    records,
  };
}

function datePath(root: string, hostId: string, date: string): string {
  const [year, month, day] = date.split("-");
  return join(root, hostId, year, month, day);
}

async function ensurePrivateDirectory(path: string): Promise<void> {
  await mkdir(path, { recursive: true, mode: 0o700 });
  await chmod(path, 0o700);
}

/** Write `contents` to a new temp file in `directory`. A failure after the file was created removes it. */
async function writeTempFile(directory: string, contents: string | Buffer): Promise<string> {
  const path = join(directory, `.tmp-${randomUUID()}`);
  try {
    await writeFile(path, contents, { encoding: "utf8", mode: 0o600, flag: "wx" });
    await chmod(path, 0o600);
  } catch (error) {
    // EEXIST: the name was taken, so the file is not this call's to remove.
    if (errorCode(error) !== "EEXIST") await rm(path, { force: true }).catch(() => undefined);
    throw error;
  }
  return path;
}

async function renameTempFile(tempPath: string, targetPath: string): Promise<void> {
  await rename(tempPath, targetPath);
  await chmod(targetPath, 0o600);
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return false;
    throw error;
  }
}

async function readJson(path: string): Promise<unknown> {
  return JSON.parse(await readFile(path, "utf8")) as unknown;
}

function rawToolIds(raw: unknown): Set<string> {
  if (!isObject(raw) || !isObject(raw.data)) throw new Error("Existing raw.json is not a usage container");
  return documentToolIds(raw.data);
}

function archiveTimestamp(now: Date): string {
  if (!Number.isFinite(now.getTime())) throw new Error("now must return a valid date");
  // Colons are valid on Unix but not on Windows. This is still an unambiguous
  // UTC timestamp and keeps the store portable.
  return now.toISOString().replace(/[.:]/g, "-");
}

/**
 * Copy raw.json to a new timestamped archive and return the archive's name. `created` hears the name as soon as the
 * archive exists, so the caller can clean it up even if a later step here fails. Pruning is separate: see
 * pruneRawArchives.
 */
async function archiveRaw(rawPath: string, directory: string, now: Date, created: (name: string) => void): Promise<string> {
  const stamp = archiveTimestamp(now);
  let suffix = 0;
  while (true) {
    const name = `raw.${stamp}${suffix ? `-${suffix}` : ""}.json`;
    const target = join(directory, name);
    if (await fileExists(target)) {
      suffix += 1;
      continue;
    }
    const temp = await writeTempFile(directory, await readFile(rawPath, "utf8"));
    try {
      await rename(temp, target);
    } catch (error) {
      await rm(temp, { force: true }).catch(() => undefined);
      throw error;
    }
    created(name);
    await chmod(target, 0o600);
    return name;
  }
}

function isNormalizedFileName(name: string): boolean {
  return name.endsWith(".json") && name !== "raw.json" && !name.startsWith("raw.");
}

function isUsageToolId(value: unknown): boolean {
  try {
    normalizeUsageToolId(value);
    return true;
  } catch {
    return false;
  }
}

/** A date's tool file as an ingest read it. `records` name the file's tool, which is the store's tool ID. */
type StoredToolFile = { value: Record<string, unknown>; records: UsageRecord[] };

/**
 * Read the date's tool files for a merge, keyed by tool ID (the file name, never normalized again: an ID cut at the
 * length limit could change). A file that cannot be read, or holds invalid rows, fails the ingest when its tool is in
 * `required`; any other is left out and logged. A link is read for a tool in `named` (by raw.json or the run), as the
 * readers of usage do, and with `forceReplace` for any tool, as it can show usage that the replacement must remove.
 *
 * `owned` lists the tools whose file belongs to this host and date, also when its rows are invalid: those named by
 * raw.json (`listed`), and any other file or link whose content names a tool, this host and this date. `forceReplace`
 * may delete these. It fails on a file that cannot be read at all, as whose it is stays unknown, and on a folder in the
 * place of a named tool's file, which it could not replace or delete once it is writing.
 */
async function readStoredToolFiles(directory: string, hostId: string, date: string, options: {
  required: ReadonlySet<string>; named: ReadonlySet<string>; listed: ReadonlySet<string>; forceReplace: boolean; log: (message: string) => void;
}): Promise<{ files: Map<string, StoredToolFile>; owned: Set<string> }> {
  const { required, named, listed, forceReplace, log } = options;
  const files = new Map<string, StoredToolFile>();
  const owned = new Set<string>();
  let names: string[];
  try {
    names = await readdir(directory);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return { files, owned };
    throw error;
  }
  for (const name of names.filter(isNormalizedFileName).sort()) {
    const toolId = name.slice(0, -".json".length);
    const path = join(directory, name);
    if (listed.has(toolId)) owned.add(toolId);
    try {
      // The store writes only regular files. A merge leaves a link no run names alone: it can lead to another tool's file.
      const target = await (named.has(toolId) || forceReplace ? stat(path) : lstat(path));
      // Reading a named pipe or a device could block, and with it the date lock.
      if (!target.isFile() && !(named.has(toolId) && target.isDirectory())) {
        if (named.has(toolId)) throw new Error(`Invalid normalized usage file: ${name} is not a regular file`);
        log(`Leaving out ${path} from the merge: not a regular file`);
        continue;
      }
      const value = await readJson(path);
      if (!isObject(value)) throw new Error(`Invalid normalized usage file: ${name}`);
      const ours = value.hostId === hostId && value.date === date && isUsageToolId(value.toolId);
      // Before the rows are checked: readers show a file with an invalid row too, so forceReplace must see it. They skip
      // one without a valid tool ID, so that is not usage to replace.
      if (ours) owned.add(toolId);
      if (!Array.isArray(value.records) || !value.records.every(isObject)) throw new Error(`Invalid normalized usage file: ${name}`);
      // Rows of another host or date would be written back as this one's. A required file that names neither is taken as
      // this date's, as it lies in its folder.
      const foreign = (value.hostId !== undefined && value.hostId !== hostId) || (value.date !== undefined && value.date !== date);
      if (foreign || (!ours && !required.has(toolId))) throw new Error(`Invalid normalized usage file: ${name} is not for ${hostId} on ${date}`);
      // Readers go by the file's own tool ID, so a file or link that holds another tool must not be merged as this one.
      if (value.toolId !== toolId) throw new Error(`Invalid normalized usage file: ${name} holds the tool ${JSON.stringify(value.toolId)}`);
      const records = value.records.map((record) => ({ ...record, provider: toolId })) as UsageRecord[];
      if (records.some((record) => record.date !== date)) throw new Error(`Invalid normalized usage file: ${name}: a record is not for ${date}`);
      // Checks the amounts and the tool ID, so the merge cannot fail on this file later.
      aggregateByModel(records);
      files.set(toolId, { value, records });
    } catch (error) {
      const code = errorCode(error);
      if (code === "ENOENT") continue;
      if (required.has(toolId)) throw error;
      if (forceReplace && code !== undefined && (code === "EISDIR" || (!owned.has(toolId) && !NO_CONTENT_LINK_CODES.has(code as string)))) throw error;
      log(`Leaving out the normalized usage file ${path} from the merge: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return { files, owned };
}

/**
 * Whether a date covers the same hours in both timezones. Compared by the clock, not the name: one timezone can have
 * several names, such as UTC and Etc/UTC. False when a name is not a timezone.
 */
function sameHours(date: string, a: string, b: string): boolean {
  if (a === b) return true;
  try {
    const [inA, inB] = [a, b].map((timeZone) => new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }));
    // Offsets run from -12 to +14 hours, so the date lies within these hours. They are multiples of 15 minutes today.
    const start = Date.parse(`${date}T00:00:00Z`) - 14 * 3_600_000;
    for (let step = 0; step <= (24 + 26) * 4; step += 1) {
      const time = new Date(start + step * 900_000);
      const [clockA, clockB] = [inA.format(time), inB.format(time)];
      if (clockA !== clockB && (clockA.startsWith(date) || clockB.startsWith(date))) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/** What an ingest does with one tool's file. */
type ToolPlan =
  | { toolId: string; kind: "write"; rows: MergedUsageRow[] }
  | { toolId: string; kind: "retarget"; file: StoredToolFile }
  | { toolId: string; kind: "delete" };

function ownProvenance(source: object): RowProvenance {
  const fields = source as Record<string, unknown>;
  return Object.fromEntries(PROVENANCE_FIELDS.filter((field) => typeof fields[field] === "string").map((field) => [field, fields[field]]));
}

/**
 * The provenance a stored row resolves to: its own, or its file's when it has none. Never a mix: a row with any of the
 * fields came from an earlier run than its file, so a field it lacks is unknown.
 */
function rowProvenance(record: UsageRecord, file: Record<string, unknown>): RowProvenance {
  const own = ownProvenance(record);
  return Object.keys(own).length ? own : ownProvenance(file);
}

/** Where a stored row's tokens came from, if its own provenance is only that of its cost. */
function tokenSource(record: UsageRecord): RowProvenance | null {
  const source = (record as { tokenSource?: unknown }).tokenSource;
  return isObject(source) ? ownProvenance(source) : null;
}

/**
 * Keep every raw archive that a usage file, or a row in one, names as its rawFile, plus the newest MAX_RAW_ARCHIVES of
 * the rest.
 * Run it after the usage files are renamed into place, so it sees the references this ingest wrote. Every ingest runs
 * it, because a run that brings a dropped tool back leaves that tool's archive unreferenced without making a new one.
 * If a usage file cannot be read, its reference is unknown, so nothing is pruned.
 * `keep` is the archive this ingest made. It may be the only copy of the raw.json the ingest replaced, and archive
 * names sort by time only while the clock moves forward, so its own ingest never prunes it. Unless a file names it, it
 * takes one of the MAX_RAW_ARCHIVES places, ahead of the rest.
 */
async function pruneRawArchives(directory: string, log: (message: string) => void, keep?: string): Promise<void> {
  try {
    const names = await readdir(directory);
    if (names.filter((name) => RAW_ARCHIVE_NAME.test(name)).length <= MAX_RAW_ARCHIVES) return;
    const referenced = new Set<string>();
    for (const name of names.filter(isNormalizedFileName)) {
      let value: unknown;
      try {
        value = await readJson(join(directory, name));
      } catch (error) {
        if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") continue;
        log(`Raw archive pruning skipped in ${directory}: cannot read ${name}: ${error instanceof Error ? error.message : String(error)}`);
        return;
      }
      if (!isObject(value)) continue;
      if (typeof value.rawFile === "string") referenced.add(value.rawFile);
      // A row kept by a merge can name an older archive than its file does, and another one for its tokens.
      if (Array.isArray(value.records)) {
        for (const record of value.records.filter(isObject)) {
          for (const source of [record, record.tokenSource]) if (isObject(source) && typeof source.rawFile === "string") referenced.add(source.rawFile);
        }
      }
    }
    const unreferenced = names.filter((name) => RAW_ARCHIVE_NAME.test(name) && !referenced.has(name))
      .sort((a, b) => Number(b === keep) - Number(a === keep) || b.localeCompare(a));
    // allSettled, not all: every deletion has finished when this returns, so none outlives the caller's date lock.
    const results = await Promise.allSettled(unreferenced.slice(MAX_RAW_ARCHIVES).map((archive) => rm(join(directory, archive), { force: true })));
    for (const result of results) {
      if (result.status === "rejected") log(`Raw archive pruning failed in ${directory}: ${result.reason instanceof Error ? result.reason.message : String(result.reason)}`);
    }
  } catch (error) {
    log(`Raw archive pruning failed in ${directory}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** A date's write marker as found. `bytes` is the file itself, so it can be put back exactly. */
type PendingFile = { bytes: Buffer | null; marker: PendingMarker | null; unreadable: boolean };

async function readPendingFile(path: string): Promise<PendingFile> {
  let bytes: Buffer;
  try {
    bytes = await readFile(path);
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return { bytes: null, marker: null, unreadable: false };
    throw error;
  }
  try {
    const value = JSON.parse(bytes.toString("utf8")) as unknown;
    if (isPendingMarker(value)) return { bytes, marker: value, unreadable: false };
  } catch {
    // Reported below.
  }
  return { bytes, marker: null, unreadable: true };
}

async function writeMarkerFile(directory: string, path: string, contents: string | Buffer): Promise<void> {
  const temp = await writeTempFile(directory, contents);
  try {
    await renameTempFile(temp, path);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
}

/**
 * Snapshots of cold runs, so a run can be reverted. Layout under the data root:
 *
 *   .snapshots/<run>/run.json                             { runId, createdAt, scheduled }
 *   .snapshots/<run>/hosts/<hostId>/host.json             { lastWriteAt, prunedAt?, prunedDates? }
 *   .snapshots/<run>/hosts/<hostId>/<date>/entry.json     see SnapshotEntry
 *   .snapshots/<run>/hosts/<hostId>/<date>/cap-<n>/       the date's files before the run's first write
 *   .snapshots/<run>/hosts/<hostId>/reverted.json         { revertedAt }: the run is stopped on this host
 *   .snapshots/holds/<hostId>.json                        { dates }: dates a revert restored, kept from scheduled refills
 *
 * `<run>` is the SHA-256 of the run ID's UTF-16 code units, because run IDs may hold `/` and `..`; UTF-8 would turn
 * every lone surrogate into U+FFFD, so two valid IDs could share a folder. Hosts sit in their own folder, because
 * `run.json` is a valid host ID. Captured files sit in their own folder, so a tool
 * named `entry` cannot collide with entry.json. `listHostIds` never lists `.snapshots`: a sanitized host ID cannot
 * start with a dot. Captures hard-link the date's files: the store never writes a file in place (every write is a
 * temp file and a rename, and deletions are `rm`), so a linked file keeps its old content.
 */
const SNAPSHOTS_DIR = ".snapshots";
const REMOVING_DIR = ".removing";
/** Expired pre-upgrade captured scheduled writes whose live raw.json or .pending lacks snapshotCaptured. */
const LEGACY_EXPIRED_FILE = "legacy-expired.json";
const CAPTURE_DIR = /^cap-(\d+)$/;
/** An undo entry's folder holding the date as the forced restore leaves it. */
const LEFT_DIR = "left";
/** Run IDs of undo runs start with this; no ingest may use it. */
const UNDO_RUN_PREFIX = "undo:";
/** The room kept in an undo run's ID for its counter. */
const UNDO_COUNTER_LENGTH = 8;
/** Errors on which a capture copies a file instead of linking it: no hard links across devices or on this filesystem. */
const LINK_FALLBACK_CODES = new Set(["EXDEV", "EPERM", "EACCES", "EMLINK", "ENOTSUP", "EOPNOTSUPP", "ENOSYS"]);
/**
 * Errors on which a capture leaves out a symbolic link: it points to nothing, to a folder, to itself or through a file,
 * so it holds no usage to restore. Other errors, such as EACCES or EIO, fail the capture.
 */
const NO_CONTENT_LINK_CODES = new Set(["ENOENT", "EISDIR", "ELOOP", "ENOTDIR"]);

/**
 * True when a symbolic link points to a regular file, the only kind a capture copies: reading a named pipe or a device
 * could block, and with it every capture behind the snapshot lock. False for a link with no content.
 */
async function linksToFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch (error) {
    if (NO_CONTENT_LINK_CODES.has(errorCode(error) as string)) return false;
    throw error;
  }
}

/** The folder name of a run's snapshots. */
export function snapshotRunFolder(runId: string): string {
  return createHash("sha256").update(Buffer.from(runId, "utf16le")).digest("hex");
}

/** The `{ runId, generatedAt }` of a date's raw.json, or null when there is none. */
export type RunIdentity = { runId: string; generatedAt: string } | null;

export type SnapshotEntry = {
  /** The `cap-<n>` folder holding the captured files. */
  dir: string;
  /** The date's non-hot `*.json` files at capture. May be non-empty without raw.json. */
  files: string[];
  before: RunIdentity;
  /**
   * The `.pending` of an interrupted write present at capture, or null. The captured folder holds the file itself
   * (as `.pending`) whenever the date had one, including an unreadable one, whose parsed marker here is null.
   */
  beforePending: PendingMarker | null;
  /**
   * True when the captured folder holds the date's `.pending`. Entries written before this field lack it; for them a
   * non-null `beforePending` says the same, and an unreadable captured marker cannot be told from none.
   */
  capturedPending?: boolean;
  /** Every identity this run has started writing to the date since the capture. */
  writes: Array<NonNullable<RunIdentity>>;
  /**
   * Set by a revert: "files" once the captured files are back, "done" when the date is finished. "abandoned" is set by
   * abandonRevert on a date it left half-restored; a later revert checks such a date as if it had never been touched.
   */
  revertPhase?: "files" | "done" | "abandoned";
  /**
   * Set by a forced revert before it changes a conflicting date: the undo run that saved the date as the revert found
   * it. A later attempt reuses it only while the date is still exactly what the undo run saved; once anything was
   * written there since, the date is saved again in a new undo run.
   * - `provisional`: no restore of the date has started since the save. A later attempt that saves the date again, or
   *   restores it plainly, removes the save, and so do abandonRevert and a forced request that finishes without
   *   restoring the date. Cleared once the date is done, or by abandonRevert when it stops a restore that started.
   * - `replaces`: with `provisional`, the earlier save this one supersedes once its restore starts: a save whose restore
   *   was abandoned. If the provisional save is removed by abandonRevert or by its request finishing, the entry names
   *   the earlier save again. So does a retry that finds the date still exactly as the abandoned restore left it (the
   *   earlier save's `left`): that save still holds what was overwritten. Any other plain restore leaves the entry
   *   naming no save, and the earlier save's undo run then skips the date as superseded.
   */
  forced?: { undoRunId: string; provisional?: true; replaces?: string };
  /**
   * Undo entries only: the date as the forced restore of `runId` leaves it. `files` and `pending` are linked into the
   * `left` folder. `links` holds the target of each symbolic link the restore keeps (see linkTargets): the link is
   * part of the date, what it leads to is not. A revert of the undo run conflicts unless the date is still exactly
   * that. `runId`'s entry for the date says whether the save may still be removed, or was superseded (see saveSource).
   */
  left?: { runId: string; files: string[]; links: Record<string, string>; pending: boolean };
};

export type RevertOptions = {
  /** The hosts to revert the run on. The run is stopped on each of them, whether or not it wrote there. */
  hostIds: string[];
  /** Restore the dates that do not conflict and leave the others as they are, instead of refusing. */
  skipConflicts?: boolean;
  /**
   * Restore conflicting dates too. Each is first saved in an undo run, `undo:<runId>:<time>`, which the result names and
   * which can be reverted like any run to put those dates back. Dates another revert is restoring are still left alone.
   * With `force`, `skipConflicts` changes nothing.
   */
  force?: boolean;
};

export type RevertDate = { hostId: string; date: string };

/** A date written since the run's capture by something other than the run. */
export type RevertConflict = RevertDate & {
  /**
   * "newer-write": raw.json is another run's. "interrupted-write": another write's marker is there, or an unreadable
   * one, or a restore of the date was abandoned partway. "superseded", reverting an undo run only: a later forced
   * attempt of the same revert saved the date again and restored it, so that later undo run comes first.
   */
  reason: "newer-write" | "interrupted-write" | "superseded";
  /** The date's current raw.json run and category, null when there is none or it cannot be read. */
  runId: string | null;
  category: string | null;
};

/**
 * A revert recorded in `.snapshots/reverts.json`: written before the revert stops the run and removed once it returns,
 * so one that threw or was cut off by a stop of the process is finished by a replay.
 */
export type RevertJournalEntry = {
  runId: string;
  /** Sorted. Empty for an abandon recorded for a run with no revert journaled. */
  hostIds: string[];
  skipConflicts: boolean;
  /** Set only when true. */
  force?: boolean;
  /** Failed replays so far. */
  attempts: number;
  /** Set by abandonRevert before it changes any date: a replay finishes the abandon, never the revert. */
  abandoning?: boolean;
  /**
   * Set when the entry is kept only because a date is left busy with this revert's marker and no attempt can finish it
   * (its captured files are lost). A replay leaves it alone, so dates the call reported busy or skipped are not restored
   * later unasked; an explicit retry clears it first, and an abandon ends it.
   */
  stuck?: boolean;
};

/** An attempt's result, and whether the journal entry was kept for a replay to try again (a marker it could not read). */
type RevertAttempt = { result: RevertResult; retry: boolean };

/** An abandon's result, and whether it removed the abandon record from the journal. */
type AbandonAttempt = { result: AbandonResult; finished: boolean };

/**
 * A revert of a run whose abandon is journaled and not finished, or finished while the revert waited for its locks.
 * Nothing was changed; a new revert, once the abandon is done, checks the abandoned dates from scratch.
 */
export class RevertAbandoningError extends Error {
  constructor(readonly runId: string) {
    super(`The revert of run ${runId} is being abandoned, or was abandoned while this attempt waited; nothing was changed`);
    this.name = "RevertAbandoningError";
  }
}

export type AbandonResult = {
  /** Dates the revert had started and that are left as they are, half-restored, with no revert marker. */
  abandoned: RevertDate[];
  /**
   * Dates whose snapshot entry or write marker could not be read, so the abandon left them as they are (logged). The
   * abandon stays journaled and the replay tries them again; until it can, a revert of the run fails.
   */
  unreadable: RevertDate[];
};

export type RevertResult = {
  /**
   * True when the revert changed no date because some conflict: only on a first attempt without `skipConflicts`. The
   * run is stopped either way. `conflicts` and `restorable` then say what a retry with `skipConflicts` would do.
   */
  refused: boolean;
  /** Dates now back in their captured state, including ones an earlier attempt finished. */
  restored: RevertDate[];
  /** When refused: the dates that do not conflict. */
  restorable: RevertDate[];
  /** When refused: the dates that conflict. */
  conflicts: RevertConflict[];
  /**
   * When not refused: conflicting dates left as they are. With `force`, only dates that could not be saved first: one
   * whose write marker could not be read, or that could not be checked. Reverting an undo run, also each "superseded"
   * date without `force`, refused or not: such a date never refuses the revert.
   */
  skipped: RevertConflict[];
  /**
   * Dates another run's revert is restoring, not changed by this call. Ask again once that revert finishes; with
   * `retrying`, the replay may have restored them by then, if they were free when it ran, and asking again is harmless.
   * Reverting an undo run, also each date whose forced revert (`runId`) saved it and has not started to restore it.
   */
  busy: Array<RevertDate & { runId: string }>;
  /** Dates whose snapshot was pruned, or lost captured files, so they cannot be restored. */
  missing: RevertDate[];
  /**
   * The undo runs holding what forced dates had before the revert overwrote them, for every restored date that was
   * forced, also by an earlier attempt. Sorted. Without `force` it names only the undo runs of dates an earlier forced
   * attempt restored, or started to; empty if there were none.
   */
  undoRunIds: string[];
  /**
   * True when a date's write marker could not be read. That date may be this revert's own, half-restored, so the request
   * stays journaled and the replay runs all of it again, as after a revert that throws: it restores `busy` dates that are
   * free by then, and what `skipped` and `missing` say may still change. Once a replay returns, the request leaves the
   * journal as a returned call's would. When false, the request is done, or kept only for a date no attempt can finish
   * (stuck), which no replay touches.
   */
  retrying: boolean;
};

/** Whether a run still takes work on a host: "stopped" by a revert, or "stopping" by one not finished yet. */
export type RunState = "live" | "stopping" | "stopped";

/** An attempt at a revert or abandon of a run. `abandoned` turns true if the run is abandoned after `watch` was called. */
type RunAttempt = { abandoned: boolean; watch: () => void };

/** What a run left on one host, for the list of runs that can be reverted. */
export type ListedRunHost = {
  hostId: string;
  /** When the run last wrote there, or when it was stopped if it never did. Null when that cannot be read. */
  lastWriteAt: string | null;
  prunedAt?: string;
  /**
   * "reverted": a revert stopped the run here and restored every date it captured. "stopped": it stopped the run, and
   * some date is not restored, was pruned or cannot be read, or the run captured none. Null when the stop marker cannot
   * be read.
   */
  status: "active" | "stopped" | "reverted" | null;
  /**
   * The captured dates. "restoring": a revert put the files back and has the last step left. "abandoned": a revert of it
   * was given up partway. `undoRunId` is the undo run that holds what a forced revert overwrote.
   */
  dates: Array<{ date: string; state: "captured" | "restoring" | "restored" | "abandoned"; undoRunId?: string }>;
  /** Dates whose snapshot was pruned, so they can no longer be restored. */
  prunedDates: string[];
};

export type ListedRun = { runId: string; createdAt: string; scheduled: boolean; hosts: ListedRunHost[] };

export type SnapshotList = {
  /** Newest first. */
  runs: ListedRun[];
  /** The revert journal: reverts and abandons not finished yet. */
  reverts: RevertJournalEntry[];
  /** Files under `.snapshots` that could not be read, so what they hold is missing from the lists. */
  unreadable: string[];
};

type SnapshotHost = { lastWriteAt: string; prunedAt?: string; prunedDates?: string[] };

/** The run and category of the date's raw.json, for a conflict; nulls when it is missing or cannot be read. */
async function rawRun(directory: string): Promise<{ runId: string | null; category: string | null }> {
  const raw = await readJson(join(directory, "raw.json")).catch(() => null);
  return {
    runId: isObject(raw) && typeof raw.runId === "string" ? raw.runId : null,
    category: isObject(raw) && typeof raw.category === "string" ? raw.category : null,
  };
}

/** Whether a cold run can be stored under this ID. Every ingest under another one is rejected. */
export function isStorableRunId(value: string): boolean {
  return value.trim().length > 0 && value.length <= MAX_ID_LENGTH && !isUndoRunId(value);
}

export function isUndoRunId(value: unknown): value is string {
  return typeof value === "string" && value.startsWith(UNDO_RUN_PREFIX);
}

/** The save an entry names whose restore started, if any: a provisional save's `replaces`, or a settled one. */
function spentSave(entry: SnapshotEntry): string | undefined {
  return entry.forced?.provisional ? entry.forced.replaces : entry.forced?.undoRunId;
}

/** The entry without the save it names, provisional or not, as it stands once a restore of the date has started. */
function settled(entry: SnapshotEntry): SnapshotEntry {
  return entry.forced ? { ...entry, forced: { undoRunId: entry.forced.undoRunId } } : entry;
}

/** The entry once its provisional save is removed: it names the save that one would have replaced, or none. */
function withoutProvisional(entry: SnapshotEntry): SnapshotEntry {
  const { forced: _provisional, ...rest } = entry;
  const spent = spentSave(entry);
  return spent ? { ...rest, forced: { undoRunId: spent } } : rest;
}

function errorCode(error: unknown): unknown {
  return error && typeof error === "object" && "code" in error ? error.code : undefined;
}

function sameIdentity(a: RunIdentity, b: RunIdentity): boolean {
  return a === null || b === null ? a === b : a.runId === b.runId && a.generatedAt === b.generatedAt;
}

function isIdentity(value: unknown): value is NonNullable<RunIdentity> {
  return isObject(value) && typeof value.runId === "string" && typeof value.generatedAt === "string";
}

function identityOf(raw: unknown): RunIdentity {
  if (raw === null) return null;
  const value = isObject(raw) ? raw : {};
  return { runId: typeof value.runId === "string" ? value.runId : "", generatedAt: typeof value.generatedAt === "string" ? value.generatedAt : "" };
}

function isPendingMarker(value: unknown): value is PendingMarker {
  return isObject(value) && typeof value.runId === "string"
    && (value.kind === "revert"
      || (value.kind === "abandoned" && (value.plain === undefined || value.plain === true))
      || (value.kind === "ingest" && typeof value.generatedAt === "string" && (value.snapshotCaptured === undefined || value.snapshotCaptured === true)));
}

/** Read a JSON file, or undefined when it does not exist. Any other failure, including invalid JSON, throws. */
async function readJsonIfExists(path: string): Promise<unknown> {
  try {
    return await readJson(path);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return undefined;
    throw error;
  }
}

/**
 * A usage file a snapshot covers: a non-hot `*.json` in the date folder. Readers follow symbolic links, so a link
 * counts too, and its target's content is what gets captured; the store itself only writes regular files.
 */
function isCapturedFile(entry: import("node:fs").Dirent): boolean {
  return (entry.isFile() || entry.isSymbolicLink()) && entry.name.endsWith(".json") && entry.name !== HOT_SNAPSHOT_FILE;
}

async function readSnapshotEntry(path: string): Promise<SnapshotEntry | null> {
  const value = await readJsonIfExists(path);
  if (value === undefined) return null;
  if (!isObject(value) || typeof value.dir !== "string" || !CAPTURE_DIR.test(value.dir)
    || !Array.isArray(value.files) || !value.files.every((name) => typeof name === "string")
    || !(value.before === null || isIdentity(value.before))
    || !(value.beforePending === null || isPendingMarker(value.beforePending))
    || (value.capturedPending !== undefined && typeof value.capturedPending !== "boolean")
    || !Array.isArray(value.writes) || !value.writes.every(isIdentity)
    || (value.revertPhase !== undefined && value.revertPhase !== "files" && value.revertPhase !== "done" && value.revertPhase !== "abandoned")
    || (value.forced !== undefined && !(isObject(value.forced) && isUndoRunId(value.forced.undoRunId)
      && (value.forced.provisional === undefined || value.forced.provisional === true)
      && (value.forced.replaces === undefined || (value.forced.provisional === true && isUndoRunId(value.forced.replaces)))))
    || (value.left !== undefined && !(isObject(value.left) && typeof value.left.runId === "string"
      && Array.isArray(value.left.files) && value.left.files.every((name) => typeof name === "string")
      && isObject(value.left.links) && Object.values(value.left.links).every((target) => typeof target === "string") && typeof value.left.pending === "boolean"))) {
    throw new Error(`Invalid snapshot entry ${path}`);
  }
  return value as SnapshotEntry;
}

async function readSnapshotHost(path: string): Promise<SnapshotHost | null> {
  const value = await readJsonIfExists(path);
  if (value === undefined) return null;
  if (!isObject(value) || typeof value.lastWriteAt !== "string"
    || (value.prunedAt !== undefined && typeof value.prunedAt !== "string")
    || (value.prunedDates !== undefined && !(Array.isArray(value.prunedDates) && value.prunedDates.every((date) => typeof date === "string")))) {
    throw new Error(`Invalid snapshot host record ${path}`);
  }
  return value as SnapshotHost;
}

/** A host's refill hold: dates a revert restored, which scheduled runs must not fill again. */
async function readHoldFile(path: string): Promise<string[]> {
  const value = await readJsonIfExists(path);
  if (value === undefined) return [];
  if (!isObject(value) || !Array.isArray(value.dates) || !value.dates.every(isCalendarDate)) throw new Error(`Invalid refill hold ${path}`);
  return value.dates as string[];
}

type LegacyExpiredKey = { hostId: string; date: string; runId: string };

async function readLegacyExpiredFile(path: string): Promise<LegacyExpiredKey[]> {
  const value = await readJsonIfExists(path);
  if (value === undefined) return [];
  if (!isObject(value) || !Array.isArray(value.entries) || !value.entries.every((entry) => isObject(entry)
    && typeof entry.hostId === "string" && entry.hostId !== "" && sanitizeHostId(entry.hostId) === entry.hostId
    && typeof entry.date === "string" && isCalendarDate(entry.date)
    && typeof entry.runId === "string" && entry.runId !== "")) {
    throw new Error(`Invalid legacy expired scheduled record ${path}`);
  }
  return value.entries as LegacyExpiredKey[];
}

async function writeLegacyExpiredFile(root: string, entries: LegacyExpiredKey[]): Promise<void> {
  const path = join(root, LEGACY_EXPIRED_FILE);
  if (entries.length === 0) {
    await rm(path, { force: true });
    return;
  }
  const unique = new Map<string, LegacyExpiredKey>();
  for (const entry of entries) unique.set(`${entry.hostId}\0${entry.date}\0${entry.runId}`, entry);
  const sorted = [...unique.values()].sort((a, b) => a.hostId.localeCompare(b.hostId) || a.date.localeCompare(b.date) || a.runId.localeCompare(b.runId));
  await ensurePrivateDirectory(root);
  await writeJsonFile(root, path, { entries: sorted });
}

async function readJournalFile(path: string): Promise<RevertJournalEntry[]> {
  const value = await readJsonIfExists(path);
  if (value === undefined) return [];
  if (!isObject(value) || !Array.isArray(value.reverts) || !value.reverts.every((entry) => isObject(entry)
    && typeof entry.runId === "string" && entry.runId !== ""
    // Sorted and without repeats: a repeated host would have a replay wait for the same date lock twice.
    && Array.isArray(entry.hostIds) && entry.hostIds.every((hostId, index, all) => typeof hostId === "string" && hostId !== "" && sanitizeHostId(hostId) === hostId
      && (index === 0 || (all[index - 1] as string) < hostId))
    && typeof entry.skipConflicts === "boolean"
    && (entry.force === undefined || entry.force === true)
    && Number.isSafeInteger(entry.attempts) && (entry.attempts as number) >= 0
    && (entry.abandoning === undefined || typeof entry.abandoning === "boolean")
    && (entry.stuck === undefined || typeof entry.stuck === "boolean"))) {
    throw new Error(`Invalid revert journal ${path}`);
  }
  return value.reverts as RevertJournalEntry[];
}

function withoutStuck(entry: RevertJournalEntry): RevertJournalEntry {
  const { stuck: _stuck, ...rest } = entry;
  return rest;
}

/** Identifies a revert request: a retry with the same options shares its journal entry. */
function revertRequestKey(entry: RevertJournalEntry): string {
  return JSON.stringify([entry.runId, entry.hostIds, entry.skipConflicts, entry.force === true]);
}

/** The key of a run's abandon record, for its replay failure count: one for all of a run's abandon records. */
function abandonReplayKey(runId: string): string {
  return JSON.stringify(["abandon", runId]);
}

/** The key of a journal entry's replay failure count. */
function replayKey(entry: RevertJournalEntry): string {
  return entry.abandoning ? abandonReplayKey(entry.runId) : revertRequestKey(entry);
}

/** The same revert request: a retry of it shares its journal entry. An abandon is never the same as a revert. */
function sameRevertRequest(a: RevertJournalEntry, b: RevertJournalEntry): boolean {
  return !a.abandoning && !b.abandoning && a.runId === b.runId && a.skipConflicts === b.skipConflicts && (a.force === true) === (b.force === true)
    && a.hostIds.length === b.hostIds.length && a.hostIds.every((hostId, index) => hostId === b.hostIds[index]);
}

async function writeJsonFile(directory: string, path: string, value: unknown): Promise<void> {
  await writeMarkerFile(directory, path, `${JSON.stringify(value)}\n`);
}

/**
 * The target of each symbolic link among a date folder's non-hot `*.json` files, except those named in `restored`: a
 * restore of `restored` keeps exactly these links. As base64, since a target is bytes that need not be valid UTF-8.
 */
async function linkTargets(directory: string, restored: string[] = []): Promise<Record<string, string>> {
  const targets: Record<string, string> = {};
  for (const entry of await readdir(directory, { withFileTypes: true }).catch((error) => {
    if (errorCode(error) === "ENOENT") return [];
    throw error;
  })) {
    if (!isCapturedFile(entry) || !entry.isSymbolicLink() || restored.includes(entry.name)) continue;
    targets[entry.name] = (await readlink(join(directory, entry.name), { encoding: "buffer" })).toString("base64");
  }
  return targets;
}

function sameLinks(a: Record<string, string>, b: Record<string, string>): boolean {
  const names = Object.keys(a);
  return names.length === Object.keys(b).length && names.every((name) => a[name] === b[name]);
}

/**
 * True when the date folder's non-hot `*.json` files are exactly `files`, each the same file (inode) as its link in
 * the captured folder or, where the capture had to copy, a regular file with the same bytes as the copy. With `links`,
 * the folder's symbolic links are exactly those, whatever they lead to, and `files` are all regular files.
 */
async function unchangedSinceCapture(directory: string, captured: string, files: string[], links?: Record<string, string>): Promise<boolean> {
  if (links && !sameLinks(await linkTargets(directory), links)) return false;
  let entries: import("node:fs").Dirent[];
  try {
    entries = (await readdir(directory, { withFileTypes: true })).filter(isCapturedFile);
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
    entries = [];
  }
  // The files a capture would keep: a symbolic link with no content is left out there, so it is left out here too.
  const names: string[] = [];
  for (const entry of entries) {
    if (!entry.isSymbolicLink() || (!links && await linksToFile(join(directory, entry.name)))) names.push(entry.name);
  }
  names.sort();
  if (names.length !== files.length || names.some((name, index) => name !== [...files].sort()[index])) return false;
  for (const name of names) {
    const [live, kept] = await Promise.all([lstat(join(directory, name)), lstat(join(captured, name)).catch((error) => {
      if (errorCode(error) === "ENOENT") return null;
      throw error;
    })]);
    if (!kept) return false;
    if (live.ino === kept.ino && live.dev === kept.dev) continue;
    // A copy, or a file written since. Compare contents, reading only regular files: a pipe or device could block.
    const target = live.isSymbolicLink() ? await stat(join(directory, name)).catch((error) => {
      if (NO_CONTENT_LINK_CODES.has(errorCode(error) as string)) return null;
      throw error;
    }) : live;
    if (!target?.isFile() || !kept.isFile() || target.size !== kept.size) return false;
    const [liveBytes, keptBytes] = await Promise.all([readFile(join(directory, name)), readFile(join(captured, name))]);
    if (!liveBytes.equals(keptBytes)) return false;
  }
  return true;
}

/**
 * True when an entry's capture holds the date's `.pending` (see `SnapshotEntry.capturedPending`). An entry written
 * before that field says so only for a readable marker; for an unreadable one, the captured folder itself is asked.
 */
async function entryHasPending(entry: SnapshotEntry, captured: string): Promise<boolean> {
  if (entry.capturedPending !== undefined) return entry.capturedPending;
  if (entry.beforePending !== null) return true;
  return lstat(join(captured, PENDING_FILE)).then(() => true, (error) => {
    if (errorCode(error) === "ENOENT") return false;
    throw error;
  });
}

/**
 * True when the date folder holds exactly what `captured` does: the same `files` (see unchangedSinceCapture), and the
 * same `.pending` bytes when `hasPending`, or no `.pending` at all.
 */
async function sameAsCaptured(directory: string, captured: string, files: string[], hasPending: boolean, pending: PendingFile, links?: Record<string, string>): Promise<boolean> {
  if (hasPending) {
    if (pending.bytes === null) return false;
    const kept = await readFile(join(captured, PENDING_FILE)).catch((error) => {
      if (errorCode(error) === "ENOENT") return null;
      throw error;
    });
    if (!kept || !kept.equals(pending.bytes)) return false;
  } else if (pending.bytes !== null) {
    return false;
  }
  return unchangedSinceCapture(directory, captured, files, links);
}

/** The captured folders of a date's snapshot, by number. */
async function captureDirs(dateDir: string): Promise<Array<{ name: string; n: number }>> {
  let names: string[];
  try {
    names = await readdir(dateDir);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return [];
    throw error;
  }
  return names.flatMap((name) => {
    const match = CAPTURE_DIR.exec(name);
    return match ? [{ name, n: Number(match[1]) }] : [];
  });
}

/**
 * Link the date folder's non-hot `*.json` files, and its `.pending`, into `target`, and return the `*.json` names.
 * raw.hot.json stays out: a revert never touches it. A file that cannot be linked is copied instead. A symbolic link
 * is copied too, as the content it points to: that is what a reader saw, and a captured link would point elsewhere
 * from the capture folder, or show its target's later content. A link whose target is gone holds no usage a reader
 * could see, so it is left out.
 */
async function captureFiles(source: string, target: string): Promise<{ files: string[]; pending: boolean }> {
  let entries: import("node:fs").Dirent[];
  try {
    entries = await readdir(source, { withFileTypes: true });
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
    entries = [];
  }
  const captured = entries.filter(isCapturedFile);
  const links = new Set(captured.filter((entry) => entry.isSymbolicLink()).map((entry) => entry.name));
  const names = [...captured.map((entry) => entry.name).sort(), ...entries.some((entry) => entry.isFile() && entry.name === PENDING_FILE) ? [PENDING_FILE] : []];
  const files: string[] = [];
  let pending = false;
  await mkdir(target, { mode: 0o700 });
  await chmod(target, 0o700);
  for (const name of names) {
    const copy = async () => {
      await copyFile(join(source, name), join(target, name));
      await chmod(join(target, name), 0o600);
    };
    if (links.has(name)) {
      if (!(await linksToFile(join(source, name)))) continue;
      try {
        await copy();
      } catch (error) {
        if (!NO_CONTENT_LINK_CODES.has(errorCode(error) as string)) throw error;
        continue;
      }
    } else {
      try {
        await link(join(source, name), join(target, name));
      } catch (error) {
        if (!LINK_FALLBACK_CODES.has(errorCode(error) as string)) throw error;
        await copy();
      }
    }
    if (name === PENDING_FILE) pending = true;
    else files.push(name);
  }
  return { files, pending };
}

function newestSnapshot<T extends { generatedAt: string }>(snapshots: Array<T | null>): T | null {
  return snapshots.reduce<T | null>((newest, snapshot) => snapshot && (!newest || Date.parse(snapshot.generatedAt) > Date.parse(newest.generatedAt)) ? snapshot : newest, null);
}

function snapshotFrom(hostId: string, date: string, value: unknown): Omit<StoredRunSnapshot, "lastGeneratedAt"> | null {
  if (!isObject(value) || typeof value.generatedAt !== "string" || !Number.isFinite(Date.parse(value.generatedAt))
    || typeof value.category !== "string" || !value.category || typeof value.timezone !== "string" || !value.timezone) return null;
  const range = isObject(value.range) && typeof value.range.from === "string" && typeof value.range.to === "string" ? { from: value.range.from, to: value.range.to } : undefined;
  return { hostId, date, timezone: value.timezone, category: value.category, generatedAt: value.generatedAt, ...(range ? { range } : {}) };
}

export class FilesystemUsageStore {
  readonly dataRoot: string;
  private readonly now: () => Date;
  private readonly log: (message: string) => void;
  /** Raised whenever stored usage changes. A result built from reads on both sides of a change is out of date. */
  revision = 0;
  private toolIdsCache: { ids: string[]; expiresAt: number } | null = null;
  private toolDiscovery: { revision: number; promise: Promise<string[]> } | null = null;
  /** One promise chain per host and date. Every write to a date folder runs in it, one at a time. */
  private readonly dateLocks = new Map<string, Promise<unknown>>();
  /** Set while `hasUnmarkedLegacyOutput` reads live date files, so any date lock acquired mid-read marks the check inconclusive. */
  private touchedDateLocks: Set<string> | null = null;
  /** Guards everything under `.snapshots`. Always the innermost lock: never held while waiting for a date lock. */
  private snapshotLock: Promise<unknown> = Promise.resolve();
  private readonly replayDelayMs: number;
  private readonly onRunStopped: UsageStoreOptions["onRunStopped"];
  private readonly onChange: UsageStoreOptions["onChange"];
  private readonly hasActiveCommand: UsageStoreOptions["hasActiveCommand"];
  private readonly withCommandAdmission: UsageStoreOptions["withCommandAdmission"];
  private readonly holdWindowStart: (hostId: string, now: Date) => string;
  private readonly retention: ResolvedSnapshotRetention;
  /** The next replay of the revert journal, and when it is due. */
  private replayTimer: { timer: NodeJS.Timeout; due: number } | null = null;
  /** The replay running now, if any. */
  private replaying: Promise<void> | null = null;
  /** Set when a replay is asked for while one runs: that one reads the journal again when it is done. */
  private replayAgain = false;
  /** Failed reads of the revert journal in a row, for the wait before the next replay. */
  private journalReadFailures = 0;
  /**
   * Failed replays of each journal entry in this process. The wait goes by the larger of this and the entry's
   * `attempts`, so it still grows when the journal cannot record a failure.
   */
  private readonly replayFailures = new Map<string, number>();
  /** When each journal entry that failed a replay is due again (ms since the epoch). Timed passes skip one not yet due. */
  private readonly replayDue = new Map<string, number>();
  /** Set when a replay asked for by a call, not a timer, comes while one runs: the next pass runs every entry. */
  private replayAgainForced = false;
  /**
   * The attempts under way at a revert or abandon of each run. An explicit abandon of the run marks them, so that one that
   * waited for its locks meanwhile does not undo it. An attempt is here only until it returns, so nothing is kept for a
   * run that was once abandoned.
   */
  private readonly attempts = new Map<string, Set<RunAttempt>>();
  private closed = false;

  constructor(options: UsageStoreOptions) {
    if (!options || typeof options.dataRoot !== "string" || options.dataRoot.trim() === "") throw new Error("dataRoot is required");
    this.dataRoot = options.dataRoot;
    this.now = options.now || (() => new Date());
    this.log = options.log || ((message) => console.error(message));
    this.replayDelayMs = options.revertReplayDelayMs ?? REVERT_REPLAY_DELAY_MS;
    this.onRunStopped = options.onRunStopped;
    this.onChange = options.onChange;
    this.hasActiveCommand = options.hasActiveCommand;
    this.withCommandAdmission = options.withCommandAdmission;
    this.holdWindowStart = options.holdWindowStart ?? ((_hostId, now) => rollingDateRange("UTC", now, DEFAULT_ROLLING_DAYS).from);
    this.retention = resolveSnapshotRetention(options.snapshotRetention);
  }

  /** Stop scheduling replays of the revert journal. A replay already running finishes. */
  close(): void {
    this.closed = true;
    if (this.replayTimer) clearTimeout(this.replayTimer.timer);
    this.replayTimer = null;
  }

  private usageChanged(): void {
    this.revision++;
    this.toolIdsCache = null;
    this.onChange?.();
  }

  /**
   * Store one complete host/date result. Missing messages and dates do nothing. The whole call holds the date's lock.
   * Throws DateBusyError, without waiting, when a revert is restoring the date.
   */
  async ingest(input: RawUsageContainer | null | undefined, options: IngestOptions = {}): Promise<IngestResult> {
    if (!input || typeof input !== "object" || typeof input.date !== "string" || input.date.trim() === "") return { written: false };
    const container = validateContainer(input);
    // Hot or cold: an undo run is never written to, and a hot run with its ID would show up as that run.
    if (container.runId.startsWith(UNDO_RUN_PREFIX)) throw new Error(`Run IDs starting with "${UNDO_RUN_PREFIX}" are kept for undo runs: ${container.runId}`);
    return this.withDateLock(container.hostId, container.date, () => this.ingestLocked(container, options));
  }

  private async withDateLock<T>(hostId: string, date: string, run: () => Promise<T>): Promise<T> {
    const key = `${hostId}/${date}`;
    this.touchedDateLocks?.add(key);
    const previous = this.dateLocks.get(key) || Promise.resolve();
    const current = previous.catch(() => undefined).then(run);
    this.dateLocks.set(key, current);
    try {
      return await current;
    } finally {
      if (this.dateLocks.get(key) === current) this.dateLocks.delete(key);
    }
  }

  private async withSnapshotLock<T>(run: () => Promise<T>): Promise<T> {
    const current = this.snapshotLock.catch(() => undefined).then(run);
    this.snapshotLock = current;
    return current;
  }

  /**
   * Snapshot a date before a cold run writes it, so the run can be reverted. Runs under the date's lock, before the
   * ingest changes anything, and takes the snapshot lock itself. `current` is the date's raw.json identity,
   * `currentCold` whether that raw.json is a cold run's, `currentSnapshotCaptured` whether that raw.json was written by
   * a scheduled run that took a snapshot, and `pending` its `.pending` file as found. A failure fails the ingest: a
   * write that could not be captured could not be undone.
   * Returns why the write must be skipped instead (`skipped`), or whether a scheduled write took/kept a snapshot
   * (`snapshotCaptured`). Both stop markers and refill holds are checked under the snapshot lock, in the same step as
   * the capture, so once a revert has written its stop marker no write of the run can capture a date.
   */
  private async capture(
    container: RawUsageContainer,
    directory: string,
    current: RunIdentity,
    currentCold: boolean,
    currentSnapshotCaptured: boolean,
    pending: PendingFile,
    scheduled: boolean,
    unchanged = false,
  ): Promise<{ skipped: "run-stopped" | "refill-hold" | "unchanged" | null; snapshotCaptured: boolean }> {
    const runDir = join(this.dataRoot, SNAPSHOTS_DIR, snapshotRunFolder(container.runId));
    const hostDir = join(runDir, "hosts", container.hostId);
    const dateDir = join(hostDir, container.date);
    const entryPath = join(dateDir, "entry.json");
    const hostPath = join(hostDir, "host.json");
    const identity = { runId: container.runId, generatedAt: container.generatedAt };
    // An undo run is never written to: its entries say what a forced revert overwrote and what it left. ingest checks
    // this first; checked again here for any other caller.
    if (container.runId.startsWith(UNDO_RUN_PREFIX)) throw new Error(`Run IDs starting with "${UNDO_RUN_PREFIX}" are kept for undo runs: ${container.runId}`);
    return this.withSnapshotLock(async () => {
      const skipped = await this.coldSkip(container, scheduled);
      if (skipped) return { skipped, snapshotCaptured: false };
      // A write that changes nothing takes no snapshot. Decided here, under the lock, after the checks above.
      if (unchanged) return { skipped: "unchanged", snapshotCaptured: false };
      const host = await readSnapshotHost(hostPath);
      // A date listed as pruned has no entry to rely on: pruning may have stopped partway through deleting it, or a
      // capture may have stopped before taking the date off the list. Either way it is captured afresh.
      const pruned = host?.prunedDates?.includes(container.date) ?? false;
      const entry = pruned ? null : await readSnapshotEntry(entryPath);
      if (entry) {
        // Has another write happened since this run's last one? "This run's" means a cold write naming an identity in
        // `writes`: a hot write can carry the same run ID and time. Not if this run's own marker is there and raw.json is
        // the captured one or this run's: its last attempt was the last write to start, since any other would have
        // replaced the marker. With no marker, not if raw.json is this run's: its write was the last to finish. A
        // raw.json equal to the captured one is not enough on its own, nor is a marker equal to the captured one: the
        // run that wrote either may have written again since, with other files beside it. So the captured identity
        // counts only while every file is still the captured one, and the marker too: a date with no marker matches a
        // capture that had none. Capturing again when unsure costs a copy of the same state at worst.
        const marker = pending.marker;
        const ours = (identity: RunIdentity, cold: boolean) => cold && identity !== null && entry.writes.some((write) => sameIdentity(write, identity));
        const currentOurs = ours(current, currentCold);
        const ownMarker = marker?.kind === "ingest" && ours({ runId: marker.runId, generatedAt: marker.generatedAt }, marker.category === "cold");
        const known = (ownMarker && (currentOurs || sameIdentity(current, entry.before)))
          || (pending.bytes === null && (currentOurs
            || (sameIdentity(current, entry.before) && !(await entryHasPending(entry, join(dateDir, entry.dir))) && await unchangedSinceCapture(directory, join(dateDir, entry.dir), entry.files))));
        if (known) {
          // A chunk retry, a lease redelivery or a reused run ID with nothing in between: the capture stands.
          const created = await this.touchSnapshotHost(container.runId, scheduled, runDir, hostDir, hostPath, host);
          if (!entry.writes.some((write) => sameIdentity(write, identity))) {
            await writeJsonFile(dateDir, entryPath, { ...entry, writes: [...entry.writes, identity] });
          }
          if (created) await this.pruneSnapshots(container.runId);
          return { skipped: null, snapshotCaptured: scheduled };
        }
        // Capture again, so a revert restores the state just before this write and keeps the other write's changes.
        const created = await this.touchSnapshotHost(container.runId, scheduled, runDir, hostDir, hostPath, host);
        await this.captureDate(directory, dateDir, entryPath, current, pending, identity);
        if (created) await this.pruneSnapshots(container.runId);
        return { skipped: null, snapshotCaptured: scheduled };
      }
      // A scheduled run that skipped an empty date can find its own output there on a retry: complete, after a lost
      // response (raw.json is its own without snapshotCaptured and no marker), or partial, after an interrupted write
      // (its own cold marker without snapshotCaptured, and raw.json missing or its own uncaptured write; any other write
      // would have replaced the marker). Capturing now would save that output as the state to go back to. A previously
      // captured scheduled run writes snapshotCaptured: true, so if its snapshot and tombstone later expire, a retry
      // captures the current state and logs the expired run while pre-upgrade uncaptured writes keep legacy behavior. A
      // date whose entry was pruned is captured again: its first state is gone, and this write must still be revertible.
      const ownRaw = current !== null && currentCold && current.runId === container.runId;
      const ownOutput = pending.bytes === null
        ? ownRaw
        : pending.marker?.kind === "ingest" && pending.marker.category === "cold" && pending.marker.runId === container.runId && (current === null || ownRaw);
      const ownCaptured = pending.bytes === null
        ? ownRaw && currentSnapshotCaptured
        : ownOutput && ((pending.marker?.kind === "ingest" && pending.marker.snapshotCaptured === true) || (ownRaw && currentSnapshotCaptured));
      let legacyExpired = false;
      if (scheduled && ownOutput && !ownCaptured && !pruned) {
        legacyExpired = (await readLegacyExpiredFile(join(this.dataRoot, SNAPSHOTS_DIR, LEGACY_EXPIRED_FILE)))
          .some((item) => item.hostId === container.hostId && item.date === container.date && item.runId === container.runId);
        if (!legacyExpired) return { skipped: null, snapshotCaptured: false };
      }
      // A pruned, previously captured, or expired legacy date is captured even when empty: the run wrote it before, so a revert must be able to clear it.
      if (scheduled && !pruned && !ownCaptured && !legacyExpired && !(await this.holdsUsage(directory))) return { skipped: null, snapshotCaptured: false };
      if (host?.prunedAt) this.log(`Snapshot of run ${container.runId} on ${container.hostId} was pruned at ${host.prunedAt}; its earlier writes there can no longer be reverted`);
      const created = await this.touchSnapshotHost(container.runId, scheduled, runDir, hostDir, hostPath, host);
      await this.captureDate(directory, dateDir, entryPath, current, pending, identity);
      if (pruned) {
        const latest = await readSnapshotHost(hostPath);
        if (latest) await writeJsonFile(hostDir, hostPath, { ...latest, prunedDates: (latest.prunedDates ?? []).filter((date) => date !== container.date) });
      }
      if (host === null) {
        const generatedAtMs = Date.parse(container.generatedAt);
        const stale = Number.isFinite(generatedAtMs) && this.now().getTime() - generatedAtMs >= this.retention.finishedAgeMs;
        const noCommand = !scheduled && this.hasActiveCommand !== undefined && !this.checkActiveCommand(container.runId, container.hostId);
        if (stale || ownOutput || noCommand) {
          this.log(`Snapshot capture for unknown or expired run ${container.runId} on ${container.hostId} for ${container.date}; starting a new ${created ? "run" : "host"} record`);
        }
      }
      if (created) await this.pruneSnapshots(container.runId);
      return { skipped: null, snapshotCaptured: scheduled };
    });
  }

  /**
   * True when the date folder holds a non-hot `*.json` file a capture would keep: a regular file, or a symbolic link
   * to one. Any other link does not count, as capture leaves it out.
   */
  private async holdsUsage(directory: string): Promise<boolean> {
    let entries: import("node:fs").Dirent[];
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch (error) {
      if (errorCode(error) === "ENOENT") return false;
      throw error;
    }
    for (const entry of entries.filter(isCapturedFile)) {
      if (!entry.isSymbolicLink() || await linksToFile(join(directory, entry.name))) return true;
    }
    return false;
  }

  /**
   * True when any host folder of a run already holds a captured entry.json or prunedDates. Fails closed (returns true)
   * on unreadable files or directories so an unreadable snapshot on another host never blocks a targeted revert.
   */
  private async hasAnyCapturedDate(runDir: string): Promise<boolean> {
    try {
      const hostsDir = join(runDir, "hosts");
      const hostIds = await this.listDirectories(hostsDir);
      for (const hostId of hostIds) {
        const hostDir = join(hostsDir, hostId);
        const host = await readSnapshotHost(join(hostDir, "host.json"));
        if (host?.prunedDates?.length) return true;
        for (const date of (await this.listDirectories(hostDir)).filter(isCalendarDate)) {
          if (await fileExists(join(hostDir, date, "entry.json"))) return true;
        }
      }
      return false;
    } catch {
      return true;
    }
  }

  /**
   * True when an existing `scheduled: false` run without `provisionalScheduled` shows evidence of having been created
   * by a pre-upgrade `stopRun` before any capture: either no host holds any captured or pruned date yet (including an
   * interrupted initial stop that left an empty host directory before writing `reverted.json`), or at least one
   * stop-only host has `revertedAt === createdAt` and no host holds any date other than the run's `scheduled-YYYY-MM-DD`
   * date. Fails closed (returns false) on unreadable files or directories so another host never blocks capture.
   */
  private async isPreUpgradeStopFirstRun(runDir: string, runId: string, createdAt: string): Promise<boolean> {
    try {
      const namedDate = scheduledNamedDate(runId);
      const hostsDir = join(runDir, "hosts");
      const hostIds = await this.listDirectories(hostsDir);
      let hasAnyCaptured = false;
      let hasInitialStopOnlyHost = false;
      for (const hostId of hostIds) {
        const hostDir = join(hostsDir, hostId);
        const host = await readSnapshotHost(join(hostDir, "host.json"));
        const prunedDates = host?.prunedDates ?? [];
        const capturedDates: string[] = [];
        for (const date of (await this.listDirectories(hostDir)).filter(isCalendarDate)) {
          if (await fileExists(join(hostDir, date, "entry.json"))) capturedDates.push(date);
        }
        const allDates = [...prunedDates, ...capturedDates];
        if (allDates.length === 0) {
          const stop = await readJsonIfExists(join(hostDir, "reverted.json"));
          if (isObject(stop) && stop.revertedAt === createdAt) hasInitialStopOnlyHost = true;
        } else {
          hasAnyCaptured = true;
          if (namedDate === null || allDates.some((date) => date !== namedDate)) return false;
        }
      }
      return !hasAnyCaptured || hasInitialStopOnlyHost;
    } catch {
      return false;
    }
  }

  /**
   * Record a write by this run on this host, creating host.json for its first one. Every capture path comes through
   * here, so it also writes run.json afresh when it is missing, unreadable, invalid or another run's: unlike an entry,
   * it holds nothing that cannot be rebuilt. Returns true when a new run.json was written.
   */
  private async touchSnapshotHost(runId: string, scheduled: boolean, runDir: string, hostDir: string, hostPath: string, host: SnapshotHost | null): Promise<boolean> {
    await ensurePrivateDirectory(join(this.dataRoot, SNAPSHOTS_DIR));
    await ensurePrivateDirectory(runDir);
    const run = await readJsonIfExists(join(runDir, "run.json")).catch((error) => {
      if (error instanceof SyntaxError) return undefined;
      throw error;
    });
    const created = !isObject(run) || run.runId !== runId || typeof run.createdAt !== "string" || !Number.isFinite(Date.parse(run.createdAt)) || typeof run.scheduled !== "boolean";
    if (created) {
      await writeJsonFile(runDir, join(runDir, "run.json"), { runId, createdAt: this.now().toISOString(), scheduled });
    } else if (run.provisionalScheduled === true || (scheduled && !run.scheduled && await this.isPreUpgradeStopFirstRun(runDir, runId, run.createdAt as string))) {
      // A run stopped on another host before its first capture had no way to know whether it was scheduled; settle it
      // on capture or retry (including pre-upgrade stop-first records whose initial stop marker matches createdAt).
      await writeJsonFile(runDir, join(runDir, "run.json"), { runId, createdAt: run.createdAt, scheduled });
    }
    await ensurePrivateDirectory(join(runDir, "hosts"));
    await ensurePrivateDirectory(hostDir);
    await writeJsonFile(hostDir, hostPath, { ...host, lastWriteAt: this.now().toISOString() });
    return created;
  }

  /**
   * Link the date's files into a new `cap-<n>` folder and point entry.json at it, replacing any earlier entry. Until
   * entry.json is replaced, the old entry and its complete folder stand, so a crash leaves one whole snapshot; other
   * `cap-*` folders are orphans and are deleted afterwards.
   */
  private async captureDate(directory: string, dateDir: string, entryPath: string, current: RunIdentity, pending: PendingFile, identity: NonNullable<RunIdentity>): Promise<void> {
    await ensurePrivateDirectory(dateDir);
    const existing = await captureDirs(dateDir);
    const dir = `cap-${Math.max(0, ...existing.map((folder) => folder.n)) + 1}`;
    try {
      const { files, pending: capturedPending } = await captureFiles(directory, join(dateDir, dir));
      // An unreadable marker is null here; the captured folder keeps the file itself.
      const entry: SnapshotEntry = { dir, files, before: current, beforePending: pending.marker, capturedPending, writes: [identity] };
      await writeJsonFile(dateDir, entryPath, entry);
    } catch (error) {
      // The entry's rename can land and its chmod still fail: then the new folder is the snapshot and stays.
      // If the entry cannot be read back, the folder may be the snapshot, so it stays; at worst it is an orphan, which
      // the next capture of the date removes.
      const adopted = await readSnapshotEntry(entryPath).then((entry) => entry?.dir === dir, () => true);
      if (!adopted) await rm(join(dateDir, dir), { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }
    for (const folder of existing) {
      await rm(join(dateDir, folder.name), { recursive: true, force: true })
        .catch((error) => this.log(`Could not remove the old snapshot folder ${join(dateDir, folder.name)}: ${error instanceof Error ? error.message : String(error)}`));
    }
  }

  private async ensureDateDirectory(hostId: string, date: string): Promise<void> {
    await ensurePrivateDirectory(this.dataRoot);
    await ensurePrivateDirectory(join(this.dataRoot, hostId));
    await ensurePrivateDirectory(join(this.dataRoot, hostId, date.slice(0, 4)));
    await ensurePrivateDirectory(join(this.dataRoot, hostId, date.slice(0, 4), date.slice(5, 7)));
    await ensurePrivateDirectory(datePath(this.dataRoot, hostId, date));
  }

  /** Why a cold write is not made at all: a revert stopped its run, or holds the date against scheduled runs. Call under the snapshot lock. */
  private async coldSkip(container: RawUsageContainer, scheduled: boolean): Promise<"run-stopped" | "refill-hold" | null> {
    const hostDir = join(this.dataRoot, SNAPSHOTS_DIR, snapshotRunFolder(container.runId), "hosts", container.hostId);
    if (await fileExists(join(hostDir, "reverted.json"))) return "run-stopped";
    return scheduled && (await readHoldFile(this.holdPath(container.hostId))).includes(container.date) ? "refill-hold" : null;
  }

  private holdPath(hostId: string): string {
    return join(this.dataRoot, SNAPSHOTS_DIR, "holds", `${hostId}.json`);
  }

  /** The dates of a host that a revert restored and scheduled runs must not fill again. */
  async readRefillHold(hostId: string): Promise<Set<string>> {
    return new Set(await readHoldFile(this.holdPath(sanitizeHostId(hostId))));
  }

  /** Hold a date against scheduled refills. The caller holds the snapshot lock. */
  private async addHold(hostId: string, date: string): Promise<void> {
    const path = this.holdPath(hostId);
    const dates = await readHoldFile(path);
    if (dates.includes(date)) return;
    await ensurePrivateDirectory(join(this.dataRoot, SNAPSHOTS_DIR));
    await ensurePrivateDirectory(join(this.dataRoot, SNAPSHOTS_DIR, "holds"));
    await writeJsonFile(join(this.dataRoot, SNAPSHOTS_DIR, "holds"), path, { dates: [...dates, date].sort() });
  }

  /** End a date's refill hold. Takes the snapshot lock; the caller may hold the date's lock, never the snapshot lock. */
  private async releaseHold(hostId: string, date: string): Promise<void> {
    const path = this.holdPath(hostId);
    await this.withSnapshotLock(async () => {
      const dates = await readHoldFile(path);
      if (!dates.includes(date)) return;
      const rest = dates.filter((held) => held !== date);
      if (rest.length) await writeJsonFile(join(this.dataRoot, SNAPSHOTS_DIR, "holds"), path, { dates: rest });
      else await rm(path, { force: true });
    });
  }

  /** Run `run` holding the date locks of `dates`, taken one at a time in ascending order, so two reverts cannot deadlock. */
  private async withDateLocks<T>(dates: RevertDate[], run: () => Promise<T>): Promise<T> {
    // Each date once: taking a date's lock twice would wait for itself.
    const sorted = [...new Map(dates.map((target) => [`${target.hostId}/${target.date}`, target])).values()]
      .sort((a, b) => `${a.hostId}/${a.date}`.localeCompare(`${b.hostId}/${b.date}`));
    const take = (index: number): Promise<T> => index === sorted.length
      ? run()
      : this.withDateLock(sorted[index].hostId, sorted[index].date, () => take(index + 1));
    return take(0);
  }

  /**
   * Put the dates a cold run wrote on `hostIds` back as they were before its first write, and stop the run there.
   *
   * 1. Under the snapshot lock alone, stop the run on every host (reverted.json), so no later write of it can capture a
   *    date: the set of dates to restore is now fixed. Dates listed as pruned, or whose captured files are gone, are
   *    `missing`. Then, with no lock held, `onRunStopped` removes the run's queued commands.
   * 2. Take the date locks of the dates still to restore, in ascending order, then the snapshot lock, and hold them
   *    all to the end. An ingest takes one date lock and only then the snapshot lock, so this cannot deadlock.
   * 3. Check every date before changing any. A date written since the capture by something other than this run
   *    conflicts; a date another revert is restoring is `busy` and never changed. On a first attempt without
   *    `skipConflicts`, any conflict refuses the whole revert and nothing changes. Once a date has been changed, later
   *    attempts finish what was started and leave new conflicts as `skipped`. With `force`, conflicts are restored
   *    too: each is first saved in an undo run (see captureUndo), which can be reverted to put it back.
   * 4. Restore each date in phases (see restoreDate), so an attempt that stops partway can be retried.
   *
   * The revert is recorded in the revert journal (`.snapshots/reverts.json`) before step 1 and removed when the call
   * returns, refused or not. One that throws, or is cut off by a stop of the process, stays there and is finished by
   * replayReverts with the same options; abandonRevert gives up on it instead.
   *
   * Hot writes are never reverted: raw.hot.json stays as it is.
   */
  async revert(runId: string, options: RevertOptions): Promise<RevertResult> {
    assertText(runId, "runId");
    if (!options || !Array.isArray(options.hostIds) || options.hostIds.length === 0) throw new Error("hostIds must list at least one host");
    const hostIds = [...new Set(options.hostIds.map((hostId) => {
      if (typeof hostId !== "string" || sanitizeHostId(hostId) !== hostId) throw new Error(`Invalid host ID: ${String(hostId)}`);
      return hostId;
    }))].sort();
    const request: RevertJournalEntry = { runId, hostIds, skipConflicts: options.skipConflicts === true, ...(options.force === true ? { force: true } : {}), attempts: 0 };
    let attempt: RevertAttempt;
    try {
      attempt = (await this.revertRun(request, false))!;
    } catch (error) {
      // The journal entry stays, so the replay finishes what this attempt started.
      this.replaySoon(revertRequestKey(request));
      throw error;
    }
    if (attempt.retry) this.replaySoon(revertRequestKey(request));
    return attempt.result;
  }

  /**
   * One attempt at a revert, explicit or replayed. The journal entry goes in before the run is stopped and comes out
   * when the attempt returns, under the same locks as its last change, so it is there whenever a date may be left
   * half-restored. A replay does nothing once its entry is gone or turned into an abandon, and returns null.
   */
  private revertRun(request: RevertJournalEntry, replay: boolean): Promise<RevertAttempt | null> {
    return this.withAttempt(request.runId, (attempt) => this.revertAttempt(request, replay, attempt));
  }

  /** Run one attempt at a revert or abandon of a run. It calls `watch` under the snapshot lock to learn of later abandons. */
  private async withAttempt<T>(runId: string, run: (attempt: RunAttempt) => Promise<T>): Promise<T> {
    const attempt: RunAttempt = {
      abandoned: false,
      watch: () => { this.attempts.set(runId, (this.attempts.get(runId) ?? new Set()).add(attempt)); },
    };
    try {
      return await run(attempt);
    } finally {
      const attempts = this.attempts.get(runId);
      attempts?.delete(attempt);
      if (attempts?.size === 0) this.attempts.delete(runId);
    }
  }

  private async revertAttempt(request: RevertJournalEntry, replay: boolean, attempt: RunAttempt): Promise<RevertAttempt | null> {
    const { runId, hostIds } = request;
    const runDir = join(this.dataRoot, SNAPSHOTS_DIR, snapshotRunFolder(runId));
    let stopping: "started" | "done" | null = null;
    let found: Awaited<ReturnType<FilesystemUsageStore["revertDates"]>> | null;
    try {
      found = await this.withSnapshotLock(async () => {
        if (!(await this.journalHas(request, replay))) return null;
        attempt.watch();
        stopping = "started";
        await this.stopRun(runId, runDir, hostIds);
        stopping = "done";
        return this.revertDates(runDir, hostIds);
      });
    } finally {
      // Also when the attempt fails here, as every replay of it may: the run may be stopped on some hosts all the same.
      if (stopping) await this.reportStopped(runId, stopping === "done" ? hostIds : await this.stoppedAmong(runId, hostIds));
    }
    if (!found) return null;
    const result: RevertResult = { refused: false, restored: [], restorable: [], conflicts: [], skipped: [], busy: [], missing: found.missing, undoRunIds: [], retrying: false };
    const open = found.dates.filter((target) => target.entry.revertPhase !== "done");
    for (const target of found.dates) {
      if (target.entry.revertPhase !== "done") continue;
      result.restored.push({ hostId: target.hostId, date: target.date });
      if (target.entry.forced) result.undoRunIds = [...new Set([...result.undoRunIds, target.entry.forced.undoRunId])].sort();
    }
    if (open.length === 0) {
      await this.withSnapshotLock(() => this.journalRemove(request));
      return { result, retry: false };
    }
    // A date an earlier attempt finished means this revert has already changed the run's dates on these hosts.
    const started = open.length < found.dates.length;
    return this.withDateLocks(open, () => this.withSnapshotLock(async () => {
      // Again under every lock: an abandon may have come in while this attempt waited for them, and may have finished,
      // taking the entry with it. This attempt must not undo it.
      if (attempt.abandoned) {
        if (replay) return null;
        throw new RevertAbandoningError(runId);
      }
      if (!(await this.journalHas(request, replay))) return null;
      return this.revertLocked(request, runDir, open, started, result);
    }));
  }

  private journalPath(): string {
    return join(this.dataRoot, SNAPSHOTS_DIR, "reverts.json");
  }

  /** Rewrite the revert journal. The caller holds the snapshot lock. `change` returns null to leave it as it is. */
  private async journalUpdate(change: (entries: RevertJournalEntry[]) => RevertJournalEntry[] | null): Promise<void> {
    const path = this.journalPath();
    const next = change(await readJournalFile(path));
    if (next === null) return;
    if (next.length > 0) {
      await ensurePrivateDirectory(join(this.dataRoot, SNAPSHOTS_DIR));
      await writeJsonFile(join(this.dataRoot, SNAPSHOTS_DIR), path, { reverts: next });
    } else {
      await rm(path, { force: true });
    }
  }

  /**
   * For an explicit attempt, record the request in the journal if it is not there yet, and return true; while an
   * abandon of the run is journaled, throw RevertAbandoningError instead, before anything changes. For a replay, true
   * only while its entry is still there and not turned into an abandon. The caller holds the snapshot lock.
   */
  private async journalHas(request: RevertJournalEntry, replay: boolean): Promise<boolean> {
    const entries = await readJournalFile(this.journalPath());
    if (replay) return entries.some((entry) => sameRevertRequest(entry, request) && !entry.stuck);
    if (entries.some((entry) => entry.abandoning && entry.runId === request.runId)) throw new RevertAbandoningError(request.runId);
    if (entries.some((entry) => sameRevertRequest(entry, request) && !entry.stuck)) return true;
    // Not there yet, or kept as stuck: this attempt may change dates again, so a replay must finish it if it fails.
    // Either way it starts its failure count afresh: a count still in memory is from an entry that left, or from
    // before the mark (one that landed and then failed is not forgotten there).
    this.forgetReplayFailures(revertRequestKey(request));
    await this.journalUpdate((current) => current.some((entry) => sameRevertRequest(entry, request))
      ? current.map((entry) => sameRevertRequest(entry, request) ? withoutStuck(entry) : entry)
      : [...current, { ...request, attempts: 0 }]);
    return true;
  }

  /**
   * Take a revert out of the journal once an attempt returns. The caller holds the snapshot lock. If that fails, the
   * attempt fails too: the entry stays, so the replay runs the revert again, and the caller is told so rather than
   * given a result (restored, refused or busy) that the replay may later change.
   */
  private async journalRemove(request: RevertJournalEntry): Promise<void> {
    try {
      await this.journalUpdate((entries) => entries.some((entry) => sameRevertRequest(entry, request)) ? entries.filter((entry) => !sameRevertRequest(entry, request)) : null);
    } catch (error) {
      this.log(`Could not remove the revert of run ${request.runId} from the revert journal: ${error instanceof Error ? error.message : String(error)}`);
      throw error;
    }
    this.forgetReplayFailures(revertRequestKey(request));
  }

  /**
   * Keep a revert in the journal only for a date no attempt can finish, so that a replay leaves it alone. The caller
   * holds the snapshot lock. If that fails, the attempt fails too, as for journalRemove. Its failure count starts
   * afresh, in the journal too, since a replay pass loads the count from there.
   */
  private async journalMarkStuck(request: RevertJournalEntry): Promise<void> {
    try {
      await this.journalUpdate((entries) => entries.some((entry) => sameRevertRequest(entry, request) && !entry.stuck)
        ? entries.map((entry) => sameRevertRequest(entry, request) ? { ...entry, attempts: 0, stuck: true } : entry)
        : null);
    } catch (error) {
      this.log(`Could not record the revert of run ${request.runId} as stuck in the revert journal: ${error instanceof Error ? error.message : String(error)}`);
      throw error;
    }
    this.forgetReplayFailures(revertRequestKey(request));
  }

  /** A journal entry that is gone, or that no replay will run, starts its failure count afresh. */
  private forgetReplayFailures(key: string): void {
    this.replayFailures.delete(key);
    this.replayDue.delete(key);
  }

  /**
   * Replay the revert journal now: finish every journaled revert with its recorded options, and every journaled abandon.
   * The server calls this once at start. A replay that throws, or leaves a date whose marker it could not read, adds one
   * to its entry's `attempts`, is logged, and is tried again after a wait that doubles with each attempt. A call while a
   * replay runs makes it read the journal again once it is done. Ingests never wait for a replay: a date it is restoring
   * fails at once (DateBusyError), and every other date is written as usual.
   */
  replayReverts(): Promise<void> {
    return this.replay(false);
  }

  /** A pass on a timer (`timed`) skips entries whose wait after a failed replay has not run out; any other runs them all. */
  private replay(timed: boolean): Promise<void> {
    if (this.replaying) {
      this.replayAgain = true;
      if (!timed) this.replayAgainForced = true;
      return this.replaying;
    }
    this.replaying = (async () => {
      let pass = timed;
      try {
        for (;;) {
          this.replayAgain = false;
          this.replayAgainForced = false;
          await this.replayJournal(pass);
          if (!this.replayAgain) break;
          pass = !this.replayAgainForced;
        }
      } finally {
        // In the same step as the last check, with no wait between: a call from here on starts a new pass, never joins
        // one that will not run again.
        this.replaying = null;
      }
    })();
    return this.replaying;
  }

  private replayBackoff(attempts: number): number {
    return revertReplayDelay(this.replayDelayMs, attempts);
  }

  private async replayJournal(timed: boolean): Promise<void> {
    let entries: RevertJournalEntry[];
    try {
      entries = await this.withSnapshotLock(async () => {
        const read = await readJournalFile(this.journalPath());
        // Under the lock, so that no entry joins in between. Counts of entries no longer journaled go: a new entry for
        // the same request starts afresh. The count in memory starts from the journal's, and an entry that joins later
        // in this pass forgets it, so a failure is counted for the entry journaled then, not for the one read here.
        const keys = new Set(read.map(replayKey));
        for (const key of [...this.replayFailures.keys(), ...this.replayDue.keys()]) if (!keys.has(key)) this.forgetReplayFailures(key);
        for (const entry of read) {
          if (entry.attempts > (this.replayFailures.get(replayKey(entry)) ?? 0)) this.replayFailures.set(replayKey(entry), entry.attempts);
        }
        return read;
      });
      this.journalReadFailures = 0;
    } catch (error) {
      this.journalReadFailures++;
      this.log(`Could not read the revert journal (attempt ${this.journalReadFailures}): ${error instanceof Error ? error.message : String(error)}`);
      this.scheduleReplay(this.replayBackoff(this.journalReadFailures));
      return;
    }
    // The next timed pass comes when the first entry is due again: an old failure must not hold back a new one, and a
    // new one must not bring an old one back before its own wait has run out.
    let nextDue = Infinity;
    // An abandon covers the whole run, so a run with several abandon records is abandoned once a pass.
    const abandoned = new Set<string>();
    for (const entry of entries) {
      // Kept only for a date no attempt can finish: an abandon ends it.
      if (entry.stuck && !entry.abandoning) continue;
      if (entry.abandoning) {
        if (abandoned.has(entry.runId)) continue;
        abandoned.add(entry.runId);
      }
      const what = entry.abandoning ? `abandon of the revert of run ${entry.runId}` : `revert of run ${entry.runId} on ${entry.hostIds.join(", ")}`;
      const key = replayKey(entry);
      const due = this.replayDue.get(key);
      if (timed && due !== undefined && due > Date.now()) {
        nextDue = Math.min(nextDue, due);
        continue;
      }
      const failed = async (reason: string) => {
        const attempts = (this.replayFailures.get(key) ?? 0) + 1;
        this.replayFailures.set(key, attempts);
        const next = Date.now() + this.replayBackoff(attempts);
        this.replayDue.set(key, next);
        nextDue = Math.min(nextDue, next);
        this.log(`Replay of the ${what} ${reason} (attempt ${attempts})`);
        const same = (other: RevertJournalEntry) => entry.abandoning ? other.abandoning === true && other.runId === entry.runId : sameRevertRequest(other, entry);
        // Only for the entry that failed: one journaled since, or marked stuck, forgot the count under this lock.
        await this.withSnapshotLock(() => this.journalUpdate((current) => this.replayFailures.get(key) === attempts && current.some(same)
          ? current.map((other) => same(other) ? { ...other, attempts: other.attempts + 1 } : other)
          : null))
          .catch((journalError) => this.log(`Could not record the failed replay in the revert journal: ${journalError instanceof Error ? journalError.message : String(journalError)}`));
      };
      try {
        if (entry.abandoning) {
          const attempt = await this.abandonRun(entry.runId, true);
          if (attempt?.finished) {
            this.forgetReplayFailures(key);
            this.log(`Finished the ${what}`);
          } else if (attempt && attempt.result.unreadable.length > 0) {
            await failed(`left ${attempt.result.unreadable.length} date(s) it could not read`);
          }
          continue;
        }
        const attempt = await this.revertRun(entry, true);
        if (!attempt) continue;
        if (!attempt.retry) this.forgetReplayFailures(key);
        const { result } = attempt;
        if (result.refused) {
          this.log(`Replayed the ${what}: refused, no date changed; ${result.conflicts.length} conflicting date(s)`);
        } else {
          // The undo runs are named here: nothing else tells anyone what a replay saved before it overwrote a date.
          this.log(`Replayed the ${what}: ${result.restored.length} restored, ${result.skipped.length} skipped, ${result.busy.length} busy, ${result.missing.length} missing${result.undoRunIds.length > 0 ? `; undo runs ${result.undoRunIds.join(", ")}` : ""}`);
        }
        if (attempt.retry) await failed("left a date whose write marker could not be read");
      } catch (error) {
        await failed(`failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (nextDue < Infinity) this.scheduleReplay(Math.max(0, nextDue - Date.now()));
  }

  /**
   * After an explicit attempt failed: replay its entry within the base wait (sooner if another replay is due first),
   * whatever wait its earlier failed replays left. Its failure count stays, so a replay that fails again waits longer.
   */
  private replaySoon(key: string): void {
    this.replayDue.delete(key);
    this.scheduleReplay(this.replayDelayMs);
  }

  /** Replay the journal after `delay` ms, unless a replay is already due sooner. The timer does not keep the process up. */
  private scheduleReplay(delay: number): void {
    if (this.closed) return;
    const due = Date.now() + delay;
    if (this.replayTimer && this.replayTimer.due <= due) return;
    if (this.replayTimer) clearTimeout(this.replayTimer.timer);
    const timer = setTimeout(() => {
      this.replayTimer = null;
      void this.replay(true);
    }, delay);
    timer.unref();
    this.replayTimer = { timer, due };
  }

  /**
   * Give up on a revert of `runId` that cannot finish, such as one whose date lost its captured files. Every date it
   * started is left as it is, half-restored: an "abandoned" marker takes the place of its revert marker, so ingests
   * write it again and later reverts see the mix (see PendingMarker), and its entry is marked "abandoned", so a later
   * revert checks it from scratch. Each such date is logged. The run stays stopped.
   *
   * Crash-safe: the journal first records the abandon (turning any journaled revert of the run into it), so a replay
   * finishes the abandon and never the revert; the record goes once every date is done. A date that cannot be read
   * keeps the record, and the replay tries it again. Takes the same locks as a revert.
   */
  async abandonRevert(runId: string): Promise<AbandonResult> {
    assertText(runId, "runId");
    let attempt: AbandonAttempt;
    try {
      attempt = (await this.abandonRun(runId, false))!;
    } catch (error) {
      this.replaySoon(abandonReplayKey(runId));
      throw error;
    }
    if (attempt.result.unreadable.length > 0) this.replaySoon(abandonReplayKey(runId));
    return attempt.result;
  }

  private abandonRun(runId: string, replay: boolean): Promise<AbandonAttempt | null> {
    return this.withAttempt(runId, (attempt) => this.abandonAttempt(runId, replay, attempt));
  }

  private async abandonAttempt(runId: string, replay: boolean, attempt: RunAttempt): Promise<AbandonAttempt | null> {
    const runDir = join(this.dataRoot, SNAPSHOTS_DIR, snapshotRunFolder(runId));
    const ours = (entry: RevertJournalEntry) => entry.abandoning === true && entry.runId === runId;
    const dates = await this.withSnapshotLock(async () => {
      if (replay) {
        if (!(await readJournalFile(this.journalPath())).some(ours)) return null;
      } else {
        // Before the record: a write that lands and then fails must still count. Also when this abandon joins one already
        // journaled: the dates it finds may be more, so it is now the one that removes the record.
        for (const other of this.attempts.get(runId) ?? []) other.abandoned = true;
        // No count is forgotten for a revert this takes out of the journal: it starts afresh if journaled again, and one
        // still journaled because the write failed keeps its wait.
        await this.journalUpdate((entries) => {
          // A record not there yet starts its failure count afresh: a count still in memory is from a record that left.
          if (!entries.some(ours)) this.forgetReplayFailures(abandonReplayKey(runId));
          if (entries.some((entry) => entry.runId === runId && !entry.abandoning)) {
            // The abandon starts its own count: the revert's failed replays say nothing about it.
            return entries.map((entry) => entry.runId === runId ? { ...withoutStuck(entry), attempts: 0, abandoning: true } : entry);
          }
          return entries.some(ours) ? null : [...entries, { runId, hostIds: [], skipConflicts: false, attempts: 0, abandoning: true }];
        });
      }
      attempt.watch();
      return this.runDatesNotDone(runDir);
    });
    if (!dates) return null;
    return this.withDateLocks(dates, () => this.withSnapshotLock(async () => {
      // Again under every lock: another abandon of the run may have finished while this one waited, and a revert started
      // since then may own the markers now.
      if (!(await readJournalFile(this.journalPath())).some(ours)) return replay ? null : { result: { abandoned: [], unreadable: [] }, finished: false };
      const abandoned: RevertDate[] = [];
      const unreadable: RevertDate[] = [];
      for (const { hostId, date } of dates) {
        const dateDir = join(runDir, "hosts", hostId, date);
        const directory = datePath(this.dataRoot, hostId, date);
        const pendingPath = join(directory, PENDING_FILE);
        // A date whose entry or marker cannot be read is left for the replay, and the rest go on: abandon is the way out
        // of a stuck revert, so one bad file must not hold back the others. Writes that fail fail the abandon.
        let entry: SnapshotEntry | null;
        let pending: PendingFile;
        try {
          entry = await readSnapshotEntry(join(dateDir, "entry.json"));
          if (!entry || entry.revertPhase === "done") continue;
          pending = await readPendingFile(pendingPath);
        } catch (error) {
          this.log(`Could not abandon the revert of run ${runId} on ${hostId} for ${date}: ${error instanceof Error ? error.message : String(error)}; the replay tries it again`);
          unreadable.push({ hostId, date });
          continue;
        }
        const ownMarker = pending.marker?.kind === "revert" && pending.marker.runId === runId;
        if (!ownMarker && entry.revertPhase !== "files") {
          // A date a forced attempt saved and never started to restore: nothing will restore it now, so its undo run
          // must not put back what it saved. The save goes first; a stop between the two leaves an entry naming an
          // undo run with nothing for the date, which a later forced attempt treats as stale.
          // The entry then names the save this one would have replaced, if any. A save that cannot be read is left,
          // with the entry, for the replay, and the other dates go on.
          if (entry.forced?.provisional) {
            try {
              await this.dropUndoDate(entry.forced.undoRunId, hostId, date);
            } catch (error) {
              this.log(`Could not remove the save of ${hostId} for ${date} in undo run ${entry.forced.undoRunId}: ${error instanceof Error ? error.message : String(error)}; the replay tries it again`);
              unreadable.push({ hostId, date });
              continue;
            }
            await writeJsonFile(dateDir, join(dateDir, "entry.json"), withoutProvisional(entry));
          }
          continue;
        }
        // The phase first: a stop between the two leaves the marker, so the date is still found by the next attempt. A
        // provisional save stops being one: the restore started, so its undo run holds what it overwrote.
        if (entry.revertPhase !== "abandoned" || entry.forced?.provisional) await writeJsonFile(dateDir, join(dateDir, "entry.json"), { ...settled(entry), revertPhase: "abandoned" } satisfies SnapshotEntry);
        // The date may now be a mix that raw.json does not show: the marker says so to every later revert (see
        // PendingMarker).
        if (ownMarker) {
          const marker: PendingMarker = { kind: "abandoned", runId, ...(entry.forced || entry.left ? {} : { plain: true as const }) };
          await writeMarkerFile(directory, pendingPath, `${JSON.stringify(marker)}\n`);
        }
        await rmdir(directory).catch((error) => {
          if (errorCode(error) !== "ENOTEMPTY" && errorCode(error) !== "EEXIST" && errorCode(error) !== "ENOENT") throw error;
        });
        this.log(`Abandoned the revert of run ${runId} on ${hostId} for ${date}: the date is left half-restored`);
        abandoned.push({ hostId, date });
      }
      // The record stays for a date not done yet, and for a newer abandon of the run, which found every date this one
      // found and maybe more.
      const finished = unreadable.length === 0 && !attempt.abandoned;
      if (finished) {
        await this.journalUpdate((entries) => entries.some(ours) ? entries.filter((entry) => !ours(entry)) : null);
        this.forgetReplayFailures(abandonReplayKey(runId));
      }
      return { result: { abandoned, unreadable }, finished };
    }));
  }

  /**
   * Every captured date of a run, on every host, that a revert has not finished, including dates whose entry cannot be
   * read (the abandon reports those). Pruned dates are included too: their entry may still say what a revert left.
   * The caller holds the snapshot lock.
   */
  private async runDatesNotDone(runDir: string): Promise<RevertDate[]> {
    const list = async (path: string) => {
      try {
        return (await readdir(path)).sort();
      } catch (error) {
        if (errorCode(error) === "ENOENT" || errorCode(error) === "ENOTDIR") return [];
        throw error;
      }
    };
    const dates: RevertDate[] = [];
    for (const hostId of await list(join(runDir, "hosts"))) {
      for (const date of (await list(join(runDir, "hosts", hostId))).filter(isCalendarDate)) {
        const entry = await readSnapshotEntry(join(runDir, "hosts", hostId, date, "entry.json")).catch(() => undefined);
        if (entry === null || entry?.revertPhase === "done") continue;
        dates.push({ hostId, date });
      }
    }
    return dates;
  }

  /**
   * The hosts whose stop marker is there after stopping the run failed partway, whichever step failed. A host that
   * cannot be checked is logged and left to the replay. Never throws.
   */
  private async stoppedAmong(runId: string, hostIds: string[]): Promise<string[]> {
    const stopped: string[] = [];
    for (const hostId of hostIds) {
      try {
        if (await this.isRunStopped(runId, hostId)) stopped.push(hostId);
      } catch (error) {
        this.log(`Could not check whether the run ${runId} is stopped on ${hostId}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return stopped;
  }

  /** Call `onRunStopped` for hosts the run is stopped on. Never throws. The caller holds no lock. */
  private async reportStopped(runId: string, hostIds: string[]): Promise<void> {
    if (!hostIds.length) return;
    try {
      await this.onRunStopped?.(runId, hostIds);
    } catch (error) {
      this.log(`Could not remove the queued commands of the stopped run ${runId} on ${hostIds.join(", ")}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** Revert step 1. The caller holds the snapshot lock. A stopped host keeps its first `revertedAt`. */
  private async stopRun(runId: string, runDir: string, hostIds: string[]): Promise<void> {
    const revertedAt = this.now().toISOString();
    await ensurePrivateDirectory(join(this.dataRoot, SNAPSHOTS_DIR));
    await ensurePrivateDirectory(runDir);
    const run = await readJsonIfExists(join(runDir, "run.json")).catch((error) => {
      if (error instanceof SyntaxError) return undefined;
      throw error;
    });
    const created = !isObject(run) || run.runId !== runId || typeof run.createdAt !== "string" || !Number.isFinite(Date.parse(run.createdAt)) || typeof run.scheduled !== "boolean";
    if (created) {
      // A run stopped before its first capture: whether it was scheduled is not known yet (another host may still capture).
      const hasKnownScheduled = isObject(run) && run.runId === runId && typeof run.scheduled === "boolean";
      await writeJsonFile(runDir, join(runDir, "run.json"), {
        runId,
        createdAt: revertedAt,
        scheduled: hasKnownScheduled ? run.scheduled : false,
        ...(hasKnownScheduled ? {} : { provisionalScheduled: true as const }),
      });
    } else if (run.scheduled === false && run.provisionalScheduled !== true && !(await this.hasAnyCapturedDate(runDir))) {
      // Replaying an interrupted legacy initial stop (where run.json landed before the first reverted.json): no host
      // has captured yet, so mark it provisional so a later scheduled capture on another host settles scheduled=true.
      await writeJsonFile(runDir, join(runDir, "run.json"), { runId, createdAt: run.createdAt, scheduled: false, provisionalScheduled: true as const });
    }
    await ensurePrivateDirectory(join(runDir, "hosts"));
    for (const hostId of hostIds) {
      const hostDir = join(runDir, "hosts", hostId);
      await ensurePrivateDirectory(hostDir);
      const stopPath = join(hostDir, "reverted.json");
      const stop = await readJsonIfExists(stopPath).catch((error) => {
        if (error instanceof SyntaxError) return undefined;
        throw error;
      });
      if (!isObject(stop) || typeof stop.revertedAt !== "string") await writeJsonFile(hostDir, stopPath, { revertedAt });
      if (await readSnapshotHost(join(hostDir, "host.json")) === null) await writeJsonFile(hostDir, join(hostDir, "host.json"), { lastWriteAt: revertedAt });
    }
    if (created && !isUndoRunId(runId)) await this.pruneSnapshots(runId);
  }

  /**
   * The captured dates of a stopped run on `hostIds`, with their entries. The caller holds the snapshot lock. A date
   * listed in `prunedDates` is missing even if its entry is still there: pruning lists a date before deleting its
   * files, so the entry may point at files already gone.
   */
  private async revertDates(runDir: string, hostIds: string[]): Promise<{ dates: Array<RevertDate & { entry: SnapshotEntry }>; missing: RevertDate[] }> {
    const dates: Array<RevertDate & { entry: SnapshotEntry }> = [];
    const missing: RevertDate[] = [];
    for (const hostId of hostIds) {
      const hostDir = join(runDir, "hosts", hostId);
      const pruned = new Set((await readSnapshotHost(join(hostDir, "host.json")))?.prunedDates ?? []);
      for (const date of [...pruned].sort()) missing.push({ hostId, date });
      let names: string[];
      try {
        names = await readdir(hostDir);
      } catch (error) {
        if (errorCode(error) === "ENOENT") continue;
        throw error;
      }
      for (const date of names.filter(isCalendarDate).sort()) {
        if (pruned.has(date)) continue;
        const entry = await readSnapshotEntry(join(hostDir, date, "entry.json"));
        if (entry) dates.push({ hostId, date, entry });
      }
    }
    return { dates, missing };
  }

  /**
   * Revert steps 3 and 4. The caller holds the date locks of `dates` and the snapshot lock. The journal entry comes out
   * when the attempt returns, unless a date is left busy with this revert's marker that no attempt can finish (its
   * captured files are lost): that takes an abandon, which removes the entry.
   */
  private async revertLocked(request: RevertJournalEntry, runDir: string, dates: RevertDate[], startedBefore: boolean, result: RevertResult): Promise<RevertAttempt> {
    const { runId, skipConflicts } = request;
    const force = request.force === true;
    let leftBusy = false;
    // `dropUndo`: an undo run an earlier forced attempt saved the date in, before stopping short of any change to it. It
    // no longer holds what the date has, and no restore followed it, so its entry for the date goes, before the date's
    // entry stops naming it: once it does, no later attempt would know to remove it.
    // `strip`: the entry names a save no longer (or the spent one again), written before the restore starts.
    const plan: Array<RevertDate & { entry: SnapshotEntry; finishOnly: boolean; dropUndo?: string; strip?: boolean }> = [];
    // With force: conflicting dates to save in an undo run before any date changes.
    const toForce: Array<RevertDate & { entry: SnapshotEntry; dateDir: string; dropUndo?: string }> = [];
    const undoRunIds = new Set(result.undoRunIds);
    let started = startedBefore;
    // A marker that could not be read may be this revert's own, from an attempt that changed the date. Until one is
    // read, the call cannot say that no date changed, so it fails with the read error instead of refusing.
    let unreadMarker: unknown = null;
    // Dates with a provisional save, as read here, and whose restore has not started (no marker of this revert): if the
    // attempt does not plan one, its save goes at the end (see below). Read once, under the locks held to the end.
    const unstarted = new Map<string, RevertDate & { entry: SnapshotEntry }>();
    for (const { hostId, date } of dates) {
      const dateDir = join(runDir, "hosts", hostId, date);
      // Read again under the locks. Nothing can have captured since the stop, but an earlier attempt may have moved on.
      const entry = await readSnapshotEntry(join(dateDir, "entry.json"));
      if (!entry) continue;
      if (entry.revertPhase === "done") {
        started = true;
        result.restored.push({ hostId, date });
        if (entry.forced) undoRunIds.add(entry.forced.undoRunId);
        continue;
      }
      if (entry.revertPhase === "files") started = true;
      const directory = datePath(this.dataRoot, hostId, date);
      const captured = join(dateDir, entry.dir);
      // A marker that cannot be read is a conflict for its date alone: the other dates can still be restored.
      let pending: PendingFile;
      try {
        pending = await readPendingFile(join(directory, PENDING_FILE));
      } catch (error) {
        this.log(`Could not read the write marker of ${hostId} on ${date}: ${error instanceof Error ? error.message : String(error)}`);
        unreadMarker ??= error;
        // A capture that lost files cannot be restored whatever the marker says, and `missing` never refuses a first
        // attempt, so it is reported as that. Not for a date already restored: its marker says how to finish.
        const lost = entry.revertPhase !== "files" && await (async () => !(await this.capturedFilesPresent(captured,
          await entryHasPending(entry, captured) ? [...entry.files, PENDING_FILE] : entry.files)))().catch(() => false);
        if (lost) result.missing.push({ hostId, date });
        else result.conflicts.push({ hostId, date, reason: "interrupted-write", runId: null, category: null });
        continue;
      }
      const ownMarker = pending.marker?.kind === "revert" && pending.marker.runId === runId;
      // This revert's own marker means an earlier attempt changed the date, even if it cannot go on now.
      if (ownMarker) started = true;
      else if (entry.forced?.provisional) unstarted.set(`${hostId}/${date}`, { hostId, date, entry });
      if (entry.revertPhase === "files") {
        // An earlier attempt restored the files; only putting the marker back is left. That needs the captured marker
        // while this revert's marker is still there; once it was swapped, finishing touches neither usage nor snapshot.
        if (ownMarker && await entryHasPending(entry, captured) && !(await this.capturedFilesPresent(captured, [PENDING_FILE]))) {
          this.log(`Snapshot of run ${runId} on ${hostId} for ${date} has lost its captured write marker; the date stays half-restored and busy until the revert is abandoned`);
          result.missing.push({ hostId, date });
          leftBusy = true;
          continue;
        }
        plan.push({ hostId, date, entry, finishOnly: true });
        continue;
      }
      if (!(await this.capturedFilesPresent(captured, await entryHasPending(entry, captured) ? [...entry.files, PENDING_FILE] : entry.files))) {
        // With this revert's marker on it, an earlier attempt changed the date: it stays busy until the revert is abandoned.
        this.log(`Snapshot of run ${runId} on ${hostId} for ${date} has lost captured files; the date cannot be restored${ownMarker ? " and stays half-restored and busy until the revert is abandoned" : ""}`);
        result.missing.push({ hostId, date });
        if (ownMarker) leftBusy = true;
        continue;
      }
      if (pending.marker?.kind === "revert") {
        if (pending.marker.runId !== runId) {
          result.busy.push({ hostId, date, runId: pending.marker.runId });
          continue;
        }
        // This revert's own marker: an earlier attempt stopped partway through the files. Restore them again.
        plan.push({ hostId, date, entry, finishOnly: false });
        continue;
      }
      let superseded = false;
      if (entry.left) {
        // An undo run's save whose forced restore has not started, or that a newer provisional save may still replace:
        // that revert may still restore the date, or remove the save. Until then the undo run leaves the date alone, as
        // if that revert were restoring it. A save a later restore superseded is skipped unless forced: undoing the
        // later undo run comes first, and this one would put back an older state over it.
        const source = await this.saveSource(entry.left.runId, runId, hostId, date).catch((error) => {
          this.log(`Could not read the entry of run ${entry.left!.runId} on ${hostId} for ${date}: ${error instanceof Error ? error.message : String(error)}`);
          return "pending" as const;
        });
        if (source === "pending") {
          result.busy.push({ hostId, date, runId: entry.left.runId });
          continue;
        }
        if (source === "superseded") {
          const conflict: RevertConflict = { hostId, date, reason: "superseded", ...await rawRun(directory) };
          if (!force) {
            // Straight to `skipped`: an older save is no reason to refuse the dates this undo run can restore.
            result.skipped.push(conflict);
            continue;
          }
          superseded = true;
        }
      }
      if (force && entry.forced) {
        // An earlier forced attempt saved the date in its undo run and stopped before this revert's marker. While the
        // date is still exactly what the undo run saved, that undo run holds it; a write since, even one that stopped
        // before raw.json, makes it stale, and the date is saved again below.
        const saved = await this.forcedStillCurrent(entry.forced.undoRunId, hostId, date, directory, pending).catch((error) => {
          this.log(`Could not compare ${hostId} on ${date} with undo run ${entry.forced!.undoRunId}: ${error instanceof Error ? error.message : String(error)}`);
          return false;
        });
        if (saved) {
          plan.push({ hostId, date, entry, finishOnly: false });
          continue;
        }
      }
      // A spent save (an abandoned restore's) stays named only while the date is still exactly as that restore left it:
      // it then holds what that restore overwrote, and nothing came since. Asked before the conflict check, which can
      // find the revert's own finished restore a conflict: an undo entry's `left` is not what its restore leaves, nor
      // does a capture list a link that had no content then.
      const spent = spentSave(entry);
      let holds = false;
      try {
        holds = spent !== undefined && await this.asSaveLeft(spent, hostId, date, directory, pending);
      } catch (error) {
        // Not known, so the entry keeps what it names and the date is left alone, as when the conflict check fails.
        this.log(`Could not compare ${hostId} on ${date} with what undo run ${spent} expects: ${error instanceof Error ? error.message : String(error)}`);
        result.conflicts.push({ hostId, date, reason: "newer-write", ...await rawRun(directory) });
        continue;
      }
      // Any error while checking a date is a conflict for that date alone: it is not known to be unchanged. Force does not
      // take such a date either: what it holds could not be checked, so it is not known to be safe to save.
      let checked = true;
      // A restore abandoned partway, by this revert or another, may have left the date a mix of what it found and
      // what it restored. The marker the abandon leaves makes it conflict (see PendingMarker), and force saves it again.
      const conflict = holds ? null : superseded ? { hostId, date, reason: "superseded" as const, ...await rawRun(directory) }
        : await this.revertConflict(runId, hostId, date, directory, captured, entry, pending).catch((error): RevertConflict => {
          this.log(`Could not check ${hostId} on ${date} for later writes: ${error instanceof Error ? error.message : String(error)}`);
          checked = false;
          return { hostId, date, reason: "newer-write", runId: null, category: null };
        });
      // Only a provisional save goes: once a restore started after a save, its undo run holds what that restore overwrote.
      const dropUndo = entry.forced?.provisional ? entry.forced.undoRunId : undefined;
      if (!conflict) {
        // Nothing to overwrite, so a provisional save goes. Unless the spent one holds the date, the entry then names no
        // save, and the spent one's undo run skips the date as superseded.
        const { forced: _saved, ...plain } = entry;
        plan.push({
          hostId, date, entry: holds && spent !== undefined ? { ...plain, forced: { undoRunId: spent } } : plain, finishOnly: false, dropUndo,
          strip: entry.forced !== undefined && (!holds || entry.forced.provisional === true),
        });
      } else if (force && checked) toForce.push({ hostId, date, entry, dateDir, dropUndo });
      else result.conflicts.push(conflict);
    }
    if (result.conflicts.length > 0 && !started && !skipConflicts && !force) {
      if (unreadMarker !== null) throw unreadMarker;
      await this.journalRemove(request);
      return { result: { ...result, refused: true, restorable: plan.map(({ hostId, date }) => ({ hostId, date })) }, retry: false };
    }
    // With any superseded dates of an undo run, which went straight to `skipped`.
    result.skipped = [...result.conflicts, ...result.skipped].sort((a, b) => `${a.hostId}/${a.date}`.localeCompare(`${b.hostId}/${b.date}`));
    result.conflicts = [];
    // Read each host's refill hold before changing any date. An invalid one fails the revert here, not after a date's
    // revert marker is written, which would leave that date busy on every attempt.
    for (const hostId of new Set([...plan.filter((target) => !target.finishOnly), ...toForce].map((target) => target.hostId))) await readHoldFile(this.holdPath(hostId));
    // Save every forced date before changing any, all in one undo run for this attempt. The date's entry names the undo
    // run first: a stop before the undo entry is written leaves it naming an undo run with nothing for the date, which
    // the next attempt treats as stale and saves the date again. Written the other way round, a stop would leave an
    // undo entry no date names, and reverting that undo run would put back a date it never overwrote.
    let undoRunId: string | null = null;
    for (const target of toForce) {
      // The stale save first: a removal that fails then leaves no empty undo run behind.
      if (target.dropUndo) await this.dropUndoDate(target.dropUndo, target.hostId, target.date);
      undoRunId ??= await this.newUndoRun(runId);
      // Provisional until this restore starts. "abandoned" stays: the date may still be a mix of what an earlier restore
      // left. A spent save stays named, as the one this replaces.
      const spent = spentSave(target.entry);
      const entry: SnapshotEntry = { ...target.entry, forced: { undoRunId, provisional: true, ...(spent ? { replaces: spent } : {}) } };
      await writeJsonFile(target.dateDir, join(target.dateDir, "entry.json"), entry);
      await this.captureUndo(undoRunId, runId, target.hostId, target.date, target.dateDir, target.entry);
      plan.push({ hostId: target.hostId, date: target.date, entry, finishOnly: false });
    }
    try {
      for (const target of plan) {
        const dateDir = join(runDir, "hosts", target.hostId, target.date);
        // A plain restore of a date an earlier forced attempt saved. The entry stops naming a save that is stale or no
        // longer holds the date before the restore starts, so a retry that finds this revert's marker does not report
        // it; a provisional save goes first.
        if (target.dropUndo) await this.dropUndoDate(target.dropUndo, target.hostId, target.date);
        if (target.strip) await writeJsonFile(dateDir, join(dateDir, "entry.json"), target.entry);
        if (!target.finishOnly) await this.restoreDate(runId, target.hostId, target.date, dateDir, target.entry);
        await this.finishRestore(runId, target.hostId, target.date, dateDir, { ...target.entry, revertPhase: "files" });
        result.restored.push({ hostId: target.hostId, date: target.date });
        if (target.entry.forced) undoRunIds.add(target.entry.forced.undoRunId);
      }
    } finally {
      if (plan.length) this.usageChanged();
    }
    result.restored.sort((a, b) => `${a.hostId}/${a.date}`.localeCompare(`${b.hostId}/${b.date}`));
    // A date whose marker could not be read may be this revert's own, half-restored: the entry stays for the replay.
    const retry = unreadMarker !== null;
    if (!retry) {
      // A forced request leaves the journal now, so no attempt of it will restore a date it did not plan (busy, missing,
      // or not checkable): an earlier attempt's provisional save of such a date goes, as on an abandon. A plain request
      // of the run is a separate journal entry and leaves the forced one's saves alone.
      if (force) {
        // A date this revert's marker is on is not among them: left out because it cannot be finished, its restore
        // started, and the save holds what it overwrote. The abandon settles it.
        for (const target of plan) unstarted.delete(`${target.hostId}/${target.date}`);
        for (const { hostId, date, entry } of unstarted.values()) {
          const dateDir = join(runDir, "hosts", hostId, date);
          await this.dropUndoDate(entry.forced!.undoRunId, hostId, date);
          await writeJsonFile(dateDir, join(dateDir, "entry.json"), withoutProvisional(entry));
        }
      }
      if (!leftBusy) await this.journalRemove(request);
      // Kept only for the date no attempt can finish: no replay restores what this call reported busy or skipped.
      else await this.journalMarkStuck(request);
    }
    return { result: { ...result, undoRunIds: [...undoRunIds].sort(), retrying: retry }, retry };
  }

  private async capturedFilesPresent(captured: string, files: string[]): Promise<boolean> {
    for (const name of files) {
      try {
        if (!(await lstat(join(captured, name))).isFile()) return false;
      } catch (error) {
        if (errorCode(error) === "ENOENT") return false;
        throw error;
      }
    }
    return true;
  }

  /**
   * A new undo run for a forced attempt of `runId`'s revert: `undo:<runId>:<time>`, with a counter if that is taken. A
   * run ID too long for that, as one of an undo of an undo gets, is replaced by the start of its hash: an ID over the
   * limit could never be reverted. The caller holds the snapshot lock.
   */
  private async newUndoRun(runId: string): Promise<string> {
    const named = (name: string) => `${UNDO_RUN_PREFIX}${name}:${this.now().toISOString()}`;
    const base = named(runId).length <= MAX_ID_LENGTH - UNDO_COUNTER_LENGTH ? named(runId) : named(snapshotRunFolder(runId).slice(0, 32));
    for (let n = 1; ; n++) {
      const undoRunId = n === 1 ? base : `${base}:${n}`;
      const undoDir = join(this.dataRoot, SNAPSHOTS_DIR, snapshotRunFolder(undoRunId));
      if (await fileExists(undoDir)) continue;
      await ensurePrivateDirectory(join(this.dataRoot, SNAPSHOTS_DIR));
      await ensurePrivateDirectory(undoDir);
      await writeJsonFile(undoDir, join(undoDir, "run.json"), { runId: undoRunId, createdAt: this.now().toISOString(), scheduled: false });
      return undoRunId;
    }
  }

  /**
   * Save a conflicting date in the undo run before a forced revert overwrites it: its files and its `.pending` as they
   * are, kept as bytes, so even an unreadable marker comes back with them. The state the restore will leave, the
   * reverted run's captured files, is linked into the `left` folder. The caller holds the date's lock and the snapshot
   * lock.
   */
  private async captureUndo(undoRunId: string, runId: string, hostId: string, date: string, sourceDateDir: string, source: SnapshotEntry): Promise<void> {
    const undoDir = join(this.dataRoot, SNAPSHOTS_DIR, snapshotRunFolder(undoRunId));
    const hostDir = join(undoDir, "hosts", hostId);
    const hostPath = join(hostDir, "host.json");
    await this.touchSnapshotHost(undoRunId, false, undoDir, hostDir, hostPath, await readSnapshotHost(hostPath));
    const dateDir = join(hostDir, date);
    await ensurePrivateDirectory(dateDir);
    const directory = datePath(this.dataRoot, hostId, date);
    const pending = await readPendingFile(join(directory, PENDING_FILE));
    // Unreadable or invalid: the files are saved all the same, and no identity is known.
    const raw = await readJson(join(directory, "raw.json")).catch(() => null);
    const saved = await captureFiles(directory, join(dateDir, "cap-1"));
    // captureFiles keeps only a `.pending` that is a file. One read through a link is saved as the bytes read.
    if (pending.bytes !== null && !saved.pending) {
      await writeFile(join(dateDir, "cap-1", PENDING_FILE), pending.bytes, { mode: 0o600 });
      saved.pending = true;
    }
    const left = await captureFiles(join(sourceDateDir, source.dir), join(dateDir, LEFT_DIR));
    // The restore keeps a symbolic link the capture does not cover (see restoreDate), so the link is part of what it
    // leaves. Only its target is recorded, not what it leads to: a file of this date is compared itself, and any other
    // file is not this date's, and may be changed by the restore of another date.
    const links = await linkTargets(directory, source.files);
    const entry: SnapshotEntry = {
      dir: "cap-1", files: saved.files, before: identityOf(raw), beforePending: pending.marker, capturedPending: saved.pending,
      writes: [], left: { runId, files: left.files, links, pending: left.pending },
    };
    await writeJsonFile(dateDir, join(dateDir, "entry.json"), entry);
  }

  /**
   * Remove a stale undo run's entry for a date: the save of a forced attempt that stopped before changing the date,
   * replaced since. The caller does this before the date's entry stops naming that undo run. If the entry cannot be
   * removed, the attempt fails and the next one tries again: left over, reverting it would put a state back that no
   * restore overwrote. Its folder goes after it; a folder left without its entry is never read.
   */
  private async dropUndoDate(undoRunId: string, hostId: string, date: string): Promise<void> {
    const dateDir = join(this.dataRoot, SNAPSHOTS_DIR, snapshotRunFolder(undoRunId), "hosts", hostId, date);
    // Only a provisional save comes here, and a revert of the undo run leaves those alone; one such a revert has touched
    // all the same stays, since its result named it. An invalid one goes: no revert can use it. One that cannot be read
    // fails the attempt: what it holds is not known.
    const undo = await readSnapshotEntry(join(dateDir, "entry.json")).catch((error) => {
      if (errorCode(error) !== undefined) throw error;
      return null;
    });
    if (undo?.revertPhase !== undefined) return;
    await rm(join(dateDir, "entry.json"), { force: true });
    await rm(dateDir, { recursive: true, force: true })
      .catch((error) => this.log(`Could not remove the stale undo save ${dateDir}: ${error instanceof Error ? error.message : String(error)}`));
  }

  /**
   * Where `undoRunId`'s save of the date stands with the forced revert of `runId` that made it:
   * - "pending": the save is provisional, or a provisional save may still replace it. A restore that has started but
   *   not recorded its files leaves that revert's marker on the date, which a revert of the undo run reports as busy.
   * - "current": the entry names it, settled.
   * - "superseded": the entry no longer names it: a later save replaced it and that restore started. (A save removed as
   *   stale or abandoned has no entry left to revert.)
   * The caller holds the date's lock and the snapshot lock.
   */
  private async saveSource(runId: string, undoRunId: string, hostId: string, date: string): Promise<"pending" | "current" | "superseded"> {
    const source = await readSnapshotEntry(join(this.dataRoot, SNAPSHOTS_DIR, snapshotRunFolder(runId), "hosts", hostId, date, "entry.json"));
    if (source?.forced?.provisional && (source.forced.undoRunId === undoRunId || source.forced.replaces === undoRunId)) return "pending";
    return source?.forced?.undoRunId === undoRunId ? "current" : "superseded";
  }

  /**
   * True when the date is still exactly what `undoRunId` saved: the same files and the same `.pending`, or none, and the
   * same links for the restore to keep, which a save of their content alone would not show. Never once a revert of the
   * undo run has touched its entry: reverting it again would change nothing.
   */
  private async forcedStillCurrent(undoRunId: string, hostId: string, date: string, directory: string, pending: PendingFile): Promise<boolean> {
    const dateDir = join(this.dataRoot, SNAPSHOTS_DIR, snapshotRunFolder(undoRunId), "hosts", hostId, date);
    const undo = await readSnapshotEntry(join(dateDir, "entry.json"));
    if (!undo?.left || undo.revertPhase !== undefined) return false;
    if (!sameLinks(await linkTargets(directory, undo.left.files), undo.left.links)) return false;
    const captured = join(dateDir, undo.dir);
    return sameAsCaptured(directory, captured, undo.files, await entryHasPending(undo, captured), pending);
  }

  /**
   * True when the date is still exactly as the forced restore that `undoRunId` saved it for left it, so that undo run
   * can still put back what was overwritten. Never once a revert of the undo run has touched its entry.
   */
  private async asSaveLeft(undoRunId: string, hostId: string, date: string, directory: string, pending: PendingFile): Promise<boolean> {
    const dateDir = join(this.dataRoot, SNAPSHOTS_DIR, snapshotRunFolder(undoRunId), "hosts", hostId, date);
    // An invalid entry holds nothing a revert could use.
    const undo = await readSnapshotEntry(join(dateDir, "entry.json")).catch((error) => {
      if (errorCode(error) !== undefined) throw error;
      return null;
    });
    if (!undo?.left || undo.revertPhase !== undefined) return false;
    return sameAsCaptured(directory, join(dateDir, LEFT_DIR), undo.left.files, undo.left.pending, pending, undo.left.links);
  }

  /**
   * Has something other than this run written the date since its capture? The same rule as a capture's (see capture):
   * - no marker: not if raw.json is one of this run's cold writes (its write was the last to finish), or the captured
   *   identity with every file still the captured one. The captured identity alone is not enough: the run that wrote
   *   it may have written again since, keeping other runs' files beside it.
   * - this run's own cold ingest marker: not if raw.json is this run's or the captured one (its attempt was the last
   *   to start, since any other would have replaced the marker).
   * - the marker an abandoned plain revert of this run left: not if raw.json is this run's or the captured one.
   * - any other marker: not if it is the captured marker and raw.json and every file are still the captured ones (an
   *   earlier write of this run that failed before changing anything puts the captured marker back).
   */
  private async revertConflict(revertRunId: string, hostId: string, date: string, directory: string, captured: string, entry: SnapshotEntry, pending: PendingFile): Promise<RevertConflict | null> {
    const rawPath = join(directory, "raw.json");
    let raw: unknown = null;
    let readable = true;
    try {
      raw = await readJson(rawPath);
    } catch (error) {
      if (errorCode(error) !== "ENOENT") {
        // Unreadable, or invalid JSON: whoever wrote it, it is not known to be this run's or the captured one.
        if (!(error instanceof SyntaxError)) this.log(`Could not read ${rawPath}: ${error instanceof Error ? error.message : String(error)}`);
        readable = false;
      }
    }
    const current = readable ? identityOf(raw) : null;
    const runId = readable && isObject(raw) && typeof raw.runId === "string" ? raw.runId : null;
    const category = readable && isObject(raw) && typeof raw.category === "string" ? raw.category : null;
    if (entry.left) {
      // An undo entry: the date must still be exactly as the forced restore left it. Its identity says little on its
      // own, since the restore put another run's raw.json back.
      const left = join(captured, "..", LEFT_DIR);
      if (await sameAsCaptured(directory, left, entry.left.files, entry.left.pending, pending, entry.left.links)) return null;
      const leftPending = entry.left.pending ? await readFile(join(left, PENDING_FILE)).catch(() => null) : null;
      const otherMarker = pending.bytes !== null && !(leftPending !== null && leftPending.equals(pending.bytes));
      return { hostId, date, reason: otherMarker ? "interrupted-write" : "newer-write", runId, category };
    }
    const ours = (identity: RunIdentity, cold: boolean) => cold && identity !== null && entry.writes.some((write) => sameIdentity(write, identity));
    const currentOurs = ours(current, category === "cold");
    const rawKnown = readable && (currentOurs || sameIdentity(current, entry.before));
    // An abandoned restore's marker says more than raw.json: the date is a mix, not another run's finished write.
    if (!rawKnown) return { hostId, date, reason: pending.marker?.kind === "abandoned" ? "interrupted-write" : "newer-write", runId, category };
    if (pending.bytes === null) {
      // The captured state counts only with no marker in it either: one that had a marker which is gone since was
      // followed by a write that finished.
      if (currentOurs || (!(await entryHasPending(entry, captured)) && await unchangedSinceCapture(directory, captured, entry.files))) return null;
      return { hostId, date, reason: "newer-write", runId, category };
    }
    const marker = pending.marker;
    if (marker?.kind === "ingest" && ours({ runId: marker.runId, generatedAt: marker.generatedAt }, marker.category === "cold")) return null;
    if (marker?.kind === "abandoned" && marker.plain && marker.runId === revertRunId) return null;
    const capturedPending = await readFile(join(captured, PENDING_FILE)).catch((error) => {
      if (errorCode(error) === "ENOENT") return null;
      throw error;
    });
    if (capturedPending && capturedPending.equals(pending.bytes) && sameIdentity(current, entry.before)
      && await unchangedSinceCapture(directory, captured, entry.files)) return null;
    return { hostId, date, reason: "interrupted-write", runId, category };
  }

  /**
   * Revert step 5 up to the files: write this revert's marker, hold the date, put the captured files back (usage files
   * and archives first, raw.json last, as an ingest commits), delete the others, then record the phase. Each file is
   * copied to a temp file and renamed into place: renaming a link of the same inode over the target would do nothing.
   * raw.hot.json and `.tmp-*` files are never touched. Repeating it after a stop partway gives the same result.
   */
  private async restoreDate(runId: string, hostId: string, date: string, dateDir: string, entry: SnapshotEntry): Promise<void> {
    const directory = datePath(this.dataRoot, hostId, date);
    const captured = join(dateDir, entry.dir);
    // The marker first: a stop after it leaves the date busy, and a retry restores it again, hold included. A hold
    // written first would outlive a failed marker write and keep scheduled runs off a date the revert never changed.
    await this.ensureDateDirectory(hostId, date);
    await writeMarkerFile(directory, join(directory, PENDING_FILE), `${JSON.stringify({ kind: "revert", runId } satisfies PendingMarker)}\n`);
    await this.addHold(hostId, date);
    const temps: string[] = [];
    const put = async (name: string) => {
      const temp = await writeTempFile(directory, await readFile(join(captured, name)));
      temps.push(temp);
      await renameTempFile(temp, join(directory, name));
    };
    try {
      const keep = new Set(entry.files);
      for (const name of entry.files.filter((name) => name !== "raw.json").sort()) await put(name);
      for (const found of await readdir(directory, { withFileTypes: true })) {
        // A symbolic link is never deleted: no run writes one, so it is not a run's output. One that held content at
        // capture is replaced by its captured copy above; one that did not, or points at a file a run wrote, stays.
        if (!isCapturedFile(found) || found.isSymbolicLink() || found.name === "raw.json" || keep.has(found.name)) continue;
        await rm(join(directory, found.name), { force: true });
      }
      if (keep.has("raw.json")) await put("raw.json");
      else {
        const found = await lstat(join(directory, "raw.json")).catch((error) => {
          if (errorCode(error) === "ENOENT") return null;
          throw error;
        });
        if (found && !found.isSymbolicLink()) await rm(join(directory, "raw.json"), { force: true });
      }
    } finally {
      for (const temp of temps) await rm(temp, { force: true }).catch(() => undefined);
    }
    await writeJsonFile(dateDir, join(dateDir, "entry.json"), { ...entry, revertPhase: "files" } satisfies SnapshotEntry);
  }

  /**
   * Revert step 5, the rest: put back the marker the captured state had (an interrupted write's, kept so it stays
   * detectable), or remove this revert's, then remove the folder if it is empty and record the date as done. If the
   * marker is no longer this revert's, an earlier attempt already swapped it and a later write may have followed; the
   * date's files are left as they are.
   */
  private async finishRestore(runId: string, hostId: string, date: string, dateDir: string, entry: SnapshotEntry): Promise<void> {
    const directory = datePath(this.dataRoot, hostId, date);
    const pendingPath = join(directory, PENDING_FILE);
    const pending = await readPendingFile(pendingPath);
    if (pending.marker?.kind === "revert" && pending.marker.runId === runId) {
      const capturedPending = await readFile(join(dateDir, entry.dir, PENDING_FILE)).catch((error) => {
        if (errorCode(error) === "ENOENT") return null;
        throw error;
      });
      if (capturedPending) await writeMarkerFile(directory, pendingPath, capturedPending);
      else await rm(pendingPath, { force: true });
    }
    // On every attempt, as an earlier one may have stopped between the marker and here. A folder a later write filled
    // is not empty and stays.
    await rmdir(directory).catch((error) => {
      if (errorCode(error) !== "ENOTEMPTY" && errorCode(error) !== "EEXIST" && errorCode(error) !== "ENOENT") throw error;
    });
    await writeJsonFile(dateDir, join(dateDir, "entry.json"), { ...settled(entry), revertPhase: "done" } satisfies SnapshotEntry);
  }

  private async ingestLocked(container: RawUsageContainer, options: IngestOptions): Promise<IngestResult> {
    const hostId = container.hostId;
    const directory = datePath(this.dataRoot, hostId, container.date);
    // Before anything else: a date a revert is restoring fails at once.
    const pendingPath = join(directory, PENDING_FILE);
    const previousPending = await readPendingFile(pendingPath);
    if (previousPending.marker?.kind === "revert") throw new DateBusyError(hostId, container.date, previousPending.marker.runId);

    const records = parseCcusage(container.data);
    if (records.some((record) => record.date !== container.date)) {
      throw new Error(`Parsed usage records must all use container date ${container.date}`);
    }
    const grouped = toolRecords(records);
    for (const toolId of documentToolIds(container.data)) {
      if (!grouped.has(toolId)) grouped.set(toolId, []);
    }
    const toolIds = [...grouped.keys()].sort();
    // A skipped write leaves the folder as it found it, so the check comes before the folder is created or chmodded.
    if (options.skipIfStoredAfter !== undefined) {
      const storedAt = await this.newestStoredAt(hostId, container.date, this.now().getTime() + STORED_AHEAD_TOLERANCE_MS);
      if (storedAt !== null && storedAt > options.skipIfStoredAfter) return { written: false, hostId, date: container.date, skipped: "newer-usage-stored" };
    }
    const rawPath = join(directory, "raw.json");
    const previousRaw = await fileExists(rawPath) ? await readJson(rawPath) : null;
    const previousToolIds = previousRaw === null ? new Set<string>() : rawToolIds(previousRaw);
    // A stopped run or a held date is skipped whatever its tool files hold. Checked again under the lock that captures.
    if (container.category === "cold") {
      const skipped = await this.withSnapshotLock(() => this.coldSkip(container, options.scheduled === true));
      if (skipped) return { written: false, hostId, date: container.date, skipped };
    }

    // Merge with what is stored, per tool and model. A cold run fails on any unreadable file of a tool it merges; a hot
    // run replaces the tools it reports, so only the files it keeps must be readable, as before.
    const cold = container.category === "cold";
    const forceReplace = options.forceReplace === true;
    const reported = new Set(toolIds);
    const required = forceReplace
      ? new Set<string>()
      : new Set([...previousToolIds, ...toolIds].filter((toolId) => cold || !reported.has(toolId)));
    const { files: storedFiles, owned } = await readStoredToolFiles(directory, hostId, container.date, {
      required, named: new Set([...previousToolIds, ...toolIds]), listed: previousToolIds, forceReplace, log: this.log,
    });
    // The same date in a timezone with other hours: its rows cannot be compared with this run's.
    const otherTimezone = new Set([...storedFiles].filter(([toolId, { value }]) => reported.has(toolId) && typeof value.timezone === "string" && !sameHours(container.date, value.timezone, container.timezone)).map(([toolId]) => toolId));
    const merge = mergeDayUsage([...storedFiles.values()].flatMap((file) => file.records), [...grouped.values()].flat(), {
      category: container.category,
      forceReplace,
      repriceHistorical: options.repriceHistorical === true,
      reportedTools: reported,
      replaceTools: otherTimezone,
    });
    // What a kept reference to raw.json becomes, now that this write replaces that file. It stays when it means this
    // run and this run has the same row (`inRun`), as in a retry. It moves to the archive when the raw.json on disk is
    // the one it means. Otherwise the write that made it never stored its raw.json, or this run no longer holds the row,
    // so no file has its source and the name is dropped rather than left to point at another run's.
    const previousIdentity = identityOf(previousRaw);
    const rowKey = (record: UsageRecord) => JSON.stringify([record.provider, record.model]);
    const byKey = (rows: UsageRecord[]) => new Map(aggregateByModel(rows).map((record) => [rowKey(record), record]));
    const storedRows = byKey([...storedFiles.values()].flatMap((file) => file.records));
    const incomingRows = byKey([...grouped.values()].flat());
    // The raw.json on disk can have a file's identity without its rows or with other amounts: a retry under the same
    // identity that brought other data failed before it replaced raw.json. Only a date with a write marker can hold such
    // files, since every completed write settles the references of the files it keeps. Elsewhere the identity decides: an
    // older version may have parsed the same raw.json differently. It also decides when raw.json cannot be parsed (null).
    let previousRows: Array<Map<string, UsageRecord>> | null | undefined;
    // Set when a row does not match the raw.json with its identity. That file is then archived although nothing names
    // it, so it is not lost at once if the mismatch has another cause than a failed retry.
    let unmatchedRaw = false;
    const sameAmounts = (a: UsageRecord, b: UsageRecord) => sameTokens(a, b) && costsEqual(a.costUsd, b.costUsd);
    const inPreviousRaw = (record: UsageRecord, same: typeof sameTokens): boolean => {
      if (previousPending.bytes === null) return true;
      if (previousRows === undefined) {
        try {
          const { data } = previousRaw as RawUsageContainer;
          // Versions before 8488922 read a cost written as text, which now counts as missing.
          const asBefore = JSON.parse(JSON.stringify(data), (key, value) => key === "cost" && typeof value === "string" ? Number(value) : value) as unknown;
          previousRows = [data, asBefore].map((document) => byKey([...toolRecords(parseCcusage(document)).values()].flat()));
        } catch {
          previousRows = null;
        }
      }
      if (previousRows === null) return true;
      const matches = previousRows.some((rows) => {
        const source = rows.get(rowKey(record));
        return source !== undefined && same(source, storedRows.get(rowKey(record))!);
      });
      unmatchedRaw ||= !matches;
      return matches;
    };
    const rawReference = (provenance: RowProvenance, inRun: boolean, inPrevious: () => boolean): "keep" | "archive" | "drop" => {
      if (provenance.rawFile !== "raw.json") return "keep";
      const { runId, generatedAt } = provenance;
      if (inRun && runId === container.runId && generatedAt === container.generatedAt) return "keep";
      if (previousRaw === null) return "drop";
      // Without an identity on either side there is nothing to tell them apart by.
      if (previousIdentity === null || runId === undefined || generatedAt === undefined) return "archive";
      return sameIdentity({ runId, generatedAt }, previousIdentity) && inPrevious() ? "archive" : "drop";
    };
    const identicalRows = new Set(merge.decisions.filter((decision) => decision.label === "identical").map((decision) => JSON.stringify([decision.toolId, decision.model])));
    const rowReference = (record: UsageRecord, file: StoredToolFile, costOnly = false) =>
      rawReference(rowProvenance(record, file.value), !costOnly && identicalRows.has(rowKey(record)), () => inPreviousRaw(record, sameAmounts));
    const tokensInRun = (record: UsageRecord): boolean => {
      const incoming = incomingRows.get(rowKey(record));
      return incoming !== undefined && sameTokens(incoming, storedRows.get(rowKey(record))!);
    };
    const tokenReference = (record: UsageRecord) => {
      const source = tokenSource(record);
      return source ? rawReference(source, tokensInRun(record), () => inPreviousRaw(record, sameTokens)) : "keep";
    };
    // A kept file's own source is a run that reports the tool with the tokens of at least one of the file's rows, if it
    // has any. Only the tokens count: a row's cost can come from an earlier run, and then the row says so itself.
    const fileReference = (toolId: string, file: StoredToolFile) => rawReference(
      ownProvenance(file.value),
      reported.has(toolId) && (file.records.length === 0 || file.records.some(tokensInRun)),
      () => file.records.length === 0 || file.records.some((record) => inPreviousRaw(record, sameTokens)),
    );
    const keptRowReference = (toolId: string, row: MergedUsageRow) => row.source === "incoming"
      ? "keep"
      : rowReference(row.source === "kept-cost" ? row.costFrom : row.record, storedFiles.get(toolId)!, row.source === "kept-cost");
    const plans: ToolPlan[] = [];
    for (const toolId of [...new Set([...storedFiles.keys(), ...owned, ...toolIds])].sort()) {
      const merged = merge.tools.get(toolId);
      const stored = storedFiles.get(toolId);
      const isReported = reported.has(toolId);
      // A cold run writes only the tools its merge changed: a tool it reports with no rows and none stored gets no
      // empty file. A hot run writes every tool it reports, as before.
      // A file in another timezone is rewritten even if its usage is the same: the dashboard shows only files in its own.
      const moved = isReported && stored !== undefined && stored.value.timezone !== container.timezone;
      if (forceReplace ? isReported : merged?.changed || moved || (!cold && isReported)) plans.push({ toolId, kind: "write", rows: merged?.rows ?? [] });
      else if (forceReplace) {
        if (owned.has(toolId)) plans.push({ toolId, kind: "delete" });
      } else if (stored && (fileReference(toolId, stored) !== "keep" || stored.records.some((record) => rowReference(record, stored) !== "keep" || tokenReference(record) !== "keep"))) {
        plans.push({ toolId, kind: "retarget", file: stored });
      }
    }
    // The run's own files are renamed first: until a file naming the new archive is in place, a failed ingest can still
    // remove that archive.
    plans.sort((a, b) => Number(a.kind === "retarget") - Number(b.kind === "retarget"));
    const planNamesArchive = (plan: ToolPlan) => plan.kind === "write"
      ? plan.rows.some((row) => keptRowReference(plan.toolId, row) === "archive" || (row.source === "stored" && tokenReference(row.record) === "archive"))
      : plan.kind === "retarget" && (fileReference(plan.toolId, plan.file) === "archive" || plan.file.records.some((record) => rowReference(record, plan.file) === "archive" || tokenReference(record) === "archive"));
    // Archive the replaced raw.json while anything kept still names it, and whenever a tool it lists is gone from the
    // run: the archive is then the only copy of that tool's raw usage, even if its file is gone too.
    const namesArchive = plans.filter(planNamesArchive).length > 0;
    const needsArchive = namesArchive || unmatchedRaw || [...previousToolIds].some((toolId) => !reported.has(toolId));
    // A cold run that keeps everything writes nothing. Not on a date without raw.json (an idle date must still count as
    // stored), and not over an interrupted write, which this one must finish.
    const unchanged = cold && !forceReplace && previousRaw !== null && previousPending.bytes === null && plans.every((plan) => plan.kind === "retarget");
    // Before the first change, and after everything that can reject the write without touching the folder. A skipped
    // write leaves the folder as it found it, so the folder is created only after this.
    let snapshotCaptured = false;
    if (container.category === "cold") {
      const outcome = await this.capture(
        container,
        directory,
        identityOf(previousRaw),
        isObject(previousRaw) && previousRaw.category === "cold",
        isObject(previousRaw) && previousRaw.snapshotCaptured === true,
        previousPending,
        options.scheduled === true,
        unchanged,
      );
      if (outcome.skipped === "unchanged") {
        // Nothing to write, so no snapshot, archive or raw.json change: the run that wrote the date stays the newest,
        // and can still be reverted. A manual run still ends the date's refill hold.
        if (options.scheduled !== true) {
          await this.releaseHold(hostId, container.date).catch((holdError) => this.log(`Could not end the refill hold of ${hostId} on ${container.date}: ${holdError instanceof Error ? holdError.message : String(holdError)}`));
        }
        return { written: false, hostId, date: container.date, skipped: "unchanged", decisions: merge.decisions };
      }
      if (outcome.skipped) return { written: false, hostId, date: container.date, skipped: outcome.skipped };
      snapshotCaptured = outcome.snapshotCaptured;
    }
    await this.ensureDateDirectory(hostId, container.date);

    if (previousPending.unreadable) this.log(`Replacing an unreadable write marker ${pendingPath}`);
    const rawObject = snapshotCaptured
      ? { ...container, snapshotCaptured: true }
      : "snapshotCaptured" in container
        ? Object.fromEntries(Object.entries(container).filter(([key]) => key !== "snapshotCaptured"))
        : container;
    const rawContents = JSON.stringify(rawObject);
    const tempFiles: Array<{ temp: string; target: string; namesArchive?: boolean }> = [];
    let archivedRawFile: string | undefined;
    // The new archive is kept once a retained file that names it, or the new raw.json, is in place.
    let keepArchive = false;
    // Set once this ingest starts writing its marker, and once its first usage file is in place.
    let markerWritten = false;
    let changed = false;
    const marker: PendingMarker = {
      kind: "ingest",
      runId: container.runId,
      generatedAt: container.generatedAt,
      category: container.category,
      ...(snapshotCaptured ? { snapshotCaptured: true as const } : {}),
    };
    try {
      if (needsArchive) {
        // The marker goes in before the first change to the folder, and the new archive is one. The flag is set first:
        // the marker's rename can land and its chmod still fail, and putting the old marker back is safe either way.
        markerWritten = true;
        await writeMarkerFile(directory, pendingPath, `${JSON.stringify(marker)}\n`);
        archivedRawFile = await archiveRaw(rawPath, directory, this.now(), (name) => { archivedRawFile = name; });
      }
      const resolved = ({ rawFile, ...run }: RowProvenance, reference: ReturnType<typeof rawReference>): RowProvenance =>
        reference === "archive" ? { ...run, rawFile: archivedRawFile! } : reference === "drop" || rawFile === undefined ? run : { ...run, rawFile };
      const keptTokenSource = (record: UsageRecord) => {
        const source = tokenSource(record);
        return source ? { tokenSource: resolved(source, tokenReference(record)) } : {};
      };
      for (const plan of plans) {
        if (plan.kind === "delete") continue;
        let value: unknown;
        const namesArchive = planNamesArchive(plan);
        if (plan.kind === "write") {
          const stored = storedFiles.get(plan.toolId);
          const records = plan.rows.map((row) => {
            if (row.source === "incoming") return row.record;
            // A kept row says where it came from, since its file now names this run.
            const provenance = resolved(rowProvenance(row.source === "kept-cost" ? row.costFrom : row.record, stored!.value), keptRowReference(plan.toolId, row));
            // A row with its cost from an earlier run and its tokens from this one names both, so that a later write of
            // this file cannot lose where the tokens came from.
            const tokens = row.source === "kept-cost"
              ? { tokenSource: { runId: container.runId, generatedAt: container.generatedAt, rawFile: "raw.json" } }
              : keptTokenSource(row.record);
            return { ...withoutProvenance(row.record), ...provenance, ...tokens };
          });
          value = containerForFile(container, plan.toolId, records);
        } else {
          // Kept whole: only its references to the replaced raw.json change.
          const { value: file, records: rows } = plan.file;
          const ofFile = fileReference(plan.toolId, plan.file);
          value = {
            ...file,
            // Undefined leaves the field out of the JSON.
            rawFile: resolved(ownProvenance(file), ofFile).rawFile,
            records: (file.records as UsageRecord[]).map((record, index) => {
              const reference = rowReference(rows[index], plan.file);
              const inherits = Object.keys(ownProvenance(record)).length === 0;
              const sameSource = reference === (inherits ? ofFile : "keep");
              if (sameSource && tokenReference(rows[index]) === "keep") return record;
              return { ...withoutProvenance(record), ...(sameSource ? ownProvenance(record) : resolved(rowProvenance(record, file), reference)), ...keptTokenSource(rows[index]) };
            }),
          };
        }
        tempFiles.push({ temp: await writeTempFile(directory, `${JSON.stringify(value)}\n`), target: join(directory, `${plan.toolId}.json`), ...(namesArchive ? { namesArchive } : {}) });
      }
      // raw.json and the hot marker go last, marker after raw.json. Freshness is read from those two files, so once a
      // reader sees the new run, this date's usage files are already in place.
      tempFiles.push({ temp: await writeTempFile(directory, rawContents), target: rawPath });
      if (container.category === "hot") {
        const { data: _data, ...metadata } = container;
        tempFiles.push({ temp: await writeTempFile(directory, `${JSON.stringify(metadata)}\n`), target: join(directory, HOT_SNAPSHOT_FILE) });
      }
      if (!markerWritten) {
        markerWritten = true;
        await writeMarkerFile(directory, pendingPath, `${JSON.stringify(marker)}\n`);
      }
      for (const file of tempFiles) {
        if (file.target === rawPath) {
          // After the tool files it keeps, before raw.json: a forced replace drops the tools its run does not have.
          for (const plan of plans) {
            if (plan.kind !== "delete") continue;
            changed = true;
            await rm(join(directory, `${plan.toolId}.json`), { force: true });
          }
        }
        // Not renameTempFile: the flag must be set as soon as the rename lands, even if the chmod after it fails.
        await rename(file.temp, file.target);
        changed = true;
        // Once raw.json is replaced, the archive is the only copy of the old one.
        if (file.namesArchive || file.target === rawPath) keepArchive = true;
        await chmod(file.target, 0o600);
      }
      // The last rename is done, so the date holds this run in full. A marker that cannot be removed does not fail the
      // write: the usage is complete, a run that went on would otherwise publish while reporting this date as failed,
      // and the next write to the date replaces the marker.
      markerWritten = false;
      await rm(pendingPath, { force: true }).catch((removeError) => this.log(`Could not remove the write marker ${pendingPath}: ${removeError instanceof Error ? removeError.message : String(removeError)}`));
      await pruneRawArchives(directory, this.log, archivedRawFile);
      // A manual cold write ends the date's refill hold: the owner asked for the date again. The usage is in place, so
      // a hold that cannot be cleared is logged, not failed; the next manual write tries again.
      if (container.category === "cold" && options.scheduled !== true) {
        await this.releaseHold(hostId, container.date).catch((holdError) => this.log(`Could not end the refill hold of ${hostId} on ${container.date}: ${holdError instanceof Error ? holdError.message : String(holdError)}`));
      }
      const hotRunRecorded = container.category === "hot" && options.recordHotRun !== false && await this.commitHotRun(container);
      return { written: true, hostId, date: container.date, toolIds, ...(archivedRawFile ? { archivedRawFile } : {}), ...(hotRunRecorded ? { hotRunRecorded } : {}), decisions: merge.decisions };
    } catch (error) {
      // Until a retained file that names it, or the new raw.json, is in place, nothing needs the new archive. After that
      // it stays, and pruning keeps the count bounded. Without this, an ingest that keeps failing would add an archive
      // on every attempt.
      // A new archive that could not be removed is a change to the folder, so the marker stays for it.
      let archiveLeft = false;
      if (archivedRawFile && !keepArchive) {
        await rm(join(directory, archivedRawFile), { force: true }).catch((removeError) => {
          archiveLeft = true;
          this.log(`Could not remove the raw archive ${archivedRawFile} in ${directory}: ${removeError instanceof Error ? removeError.message : String(removeError)}`);
        });
      } else if (archivedRawFile) await pruneRawArchives(directory, this.log, archivedRawFile);
      // A failure before the first usage file moved, with no archive left behind, leaves the date as it was, so its
      // marker goes back to what it was: none, or the marker of an earlier write that was itself interrupted. Otherwise
      // this marker stays.
      if (markerWritten && !changed && !archiveLeft) {
        const restore = previousPending.bytes === null
          ? rm(pendingPath, { force: true })
          : writeMarkerFile(directory, pendingPath, previousPending.bytes);
        await restore.catch((restoreError) => this.log(`Could not restore the write marker ${pendingPath}: ${restoreError instanceof Error ? restoreError.message : String(restoreError)}`));
      }
      throw error;
    } finally {
      // Once the hot run is recorded too, or the write failed with some files already replaced.
      if (changed) this.usageChanged();
      for (const file of tempFiles) await rm(file.temp, { force: true }).catch(() => undefined);
    }
  }

  /**
   * Record a hot run once every date it covers holds this run's hot snapshot. Each ingest writes its own date before
   * checking the others, so whichever date lands last sees the whole run, in any order. A run without a range (older
   * publishers) covers only its own date. A run with an unusable range is never recorded.
   * The record only moves forward: see `replacesHotRun`. A late or repeated upload can carry an older run.
   */
  private async commitHotRun(container: RawUsageContainer): Promise<boolean> {
    const hostId = container.hostId;
    const range = container.range ? hotRunRange(container) : { from: container.date, to: container.date };
    if (!range) {
      this.log(`Not recording hot run ${container.runId} for ${hostId}: range ${container.range!.from}..${container.range!.to} must contain ${container.date} and span at most ${MAX_HOT_RUN_DAYS} days`);
      return false;
    }
    let generatedAt = container.generatedAt;
    for (let date = range.from; date <= range.to; date = nextDate(date)) {
      const path = join(datePath(this.dataRoot, hostId, date), HOT_SNAPSHOT_FILE);
      let snapshot: unknown;
      try {
        snapshot = await readJson(path);
      } catch (error) {
        if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return false;
        if (!(error instanceof SyntaxError)) throw error;
        this.log(`Skipping unreadable usage snapshot ${path}: ${error.message}`);
        return false;
      }
      if (!isObject(snapshot) || snapshot.runId !== container.runId) return false;
      if (typeof snapshot.generatedAt === "string" && Date.parse(snapshot.generatedAt) > Date.parse(generatedAt)) generatedAt = snapshot.generatedAt;
    }
    // A real hot run's range starts on or before the day it ran, by the publisher's clock and by the store's. A run
    // for future dates (a command, or a publisher a day or more ahead) is not recorded: it would hold the record until
    // those dates arrive. Checking both clocks keeps a replay after midnight from recording a run rejected the day it
    // ran, and keeps a publisher whose clock is ahead from recording a run that skips the store's today.
    const ranOn = localDate(new Date(generatedAt), container.timezone);
    const today = localDate(this.now(), container.timezone);
    if (range.from > ranOn || range.from > today) {
      this.log(`Not recording hot run ${container.runId} for ${hostId}: range ${range.from}..${range.to} starts after ${range.from > ranOn ? `${ranOn}, the day it ran` : `today, ${today}`}`);
      return false;
    }
    const run: StoredHotRun = { hostId, timezone: container.timezone, runId: container.runId, generatedAt, range };
    const target = join(this.dataRoot, hostId, HOT_RUN_FILE);
    // Only a missing or unreadable record counts as none. An I/O error must fail the ingest: treating it as no record
    // would let an older run replace the newest one.
    const existing = await this.readHotRunFile(target, true);
    if (existing && !replacesHotRun(existing, run, this.now())) return false;
    const temp = await writeTempFile(join(this.dataRoot, hostId), `${JSON.stringify(run)}\n`);
    try {
      await renameTempFile(temp, target);
    } finally {
      await rm(temp, { force: true }).catch(() => undefined);
    }
    return true;
  }

  /**
   * True once a revert has stopped the run on the host: every cold write of it there is dropped from then on. Takes no
   * lock, so it answers at once while a revert runs; the marker appears whole and is never removed.
   */
  isRunStopped(runId: string, hostId: string): Promise<boolean> {
    return fileExists(join(this.dataRoot, SNAPSHOTS_DIR, snapshotRunFolder(runId), "hosts", hostId, "reverted.json"));
  }

  /**
   * How far a revert got with a run on a host. "stopping": a journaled revert names the host, and may have failed, or been
   * cut off, before it wrote the stop marker. New work for the run there would be accepted and then lost. The journal is
   * read first: a revert leaves it only once its marker is on disk, so it is seen in one or the other. A journal that
   * cannot be read does not hide a marker that can.
   */
  async runState(runId: string, hostId: string): Promise<RunState> {
    let stopping = false;
    let unread: { error: unknown } | undefined;
    try {
      stopping = (await readJournalFile(this.journalPath())).some((entry) => entry.runId === runId && !entry.abandoning && entry.hostIds.includes(hostId));
    } catch (error) {
      unread = { error };
    }
    if (await this.isRunStopped(runId, hostId)) return "stopped";
    if (unread) throw unread.error;
    return stopping ? "stopping" : "live";
  }

  /**
   * The hosts a run has a snapshot or a stop marker on; for an undo run, those with something to undo. Waits for a revert
   * that is changing files: a forced one may still be saving dates of more hosts in the undo run asked about.
   */
  async snapshotHostIds(runId: string): Promise<string[]> {
    return this.withSnapshotLock(async () => {
      const hosts = join(this.dataRoot, SNAPSHOTS_DIR, snapshotRunFolder(runId), "hosts");
      const hostIds = (await this.listDirectories(hosts)).filter((hostId) => sanitizeHostId(hostId) === hostId);
      if (!isUndoRunId(runId)) return hostIds;
      const kept = await Promise.all(hostIds.map((hostId) => this.undoHostKept(join(hosts, hostId)).catch(() => true)));
      return hostIds.filter((_, index) => kept[index]);
    });
  }

  /**
   * Whether an undo run still has something on a host: a saved date, a pruned one or a stop marker. An abandon takes back
   * a save whose restore never started (see dropUndoDate), which may leave only the folder.
   */
  private async undoHostKept(hostDir: string): Promise<boolean> {
    if (await fileExists(join(hostDir, "reverted.json")) || (await readSnapshotHost(join(hostDir, "host.json")))?.prunedDates?.length) return true;
    for (const date of (await this.listDirectories(hostDir)).filter(isCalendarDate)) if (await fileExists(join(hostDir, date, "entry.json"))) return true;
    return false;
  }

  private async listDirectories(path: string): Promise<string[]> {
    try {
      return (await readdir(path, { withFileTypes: true })).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
    } catch (error) {
      if (errorCode(error) === "ENOENT") return [];
      throw error;
    }
  }

  /**
   * Every run with a snapshot or a stop marker, and the reverts not finished yet. Takes no lock, so it answers while a
   * revert runs; each file is read whole, but the list can show a revert partway. What cannot be read is logged and
   * named in `unreadable`, and the rest is listed.
   */
  async listSnapshots(): Promise<SnapshotList> {
    const root = join(this.dataRoot, SNAPSHOTS_DIR);
    const unreadable: string[] = [];
    const read = async <T>(path: string, reader: (path: string) => Promise<T>): Promise<T | null> => {
      try {
        return await reader(join(root, path));
      } catch (error) {
        this.log(`Could not list the snapshot file ${path}: ${error instanceof Error ? error.message : String(error)}`);
        unreadable.push(path);
        return null;
      }
    };
    const runs: ListedRun[] = [];
    for (const folder of (await this.listDirectories(root)).filter((name) => /^[0-9a-f]{64}$/.test(name))) {
      const run = await read(join(folder, "run.json"), async (path) => {
        const value = await readJsonIfExists(path);
        if (value === undefined) return null;
        if (!isObject(value) || typeof value.runId !== "string" || typeof value.createdAt !== "string" || typeof value.scheduled !== "boolean") throw new Error("Invalid snapshot run record");
        // Another run's record: a revert of the ID it names would not touch what is in this folder.
        if (snapshotRunFolder(value.runId) !== folder) throw new Error(`Snapshot run record of another run: ${value.runId}`);
        return { runId: value.runId, createdAt: value.createdAt, scheduled: value.scheduled };
      });
      if (!run) continue;
      const hosts: ListedRunHost[] = [];
      const unreadBeforeRun = unreadable.length;
      for (const hostId of await read(join(folder, "hosts"), (path) => this.listDirectories(path)) ?? []) {
        if (sanitizeHostId(hostId) !== hostId) continue;
        const hostDir = join(folder, "hosts", hostId);
        const unreadBefore = unreadable.length;
        const [host, stopped, names] = await Promise.all([
          read(join(hostDir, "host.json"), readSnapshotHost),
          read(join(hostDir, "reverted.json"), fileExists),
          read(hostDir, (path) => this.listDirectories(path)),
        ]);
        const pruned = new Set(host?.prunedDates ?? []);
        const dates = (await Promise.all((names ?? []).filter((name) => isCalendarDate(name) && !pruned.has(name)).map(async (date): Promise<ListedRunHost["dates"]> => {
          const entry = await read(join(hostDir, date, "entry.json"), readSnapshotEntry);
          if (!entry) return [];
          const state = entry.revertPhase === "done" ? "restored" : entry.revertPhase === "files" ? "restoring" : entry.revertPhase ?? "captured";
          const undoRunId = spentSave(entry);
          return [{ date, state, ...(undoRunId ? { undoRunId } : {}) }];
        }))).flat();
        // Nothing left to undo there, as undoHostKept has it.
        if (isUndoRunId(run.runId) && stopped === false && dates.length === 0 && pruned.size === 0 && unreadable.length === unreadBefore) continue;
        const reverted = dates.length > 0 && pruned.size === 0 && unreadable.length === unreadBefore && dates.every(({ state }) => state === "restored");
        hosts.push({
          hostId,
          lastWriteAt: host?.lastWriteAt ?? null,
          ...(host?.prunedAt ? { prunedAt: host.prunedAt } : {}),
          status: stopped === null ? null : !stopped ? "active" : reverted ? "reverted" : "stopped",
          dates,
          prunedDates: [...pruned].sort(),
        });
      }
      if (hosts.length > 0 || !isUndoRunId(run.runId) || unreadable.length !== unreadBeforeRun) runs.push({ ...run, hosts });
    }
    runs.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.runId.localeCompare(b.runId));
    return { runs, reverts: await read("reverts.json", readJournalFile) ?? [], unreadable: unreadable.sort() };
  }

  /**
   * True when a run has a snapshot on a host for a date other than `date`, including one that was pruned. A scheduled
   * run writes only the date its ID names, so such a snapshot shows that a run with that ID wrote other dates: a manual one.
   */
  async hasSnapshotOtherThan(runId: string, hostId: string, date: string): Promise<boolean> {
    const hostDir = join(this.dataRoot, SNAPSHOTS_DIR, snapshotRunFolder(runId), "hosts", hostId);
    try {
      const entries = await readdir(hostDir, { withFileTypes: true });
      if (entries.some((entry) => entry.isDirectory() && isCalendarDate(entry.name) && entry.name !== date)) return true;
      const host = await readSnapshotHost(join(hostDir, "host.json")).catch(() => null);
      return host?.prunedDates?.some((pruned) => pruned !== date) ?? false;
    } catch (error) {
      if (errorCode(error) === "ENOENT") return false;
      throw error;
    }
  }

  private checkActiveCommand(runId: string, hostId: string): boolean {
    if (!this.hasActiveCommand) return false;
    try {
      return this.hasActiveCommand(runId, hostId) === true;
    } catch (error) {
      this.log(`Could not check active commands for run ${runId} on ${hostId}: ${error instanceof Error ? error.message : String(error)}`);
      return true;
    }
  }

  private withHostAdmission<T>(hostId: string, run: () => Promise<T>): Promise<T> {
    return this.withCommandAdmission ? this.withCommandAdmission(hostId, run) : run();
  }

  private withHostAdmissions<T>(hostIds: string[], run: () => Promise<T>): Promise<T> {
    if (!this.withCommandAdmission) return run();
    const sorted = [...new Set(hostIds)].sort();
    const take = (index: number): Promise<T> => index === sorted.length
      ? run()
      : this.withHostAdmission(sorted[index], () => take(index + 1));
    return take(0);
  }

  /**
   * True when `(hostId, date)` holds, may be restored to, or is actively mutating an unmarked cold `raw.json` or
   * `.pending` for `runId` (a pre-upgrade captured scheduled write lacking `snapshotCaptured: true`). Fails closed on
   * active date locks, unreadable files, or unreadable snapshots so capture evidence is never dropped prematurely.
   */
  private async hasUnmarkedLegacyOutput(
    hostId: string,
    date: string,
    runId: string,
    remainingRuns: ReadonlyArray<{ unknownAge: boolean; hosts: ReadonlyArray<{ hostId: string; hostDir: string; unreadable: boolean; entries: ReadonlyArray<{ date: string; entry: SnapshotEntry }> }> }>,
    anyUnreadableScan: boolean,
  ): Promise<boolean> {
    const key = `${hostId}/${date}`;
    if (anyUnreadableScan || this.dateLocks.has(key)) return true;
    const directory = datePath(this.dataRoot, hostId, date);
    const touched = new Set<string>();
    const previousTouched = this.touchedDateLocks;
    this.touchedDateLocks = touched;
    try {
      try {
        const raw = await readJsonIfExists(join(directory, "raw.json"));
        if (isObject(raw) && raw.category === "cold" && raw.runId === runId && raw.snapshotCaptured !== true) return true;
      } catch {
        return true;
      }
      try {
        const pending = await readPendingFile(join(directory, PENDING_FILE));
        if (pending.unreadable) return true;
        if (pending.marker?.kind === "ingest" && pending.marker.category === "cold" && pending.marker.runId === runId && pending.marker.snapshotCaptured !== true) return true;
      } catch {
        return true;
      }
      // If any ingest or revert acquired this date's lock during the async reads (even if it already finished),
      // the live read may have observed a temporary marker that was later restored.
      if (this.dateLocks.has(key) || touched.has(key)) return true;
    } finally {
      this.touchedDateLocks = previousTouched;
    }
    for (const run of remainingRuns) {
      if (run.unknownAge) return true;
      for (const host of run.hosts) {
        if (host.hostId !== hostId) continue;
        if (host.unreadable) return true;
        for (const item of host.entries) {
          if (item.date !== date || item.entry.revertPhase === "done") continue;
          const marker = item.entry.beforePending;
          if (marker === null && item.entry.capturedPending) return true;
          if (marker?.kind === "ingest" && marker.category === "cold" && marker.runId === runId && marker.snapshotCaptured !== true) return true;
          if (item.entry.before?.runId === runId || (item.entry.before === null && item.entry.files.includes("raw.json"))) {
            try {
              const raw = await readJsonIfExists(join(host.hostDir, date, item.entry.dir, "raw.json"));
              if (isObject(raw) && raw.category === "cold" && raw.runId === runId && raw.snapshotCaptured !== true) return true;
            } catch {
              return true;
            }
          }
        }
      }
    }
    return false;
  }

  /** Remove entries from `legacy-expired.json` once neither the live date nor any retained snapshot can restore them. */
  private async pruneLegacyExpired(
    root: string,
    remainingRuns: ReadonlyArray<{ unknownAge: boolean; hosts: ReadonlyArray<{ hostId: string; hostDir: string; unreadable: boolean; entries: ReadonlyArray<{ date: string; entry: SnapshotEntry }> }> }>,
    anyUnreadableScan: boolean,
  ): Promise<void> {
    const path = join(root, LEGACY_EXPIRED_FILE);
    let entries: LegacyExpiredKey[];
    try {
      entries = await readLegacyExpiredFile(path);
    } catch (error) {
      this.log(`Could not read ${path} during pruning: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    if (entries.length === 0) return;
    const kept: LegacyExpiredKey[] = [];
    for (const entry of entries) {
      if (await this.hasUnmarkedLegacyOutput(entry.hostId, entry.date, entry.runId, remainingRuns, anyUnreadableScan)) kept.push(entry);
    }
    if (kept.length !== entries.length) {
      try {
        await writeLegacyExpiredFile(root, kept);
      } catch (error) {
        this.log(`Could not update ${path} during pruning: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  /** Delete any staged run folders left behind by an interrupted tombstone removal. Never throws. */
  private async cleanRemoving(removingDir: string): Promise<void> {
    let names: string[];
    try {
      names = await readdir(removingDir);
    } catch (error) {
      if (errorCode(error) !== "ENOENT") this.log(`Could not list ${removingDir} during pruning: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    for (const name of names) {
      const target = join(removingDir, name);
      await rm(target, { recursive: true, force: true })
        .catch((error) => this.log(`Could not delete staged snapshot folder ${target}: ${error instanceof Error ? error.message : String(error)}`));
    }
    await rmdir(removingDir).catch(() => undefined);
  }

  /**
   * Prune old snapshots, interrupted prunes, expired tombstones and holds outside the rolling window, then log the
   * total size of `.snapshots`. Called under the snapshot lock whenever a new non-undo run's `run.json` is created.
   * Never throws: errors are logged and pruning goes on, as archive pruning does.
   */
  private async pruneSnapshots(excludeRunId?: string): Promise<void> {
    const root = join(this.dataRoot, SNAPSHOTS_DIR);
    const removingDir = join(root, REMOVING_DIR);
    try {
      const now = this.now();
      const nowMs = now.getTime();
      const nowIso = now.toISOString();
      // Finish deleting runs already staged out of the live namespace even if the live revert journal cannot be read.
      await this.cleanRemoving(removingDir);
      let journal: RevertJournalEntry[];
      try {
        journal = await readJournalFile(this.journalPath());
      } catch (error) {
        this.log(`Could not prune snapshots: unreadable revert journal: ${error instanceof Error ? error.message : String(error)}`);
        return;
      }
      const journaledRunIds = new Set(journal.map((entry) => entry.runId));
      const protectedUndoRunIds = new Set<string>();
      const removedHolds = await this.pruneHolds(join(root, "holds"), now);

      type ScannedHost = {
        hostId: string;
        hostDir: string;
        record: SnapshotHost;
        lastWriteAtMs: number;
        prunedAtMs: number | null;
        reverted: boolean;
        revertedAtIso: string | null;
        revertedAtMs: number | null;
        finished: boolean;
        unreadable: boolean;
        entries: Array<{ date: string; entry: SnapshotEntry }>;
        leftoverPrunedDates: string[];
        orphanDates: string[];
      };
      type ScannedRun = {
        folder: string;
        runDir: string;
        runId: string;
        createdAtIso: string;
        createdAtMs: number;
        scheduled: boolean;
        protected: boolean;
        unknownAge: boolean;
        hosts: ScannedHost[];
      };

      const runs: ScannedRun[] = [];
      const unreadableRunFolders = new Set<string>();
      let folders: string[];
      try {
        folders = (await this.listDirectories(root)).filter((name) => /^[0-9a-f]{64}$/.test(name));
      } catch (error) {
        this.log(`Could not list snapshots for pruning: ${error instanceof Error ? error.message : String(error)}`);
        return;
      }

      for (const folder of folders) {
        const runDir = join(root, folder);
        let runRecord: { runId: string; createdAtIso: string; createdAtMs: number; scheduled: boolean };
        try {
          const value = await readJsonIfExists(join(runDir, "run.json"));
          if (value === undefined) {
            // A 64-hex folder lacking run.json may still hold intact host snapshots that revert-by-ID can restore.
            unreadableRunFolders.add(folder);
            continue;
          }
          if (!isObject(value) || typeof value.runId !== "string" || typeof value.createdAt !== "string"
            || !Number.isFinite(Date.parse(value.createdAt)) || typeof value.scheduled !== "boolean"
            || snapshotRunFolder(value.runId) !== folder) {
            throw new Error("Invalid snapshot run record");
          }
          runRecord = { runId: value.runId, createdAtIso: value.createdAt, createdAtMs: Date.parse(value.createdAt), scheduled: value.scheduled };
        } catch (error) {
          unreadableRunFolders.add(folder);
          this.log(`Skipping snapshot run ${folder} during pruning: ${error instanceof Error ? error.message : String(error)}`);
          continue;
        }

        const isJournaled = journaledRunIds.has(runRecord.runId);
        let hostDirs: string[];
        try {
          hostDirs = await this.listDirectories(join(runDir, "hosts"));
        } catch (error) {
          unreadableRunFolders.add(folder);
          this.log(`Skipping snapshot run ${runRecord.runId} during pruning: ${error instanceof Error ? error.message : String(error)}`);
          continue;
        }

        let unknownAge = false;
        const hosts: ScannedHost[] = [];
        for (const hostId of hostDirs) {
          if (sanitizeHostId(hostId) !== hostId) {
            unknownAge = true;
            continue;
          }
          const hostDir = join(runDir, "hosts", hostId);
          let record: SnapshotHost | null;
          let reverted = false;
          let revertedAtIso: string | null = null;
          let revertedAtMs: number | null = null;
          try {
            record = await readSnapshotHost(join(hostDir, "host.json"));
            const stop = await readJsonIfExists(join(hostDir, "reverted.json"));
            if (stop !== undefined) {
              if (!isObject(stop) || typeof stop.revertedAt !== "string" || !Number.isFinite(Date.parse(stop.revertedAt))) {
                throw new Error(`Invalid stop marker ${join(hostDir, "reverted.json")}`);
              }
              reverted = true;
              revertedAtIso = stop.revertedAt;
              revertedAtMs = Date.parse(stop.revertedAt);
            }
          } catch (error) {
            unknownAge = true;
            this.log(`Skipping snapshot host ${hostId} of run ${runRecord.runId} during pruning: ${error instanceof Error ? error.message : String(error)}`);
            continue;
          }

          if (record === null) {
            if (reverted && revertedAtMs !== null) {
              record = { lastWriteAt: new Date(revertedAtMs).toISOString() };
            } else {
              const items = await readdir(hostDir).catch(() => null);
              if (items !== null && items.length === 0) {
                record = { lastWriteAt: new Date(runRecord.createdAtMs).toISOString() };
              } else {
                unknownAge = true;
                this.log(`Skipping snapshot host ${hostId} of run ${runRecord.runId} during pruning: missing host.json`);
                continue;
              }
            }
          }
          const lastWriteAtMs = Date.parse(record.lastWriteAt);
          if (!Number.isFinite(lastWriteAtMs)) {
            unknownAge = true;
            this.log(`Skipping snapshot host ${hostId} of run ${runRecord.runId} during pruning: invalid lastWriteAt`);
            continue;
          }
          let prunedAtMs: number | null = null;
          if (record.prunedAt !== undefined) {
            const parsed = Date.parse(record.prunedAt);
            if (!Number.isFinite(parsed)) {
              unknownAge = true;
              this.log(`Skipping snapshot host ${hostId} of run ${runRecord.runId} during pruning: invalid prunedAt`);
              continue;
            }
            prunedAtMs = parsed;
          }

          let hostUnreadable = false;
          let dateNames: string[];
          try {
            dateNames = (await this.listDirectories(hostDir)).filter(isCalendarDate);
          } catch (error) {
            unknownAge = true;
            this.log(`Skipping snapshot host ${hostId} of run ${runRecord.runId} during pruning: ${error instanceof Error ? error.message : String(error)}`);
            continue;
          }

          const prunedSet = new Set(record.prunedDates ?? []);
          const entries: Array<{ date: string; entry: SnapshotEntry }> = [];
          const leftoverPrunedDates: string[] = [];
          const orphanDates: string[] = [];

          for (const date of dateNames) {
            if (prunedSet.has(date)) {
              leftoverPrunedDates.push(date);
              continue;
            }
            try {
              const entry = await readSnapshotEntry(join(hostDir, date, "entry.json"));
              if (!entry) {
                orphanDates.push(date);
                continue;
              }
              if (isJournaled) {
                if (entry.forced?.undoRunId) protectedUndoRunIds.add(entry.forced.undoRunId);
                if (entry.forced?.replaces) protectedUndoRunIds.add(entry.forced.replaces);
              }
              if (isUndoRunId(runRecord.runId) && entry.left?.runId && journaledRunIds.has(entry.left.runId)) {
                protectedUndoRunIds.add(runRecord.runId);
              }
              if (!isJournaled && entry.revertPhase === "files") {
                hostUnreadable = true;
                this.log(`Skipping snapshot host ${hostId} of run ${runRecord.runId} during pruning: date ${date} is half-restored without a journal entry`);
              }
              entries.push({ date, entry });
            } catch (error) {
              hostUnreadable = true;
              this.log(`Skipping unreadable snapshot entry ${join(hostDir, date, "entry.json")} during pruning: ${error instanceof Error ? error.message : String(error)}`);
            }
          }

          const ageFinished = nowMs - lastWriteAtMs >= this.retention.finishedAgeMs;
          const finished = !isJournaled && runRecord.runId !== excludeRunId && !hostUnreadable
            && ageFinished && !this.checkActiveCommand(runRecord.runId, hostId);
          hosts.push({
            hostId,
            hostDir,
            record,
            lastWriteAtMs,
            prunedAtMs,
            reverted,
            revertedAtIso,
            revertedAtMs,
            finished,
            unreadable: hostUnreadable,
            entries,
            leftoverPrunedDates,
            orphanDates,
          });
        }

        runs.push({
          folder,
          runDir,
          runId: runRecord.runId,
          createdAtIso: runRecord.createdAtIso,
          createdAtMs: runRecord.createdAtMs,
          scheduled: runRecord.scheduled,
          protected: isJournaled || runRecord.runId === excludeRunId,
          unknownAge,
          hosts,
        });
      }

      for (const run of runs) {
        if (protectedUndoRunIds.has(run.runId)) run.protected = true;
      }

      let prunedParts = 0;
      let cleanedRestored = 0;
      let removedRuns = 0;

      // Finish interrupted prunes (dates already committed to prunedDates) and remove orphaned date folders without entry.json.
      for (const run of runs) {
        if (run.protected) continue;
        for (const host of run.hosts) {
          for (const date of [...host.leftoverPrunedDates, ...host.orphanDates]) {
            const dateDir = join(host.hostDir, date);
            try {
              await rm(join(dateDir, "entry.json"), { force: true });
              await rm(dateDir, { recursive: true, force: true });
            } catch (error) {
              host.unreadable = true;
              this.log(`Could not finish deleting pruned snapshot ${dateDir}: ${error instanceof Error ? error.message : String(error)}`);
            }
          }
        }
      }

      const pruneHostPart = async (runId: string, host: ScannedHost, datesToPrune: string[]): Promise<boolean> => {
        if (datesToPrune.length === 0) return false;
        const nextPrunedDates = [...new Set([...(host.record.prunedDates ?? []), ...datesToPrune])].sort();
        const updated: SnapshotHost = { ...host.record, prunedAt: nowIso, prunedDates: nextPrunedDates };
        // Re-check active commands and commit host.json under the host's admission lock so a cold command queued during
        // the scan or in flight cannot lose its existing snapshot.
        const committed = await this.withHostAdmission(host.hostId, async () => {
          if (this.checkActiveCommand(runId, host.hostId)) return false;
          await writeJsonFile(host.hostDir, join(host.hostDir, "host.json"), updated);
          return true;
        });
        if (!committed) {
          host.finished = false;
          return false;
        }
        host.record = updated;
        host.prunedAtMs = nowMs;
        const deleted = new Set<string>();
        for (const date of datesToPrune) {
          const dateDir = join(host.hostDir, date);
          try {
            // Delete entry.json first so a crash never leaves an entry pointing at partly deleted captured files.
            await rm(join(dateDir, "entry.json"), { force: true });
            await rm(dateDir, { recursive: true, force: true });
            deleted.add(date);
          } catch (error) {
            host.unreadable = true;
            this.log(`Could not delete pruned snapshot ${dateDir}: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
        host.entries = host.entries.filter((item) => !deleted.has(item.date));
        return true;
      };

      const isStopFirstPreUpgradeScheduled = (run: ScannedRun): boolean => {
        if (run.scheduled || isUndoRunId(run.runId)) return false;
        const namedDate = scheduledNamedDate(run.runId);
        if (namedDate === null) return false;
        if (!run.hosts.some((host) => host.reverted && host.revertedAtIso === run.createdAtIso && host.entries.length === 0 && !(host.record.prunedDates?.length))) return false;
        let sawNamedDate = false;
        for (const host of run.hosts) {
          for (const date of [...(host.record.prunedDates ?? []), ...host.entries.map((item) => item.date)]) {
            if (date !== namedDate) return false;
            sawNamedDate = true;
          }
        }
        return sawNamedDate;
      };

      // Active (non-reverted) finished parts: prune by age (manual) and count (manual & scheduled).
      type CandidateRun = { run: ScannedRun; newestWriteMs: number; prunableHosts: ScannedHost[] };
      const manualCandidates: CandidateRun[] = [];
      const scheduledCandidates: CandidateRun[] = [];
      for (const run of runs) {
        if (run.protected || run.unknownAge) continue;
        const prunableHosts = run.hosts.filter((host) => !host.reverted && host.finished && !host.unreadable && host.entries.length > 0);
        if (prunableHosts.length === 0) continue;
        const newestWriteMs = run.hosts.reduce((newest, host) => Math.max(newest, host.lastWriteAtMs), run.createdAtMs);
        (run.scheduled || isStopFirstPreUpgradeScheduled(run) ? scheduledCandidates : manualCandidates).push({ run, newestWriteMs, prunableHosts });
      }

      const toPrune: CandidateRun[] = [];
      const manualKeptForCount: CandidateRun[] = [];
      for (const candidate of manualCandidates) {
        if (nowMs - candidate.newestWriteMs > this.retention.manualMaxAgeMs) toPrune.push(candidate);
        else manualKeptForCount.push(candidate);
      }
      const newestFirst = (a: CandidateRun, b: CandidateRun) => b.newestWriteMs - a.newestWriteMs
        || b.run.createdAtMs - a.run.createdAtMs
        || b.run.runId.localeCompare(a.run.runId);
      manualKeptForCount.sort(newestFirst);
      toPrune.push(...manualKeptForCount.slice(this.retention.maxManualRuns));
      scheduledCandidates.sort(newestFirst);
      toPrune.push(...scheduledCandidates.slice(this.retention.maxScheduledRuns));

      for (const candidate of toPrune) {
        for (const host of candidate.prunableHosts) {
          try {
            if (await pruneHostPart(candidate.run.runId, host, host.entries.map((item) => item.date))) prunedParts++;
          } catch (error) {
            host.unreadable = true;
            this.log(`Could not prune snapshot host ${host.hostId} of run ${candidate.run.runId}: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
      }

      // Active undo entries still depend on their source run's entry.json (see saveSource) until reverted or pruned.
      const referencedByActiveUndo = new Set<string>();
      for (const run of runs) {
        if (!isUndoRunId(run.runId)) continue;
        for (const host of run.hosts) {
          for (const item of host.entries) {
            if (item.entry.revertPhase !== "done" && item.entry.left?.runId) {
              referencedByActiveUndo.add(`${item.entry.left.runId}\0${host.hostId}\0${item.date}`);
            }
          }
        }
      }
      const anyUnreadableScan = unreadableRunFolders.size > 0;
      const runsById = new Map(runs.map((run) => [run.runId, run]));
      const undoRunUnreadable = (undoRunId: string, hostId: string): boolean => {
        if (unreadableRunFolders.has(snapshotRunFolder(undoRunId))) return true;
        const undoRun = runsById.get(undoRunId);
        if (!undoRun) return false;
        if (undoRun.unknownAge) return true;
        return undoRun.hosts.some((host) => host.hostId === hostId && host.unreadable);
      };
      const isReferencedByActiveUndo = (sourceRunId: string, hostId: string, date: string, entry: SnapshotEntry): boolean => {
        if (referencedByActiveUndo.has(`${sourceRunId}\0${hostId}\0${date}`)) return true;
        if (entry.forced) {
          if (undoRunUnreadable(entry.forced.undoRunId, hostId)) return true;
          if (entry.forced.replaces && undoRunUnreadable(entry.forced.replaces, hostId)) return true;
        }
        return false;
      };

      // Reverted hosts: drop captured files of restored dates once finished; prune unrestored dates 30 days after revertedAt.
      for (const run of runs) {
        if (run.protected) continue;
        for (const host of run.hosts) {
          if (!host.reverted || !host.finished || host.unreadable) continue;
          for (const item of host.entries) {
            if (item.entry.revertPhase !== "done") continue;
            const dateDir = join(host.hostDir, item.date);
            let dirs: string[];
            try {
              dirs = (await this.listDirectories(dateDir)).filter((name) => CAPTURE_DIR.test(name) || name === LEFT_DIR);
            } catch (error) {
              this.log(`Could not list restored snapshot ${dateDir}: ${error instanceof Error ? error.message : String(error)}`);
              continue;
            }
            for (const name of dirs) {
              try {
                await rm(join(dateDir, name), { recursive: true, force: true });
                cleanedRestored++;
              } catch (error) {
                this.log(`Could not remove restored snapshot files ${join(dateDir, name)}: ${error instanceof Error ? error.message : String(error)}`);
              }
            }
          }
          if (host.revertedAtMs !== null && nowMs - host.revertedAtMs >= this.retention.tombstoneMaxAgeMs) {
            const unrestored = host.entries
              .filter((item) => item.entry.revertPhase !== "done" && !isReferencedByActiveUndo(run.runId, host.hostId, item.date, item.entry))
              .map((item) => item.date);
            if (unrestored.length > 0) {
              try {
                if (await pruneHostPart(run.runId, host, unrestored)) prunedParts++;
              } catch (error) {
                host.unreadable = true;
                this.log(`Could not prune expired reverted snapshot ${host.hostDir}: ${error instanceof Error ? error.message : String(error)}`);
              }
            }
          }
        }
      }

      // Remove runs whose every host part is an expired tombstone or an expired empty host part (left behind after
      // failed captures or abandoned provisional undo saves). Stage each removal via atomic rename into `.removing` so
      // a crash never leaves a half-deleted folder visible in `.snapshots`.
      const removedRunDirs = new Set<string>();
      for (const run of runs) {
        if (run.protected || run.unknownAge || run.hosts.some((host) => host.unreadable)) continue;
        const emptyMaxAgeMs = isUndoRunId(run.runId) ? this.retention.finishedAgeMs : this.retention.tombstoneMaxAgeMs;
        const expired = run.hosts.length === 0
          ? nowMs - run.createdAtMs >= emptyMaxAgeMs
          : run.hosts.every((host) => {
            if (!host.finished) return false;
            if (host.entries.some((item) => item.entry.revertPhase !== "done")) return false;
            if (host.entries.some((item) => isReferencedByActiveUndo(run.runId, host.hostId, item.date, item.entry))) return false;
            const markerMs = Math.max(host.prunedAtMs ?? -Infinity, host.revertedAtMs ?? -Infinity);
            if (Number.isFinite(markerMs)) return nowMs - markerMs >= this.retention.tombstoneMaxAgeMs;
            return host.entries.length === 0 && !host.reverted && !(host.record.prunedDates?.length)
              && nowMs - host.lastWriteAtMs >= emptyMaxAgeMs;
          });
        if (!expired) continue;
        try {
          const namedDate = scheduledNamedDate(run.runId);
          const mayBeStopFirstScheduled = !run.scheduled && !isUndoRunId(run.runId)
            && run.hosts.some((host) => host.reverted && host.entries.length === 0 && !(host.record.prunedDates?.length));
          if (run.scheduled || mayBeStopFirstScheduled || namedDate !== null) {
            // Preserve capture evidence for pre-upgrade scheduled writes (whose raw.json/.pending lack snapshotCaptured)
            // before removing the tombstone, including when a retained snapshot can restore that output, a write is
            // currently in flight on that date, or an older manual run shared a scheduled-<date> ID on another host.
            const remainingForRun = runs.filter((other) => other !== run && !removedRunDirs.has(other.runDir));
            const legacyMatches: LegacyExpiredKey[] = [];
            for (const host of run.hosts) {
              const allDates = new Set<string>([...(host.record.prunedDates ?? []), ...host.entries.map((item) => item.date)]);
              const datesToCheck = run.scheduled || mayBeStopFirstScheduled
                ? allDates
                : namedDate !== null && allDates.has(namedDate) ? [namedDate] : [];
              for (const date of datesToCheck) {
                if (await this.hasUnmarkedLegacyOutput(host.hostId, date, run.runId, remainingForRun, anyUnreadableScan)) {
                  legacyMatches.push({ hostId: host.hostId, date, runId: run.runId });
                }
              }
            }
            if (legacyMatches.length > 0) {
              const existing = await readLegacyExpiredFile(join(root, LEGACY_EXPIRED_FILE));
              await writeLegacyExpiredFile(root, [...existing, ...legacyMatches]);
            }
          }
          const staged = await this.withHostAdmissions(run.hosts.map((host) => host.hostId), async () => {
            if (run.hosts.some((host) => this.checkActiveCommand(run.runId, host.hostId))) return null;
            await ensurePrivateDirectory(removingDir);
            const target = join(removingDir, `${run.folder}-${randomUUID()}`);
            await rename(run.runDir, target);
            return target;
          });
          if (staged === null) continue;
          removedRunDirs.add(run.runDir);
          removedRuns++;
          await rm(staged, { recursive: true, force: true })
            .catch((error) => this.log(`Could not delete staged snapshot run ${staged}: ${error instanceof Error ? error.message : String(error)}`));
        } catch (error) {
          this.log(`Could not remove expired snapshot run ${run.runId}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      await rmdir(removingDir).catch(() => undefined);
      await this.pruneLegacyExpired(root, runs.filter((other) => !removedRunDirs.has(other.runDir)), anyUnreadableScan);

      const totalBytes = await this.directorySize(root);
      this.log(`Pruned snapshots: ${prunedParts} host part(s), ${cleanedRestored} restored capture(s), ${removedRuns} expired run(s), ${removedHolds} hold(s); .snapshots size ${totalBytes} bytes`);
    } catch (error) {
      this.log(`Could not prune snapshots: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** Remove refill holds older than each host's rolling window. Never throws. The caller holds the snapshot lock. */
  private async pruneHolds(holdsDir: string, now: Date): Promise<number> {
    let entries: import("node:fs").Dirent[];
    try {
      entries = await readdir(holdsDir, { withFileTypes: true });
    } catch (error) {
      if (errorCode(error) === "ENOENT") return 0;
      this.log(`Could not list refill holds for pruning: ${error instanceof Error ? error.message : String(error)}`);
      return 0;
    }
    let removed = 0;
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      const hostId = entry.name.slice(0, -".json".length);
      if (!hostId || sanitizeHostId(hostId) !== hostId) continue;
      const path = join(holdsDir, entry.name);
      try {
        const cutoff = this.holdWindowStart(hostId, now);
        if (!isCalendarDate(cutoff)) continue;
        const dates = await readHoldFile(path);
        const kept = dates.filter((date) => date >= cutoff);
        if (kept.length === dates.length) continue;
        removed += dates.length - kept.length;
        if (kept.length > 0) await writeJsonFile(holdsDir, path, { dates: kept });
        else await rm(path, { force: true });
      } catch (error) {
        this.log(`Could not prune refill hold ${path}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return removed;
  }

  /** Total bytes of unique regular files under `root`, deduplicating hard links inside it. Never throws. */
  private async directorySize(root: string): Promise<number> {
    const seen = new Set<string>();
    let total = 0;
    const walk = async (dir: string): Promise<void> => {
      let entries: import("node:fs").Dirent[];
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch (error) {
        if (errorCode(error) !== "ENOENT") this.log(`Could not read ${dir} while measuring .snapshots size: ${error instanceof Error ? error.message : String(error)}`);
        return;
      }
      for (const entry of entries) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) {
          await walk(path);
        } else if (entry.isFile()) {
          try {
            const stats = await lstat(path);
            const key = `${stats.dev}:${stats.ino}`;
            if (!seen.has(key)) {
              seen.add(key);
              total += stats.size;
            }
          } catch (error) {
            if (errorCode(error) !== "ENOENT") this.log(`Could not stat ${path} while measuring .snapshots size: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
      }
    };
    await walk(root);
    return total;
  }

  /** Read the host's newest hot run whose dates are all stored, or null before its first one. */
  async readHotRun(hostId: string): Promise<StoredHotRun | null> {
    const safeHostId = sanitizeHostId(hostId);
    return this.readHotRunFile(join(this.dataRoot, safeHostId, HOT_RUN_FILE));
  }

  private async readHotRunFile(path: string, rethrowIoErrors = false): Promise<StoredHotRun | null> {
    let value: unknown;
    try {
      value = await readJson(path);
    } catch (error) {
      if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return null;
      if (rethrowIoErrors && !(error instanceof SyntaxError)) throw error;
      this.log(`Skipping unreadable hot run ${path}: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
    if (!isObject(value) || typeof value.hostId !== "string" || typeof value.timezone !== "string" || typeof value.runId !== "string"
      || typeof value.generatedAt !== "string" || !Number.isFinite(Date.parse(value.generatedAt))
      || !isObject(value.range) || !isCalendarDate(value.range.from) || !isCalendarDate(value.range.to)) {
      this.log(`Skipping invalid hot run ${path}`);
      return null;
    }
    return { hostId: value.hostId, timezone: value.timezone, runId: value.runId, generatedAt: value.generatedAt, range: { from: value.range.from, to: value.range.to } };
  }

  /** Read normalized per-tool files without opening raw.json or its archives. */
  async readNormalized(hostId: string, from: string, to: string): Promise<NormalizedToolUsage[]> {
    const safeHostId = sanitizeHostId(hostId);
    if (!isCalendarDate(from) || !isCalendarDate(to) || from > to) throw new Error("Invalid usage date range");
    const result: NormalizedToolUsage[] = [];
    for (let cursor = from; cursor <= to;) {
      const directory = datePath(this.dataRoot, safeHostId, cursor);
      let names: string[];
      try {
        names = await readdir(directory);
      } catch (error) {
        if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
          cursor = nextDate(cursor);
          continue;
        }
        throw error;
      }
      for (const name of names.filter(isNormalizedFileName)) {
        try {
          const value = await readJson(join(directory, name));
          if (!isObject(value) || !Array.isArray(value.records)) throw new Error(`Invalid normalized usage file: ${name}`);
          const toolId = normalizeUsageToolId(value.toolId);
          const file = value as unknown as NormalizedToolUsage;
          result.push({ ...file, toolId, records: file.records.map((record) => ({ ...withoutProvenance(record), provider: toolId })) });
        } catch (error) {
          this.log(`Skipping unreadable normalized usage file ${join(directory, name)}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      cursor = nextDate(cursor);
    }
    return result.sort((a, b) => a.date.localeCompare(b.date) || a.toolId.localeCompare(b.toolId));
  }

  /** Return dates with a persisted raw result, including days with no tool records. */
  async readStoredDates(hostId: string, from: string, to: string): Promise<Set<string>> {
    const safeHostId = sanitizeHostId(hostId);
    if (!isCalendarDate(from) || !isCalendarDate(to) || from > to) throw new Error("Invalid usage date range");
    const result = new Set<string>();
    for (let cursor = from; cursor <= to;) {
      const directory = datePath(this.dataRoot, safeHostId, cursor);
      if (await fileExists(join(directory, "raw.json"))) result.add(cursor);
      cursor = nextDate(cursor);
    }
    return result;
  }

  /**
   * Read the run metadata that decides a host's freshness for one date, including runs that found no usage.
   * An idle host still writes a raw.json with an empty `daily` list. The latest hot run wins over a later cold run
   * for the same date, because the refresh poll waits for hot runs. Per-tool files are the last resort when raw.json
   * exists but is unreadable.
   */
  async readSnapshot(hostId: string, date: string): Promise<StoredRunSnapshot | null> {
    const safeHostId = sanitizeHostId(hostId);
    if (!isCalendarDate(date)) throw new Error("Invalid usage date");
    const directory = datePath(this.dataRoot, safeHostId, date);
    const hot = await this.readSnapshotFile(safeHostId, date, join(directory, HOT_SNAPSHOT_FILE));
    const raw = await this.readSnapshotFile(safeHostId, date, join(directory, "raw.json"));
    // Per-tool files stand in only for a raw.json that exists but can't be read. On a new date they appear before
    // raw.json, so using them then would report a run whose files are still being written.
    const fallback = !hot && !raw && await fileExists(join(directory, "raw.json"))
      ? newestSnapshot((await this.readNormalized(safeHostId, date, date)).map((file) => snapshotFrom(safeHostId, date, file)))
      : null;
    const primary = hot ?? raw ?? fallback;
    if (!primary) return null;
    return { ...primary, lastGeneratedAt: newestSnapshot([primary, hot, raw])!.generatedAt };
  }

  /**
   * The newest generatedAt among a date's stored hot and raw snapshots, ignoring any stamped after `notAfter` (a clock
   * that ran ahead), or null when none qualifies. Used to keep a late, older upload from replacing newer usage, so it
   * fails closed: a missing file counts as no usage, and a file that is not valid JSON as no usage it can protect (what
   * happens to it is then up to `ingest`), but any other read error is thrown rather than read as "nothing newer is
   * stored".
   */
  async newestStoredAt(hostId: string, date: string, notAfter: number): Promise<number | null> {
    const safeHostId = sanitizeHostId(hostId);
    if (!isCalendarDate(date)) throw new Error("Invalid usage date");
    const directory = datePath(this.dataRoot, safeHostId, date);
    const read = async (name: string): Promise<number> => {
      let text: string;
      try {
        text = await readFile(join(directory, name), "utf8");
      } catch (error) {
        if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return NaN;
        throw error;
      }
      try {
        const value = JSON.parse(text) as unknown;
        return isObject(value) && typeof value.generatedAt === "string" ? Date.parse(value.generatedAt) : NaN;
      } catch {
        return NaN;
      }
    };
    const times = (await Promise.all([HOT_SNAPSHOT_FILE, "raw.json"].map(read))).filter((time) => Number.isFinite(time) && time <= notAfter);
    return times.length ? Math.max(...times) : null;
  }

  private async readSnapshotFile(hostId: string, date: string, path: string): Promise<Omit<StoredRunSnapshot, "lastGeneratedAt"> | null> {
    let raw: unknown;
    try {
      raw = await readJson(path);
    } catch (error) {
      if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return null;
      this.log(`Skipping unreadable usage snapshot ${path}: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
    const snapshot = snapshotFrom(hostId, date, raw);
    if (!snapshot) this.log(`Skipping invalid usage snapshot ${path}`);
    return snapshot;
  }

  /**
   * Read the snapshot for a host's newest stored date, independent of a query range.
   * Dates after `notAfter` are skipped: a backfill for a future date finds no usage and must not hide today's run.
   */
  async readLatestSnapshot(hostId: string, notAfter: string): Promise<StoredRunSnapshot | null> {
    const safeHostId = sanitizeHostId(hostId);
    if (!isCalendarDate(notAfter)) throw new Error("Invalid usage date");
    const hostRoot = join(this.dataRoot, safeHostId);
    const children = async (path: string, pattern: RegExp): Promise<string[]> => {
      try {
        return (await readdir(path, { withFileTypes: true }))
          .filter((entry) => entry.isDirectory() && pattern.test(entry.name))
          .map((entry) => entry.name)
          .sort((a, b) => b.localeCompare(a));
      } catch (error) {
        if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return [];
        throw error;
      }
    };
    for (const year of await children(hostRoot, /^\d{4}$/)) {
      for (const month of await children(join(hostRoot, year), /^\d{2}$/)) {
        for (const day of await children(join(hostRoot, year, month), /^\d{2}$/)) {
          const date = `${year}-${month}-${day}`;
          if (!isCalendarDate(date) || date > notAfter) continue;
          const snapshot = await this.readSnapshot(safeHostId, date);
          if (snapshot) return snapshot;
        }
      }
    }
    return null;
  }

  /**
   * Whether any date of the host holds a run, even one that cannot be read. Only file names are looked at, so a damaged
   * or protected file still counts, unlike in readLatestSnapshot. A folder that cannot be listed throws.
   */
  async hasStoredRuns(hostId: string): Promise<boolean> {
    const list = async (path: string) => {
      try {
        return await readdir(path, { withFileTypes: true });
      } catch (error) {
        if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return [];
        throw error;
      }
    };
    const folders = async (path: string, pattern: RegExp) => (await list(path)).filter((entry) => entry.isDirectory() && pattern.test(entry.name)).map((entry) => join(path, entry.name));
    for (const year of await folders(join(this.dataRoot, sanitizeHostId(hostId)), /^\d{4}$/)) {
      for (const month of await folders(year, /^\d{2}$/)) {
        for (const day of await folders(month, /^\d{2}$/)) {
          if ((await list(day)).some((entry) => entry.name === "raw.json" || entry.name === HOT_SNAPSHOT_FILE)) return true;
        }
      }
    }
    return false;
  }

  async listHostIds(): Promise<string[]> {
    try {
      const entries = await readdir(this.dataRoot, { withFileTypes: true });
      return entries.filter((entry) => entry.isDirectory() && sanitizeHostId(entry.name) === entry.name).map((entry) => entry.name).sort();
    } catch (error) {
      if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return [];
      throw error;
    }
  }

  async readNormalizedAll(from: string, to: string): Promise<NormalizedToolUsage[]> {
    const hosts = await this.listHostIds();
    const files = await Promise.all(hosts.map((hostId) => this.readNormalized(hostId, from, to)));
    return files.flat();
  }

  /** Discover tools across all stored hosts and dates, independent of the UI range. */
  async listToolIds(): Promise<string[]> {
    if (this.toolIdsCache && this.now().getTime() < this.toolIdsCache.expiresAt) return [...this.toolIdsCache.ids];
    const revision = this.revision;
    if (!this.toolDiscovery || this.toolDiscovery.revision !== revision) {
      const promise = this.discoverToolIds().then((ids) => {
        if (this.revision === revision) this.toolIdsCache = { ids, expiresAt: this.now().getTime() + 30_000 };
        return ids;
      });
      this.toolDiscovery = { revision, promise };
    }
    const discovery = this.toolDiscovery;
    try { return [...await discovery.promise]; }
    finally { if (this.toolDiscovery === discovery) this.toolDiscovery = null; }
  }

  private async discoverToolIds(): Promise<string[]> {
    const ids = new Set<string>();
    const directories = async (path: string, pattern: RegExp): Promise<string[]> => {
      try {
        return (await readdir(path, { withFileTypes: true }))
          .filter((entry) => entry.isDirectory() && pattern.test(entry.name)).map((entry) => entry.name);
      } catch (error) {
        if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return [];
        throw error;
      }
    };
    for (const hostId of await this.listHostIds()) {
      const hostRoot = join(this.dataRoot, hostId);
      for (const year of await directories(hostRoot, /^\d{4}$/)) {
        for (const month of await directories(join(hostRoot, year), /^\d{2}$/)) {
          for (const day of await directories(join(hostRoot, year, month), /^\d{2}$/)) {
            const date = `${year}-${month}-${day}`;
            if (!isCalendarDate(date)) continue;
            const directory = join(hostRoot, year, month, day);
            let files;
            try {
              files = await readdir(directory, { withFileTypes: true });
            } catch (error) {
              if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") continue;
              throw error;
            }
            for (const file of files) {
              if (!file.isFile() || !file.name.endsWith(".json")) continue;
              const id = file.name.slice(0, -5);
              if (isUsageSourceId(id)) ids.add(id);
            }
          }
        }
      }
    }
    return [...ids].sort();
  }

  async readRecords(hostId: string, from: string, to: string): Promise<UsageRecord[]> {
    const files = await this.readNormalized(hostId, from, to);
    return files.flatMap((file) => file.records.map((record) => ({ ...record, hostId: file.hostId })));
  }

  async readAllRecords(from: string, to: string): Promise<UsageRecord[]> {
    const files = await this.readNormalizedAll(from, to);
    return files.flatMap((file) => file.records.map((record) => ({ ...record, hostId: file.hostId })));
  }

  async read(hostId: string, from: string, to: string): Promise<UsageRecord[]> {
    return this.readRecords(hostId, from, to);
  }
}

/**
 * Whether a completed run replaces the recorded one: it ends on a later date, or on the same date with a newer
 * timestamp. Ordering by end date keeps an older publisher's run (one date per message) from moving the record back
 * to yesterday once today is recorded, as `main` did. Records from a clock that ran ahead can't block later runs:
 * - one that ends after the store's today (a clock ahead across midnight) is replaced by any run that ends on or
 *   after the record's first date. A run that ends earlier is older, whatever the store's date says now, and one that
 *   ends within the record's range can't complete again, because the record overwrote those dates. A record that
 *   starts after today and is stamped more than a day ahead came from a clock days ahead, and any run replaces it;
 * - one stamped ahead of the store's clock is replaced by any run that ends on the same date, so a same-day clock
 *   correction takes effect at once. An older run for that date can't complete, because the newer run overwrote it.
 * A run that ends earlier never replaces a record that ends today, however far ahead its clock was.
 */
function replacesHotRun(existing: StoredHotRun, run: StoredHotRun, now: Date): boolean {
  let today: string;
  try { today = localDate(now, existing.timezone); } catch { return true; }
  if (existing.range.to > today) {
    // A record that starts after today, stamped more than a day ahead, came from a clock (the publisher's or the
    // store's own) that ran days ahead and has since been corrected. Any run replaces it, or it would hold for days.
    if (existing.range.from > today && Date.parse(existing.generatedAt) > now.getTime() + 86_400_000) return true;
    return run.range.to >= existing.range.from;
  }
  if (run.range.to !== existing.range.to) return run.range.to > existing.range.to;
  return Date.parse(run.generatedAt) > Date.parse(existing.generatedAt) || Date.parse(existing.generatedAt) > now.getTime() + 60_000;
}

/** The calendar date of `time` in `timeZone`, as YYYY-MM-DD. */
function localDate(time: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(time);
}

/** A hot run's range when it is short and contains the container's date, else null. */
function hotRunRange(container: RawUsageContainer): { from: string; to: string } | null {
  const range = container.range;
  if (!range || container.date < range.from || container.date > range.to) return null;
  const days = Math.round((Date.parse(`${range.to}T12:00:00.000Z`) - Date.parse(`${range.from}T12:00:00.000Z`)) / 86_400_000) + 1;
  return days <= MAX_HOT_RUN_DAYS ? { from: range.from, to: range.to } : null;
}

function nextDate(value: string): string {
  const date = new Date(`${value}T12:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + 1);
  return date.toISOString().slice(0, 10);
}

export function createFilesystemUsageStore(options: UsageStoreOptions): FilesystemUsageStore {
  return new FilesystemUsageStore(options);
}

/** Short aliases for callers that do not need to name the backing medium. */
export { FilesystemUsageStore as UsageStore };
export const createUsageStore = createFilesystemUsageStore;
