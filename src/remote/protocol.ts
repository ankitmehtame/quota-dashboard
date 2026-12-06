/** The HTTP wire format shared by the remote agent and the controller. */

export const REMOTE_SCHEMA_VERSION = 3 as const;

export const REMOTE_INGEST_PATH = "/api/v1/remote/ingest";
export const REMOTE_COMMANDS_PATH = "/api/v1/remote/commands";
export const REMOTE_TRIGGER_PATH = "/trigger";

/** Days of a cold run sent in one ingest request. */
export const COLD_CHUNK_DAYS = 31;
/** The most dates one ingest request may carry. */
export const MAX_INGEST_DAYS = 31;
export const MAX_ERROR_LENGTH = 16_384;
export const MAX_TRIGGER_URL_LENGTH = 2_048;
const MAX_COMPLETED = 256;
const MAX_METADATA_STRING_LENGTH = 4_096;
const MAX_HOST_ID_LENGTH = 128;

export type DateRange = { from: string; to: string };
export type UsageCategory = "hot" | "cold";
export type CommandMode = "online" | "offline";
export type PublisherStatus = "online" | "ok" | "error" | "offline";

/** One date of a run: the parsed ccusage document for exactly that date. */
export type IngestDay = { date: string; data: unknown };

export type IngestRun = {
  category: UsageCategory;
  runId: string;
  generatedAt: string;
  /** The dates a hot run covers. The server records the run once every date in it is stored. */
  range?: DateRange;
  days: IngestDay[];
};

export type IngestRequest = {
  schemaVersion: typeof REMOTE_SCHEMA_VERSION;
  hostId: string;
  publisherId: string;
  sequence: number;
  sentAt: string;
  timezone: string;
  ccusageVersion?: string;
  /** The agent's state. Omitted by plain check-ins that do not change it. */
  status?: PublisherStatus;
  error?: string | null;
  /**
   * A non-fatal note on the agent's hot usage, such as usage priced from the offline cache. A string sets it. On an ok
   * status, null clears it; omitted keeps it, so a run that says nothing about pricing (an explicit offline run) leaves it.
   */
  warning?: string | null;
  /** Where the controller can wake this agent. null withdraws an earlier one. */
  triggerUrl?: string | null;
  /** Command requestIds the agent finished. The controller removes them from the queue. */
  completed?: string[];
  run?: IngestRun;
};

export type RemoteCommand = {
  requestId: string;
  category: UsageCategory;
  from: string;
  to: string;
  mode: CommandMode;
};

export type CommandsResponse = { ok: true; commands: RemoteCommand[] };

/** The per-date container the usage store ingests. Built by the controller from an ingest request. */
export type UsageSnapshot = {
  schemaVersion: typeof REMOTE_SCHEMA_VERSION;
  publisherId: string;
  hostId: string;
  generatedAt: string;
  ccusageVersion?: string;
  timezone: string;
  date: string;
  category: UsageCategory;
  runId: string;
  range?: DateRange;
  data: unknown;
};

/** Turn an environment supplied host name into one safe path segment. */
export function sanitizeHostId(value: string): string {
  const sanitized = value
    .trim()
    .normalize("NFKC")
    .replace(/[^A-Za-z0-9._~-]+/g, "-")
    .replace(/\.{2,}/g, "-")
    .replace(/^[.-]+|[.-]+$/g, "")
    .slice(0, MAX_HOST_ID_LENGTH);

  return sanitized || "host";
}

export function isValidHostId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_HOST_ID_LENGTH && sanitizeHostId(value) === value;
}

export function isValidRequestId(value: unknown): value is string {
  return typeof value === "string"
    && value.length > 0
    && value.length <= 128
    && !/[\u0000-\u001F\u007F-\u009F\u2028\u2029]/u.test(value);
}

export function isCalendarDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

export function isValidDateRange(value: unknown): value is DateRange {
  return isRecord(value) && isCalendarDate(value.from) && isCalendarDate(value.to) && value.from <= value.to;
}

/** An http(s) URL without credentials, which the controller may call to wake an agent. */
export function isValidTriggerUrl(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_TRIGGER_URL_LENGTH) return false;
  try {
    const url = new URL(value);
    // The controller sends its bearer token to this URL, so it must name an agent's trigger endpoint: no credentials,
    // query or fragment, and a path ending in /trigger (a reverse proxy may add a prefix).
    return (url.protocol === "http:" || url.protocol === "https:") && !url.username && !url.password && Boolean(url.hostname)
      && !url.search && !url.hash && url.pathname.endsWith(REMOTE_TRIGGER_PATH);
  } catch {
    return false;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isBoundedString(value: unknown, maxLength = MAX_METADATA_STRING_LENGTH): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= maxLength;
}

function isTimestamp(value: unknown): value is string {
  return isBoundedString(value) && Number.isFinite(Date.parse(value));
}

function isTimezone(value: unknown): value is string {
  if (!isBoundedString(value)) return false;
  try {
    new Intl.DateTimeFormat("en-CA", { timeZone: value }).format();
    return true;
  } catch {
    return false;
  }
}

function hasBoundedBreakdowns(row: unknown): boolean {
  if (!isRecord(row)) return false;
  if (row.modelBreakdowns !== undefined && (!Array.isArray(row.modelBreakdowns) || row.modelBreakdowns.length > 1_000)) return false;
  if (row.agents === undefined) return true;
  return Array.isArray(row.agents) && row.agents.length <= 64 && row.agents.every((agent) => isRecord(agent) && (agent.modelBreakdowns === undefined || (Array.isArray(agent.modelBreakdowns) && agent.modelBreakdowns.length <= 1_000)));
}

/** A day's document may only hold rows for that day. */
function isDayDocument(data: unknown, date: string): boolean {
  if (!isRecord(data)) return false;
  if (data.daily === undefined) return true;
  if (!Array.isArray(data.daily) || data.daily.length > 2_000) return false;
  return data.daily.every((row) => {
    if (!isRecord(row) || !hasBoundedBreakdowns(row)) return false;
    const rowDate = row.date ?? row.period;
    return rowDate === undefined || rowDate === date;
  });
}

function dayCount(range: DateRange): number {
  return Math.floor((Date.parse(`${range.to}T12:00:00.000Z`) - Date.parse(`${range.from}T12:00:00.000Z`)) / 86_400_000) + 1;
}

/** Validate an ingest request body. Returns the reason it was rejected, or the typed request. */
export function parseIngestRequest(value: unknown): { ok: true; request: IngestRequest } | { ok: false; reason: string } {
  const fail = (reason: string) => ({ ok: false as const, reason });
  if (!isRecord(value)) return fail("body must be an object");
  if (value.schemaVersion !== REMOTE_SCHEMA_VERSION) return fail(`schemaVersion must be ${REMOTE_SCHEMA_VERSION}`);
  if (!isValidHostId(value.hostId)) return fail("hostId is invalid");
  if (!isBoundedString(value.publisherId, 128)) return fail("publisherId is invalid");
  if (!Number.isSafeInteger(value.sequence) || (value.sequence as number) < 0) return fail("sequence is invalid");
  if (!isTimestamp(value.sentAt)) return fail("sentAt is invalid");
  if (!isTimezone(value.timezone)) return fail("timezone is invalid");
  if (value.ccusageVersion !== undefined && !isBoundedString(value.ccusageVersion)) return fail("ccusageVersion is invalid");
  if (value.status !== undefined && !["online", "ok", "error", "offline"].includes(value.status as string)) return fail("status is invalid");
  if (value.error !== undefined && value.error !== null && !isBoundedString(value.error, MAX_ERROR_LENGTH)) return fail("error is invalid");
  if (value.warning !== undefined && value.warning !== null && !isBoundedString(value.warning, MAX_ERROR_LENGTH)) return fail("warning is invalid");
  if (value.triggerUrl !== undefined && value.triggerUrl !== null && !isValidTriggerUrl(value.triggerUrl)) return fail("triggerUrl must be an http(s) URL ending in /trigger, without credentials or a query");
  if (value.completed !== undefined && (!Array.isArray(value.completed) || value.completed.length > MAX_COMPLETED || !value.completed.every(isValidRequestId))) return fail("completed is invalid");
  if (value.run !== undefined) {
    const run = value.run;
    if (!isRecord(run)) return fail("run is invalid");
    if (run.category !== "hot" && run.category !== "cold") return fail("run.category is invalid");
    if (!isBoundedString(run.runId, 128)) return fail("run.runId is invalid");
    if (!isTimestamp(run.generatedAt)) return fail("run.generatedAt is invalid");
    if (run.range !== undefined && (!isValidDateRange(run.range) || dayCount(run.range) > MAX_INGEST_DAYS)) return fail("run.range is invalid");
    if (!Array.isArray(run.days) || run.days.length === 0 || run.days.length > MAX_INGEST_DAYS) return fail(`run.days must hold 1 to ${MAX_INGEST_DAYS} dates`);
    const seen = new Set<string>();
    for (const day of run.days) {
      if (!isRecord(day) || !isCalendarDate(day.date) || seen.has(day.date)) return fail("run.days holds an invalid or repeated date");
      if (!isDayDocument(day.data, day.date)) return fail(`run.days ${day.date} data is invalid`);
      seen.add(day.date);
    }
  }
  return { ok: true, request: value as IngestRequest };
}

export function parseCommand(value: unknown): RemoteCommand | null {
  if (!isRecord(value)) return null;
  if (!isValidRequestId(value.requestId)
    || (value.category !== "hot" && value.category !== "cold")
    || !isCalendarDate(value.from) || !isCalendarDate(value.to) || value.from > value.to
    || (value.mode !== "online" && value.mode !== "offline")) return null;
  return { requestId: value.requestId, category: value.category, from: value.from, to: value.to, mode: value.mode };
}

/** Commands from a controller response. Invalid entries are dropped. */
export function parseCommandsResponse(value: unknown): RemoteCommand[] {
  if (!isRecord(value) || !Array.isArray(value.commands)) return [];
  return value.commands.map(parseCommand).filter((command): command is RemoteCommand => command !== null);
}

/** Split a request's run into the per-date containers the usage store ingests. */
export function usageSnapshots(request: IngestRequest): UsageSnapshot[] {
  const run = request.run;
  if (!run) return [];
  return run.days.map((day) => ({
    schemaVersion: REMOTE_SCHEMA_VERSION,
    publisherId: request.publisherId,
    hostId: request.hostId,
    generatedAt: run.generatedAt,
    ...(request.ccusageVersion ? { ccusageVersion: request.ccusageVersion } : {}),
    timezone: request.timezone,
    date: day.date,
    category: run.category,
    runId: run.runId,
    ...(run.range ? { range: { from: run.range.from, to: run.range.to } } : {}),
    data: day.data,
  }));
}
