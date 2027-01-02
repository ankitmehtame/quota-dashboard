/**
 * The controller's record of each remote host: when it last checked in, its reported status, where to wake it, and the
 * hot and cold commands queued for it. One JSON file per host, so presence, broadcasts and queued commands survive a
 * controller restart.
 */
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";

import { isStorableRunId, type RunState } from "./usage-store.js";
import {
  isCalendarDate,
  isValidHostId,
  isValidRequestId,
  isValidTriggerUrl,
  type IngestRequest,
  type PublisherStatus,
  type RemoteCommand,
  type UsageCategory,
} from "../remote/protocol.js";

/** How long a command waits for its host. A stale hot refresh is pointless; a cold backfill can wait for a laptop. */
export const COMMAND_TTL_MS: Record<UsageCategory, number> = { hot: 15 * 60 * 1000, cold: 7 * 24 * 60 * 60 * 1000 };
/** How long a delivered command is held back before it is offered again. Just above each category's ccusage timeout. */
export const COMMAND_LEASE_MS: Record<UsageCategory, number> = { hot: 15 * 60 * 1000, cold: 45 * 60 * 1000 };
/** A command that keeps failing is dropped after this many deliveries. */
export const MAX_COMMAND_DELIVERIES = 5;
export const MAX_REMOTE_HOSTS = 64;
const MAX_COMMANDS_PER_HOST = 64;
const MAX_ALIASES = 16;
const MAX_RETIRED_PUBLISHERS = 8;
/**
 * How far ahead of the dashboard's clock a stored hot run may claim to be before it stops blocking older runs. The same
 * minute the usage store and the freshness check allow, so a run they would accept is never skipped here.
 */
const HOT_CLOCK_SKEW_MS = 60_000;
const STATUS_VALUES: readonly PublisherStatus[] = ["online", "ok", "error", "offline"];
/** A poll only refreshes lastSeen, so it is written to disk at most this often. A restart loses less than this. */
const LAST_SEEN_PERSIST_MS = 60_000;

export type QueuedCommand = RemoteCommand & {
  /** Request IDs of later requests for the same undelivered work, so a retry of one of them is still a duplicate. */
  aliases?: string[];
  /** A host's first backfill. No other request is merged into it: reverting that request would drop it too. */
  firstBackfill?: true;
  queuedAt: string;
  expiresAt: string;
  leasedUntil: string | null;
  deliveries: number;
};

export type RemoteHostRecord = {
  hostId: string;
  lastSeen: string | null;
  status: PublisherStatus | null;
  statusAt: string | null;
  error: string | null;
  /** A non-fatal note on the host's stored hot usage, such as pricing from the offline cache. Changes only with a stored hot run. */
  warning: string | null;
  timezone: string | null;
  triggerUrl: string | null;
  publisherId: string | null;
  sequence: number;
  /** When the newest accepted request was sent, so a late request from an earlier agent process cannot take over. */
  sentAt: string | null;
  /** Agent processes that checked in offline: they have shut down, so a late request from one never takes over. */
  retiredPublishers: string[];
  /** The sequence of the request that set status, so a later request without a status cannot shadow it. */
  statusSequence: number;
  /** The agent process, sequence and generatedAt of the newest hot run stored, so a late, older upload cannot replace it. */
  hotPublisherId: string | null;
  hotSequence: number;
  hotGeneratedAt: string | null;
  /** Why the controller could not take this host's usage, such as a timezone mismatch. */
  ingestError: string | null;
  /**
   * The host is new and its full history has not been requested yet. A host that had usage stored before its first
   * check-in, or a record saved before this field existed, is not new.
   */
  historyPending: boolean;
  commands: QueuedCommand[];
};

/**
 * `coalesced`: merged into the same undelivered work, which still waits for its host, so it is worth a wake.
 * `stopped`: a cold command whose own run a revert stopped on the host, so everything it sent would be dropped.
 * `stopping`: the same, but the revert is not finished and has not stopped the run there yet. It may still be abandoned.
 *
 * `runId` is the run its usage is written as: the request's own ID, or that of the queued
 * command that covers it when it is coalesced or a duplicate.
 */
export type EnqueueResult = { result: "queued" | "coalesced" | "duplicate"; runId: string } | { result: "full" | "unknown" | "stopped" | "stopping" };

/**
 * The request was saved as covered by `runId`, but whether that run was stopped meanwhile could not be read, so it may
 * still be lost. A retry under the same ID settles it.
 */
export class CoveringRunUnreadError extends Error {
  constructor(readonly runId: string, cause: unknown) {
    super(`Could not check whether the run ${runId} is stopped: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
    this.name = "CoveringRunUnreadError";
  }
}

export type RemoteHostStoreOptions = {
  directory: string;
  now?: () => number;
  maxHosts?: number;
  log?: (message: string) => void;
  /**
   * How far a revert got with the cold run `requestId` on the host (FilesystemUsageStore.runState). A "stopping" run takes
   * no new work, but keeps its queued command until it is "stopped": the revert may be abandoned first. Called while the
   * host is locked, so it must not call this store. Without it every run is "live".
   */
  runState?: (requestId: string, hostId: string) => Promise<RunState>;
  /**
   * Whether usage is stored for a host without a record, such as one that reported over MQTT before. Asked once, when
   * the record is created and the host is locked, so it must not call this store. Without it no host has any.
   */
  hasStoredUsage?: (hostId: string) => Promise<boolean>;
  /** The controller's timezone. It refuses usage from a host in another one. Without it every host's is taken. */
  timezone?: string;
};

function emptyRecord(hostId: string): RemoteHostRecord {
  return { hostId, lastSeen: null, status: null, statusAt: null, error: null, warning: null, timezone: null, triggerUrl: null, publisherId: null, sequence: -1, sentAt: null, retiredPublishers: [], statusSequence: -1, hotPublisherId: null, hotSequence: -1, hotGeneratedAt: null, ingestError: null, historyPending: true, commands: [] };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function optionalString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function parseQueuedCommand(value: unknown): QueuedCommand | null {
  if (!isRecord(value)) return null;
  if (!isValidRequestId(value.requestId) || (value.category !== "hot" && value.category !== "cold") || !isCalendarDate(value.from) || !isCalendarDate(value.to)
    || (value.mode !== "online" && value.mode !== "offline") || typeof value.queuedAt !== "string" || typeof value.expiresAt !== "string") return null;
  // Saved before such an ID was refused. Nothing it sends can be stored, so it must not cover a new request either.
  if (value.category === "cold" && !isStorableRunId(value.requestId)) return null;
  return {
    requestId: value.requestId,
    category: value.category,
    from: value.from,
    to: value.to,
    mode: value.mode,
    queuedAt: value.queuedAt,
    expiresAt: value.expiresAt,
    leasedUntil: optionalString(value.leasedUntil),
    deliveries: Number.isSafeInteger(value.deliveries) ? value.deliveries as number : 0,
    ...(Array.isArray(value.aliases) ? { aliases: value.aliases.filter(isValidRequestId).slice(0, MAX_ALIASES) } : {}),
    ...(value.firstBackfill === true ? { firstBackfill: true as const } : {}),
  };
}

function parseHostRecord(value: unknown): RemoteHostRecord | null {
  if (!isRecord(value) || !isValidHostId(value.hostId)) return null;
  return {
    hostId: value.hostId,
    lastSeen: optionalString(value.lastSeen),
    status: STATUS_VALUES.includes(value.status as PublisherStatus) ? value.status as PublisherStatus : null,
    statusAt: optionalString(value.statusAt),
    error: optionalString(value.error),
    warning: optionalString(value.warning),
    timezone: optionalString(value.timezone),
    triggerUrl: isValidTriggerUrl(value.triggerUrl) ? value.triggerUrl : null,
    publisherId: optionalString(value.publisherId),
    sequence: Number.isSafeInteger(value.sequence) ? value.sequence as number : -1,
    sentAt: optionalString(value.sentAt),
    retiredPublishers: Array.isArray(value.retiredPublishers) ? value.retiredPublishers.filter((id): id is string => typeof id === "string").slice(-MAX_RETIRED_PUBLISHERS) : [],
    statusSequence: Number.isSafeInteger(value.statusSequence) ? value.statusSequence as number : Number.isSafeInteger(value.sequence) ? value.sequence as number : -1,
    hotPublisherId: optionalString(value.hotPublisherId),
    hotSequence: Number.isSafeInteger(value.hotSequence) ? value.hotSequence as number : -1,
    hotGeneratedAt: optionalString(value.hotGeneratedAt),
    ingestError: optionalString(value.ingestError),
    historyPending: value.historyPending === true,
    commands: Array.isArray(value.commands) ? value.commands.map(parseQueuedCommand).filter((command): command is QueuedCommand => command !== null) : [],
  };
}

function copyRecord(record: RemoteHostRecord): RemoteHostRecord {
  return { ...record, commands: record.commands.map((command) => ({ ...command, ...(command.aliases ? { aliases: [...command.aliases] } : {}) })) };
}

export class RemoteHostStore {
  private readonly hosts = new Map<string, RemoteHostRecord>();
  /** Each host's transaction chain: changes to one host run one at a time. */
  private readonly locks = new Map<string, Promise<unknown>>();
  /**
   * Per-host cold command admission chain, shared with snapshot retirement. Always innermost (never acquires `locks`),
   * so snapshot pruning can serialize against cold command admission without deadlocking with `storeHotRun`.
   */
  private readonly admissionLocks = new Map<string, Promise<unknown>>();
  /** New hosts whose first transaction is running, so concurrent newcomers cannot pass the host limit. */
  private readonly creating = new Set<string>();
  /** When each host's record was last written, so polls do not rewrite it every few seconds. */
  private readonly persistedAt = new Map<string, number>();
  private readonly now: () => number;
  private readonly maxHosts: number;

  constructor(private readonly options: RemoteHostStoreOptions) {
    this.now = options.now ?? Date.now;
    this.maxHosts = options.maxHosts ?? MAX_REMOTE_HOSTS;
  }

  private log(message: string): void {
    try { this.options.log?.(message); } catch { /* Logging cannot change host state. */ }
  }

  /** Read every saved host. A file that cannot be read is skipped and logged, not fatal. */
  async load(): Promise<void> {
    let names: string[];
    try {
      names = await readdir(this.options.directory);
    } catch (error) {
      if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return;
      throw error;
    }
    for (const name of names.filter((entry) => entry.endsWith(".json")).sort()) {
      try {
        const record = parseHostRecord(JSON.parse(await readFile(join(this.options.directory, name), "utf8")) as unknown);
        if (!record || `${record.hostId}.json` !== name) { this.log(`remote host file skipped file=${name} reason=invalid`); continue; }
        if (this.hosts.size >= this.maxHosts) { this.log(`remote host file skipped file=${name} reason=host-limit`); continue; }
        this.hosts.set(record.hostId, record);
      } catch {
        this.log(`remote host file skipped file=${name} reason=unreadable`);
      }
    }
  }

  has(hostId: string): boolean {
    return this.hosts.has(hostId);
  }

  /** Whether a host not seen before could still be added. */
  get full(): boolean {
    return this.hosts.size >= this.maxHosts;
  }

  hostIds(): string[] {
    return [...this.hosts.keys()];
  }

  get(hostId: string): RemoteHostRecord | null {
    const record = this.hosts.get(hostId);
    return record ? copyRecord(record) : null;
  }

  snapshot(): Record<string, RemoteHostRecord> {
    const result = Object.create(null) as Record<string, RemoteHostRecord>;
    for (const [hostId, record] of this.hosts) result[hostId] = copyRecord(record);
    return result;
  }

  /**
   * Serialize a host's cold command admission with snapshot retirement for that host. Never acquires a host transaction
   * lock, so callers holding a snapshot lock can run inside this without deadlocking against `storeHotRun` or `enqueue`.
   */
  async withAdmission<T>(hostId: string, run: () => Promise<T>): Promise<T> {
    const previous = this.admissionLocks.get(hostId) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(run);
    this.admissionLocks.set(hostId, next);
    try {
      return await next;
    } finally {
      if (this.admissionLocks.get(hostId) === next) this.admissionLocks.delete(hostId);
    }
  }

  /**
   * Change one host's record as a transaction. Changes for a host run one at a time, each on a copy of the record. The
   * copy is written to disk and only then becomes the record everyone else sees, so a failed write changes nothing and
   * no reader ever sees a command, lease or acknowledgement that is not on disk. Returns null for an unknown host when
   * `create` is false, or when a new host would pass the host limit. What `change` passes to `log` is logged once the
   * copy is in place, so the log never tells of a change that was not made.
   */
  private transact<T>(
    hostId: string,
    create: boolean,
    change: (draft: RemoteHostRecord, log: (message: string) => void) => { result: T; write: boolean } | Promise<{ result: T; write: boolean }>,
    coldAdmission = false,
  ): Promise<T | null> {
    const previous = this.locks.get(hostId) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(async (): Promise<T | null> => {
      const existing = this.hosts.get(hostId);
      if (!existing && (!create || this.hosts.size + this.creating.size >= this.maxHosts)) return null;
      if (!existing) this.creating.add(hostId);
      const apply = async () => {
        const draft = existing ? copyRecord(existing) : emptyRecord(hostId);
        if (!existing && await this.hasStoredUsage(hostId)) draft.historyPending = false;
        const messages: string[] = [];
        const { result, write } = await change(draft, (message) => messages.push(message));
        if (write) await this.write(draft);
        this.hosts.set(hostId, draft);
        return { result, messages };
      };
      try {
        const { result, messages } = coldAdmission ? await this.withAdmission(hostId, apply) : await apply();
        for (const message of messages) this.log(message);
        return result;
      } finally {
        this.creating.delete(hostId);
      }
    });
    this.locks.set(hostId, next);
    const forget = () => { if (this.locks.get(hostId) === next) this.locks.delete(hostId); };
    void next.then(forget, forget);
    return next;
  }

  /**
   * Record a check-in: presence, reported status, trigger URL and acknowledged commands. Status only moves forward:
   * a request from the same agent process with an older sequence (two requests racing) does not replace a newer one.
   * Returns "recorded", "superseded" for a late request from a replaced agent process (only its acknowledgements
   * count, and it must not be handed commands), or "full" when a new host would pass the host limit.
   */
  async recordContact(request: IngestRequest, ingestError: string | null): Promise<"recorded" | "superseded" | "full"> {
    const recorded = await this.transact(request.hostId, true, (record) => {
      record.lastSeen = new Date(this.now()).toISOString();
      const newProcess = record.publisherId !== request.publisherId;
      // A request from another agent process counts only if it was sent after the newest one accepted: a late
      // request from the process this one replaced (such as its offline check-in) must not take over. A stored
      // time ahead of the dashboard's clock does not block, so a corrected clock is not locked out; nor does a
      // process that checked out offline, which has shut down, so a restart with a clock set back is accepted.
      const lastSentAt = Date.parse(record.sentAt ?? "");
      const retired = newProcess && record.retiredPublishers.includes(request.publisherId);
      if (retired || (newProcess && record.status !== "offline" && Number.isFinite(lastSentAt) && Date.parse(request.sentAt) < lastSentAt && lastSentAt <= this.now() + HOT_CLOCK_SKEW_MS)) {
        // Its acknowledgements still count, but its timezone problem is not the current process's, so the host's
        // ingest error is left as it is.
        this.applyCompleted(record, request);
        return { result: "superseded" as const, write: true };
      }
      // Status is compared with the request that set it, not with the newest request: a status-less acknowledgement
      // that overtakes an older status report must not make that report look stale.
      if (request.status !== undefined && (newProcess || request.sequence > record.statusSequence)) {
        record.status = request.status;
        record.statusAt = request.sentAt;
        record.error = request.status === "error" ? request.error ?? null : null;
        record.statusSequence = request.sequence;
      } else if (newProcess) {
        record.statusSequence = -1;
      }
      if (newProcess || request.sequence > record.sequence) {
        record.publisherId = request.publisherId;
        record.sequence = request.sequence;
        record.sentAt = request.sentAt;
        record.timezone = request.timezone;
        if (request.triggerUrl !== undefined) record.triggerUrl = request.triggerUrl;
      }
      record.ingestError = ingestError;
      // A process that checked out offline has shut down: remember it, so its late requests cannot reclaim the host
      // from a successor whose clock reads earlier.
      if (request.status === "offline" && record.publisherId === request.publisherId && !record.retiredPublishers.includes(request.publisherId)) {
        record.retiredPublishers = [...record.retiredPublishers, request.publisherId].slice(-MAX_RETIRED_PUBLISHERS);
      }
      this.applyCompleted(record, request);
      return { result: "recorded" as const, write: true };
    });
    return recorded ?? "full";
  }

  private applyCompleted(record: RemoteHostRecord, request: IngestRequest): void {
    if (!request.completed?.length) return;
    const completed = new Set(request.completed);
    record.commands = record.commands.filter((command) => !completed.has(command.requestId));
  }

  /** Run `work` while the host is locked, so it is ordered with every other change to the host, hot runs included. */
  withHost<T>(hostId: string, work: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(hostId) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(work);
    this.locks.set(hostId, next);
    const forget = () => { if (this.locks.get(hostId) === next) this.locks.delete(hostId); };
    void next.then(forget, forget);
    return next;
  }

  /** Record that a host polled for commands. lastSeen is written to disk at most once a minute. */
  async touch(hostId: string): Promise<boolean> {
    const touched = await this.transact(hostId, true, (record) => {
      const now = this.now();
      record.lastSeen = new Date(now).toISOString();
      return { result: true, write: now - (this.persistedAt.get(hostId) ?? -Infinity) >= LAST_SEEN_PERSIST_MS };
    });
    return touched === true;
  }

  /**
   * Store a hot run unless a newer one is already stored. Requests can arrive out of order, even across an agent restart,
   * and an older run must not replace newer usage. Within one agent process the sequence decides; across processes,
   * generatedAt does, unless the stored run claims a time ahead of the dashboard's clock (a host whose clock was ahead
   * must not be locked out once it is corrected). While the host is locked, the run is first saved as the newest, then
   * its usage is stored: the marker is on disk before any usage it protects, so it survives a restart, and a failed
   * marker write stores nothing. A replay of the same run is allowed, so a retry after a failed store lands.
   * The run's pricing warning describes the host's recorded hot run, so it is saved only after `store` resolves true:
   * the usage store holds this run as the host's hot run. If saving the warning fails, it still takes effect in memory
   * and is saved with the host's next write, such as a retry of the same run. A superseded run, a failed store, or a run the usage store did
   * not record (a skipped or missing date, an older range) leaves it as it is, and so does `warning` undefined (an
   * explicit offline run).
   */
  async storeHotRun(hostId: string, run: { publisherId: string; sequence: number; generatedAt: string; warning?: string | null }, store: () => Promise<boolean | void>): Promise<"stored" | "superseded" | "unknown"> {
    const previous = this.locks.get(hostId) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(async (): Promise<"stored" | "superseded" | "unknown"> => {
      const existing = this.hosts.get(hostId);
      if (!existing) return "unknown";
      const storedAt = Date.parse(existing.hotGeneratedAt ?? "");
      const superseded = existing.hotPublisherId === run.publisherId
        ? run.sequence < existing.hotSequence
        : Number.isFinite(storedAt) && Date.parse(run.generatedAt) < storedAt && storedAt <= this.now() + HOT_CLOCK_SKEW_MS;
      if (superseded) return "superseded";
      const draft = copyRecord(existing);
      draft.hotPublisherId = run.publisherId;
      draft.hotSequence = run.sequence;
      draft.hotGeneratedAt = run.generatedAt;
      await this.write(draft);
      this.hosts.set(hostId, draft);
      const recorded = await store();
      if (recorded === true && run.warning !== undefined && draft.warning !== run.warning) {
        // The run is recorded, so its warning is the host's warning now, even if saving it fails: the agent does not
        // resend a failed hot upload, and an old warning would stay on the new run until its next one. A failed save
        // still fails the upload; the record holding the warning is saved with the host's next write.
        const warned = copyRecord(this.hosts.get(hostId) ?? draft);
        warned.warning = run.warning;
        this.hosts.set(hostId, warned);
        await this.write(warned);
      }
      return "stored";
    });
    this.locks.set(hostId, next);
    const forget = () => { if (this.locks.get(hostId) === next) this.locks.delete(hostId); };
    void next.then(forget, forget);
    return next;
  }

  /**
   * Queue a command for a known host. Resolves once the queue is on disk, so a trigger sent next finds it. If the write
   * fails nothing changes and the error is thrown, so a retry is not mistaken for a duplicate.
   *
   * Whether a run is stopped is asked here, while the host is locked, and a revert calls removeRun only after its stop
   * marker is on disk. So a command queued just before the marker is removed by the removeRun that follows, and one
   * that comes after the marker sees it. A request covered by another run's command asks about that run once more when
   * this is on disk, and starts over if it was stopped meanwhile: so it was covered before the stop, or is queued on
   * its own. A run whose revert is not finished covers nothing either, but its command stays.
   *
   * Only the queued commands this request matches are asked about, so a marker that cannot be read fails only the
   * requests it matters to. Nothing has changed then, unless it was the second question. The request is saved by then,
   * but may be about to go with a stopped run's command, so it fails too, with a CoveringRunUnreadError that names the
   * run: a retry under its ID settles it, as a duplicate if the run is live and on its own if not. A request whose own run is stopped changes nothing, so a queue
   * that cannot be written does not hide that; removeRun and lease drop its command.
   */
  async enqueue(hostId: string, command: RemoteCommand): Promise<EnqueueResult> {
    for (;;) {
      const outcome = await this.tryEnqueue(hostId, command);
      const { coveredBy } = outcome;
      if (!coveredBy) return outcome.enqueued;
      // Another round takes another run stopped in just this moment: the next one merges nothing into this run.
      const state = await this.runState(coveredBy, hostId).catch((error: unknown) => { throw new CoveringRunUnreadError(coveredBy.requestId, error); });
      if (state === "live") return outcome.enqueued;
    }
  }

  /** One round of enqueue. `coveredBy` is the command that covers the request when it is coalesced or a duplicate. */
  private async tryEnqueue(hostId: string, command: RemoteCommand): Promise<{ enqueued: EnqueueResult; coveredBy?: RemoteCommand }> {
    type Outcome = { enqueued: EnqueueResult; coveredBy?: RemoteCommand };
    const outcome = await this.transact(hostId, false, async (record, log): Promise<{ result: Outcome; write: boolean }> => {
      const hasId = (queued: QueuedCommand) => queued.requestId === command.requestId || queued.aliases?.includes(command.requestId) === true;
      const isSameWork = (queued: QueuedCommand) => queued.deliveries === 0 && !queued.firstBackfill && queued.category === command.category && queued.from === command.from
        && queued.to === command.to && queued.mode === command.mode;
      // Read once: a command taken for expired here must be pruned below, or it would stay without having been asked about.
      const now = this.now();
      const stopped: string[] = [];
      const stopping: string[] = [];
      const unread: unknown[] = [];
      for (const queued of record.commands) {
        if (this.pruneReason(queued, now) || !(hasId(queued) || isSameWork(queued))) continue;
        try {
          const state = await this.runState(queued, hostId);
          if (state !== "live") (state === "stopped" ? stopped : stopping).push(queued.requestId);
        } catch (error) {
          unread.push(error);
        }
      }
      // Asked last, unless its own queued command was seen stopped, or about to be, above. The answer
      // counts even if another one could not be read: a stopped request stays refused, however often it is retried.
      const own = command.category !== "cold" ? "live" : stopped.includes(command.requestId) ? "stopped" : stopping.includes(command.requestId) ? "stopping" : await this.runState(command, hostId);
      if (own !== "live") return { result: { enqueued: { result: own } }, write: false };
      if (unread.length) throw unread[0];
      let pruned = this.prune(record, now, log);
      for (const runId of stopped) pruned = this.dropRun(record, runId, log) || pruned;
      // A run about to be stopped covers nothing: this request would go with it.
      const covers = (queued: QueuedCommand) => queued.category !== "cold" || !stopping.includes(queued.requestId);
      // Merged before into a run about to be stopped: no longer, so a retry finds it where it is now.
      const leaveStopping = () => {
        for (const queued of record.commands) if (!covers(queued) && queued.aliases) queued.aliases = queued.aliases.filter((alias) => alias !== command.requestId);
      };
      const known = record.commands.find((queued) => covers(queued) && hasId(queued));
      if (known) return { result: { enqueued: { result: "duplicate", runId: known.requestId }, coveredBy: known }, write: pruned };
      // The same work still waiting for its first delivery covers this request too. Its ID is kept, so a retry of it is
      // still a duplicate after the work goes out.
      const same = record.commands.find((queued) => covers(queued) && isSameWork(queued));
      // The newest IDs are kept: a retry is most likely of a recent request. The merged work lives as long as the
      // newest request asks for, so a 202 always means the full wait.
      if (same) {
        leaveStopping();
        same.aliases = [...(same.aliases ?? []), command.requestId].slice(-MAX_ALIASES);
        const expiresAt = new Date(now + COMMAND_TTL_MS[command.category]).toISOString();
        if (expiresAt > same.expiresAt) same.expiresAt = expiresAt;
        return { result: { enqueued: { result: "coalesced", runId: same.requestId }, coveredBy: same }, write: true };
      }
      if (record.commands.length >= MAX_COMMANDS_PER_HOST) return { result: { enqueued: { result: "full" } }, write: pruned };
      leaveStopping();
      record.commands.push({ ...command, queuedAt: new Date(now).toISOString(), expiresAt: new Date(now + COMMAND_TTL_MS[command.category]).toISOString(), leasedUntil: null, deliveries: 0 });
      return { result: { enqueued: { result: "queued", runId: command.requestId } }, write: true };
    }, command.category === "cold");
    return outcome ?? { enqueued: { result: "unknown" } };
  }

  /**
   * Queue a new host's first backfill, once per host: the command and the cleared mark are saved in one write, so a
   * restart or a concurrent request neither loses it nor asks twice. Resolves to whether it was queued. The host stays
   * pending while its queue is full, and while `publisherId` is not its current agent process, has checked out offline,
   * or is in another timezone than the controller: the command could then expire before an agent can take it.
   *
   * It is never merged with an identical manual backfill, whichever comes first: reverting the manual run would lose it.
   * Running both is harmless: the second finds nothing to change, and so writes nothing.
   */
  async queueFirstBackfill(hostId: string, command: RemoteCommand, publisherId: string): Promise<boolean> {
    if (!this.hosts.get(hostId)?.historyPending) return false;
    const queued = await this.transact(hostId, false, (record, log) => {
      if (!record.historyPending || record.publisherId !== publisherId || record.retiredPublishers.includes(publisherId) || this.refusesUsage(record)) return { result: false, write: false };
      const now = this.now();
      const pruned = this.prune(record, now, log);
      if (record.commands.length >= MAX_COMMANDS_PER_HOST) return { result: false, write: pruned };
      record.historyPending = false;
      record.commands.push({ ...command, queuedAt: new Date(now).toISOString(), expiresAt: new Date(now + COMMAND_TTL_MS[command.category]).toISOString(), leasedUntil: null, deliveries: 0, firstBackfill: true });
      return { result: true, write: true };
    }, true);
    return queued === true;
  }

  /**
   * Hand out the commands not already out on a lease, and lease them. The lease is on disk before the commands are
   * returned; if it cannot be written the error is thrown and the commands stay due for the next poll.
   *
   * A command whose run was stopped is dropped instead, in case the revert could not remove it: the host would do all
   * the work only to have it refused. If that cannot be asked the command goes out, so a live run is never held back.
   *
   * Cold commands stay queued while the host's timezone is not the controller's: every upload would be refused, and
   * each attempt would use up a delivery. Compared here, not read from `ingestError`, which is from the last check-in
   * and so may be about the timezone the controller had before a restart.
   */
  async lease(hostId: string, publisherId?: string): Promise<RemoteCommand[]> {
    const leased = await this.transact(hostId, false, async (record, log) => {
      // Commands go only to the agent process the record now follows: one replaced since its request was recorded
      // gets none, so it cannot take them from the live process.
      if (publisherId !== undefined && record.publisherId !== publisherId) return { result: [] as RemoteCommand[], write: false };
      const now = this.now();
      let pruned = this.prune(record, now, log);
      const isDue = (command: QueuedCommand) => (!command.leasedUntil || Date.parse(command.leasedUntil) <= now)
        && !(command.category === "cold" && this.refusesUsage(record));
      for (const command of record.commands.filter(isDue)) {
        const state = await this.runState(command, hostId).catch((error: unknown) => {
          log(`[cold] [remote] [${command.requestId}] run state not read target=${hostId} error=${error instanceof Error ? error.message : String(error)}`);
          return "live";
        });
        if (state === "stopped") pruned = this.dropRun(record, command.requestId, log) || pruned;
      }
      const due = record.commands.filter(isDue);
      for (const command of due) {
        command.leasedUntil = new Date(now + COMMAND_LEASE_MS[command.category]).toISOString();
        command.deliveries += 1;
      }
      return { result: due.map(({ requestId, category, from, to, mode }): RemoteCommand => ({ requestId, category, from, to, mode })), write: due.length > 0 || pruned };
    });
    return leased ?? [];
  }

  /**
   * True when the host holds a live cold command for `runId` (not expired and not past its delivery limit).
   * Synchronous read of the in-memory state, so callers holding another lock can ask without waiting on a transaction.
   */
  hasActiveColdCommand(hostId: string, runId: string): boolean {
    const record = this.hosts.get(hostId);
    if (!record) return false;
    const now = this.now();
    return record.commands.some((command) => command.category === "cold"
      && command.requestId === runId
      && this.pruneReason(command, now) === null);
  }

  /**
   * Remove the cold command of a run that a revert stopped on the host, delivered or not, and resolve to whether there
   * was one. Requests merged into it go with it: their usage would have been written as this run's. Call it once the
   * run's stop marker is on disk (see enqueue), and never inside withHost for the same host, whose lock it waits for.
   */
  async removeRun(hostId: string, runId: string): Promise<boolean> {
    const removed = await this.transact(hostId, false, (record, log) => {
      const dropped = this.dropRun(record, runId, log);
      return { result: dropped, write: dropped };
    });
    return removed === true;
  }

  /** removeRun on every one of these hosts, whatever happens on another. Throws at the end, naming each that failed. */
  async removeRunFrom(hostIds: string[], runId: string): Promise<void> {
    const outcomes = await Promise.allSettled(hostIds.map((hostId) => this.removeRun(hostId, runId)));
    const failed = outcomes.flatMap((outcome, index) => outcome.status === "rejected"
      ? [`${hostIds[index]} (${outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason)})`] : []);
    if (failed.length) throw new Error(failed.join(", "));
  }

  /** Whether the controller would refuse the host's usage, because the host's timezone is not its own. */
  private refusesUsage(record: RemoteHostRecord): boolean {
    return this.options.timezone !== undefined && record.timezone !== null && record.timezone !== this.options.timezone;
  }

  /**
   * Whether the host had usage before its first check-in. If that cannot be read, something is stored there, so it is
   * taken as yes: the host must still be able to check in and send its current usage. It is not asked again, so a
   * passing error costs the host its first backfill too.
   */
  private async hasStoredUsage(hostId: string): Promise<boolean> {
    try {
      return await this.options.hasStoredUsage?.(hostId) ?? false;
    } catch (error) {
      this.log(`first backfill skipped target=${hostId} reason=stored-usage-unreadable error=${error instanceof Error ? error.message : String(error)}`);
      return true;
    }
  }

  /** The state of the cold run the command is for. Hot commands are never stopped. */
  private async runState(command: RemoteCommand, hostId: string): Promise<RunState> {
    return command.category === "cold" ? await this.options.runState?.(command.requestId, hostId) ?? "live" : "live";
  }

  /** Drop the cold command of a stopped run. A hot command is never part of a cold run, even with the same ID. */
  private dropRun(record: RemoteHostRecord, runId: string, log: (message: string) => void): boolean {
    const before = record.commands.length;
    record.commands = record.commands.filter((command) => {
      if (command.category !== "cold" || command.requestId !== runId) return true;
      log(`[cold] [remote] [${command.requestId}] command dropped target=${record.hostId} reason=run-stopped${command.aliases?.length ? ` merged=${command.aliases.join(",")}` : ""}`);
      return false;
    });
    return record.commands.length !== before;
  }

  /** Drop expired commands, and ones whose last allowed delivery ran out its lease. Returns whether any were dropped. */
  private prune(record: RemoteHostRecord, now: number, log: (message: string) => void): boolean {
    const before = record.commands.length;
    record.commands = record.commands.filter((command) => {
      const reason = this.pruneReason(command, now);
      if (reason) log(`[${command.category}] [remote] [${command.requestId}] command dropped target=${record.hostId} reason=${reason}`);
      return !reason;
    });
    return record.commands.length !== before;
  }

  /** Why prune drops the command, or null to keep it. */
  private pruneReason(command: QueuedCommand, now: number): "expired" | "delivery-limit" | null {
    if (Date.parse(command.expiresAt) <= now) return "expired";
    return command.deliveries >= MAX_COMMAND_DELIVERIES && (!command.leasedUntil || Date.parse(command.leasedUntil) <= now) ? "delivery-limit" : null;
  }

  /** Write one host's record, replacing the file atomically. Callers hold the host's transaction. */
  private async write(record: RemoteHostRecord): Promise<void> {
    const contents = `${JSON.stringify(record, null, 2)}\n`;
    const writtenAt = this.now();
    await mkdir(this.options.directory, { recursive: true, mode: 0o700 });
    const target = join(this.options.directory, `${record.hostId}.json`);
    const temp = `${target}.${randomUUID()}.tmp`;
    try {
      await writeFile(temp, contents, { mode: 0o600 });
      await rename(temp, target);
    } catch (error) {
      await rm(temp, { force: true }).catch(() => undefined);
      throw error;
    }
    // Only a write that landed starts the poll throttle.
    this.persistedAt.set(record.hostId, writtenAt);
  }
}
