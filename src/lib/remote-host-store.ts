/**
 * The controller's record of each remote host: when it last checked in, its reported status, where to wake it, and the
 * hot and cold commands queued for it. One JSON file per host, so presence, broadcasts and queued commands survive a
 * controller restart.
 */
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";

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
const STATUS_VALUES: readonly PublisherStatus[] = ["online", "ok", "error", "offline"];
/** A poll only refreshes lastSeen, so it is written to disk at most this often. A restart loses less than this. */
const LAST_SEEN_PERSIST_MS = 60_000;

export type QueuedCommand = RemoteCommand & {
  /** Request IDs of later requests for the same undelivered work, so a retry of one of them is still a duplicate. */
  aliases?: string[];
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
  timezone: string | null;
  triggerUrl: string | null;
  publisherId: string | null;
  sequence: number;
  /** The sequence of the request that set status, so a later request without a status cannot shadow it. */
  statusSequence: number;
  /** Why the controller could not take this host's usage, such as a timezone mismatch. */
  ingestError: string | null;
  commands: QueuedCommand[];
};

export type EnqueueResult = "queued" | "duplicate" | "full" | "unknown";

export type RemoteHostStoreOptions = {
  directory: string;
  now?: () => number;
  maxHosts?: number;
  log?: (message: string) => void;
};

function emptyRecord(hostId: string): RemoteHostRecord {
  return { hostId, lastSeen: null, status: null, statusAt: null, error: null, timezone: null, triggerUrl: null, publisherId: null, sequence: -1, statusSequence: -1, ingestError: null, commands: [] };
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
    timezone: optionalString(value.timezone),
    triggerUrl: isValidTriggerUrl(value.triggerUrl) ? value.triggerUrl : null,
    publisherId: optionalString(value.publisherId),
    sequence: Number.isSafeInteger(value.sequence) ? value.sequence as number : -1,
    statusSequence: Number.isSafeInteger(value.statusSequence) ? value.statusSequence as number : Number.isSafeInteger(value.sequence) ? value.sequence as number : -1,
    ingestError: optionalString(value.ingestError),
    commands: Array.isArray(value.commands) ? value.commands.map(parseQueuedCommand).filter((command): command is QueuedCommand => command !== null) : [],
  };
}

function copyRecord(record: RemoteHostRecord): RemoteHostRecord {
  return { ...record, commands: record.commands.map((command) => ({ ...command })) };
}

export class RemoteHostStore {
  private readonly hosts = new Map<string, RemoteHostRecord>();
  private readonly writes = new Map<string, Promise<void>>();
  /** When each host's record was last written, so polls do not rewrite it every few seconds. */
  private readonly persistedAt = new Map<string, number>();
  /** Enqueues for a host run one at a time, so one never sees another's command before it is on disk. */
  private readonly enqueues = new Map<string, Promise<unknown>>();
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

  private record(hostId: string): RemoteHostRecord | null {
    const existing = this.hosts.get(hostId);
    if (existing) return existing;
    if (this.hosts.size >= this.maxHosts) return null;
    const created = emptyRecord(hostId);
    this.hosts.set(hostId, created);
    return created;
  }

  /**
   * Record a check-in: presence, reported status, trigger URL and acknowledged commands. Status only moves forward:
   * a request from the same agent process with an older sequence (two requests racing) does not replace a newer one.
   */
  async recordContact(request: IngestRequest, ingestError: string | null): Promise<boolean> {
    const record = this.record(request.hostId);
    if (!record) return false;
    const now = new Date(this.now()).toISOString();
    record.lastSeen = now;
    const newProcess = record.publisherId !== request.publisherId;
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
      record.timezone = request.timezone;
      if (request.triggerUrl !== undefined) record.triggerUrl = request.triggerUrl;
    }
    record.ingestError = ingestError;
    if (request.completed?.length) {
      const completed = new Set(request.completed);
      record.commands = record.commands.filter((command) => !completed.has(command.requestId));
    }
    await this.persist(record);
    return true;
  }

  /** Record that a host polled for commands. lastSeen is written to disk at most once a minute. */
  async touch(hostId: string): Promise<boolean> {
    const record = this.record(hostId);
    if (!record) return false;
    const now = this.now();
    record.lastSeen = new Date(now).toISOString();
    if (now - (this.persistedAt.get(hostId) ?? -Infinity) >= LAST_SEEN_PERSIST_MS) await this.persist(record);
    return true;
  }

  async setIngestError(hostId: string, error: string | null): Promise<void> {
    const record = this.hosts.get(hostId);
    if (!record || record.ingestError === error) return;
    record.ingestError = error;
    await this.persist(record);
  }

  /**
   * Queue a command for a known host. Resolves once the queue is on disk, so a trigger sent next finds it. If the write
   * fails the command is taken back out and the error is thrown, so a retry is not mistaken for a duplicate.
   */
  enqueue(hostId: string, command: RemoteCommand): Promise<EnqueueResult> {
    const previous = this.enqueues.get(hostId) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(() => this.enqueueNow(hostId, command));
    this.enqueues.set(hostId, next);
    const forget = () => { if (this.enqueues.get(hostId) === next) this.enqueues.delete(hostId); };
    void next.then(forget, forget);
    return next;
  }

  private async enqueueNow(hostId: string, command: RemoteCommand): Promise<EnqueueResult> {
    const record = this.hosts.get(hostId);
    if (!record) return "unknown";
    this.prune(record);
    if (record.commands.some((queued) => queued.requestId === command.requestId || queued.aliases?.includes(command.requestId))) return "duplicate";
    // The same work still waiting for its first delivery covers this request too. Its ID is kept, so a retry of it is
    // still a duplicate after the work goes out.
    const same = record.commands.find((queued) => queued.deliveries === 0 && queued.category === command.category && queued.from === command.from
      && queued.to === command.to && queued.mode === command.mode);
    if (same && (same.aliases?.length ?? 0) < MAX_ALIASES) {
      const before = same.aliases;
      same.aliases = [...(before ?? []), command.requestId];
      try {
        await this.persist(record);
      } catch (error) {
        if (before) same.aliases = before; else delete same.aliases;
        throw error;
      }
      return "duplicate";
    }
    if (record.commands.length >= MAX_COMMANDS_PER_HOST) return "full";
    const now = this.now();
    const queued: QueuedCommand = { ...command, queuedAt: new Date(now).toISOString(), expiresAt: new Date(now + COMMAND_TTL_MS[command.category]).toISOString(), leasedUntil: null, deliveries: 0 };
    record.commands.push(queued);
    try {
      await this.persist(record);
    } catch (error) {
      record.commands = record.commands.filter((entry) => entry !== queued);
      throw error;
    }
    return "queued";
  }

  /** Hand out the commands not already out on a lease, and lease them. */
  async lease(hostId: string): Promise<RemoteCommand[]> {
    const record = this.hosts.get(hostId);
    if (!record) return [];
    const now = this.now();
    const pruned = this.prune(record);
    const due = record.commands.filter((command) => !command.leasedUntil || Date.parse(command.leasedUntil) <= now);
    for (const command of due) {
      command.leasedUntil = new Date(now + COMMAND_LEASE_MS[command.category]).toISOString();
      command.deliveries += 1;
    }
    if (due.length || pruned) await this.persist(record);
    return due.map(({ requestId, category, from, to, mode }) => ({ requestId, category, from, to, mode }));
  }

  /** Drop expired commands, and ones whose last allowed delivery ran out its lease. Returns whether any were dropped. */
  private prune(record: RemoteHostRecord): boolean {
    const now = this.now();
    const before = record.commands.length;
    record.commands = record.commands.filter((command) => {
      const expired = Date.parse(command.expiresAt) <= now;
      const exhausted = command.deliveries >= MAX_COMMAND_DELIVERIES && (!command.leasedUntil || Date.parse(command.leasedUntil) <= now);
      if (expired || exhausted) this.log(`[${command.category}] [remote] [${command.requestId}] command dropped target=${record.hostId} reason=${expired ? "expired" : "delivery-limit"}`);
      return !expired && !exhausted;
    });
    return record.commands.length !== before;
  }

  /** Write one host's record. Writes for a host run in order, and each replaces the file atomically. */
  private persist(record: RemoteHostRecord): Promise<void> {
    const hostId = record.hostId;
    const contents = `${JSON.stringify(record, null, 2)}\n`;
    const writtenAt = this.now();
    const previous = this.writes.get(hostId) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(async () => {
      await mkdir(this.options.directory, { recursive: true, mode: 0o700 });
      const target = join(this.options.directory, `${hostId}.json`);
      const temp = `${target}.${randomUUID()}.tmp`;
      try {
        await writeFile(temp, contents, { mode: 0o600 });
        await rename(temp, target);
        // Only a write that landed starts the poll throttle.
        this.persistedAt.set(hostId, writtenAt);
      } catch (error) {
        await rm(temp, { force: true }).catch(() => undefined);
        throw error;
      }
    });
    this.writes.set(hostId, next);
    const forget = () => { if (this.writes.get(hostId) === next) this.writes.delete(hostId); };
    void next.then(forget, forget);
    return next;
  }
}
