import os from "node:os";
import { randomUUID } from "node:crypto";

import { createDailyLogger, formatLocalTimestamp } from "../lib/daily-logger.js";

import {
  COLD_CHUNK_DAYS,
  MAX_INGEST_DAYS,
  REMOTE_COMMANDS_PATH,
  REMOTE_INGEST_PATH,
  REMOTE_SCHEMA_VERSION,
  isValidDateRange,
  isValidTriggerUrl,
  parseCommandsResponse,
  sanitizeHostId,
  type CommandMode,
  type DateRange,
  type IngestDay,
  type IngestRequest,
  type IngestRun,
  type PublisherStatus,
  type RemoteCommand,
  type UsageCategory,
} from "./protocol.js";
import {
  ccusageErrorMessage,
  DEFAULT_COLD_CCUSAGE_TIMEOUT_MS,
  DEFAULT_CCUSAGE_MAX_BUFFER,
  DEFAULT_HOT_CCUSAGE_TIMEOUT_MS,
  DEFAULT_HOT_ONLINE_CCUSAGE_TIMEOUT_MS,
  rollingDateRange,
  runCcusage,
  runHotCcusage,
  sliceCcusageDocument,
  type ExecFileRunner,
} from "./ccusage.js";
import { DEFAULT_REQUEST_TIMEOUT_MS, RemoteHttpClient, RemoteHttpError, readCustomHeaders, type CustomHeader } from "./http-client.js";
import { TriggerServer, parseOrigin, parseTriggerBind, type TriggerBind } from "./trigger-server.js";

export const DEFAULT_PUBLISH_INTERVAL_MS = 10 * 60 * 1000;
export const DEFAULT_COLD_INTERVAL_MS = 24 * 60 * 60 * 1000;
/** Waits before each retry of a cold chunk: three retries, then the job fails and the controller re-offers it. */
export const DEFAULT_COLD_RETRY_DELAYS_MS = [5_000, 30_000, 120_000] as const;
const OFFLINE_CHECK_IN_TIMEOUT_MS = 5_000;
const MAX_ACTIVE_COMMANDS = 256;
const MAX_REMEMBERED_COMPLETIONS = 256;

export type RemotePublisherConfig = {
  /** The controller's base URL, such as https://quota.example.com. */
  controllerUrl: string;
  token: string;
  headers?: CustomHeader[];
  hostId: string;
  timezone: string;
  ccusageBinary: string;
  rollingDays: number;
  publishIntervalMs: number;
  /** 0 disables polling. Laptops wait for a check-in or a trigger instead. */
  commandPollIntervalMs?: number;
  /** Kept as an optional compatibility input. New callers should use hotTimeoutMs. */
  ccusageTimeoutMs?: number;
  hotTimeoutMs?: number;
  /** Timeout for the online hot attempt before falling back to cached pricing. */
  hotOnlineTimeoutMs?: number;
  coldTimeoutMs?: number;
  coldIntervalMs?: number;
  ccusageMaxBuffer: number;
  coldMode?: CommandMode;
  ccusageVersion?: string;
  requestTimeoutMs?: number;
  coldRetryDelaysMs?: readonly number[];
  /** Where the /trigger listener binds. Unset means no listener. */
  triggerBind?: TriggerBind | null;
  /** The URL the controller calls to wake this agent. Needs triggerBind. */
  triggerUrl?: string | null;
  /** Extra origins a loopback trigger may come from, beyond the controller's own. */
  triggerAllowedOrigins?: string[];
};

type NormalizedPublisherConfig = Omit<RemotePublisherConfig, "hotTimeoutMs" | "hotOnlineTimeoutMs" | "coldTimeoutMs" | "coldIntervalMs" | "coldMode" | "commandPollIntervalMs" | "coldRetryDelaysMs"> & {
  hotTimeoutMs: number;
  hotOnlineTimeoutMs: number;
  coldTimeoutMs: number;
  coldIntervalMs: number;
  coldMode: CommandMode;
  commandPollIntervalMs: number;
  coldRetryDelaysMs: readonly number[];
};

export type PublisherDependencies = {
  fetch?: typeof fetch;
  runCcusage?: typeof runCcusage;
  now?: () => Date;
  execFileRunner?: ExecFileRunner;
  log?: (message: string) => void;
  infoLog?: (message: string) => void;
  /** Owns and drains the daily file logger. */
  closeLog?: (timeoutMs?: number) => Promise<void>;
  sleep?: (milliseconds: number) => Promise<void>;
  /** Injectable observation seam for command handling. */
  onCommand?: (command: RemoteCommand) => void;
};

type UsageJob = {
  range: DateRange;
  category: UsageCategory;
  mode: CommandMode;
  runId: string;
  commandRequestId?: string;
  scheduledDate?: string;
  scheduled?: boolean;
};

function positiveNumber(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function nonNegativeNumber(value: string | undefined, fallback: number): number {
  if (value === undefined || value.trim() === "") return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

/** Read the agent's settings. Throws when a required one is missing or any is malformed. */
export function readRemotePublisherConfig(env: NodeJS.ProcessEnv = process.env): RemotePublisherConfig {
  const controllerUrl = env.QUOTA_DASHBOARD_URL?.trim();
  if (!controllerUrl) throw new Error("QUOTA_DASHBOARD_URL is required");
  if (!URL.canParse(controllerUrl)) throw new Error("QUOTA_DASHBOARD_URL is not a URL; include the scheme, such as https://quota.example.com");
  const token = env.REMOTE_API_TOKEN?.trim();
  if (!token) throw new Error("REMOTE_API_TOKEN is required");
  // fetch refuses header values outside Latin-1, which would look like an unreachable controller on every request.
  if (/[^\x20-\x7e]/.test(token)) throw new Error("REMOTE_API_TOKEN must contain only printable ASCII characters; check for curly quotes");
  const hostId = sanitizeHostId(env.HOST_ID?.trim() || os.hostname());
  const timezone = env.CCUSAGE_TIMEZONE?.trim() || env.TIMEZONE?.trim() || env.TZ?.trim() || Intl.DateTimeFormat().resolvedOptions().timeZone;
  new Intl.DateTimeFormat("en-CA", { timeZone: timezone }).format();
  const legacyTimeout = positiveNumber(env.CCUSAGE_TIMEOUT_MS, DEFAULT_HOT_CCUSAGE_TIMEOUT_MS);
  const triggerBind = env.REMOTE_TRIGGER_BIND?.trim() ? parseTriggerBind(env.REMOTE_TRIGGER_BIND) : null;
  const triggerUrl = env.REMOTE_TRIGGER_URL?.trim() || null;
  if (triggerUrl && !isValidTriggerUrl(triggerUrl)) throw new Error("REMOTE_TRIGGER_URL must be an http(s) URL ending in /trigger, without credentials or a query");
  if (triggerUrl && !triggerBind) throw new Error("REMOTE_TRIGGER_URL needs REMOTE_TRIGGER_BIND, so something listens at it");
  const triggerAllowedOrigins = (env.REMOTE_TRIGGER_ALLOWED_ORIGINS ?? "").split(",").map((value) => value.trim()).filter(Boolean).map(parseOrigin);

  return {
    controllerUrl,
    token,
    headers: readCustomHeaders(env),
    hostId,
    timezone,
    ccusageBinary: env.CCUSAGE_BIN?.trim() || "ccusage",
    rollingDays: Math.max(1, Math.trunc(positiveNumber(env.CCUSAGE_DAYS, 370))),
    publishIntervalMs: positiveNumber(env.REMOTE_HOT_INTERVAL_MS, DEFAULT_PUBLISH_INTERVAL_MS),
    commandPollIntervalMs: nonNegativeNumber(env.REMOTE_COMMAND_POLL_INTERVAL_MS, 0),
    hotTimeoutMs: positiveNumber(env.CCUSAGE_HOT_TIMEOUT_MS, legacyTimeout),
    hotOnlineTimeoutMs: positiveNumber(env.CCUSAGE_HOT_ONLINE_TIMEOUT_MS, DEFAULT_HOT_ONLINE_CCUSAGE_TIMEOUT_MS),
    coldTimeoutMs: positiveNumber(env.CCUSAGE_COLD_TIMEOUT_MS, DEFAULT_COLD_CCUSAGE_TIMEOUT_MS),
    coldIntervalMs: positiveNumber(env.CCUSAGE_COLD_INTERVAL_MS, DEFAULT_COLD_INTERVAL_MS),
    ccusageMaxBuffer: positiveNumber(env.CCUSAGE_MAX_BUFFER, DEFAULT_CCUSAGE_MAX_BUFFER),
    coldMode: env.CCUSAGE_COLD_MODE?.trim().toLowerCase() === "online" ? "online" : "offline",
    requestTimeoutMs: positiveNumber(env.REMOTE_REQUEST_TIMEOUT_MS, DEFAULT_REQUEST_TIMEOUT_MS),
    triggerBind,
    triggerUrl,
    triggerAllowedOrigins,
    ...(env.CCUSAGE_VERSION?.trim() ? { ccusageVersion: env.CCUSAGE_VERSION.trim() } : {}),
  };
}

function dateList(range: DateRange): string[] {
  const dates: string[] = [];
  const cursor = new Date(`${range.from}T12:00:00.000Z`);
  const end = new Date(`${range.to}T12:00:00.000Z`);
  while (cursor <= end) {
    dates.push(cursor.toISOString().slice(0, 10));
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return dates;
}

function previousDate(value: string): string {
  const date = new Date(`${value}T12:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() - 1);
  return date.toISOString().slice(0, 10);
}

function safeError(error: unknown): string {
  if (error instanceof RemoteHttpError) return error.message;
  if (error instanceof SyntaxError) return "invalid ccusage output (SyntaxError)";
  if (error && typeof error === "object") {
    const detail = error as NodeJS.ErrnoException & { stdout?: unknown; stderr?: unknown; cmd?: unknown; command?: unknown; args?: unknown };
    if (detail.stdout !== undefined || detail.stderr !== undefined || detail.cmd !== undefined || detail.command !== undefined || detail.args !== undefined) {
      return `${error instanceof Error ? error.name : "Error"}${detail.code ? ` (${detail.code})` : ""}`;
    }
  }
  const raw = error instanceof Error ? error.message : String(error);
  if (/[{}\[\]]/.test(raw) || /\b(?:daily|totalCost|inputTokens|outputTokens)\b/i.test(raw)) return "error details omitted";
  return raw
    .replace(/[a-z][a-z0-9+.-]*:\/\/[^\s]+/gi, "[redacted-url]")
    .replace(/([?&][^=\s]+=)[^&\s]*/g, "$1[redacted]")
    .slice(0, 500);
}

export class RemoteHttpPublisher {
  private readonly config: NormalizedPublisherConfig;
  private readonly dependencies: Required<Pick<PublisherDependencies, "runCcusage" | "now" | "log" | "infoLog" | "sleep">> & PublisherDependencies;
  readonly client: RemoteHttpClient;
  private readonly publisherId = randomUUID();
  private sequence = 0;
  private started = false;
  private stopped = false;
  /** Settles when stopping begins, to cut short a cold retry delay. */
  private stopSignal: Promise<void> = new Promise(() => undefined);
  private signalStop: () => void = () => undefined;
  private stopPromise: Promise<void> | null = null;
  private timer: NodeJS.Timeout | null = null;
  private coldTimer: NodeJS.Timeout | null = null;
  private pollTimer: NodeJS.Timeout | null = null;
  private triggerServer: TriggerServer | null = null;
  private hotInFlight: Promise<void> | null = null;
  private coldInFlight: Promise<void> | null = null;
  private pollInFlight: Promise<void> | null = null;
  private pollAgain = false;
  private readonly hotQueue: UsageJob[] = [];
  private readonly coldQueue: UsageJob[] = [];
  private readonly commandRequestIds = new Set<string>();
  /** Finished commands not yet acknowledged to the controller. */
  private readonly pendingAcks = new Set<string>();
  /** Recently acknowledged commands, so a redelivered one is acknowledged again instead of run twice. */
  private readonly completedCommands = new Set<string>();
  private readonly scheduledColdDates = new Set<string>();
  private reachable: boolean | null = null;
  private lastFailure: string | null = null;
  private hotFailed = false;
  private coldFailed = false;

  constructor(config = readRemotePublisherConfig(), dependencies: PublisherDependencies = {}) {
    this.config = {
      ...config,
      hostId: sanitizeHostId(config.hostId),
      hotTimeoutMs: config.hotTimeoutMs ?? config.ccusageTimeoutMs ?? DEFAULT_HOT_CCUSAGE_TIMEOUT_MS,
      hotOnlineTimeoutMs: config.hotOnlineTimeoutMs ?? DEFAULT_HOT_ONLINE_CCUSAGE_TIMEOUT_MS,
      coldTimeoutMs: config.coldTimeoutMs ?? DEFAULT_COLD_CCUSAGE_TIMEOUT_MS,
      coldIntervalMs: config.coldIntervalMs ?? DEFAULT_COLD_INTERVAL_MS,
      coldMode: config.coldMode ?? "offline",
      commandPollIntervalMs: config.commandPollIntervalMs ?? 0,
      coldRetryDelaysMs: config.coldRetryDelaysMs ?? DEFAULT_COLD_RETRY_DELAYS_MS,
    };
    const dailyLogger = dependencies.infoLog ? undefined : createDailyLogger({ name: "remote" });
    this.dependencies = {
      runCcusage,
      now: () => new Date(),
      log: (message: string) => console.error(message),
      infoLog: (message: string) => dailyLogger!.log(message),
      sleep: (milliseconds: number) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
      ...(dailyLogger ? { closeLog: (timeoutMs?: number) => dailyLogger.close(timeoutMs) } : {}),
      ...dependencies,
    };
    this.client = new RemoteHttpClient({
      baseUrl: this.config.controllerUrl,
      token: this.config.token,
      headers: this.config.headers,
      timeoutMs: this.config.requestTimeoutMs,
      fetch: dependencies.fetch,
    });
  }

  private log(message: string, quiet = false): void {
    const safe = this.client.redact(message).replace(/[\x00-\x1f\x7f]/g, " ");
    try { this.dependencies.infoLog(safe); } catch { /* Logging cannot interrupt jobs. */ }
    if (!quiet) {
      try { this.dependencies.log(`[${formatLocalTimestamp(this.dependencies.now())}] ${safe}`); } catch { /* Logging cannot interrupt jobs. */ }
    }
  }

  private logCold(requestId: string, message: string, quiet = false): void {
    this.log(`[cold] [${requestId}] ${message}`, quiet);
  }

  get triggerAddress(): { host: string; port: number } | null {
    return this.triggerServer?.address ?? null;
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    this.stopped = false;
    this.stopSignal = new Promise((resolve) => { this.signalStop = resolve; });
    if (this.config.headers?.some((header) => header.name.toLowerCase() === "authorization")) {
      this.log("custom Authorization header replaces the bearer token from REMOTE_API_TOKEN");
    }
    if (this.config.triggerBind) {
      const server = new TriggerServer({
        bind: this.config.triggerBind,
        token: this.config.token,
        allowedOrigins: [...new Set([this.client.origin, ...(this.config.triggerAllowedOrigins ?? [])])],
        onTrigger: () => { void this.pollCommands("trigger"); },
        log: (message) => this.log(message, true),
      });
      await server.start();
      this.triggerServer = server;
      const address = server.address;
      this.log(`trigger listener on ${address ? `${address.host}:${address.port}` : "unknown address"}`);
    }
    this.log(`remote agent started controller=${this.client.displayUrl} host=${this.config.hostId}`);
    this.timer = setInterval(() => void this.publishHot(false), this.config.publishIntervalMs);
    this.coldTimer = setInterval(() => this.scheduleColdHistory(), this.config.coldIntervalMs);
    if (this.config.commandPollIntervalMs > 0) this.pollTimer = setInterval(() => void this.pollCommands("poll"), this.config.commandPollIntervalMs);
    await this.checkIn("online");
    void this.publishHot().then(() => { if (!this.stopped) this.scheduleColdHistory(); });
  }

  /** Send one ingest request, apply its acknowledgements and run the commands it returns. */
  private async send(fields: Pick<IngestRequest, "status" | "error" | "warning" | "run">, options: { timeoutMs?: number; processCommands?: boolean } = {}): Promise<void> {
    const acks = [...this.pendingAcks];
    const body: IngestRequest = {
      schemaVersion: REMOTE_SCHEMA_VERSION,
      hostId: this.config.hostId,
      publisherId: this.publisherId,
      sequence: ++this.sequence,
      sentAt: this.dependencies.now().toISOString(),
      timezone: this.config.timezone,
      ...(this.config.ccusageVersion ? { ccusageVersion: this.config.ccusageVersion } : {}),
      triggerUrl: this.config.triggerUrl ?? null,
      ...(acks.length ? { completed: acks } : {}),
      ...fields,
    };
    const context = `status=${fields.status ?? "-"}${fields.run ? ` category=${fields.run.category} run=${fields.run.runId} days=${fields.run.days.length}` : ""}${acks.length ? ` acks=${acks.length}` : ""}`;
    const startedAt = Date.now();
    this.log(`http ingest start ${context}`, true);
    let response: Awaited<ReturnType<RemoteHttpClient["post"]>>;
    try {
      response = await this.client.post(REMOTE_INGEST_PATH, body, options.timeoutMs);
      // Only the controller's own acceptance counts: anything else in front of it could answer 200 too.
      if (!response.body || typeof response.body !== "object" || (response.body as { ok?: unknown }).ok !== true) {
        throw new RemoteHttpError("invalid-response", `POST ${REMOTE_INGEST_PATH} returned HTTP ${response.status} without "ok": true; check that QUOTA_DASHBOARD_URL points at the dashboard`, response.status);
      }
    } catch (error) {
      this.log(`http ingest failed ${context} duration=${Date.now() - startedAt}ms error=${safeError(error)}`, true);
      this.markUnreachable(error);
      throw error;
    }
    this.markReachable();
    for (const requestId of acks) {
      this.pendingAcks.delete(requestId);
      this.rememberCompleted(requestId);
    }
    this.log(`http ingest sent ${context} duration=${Date.now() - startedAt}ms`, true);
    if (options.processCommands !== false) this.processCommands(parseCommandsResponse(response.body));
  }

  private markReachable(): void {
    if (this.reachable === false) this.log(`controller reachable again at ${this.client.displayUrl}`);
    this.reachable = true;
    this.lastFailure = null;
  }

  /** Log the first failure, and any change in why requests fail, but not every retry. */
  private markUnreachable(error: unknown): void {
    const reason = error instanceof RemoteHttpError ? `${error.kind}: ${error.message}` : safeError(error);
    if (this.reachable !== false || this.lastFailure !== reason) {
      const kind = error instanceof RemoteHttpError && (error.kind === "auth" || error.kind === "gateway") ? "auth/gateway error" : "controller unreachable";
      this.log(`${kind} at ${this.client.displayUrl}: ${safeError(error)}`);
    }
    this.reachable = false;
    this.lastFailure = reason;
  }

  /** A plain check-in: reports status (when given) and acknowledgements, and picks up commands. Never throws. */
  async checkIn(status?: PublisherStatus): Promise<boolean> {
    if (this.stopped) return false;
    try {
      await this.send(status ? { status } : {});
      return true;
    } catch {
      return false;
    }
  }

  /** Fetch queued commands now. Concurrent calls coalesce into at most one follow-up fetch. */
  async pollCommands(source: "trigger" | "poll" = "poll"): Promise<void> {
    if (this.stopped) return;
    if (this.pollInFlight) {
      this.pollAgain = true;
      return this.pollInFlight;
    }
    this.pollInFlight = (async () => {
      do {
        this.pollAgain = false;
        try {
          // Acknowledgements ride on ingest requests, so a pending one goes out with this fetch.
          if (this.pendingAcks.size) {
            await this.send({});
            continue;
          }
          // The process ID lets the controller refuse a poll from a process it has seen replaced.
          const response = await this.client.get(REMOTE_COMMANDS_PATH, { hostId: this.config.hostId, publisherId: this.publisherId });
          // The controller answers 204 or 200 { ok: true, commands }. Anything else came from something in front of it.
          if (response.status !== 204 && (!response.body || typeof response.body !== "object" || (response.body as { ok?: unknown }).ok !== true)) {
            throw new RemoteHttpError("invalid-response", `GET ${REMOTE_COMMANDS_PATH} returned HTTP ${response.status} without "ok": true; check that QUOTA_DASHBOARD_URL points at the dashboard`, response.status);
          }
          this.markReachable();
          const commands = parseCommandsResponse(response.body);
          this.log(`http commands fetched source=${source} count=${commands.length}`, true);
          this.processCommands(commands);
        } catch (error) {
          this.log(`http commands failed source=${source} error=${safeError(error)}`, true);
          this.markUnreachable(error);
        }
      } while (this.pollAgain && !this.stopped);
    })().finally(() => { this.pollInFlight = null; });
    return this.pollInFlight;
  }

  private rememberCompleted(requestId: string): void {
    this.completedCommands.delete(requestId);
    this.completedCommands.add(requestId);
    while (this.completedCommands.size > MAX_REMEMBERED_COMPLETIONS) this.completedCommands.delete(this.completedCommands.values().next().value as string);
  }

  private acknowledge(requestId: string): void {
    this.pendingAcks.add(requestId);
    void this.checkIn();
  }

  private reportJobResult(category: UsageCategory, job: UsageJob, failed: boolean): void {
    const previous = category === "hot" ? this.hotFailed : this.coldFailed;
    if (category === "hot") this.hotFailed = failed;
    else this.coldFailed = failed;
    if (!failed && previous && !this.stopped) {
      this.log(`${category} job recovered run=${job.runId} range=${job.range.from}..${job.range.to}`);
    }
  }

  /** Run today's and yesterday's hot jobs, with at most one hot job in flight. */
  async publishHot(onDemand = false): Promise<boolean> {
    if (this.hotInFlight || this.stopped) {
      this.log(`hot job skipped reason=${this.hotInFlight ? "already-running" : "publisher-unavailable"} source=${onDemand ? "on-demand" : "scheduled"}`, !onDemand);
      return false;
    }
    const range = rollingDateRange(this.config.timezone, this.dependencies.now(), 2);
    const job: UsageJob = { range, category: "hot", mode: "online", runId: randomUUID(), scheduled: !onDemand };
    this.log(`[hot] [${job.runId}] receipt range=${range.from}..${range.to} source=${onDemand ? "on-demand" : "scheduled"}`, !onDemand);
    const task = this.startJob(job, this.config.hotTimeoutMs);
    this.hotInFlight = task;
    try {
      await task;
      this.reportJobResult("hot", job, false);
      return true;
    } catch {
      this.reportJobResult("hot", job, true);
      return false;
    } finally {
      if (this.hotInFlight === task) this.hotInFlight = null;
      void this.drainHotQueue();
    }
  }

  /** Queue a cold date range. The default is offline mode and one cold job runs at a time. */
  requestCold(from: string, to = from, mode: CommandMode = this.config.coldMode, requestId: string = randomUUID()): boolean {
    if (!isValidDateRange({ from, to })) return false;
    this.logCold(requestId, `receipt range=${from}..${to} mode=${mode}`);
    return this.enqueueJob({ range: { from, to }, category: "cold", mode, runId: requestId }, false);
  }

  /** Queue the older part of the configured rolling history for a scheduled cold pass. */
  scheduleColdHistory(): boolean {
    this.log("cold scheduler check", true);
    if (this.config.rollingDays <= 2) { this.log("cold scheduler skipped reason=no-history", true); return false; }
    const yesterday = rollingDateRange(this.config.timezone, this.dependencies.now(), 2).from;
    const staleDate = previousDate(yesterday);
    if (this.scheduledColdDates.has(staleDate)) { this.log(`cold scheduler skipped date=${staleDate} reason=already-queued`, true); return false; }
    this.logCold(`scheduled-${staleDate}`, `receipt range=${staleDate}..${staleDate} mode=${this.config.coldMode} source=scheduled`, true);
    return this.enqueueJob({ range: { from: staleDate, to: staleDate }, category: "cold", mode: this.config.coldMode, runId: `scheduled-${staleDate}`, scheduledDate: staleDate }, false);
  }

  /** Queue commands from the controller. Returns how many were accepted. */
  processCommands(commands: readonly RemoteCommand[]): number {
    let accepted = 0;
    for (const command of commands) if (this.processCommand(command)) accepted += 1;
    return accepted;
  }

  processCommand(command: RemoteCommand): boolean {
    if (this.completedCommands.has(command.requestId) || this.pendingAcks.has(command.requestId)) {
      // Already done: the acknowledgement was lost or is still on its way. It goes out again with the next request,
      // not at once: a controller that kept offering the command would otherwise get a check-in loop.
      this.log(`command already completed request=${command.requestId}`, true);
      this.completedCommands.delete(command.requestId);
      this.pendingAcks.add(command.requestId);
      return false;
    }
    if (this.stopped || this.commandRequestIds.has(command.requestId) || this.commandRequestIds.size >= MAX_ACTIVE_COMMANDS) {
      const reason = this.stopped ? "publisher unavailable" : this.commandRequestIds.has(command.requestId) ? "already running" : "active command limit reached";
      this.log(`command ignored request=${command.requestId} category=${command.category} reason=${reason}`, reason === "already running");
      return false;
    }
    if (command.category === "hot" && dateList(command).length > MAX_INGEST_DAYS) {
      this.log(`command ignored request=${command.requestId} category=hot reason=range longer than ${MAX_INGEST_DAYS} days`);
      return false;
    }
    this.commandRequestIds.add(command.requestId);
    try {
      this.dependencies.onCommand?.(command);
    } catch (error) {
      this.log(`Command handler failed: ${safeError(error)}`);
    }
    this.log(`[${command.category}] [${command.requestId}] receipt range=${command.from}..${command.to} mode=${command.mode}`);
    const accepted = this.enqueueJob({ range: { from: command.from, to: command.to }, category: command.category, mode: command.mode, runId: command.requestId, commandRequestId: command.requestId }, command.category === "hot");
    if (!accepted) {
      this.commandRequestIds.delete(command.requestId);
      this.log(`command ignored request=${command.requestId} category=${command.category} reason=job queue rejected`);
    }
    return accepted;
  }

  async stop(): Promise<void> {
    if (this.stopPromise) return this.stopPromise;
    this.stopPromise = this.stopNow().finally(() => this.closeLog());
    return this.stopPromise;
  }

  private enqueueJob(job: UsageJob, hot: boolean): boolean {
    if (this.stopped) { this.log(`job skipped run=${job.runId} reason=publisher-unavailable`, true); return false; }
    const queue = hot ? this.hotQueue : this.coldQueue;
    if (queue.some((entry) => entry.runId === job.runId)) return false;
    if (job.scheduledDate && this.scheduledColdDates.has(job.scheduledDate)) return false;
    if (job.scheduledDate) this.scheduledColdDates.add(job.scheduledDate);
    queue.push(job);
    this.log(`job queued category=${job.category} run=${job.runId} range=${job.range.from}..${job.range.to}`, true);
    if (hot) void this.drainHotQueue();
    else void this.drainColdQueue();
    return true;
  }

  private async drainHotQueue(): Promise<void> {
    if (this.hotInFlight || this.stopped) return;
    const job = this.hotQueue.shift();
    if (!job) return;
    const task = this.startJob(job, this.config.hotTimeoutMs);
    this.hotInFlight = task;
    let failed = false;
    await task.catch(() => { failed = true; });
    this.reportJobResult("hot", job, failed);
    if (this.hotInFlight === task) this.hotInFlight = null;
    this.finishCommand(job, failed);
    void this.drainHotQueue();
  }

  private async drainColdQueue(): Promise<void> {
    if (this.coldInFlight || this.stopped) return;
    const job = this.coldQueue.shift();
    if (!job) return;
    const task = this.startJob(job, this.config.coldTimeoutMs);
    this.coldInFlight = task;
    let failed = false;
    await task.catch(() => { failed = true; });
    this.reportJobResult("cold", job, failed);
    if (this.coldInFlight === task) this.coldInFlight = null;
    if (job.scheduledDate) this.scheduledColdDates.delete(job.scheduledDate);
    this.finishCommand(job, failed);
    void this.drainColdQueue();
  }

  /** A finished command is acknowledged. A failed one is not: the controller offers it again after its lease. */
  private finishCommand(job: UsageJob, failed: boolean): void {
    if (!job.commandRequestId) return;
    this.commandRequestIds.delete(job.commandRequestId);
    if (!failed && !this.stopped) this.acknowledge(job.commandRequestId);
  }

  private async startJob(job: UsageJob, timeoutMs: number): Promise<void> {
    const quiet = Boolean(job.scheduledDate || job.scheduled);
    const startedAt = Date.now();
    this.log(`[${job.category}] [${job.runId}] start range=${job.range.from}..${job.range.to} mode=${job.mode} source=${quiet ? "scheduled" : "on-demand"}`, quiet);
    if (job.category === "cold") {
      try {
        await this.startColdJob(job, timeoutMs);
        this.log(`[cold] [${job.runId}] completion duration=${((Date.now() - startedAt) / 1000).toFixed(3)}s`, quiet);
      } catch (error) {
        this.log(`cold job failure run=${job.runId} duration=${Date.now() - startedAt}ms error=${safeError(error)}`);
        throw error;
      }
      return;
    }
    let documents: Map<string, Record<string, unknown>>;
    let warning: string | null = null;
    const dates = dateList(job.range);
    try {
      const result = await runHotCcusage({
        run: this.dependencies.runCcusage,
        binary: this.config.ccusageBinary,
        range: { from: job.range.from, to: job.range.to, timezone: this.config.timezone },
        timeoutMs,
        onlineTimeoutMs: this.config.hotOnlineTimeoutMs,
        maxBuffer: this.config.ccusageMaxBuffer,
        offline: job.mode === "offline",
        runner: this.dependencies.execFileRunner,
        onFallback: (fallbackError) => this.log(`[hot] [${job.runId}] mode=online->offline reason=${safeError(fallbackError)}`, quiet),
      });
      warning = result.fallback?.warning ?? null;
      documents = new Map(dates.map((date) => [date, sliceCcusageDocument(result.document, date)]));
    } catch (error) {
      if (this.stopped) return;
      // The controller stores this and shows it in the usage API, so the agent's own secrets are taken out first.
      const message = this.client.redact(ccusageErrorMessage(error, this.config.ccusageBinary)).slice(0, 16_384);
      this.log(`hot job failure run=${job.runId} duration=${Date.now() - startedAt}ms error=${safeError(error)}`);
      try {
        await this.send({ status: "error", error: message });
      } catch (sendError) {
        this.log(`[hot] [${job.runId}] error status publication failed: ${safeError(sendError)}`, true);
      }
      this.log(`[hot] [${job.runId}] completion duration=${((Date.now() - startedAt) / 1000).toFixed(3)}s failed`, true);
      throw error;
    }
    if (this.stopped) return;
    // The server records a hot run once every date in its range holds its runId. A command can be delivered again
    // after its job finished, so each execution gets its own id. The command's requestId stays as the prefix for logs.
    const runId = job.commandRequestId ? `${job.runId.slice(0, 91)}:${randomUUID()}` : job.runId;
    if (runId !== job.runId) this.log(`[hot] [${job.runId}] usage run=${runId}`, quiet);
    const run: IngestRun = {
      category: "hot",
      runId,
      generatedAt: this.dependencies.now().toISOString(),
      range: { from: job.range.from, to: job.range.to },
      days: dates.map((date) => ({ date, data: documents.get(date) ?? { daily: [] } })),
    };
    try {
      // One request carries the whole run, so the server stores and records it together. A failed upload is dropped:
      // the next scheduled run supersedes it.
      // Only an online run tells whether pricing could be fetched, so an explicit offline run leaves the warning as it is.
      await this.send({ status: "ok", error: null, ...(job.mode === "offline" ? {} : { warning }), run });
    } catch (error) {
      this.log(`[hot] [${job.runId}] completion duration=${((Date.now() - startedAt) / 1000).toFixed(3)}s failed`, true);
      throw error;
    }
    this.log(`[hot] [${job.runId}] completion duration=${((Date.now() - startedAt) / 1000).toFixed(3)}s`, quiet);
  }

  private async startColdJob(job: UsageJob, timeoutMs: number): Promise<void> {
    const dates = dateList(job.range).reverse();
    const verbose = !job.scheduledDate;
    this.logCold(job.runId, `start days=${dates.length} reverse=true`, !verbose);
    const startedAt = Date.now();

    let documents: Map<string, Record<string, unknown>>;
    try {
      const result = await this.dependencies.runCcusage({
        binary: this.config.ccusageBinary,
        range: { from: job.range.from, to: job.range.to, timezone: this.config.timezone },
        timeoutMs,
        maxBuffer: this.config.ccusageMaxBuffer,
        offline: job.mode === "offline",
        runner: this.dependencies.execFileRunner,
      });
      documents = new Map(dates.map((date) => [date, sliceCcusageDocument(result.document, date)]));
    } catch (error) {
      this.logCold(job.runId, `range failure elapsed=${((Date.now() - startedAt) / 1000).toFixed(3)}s error=${safeError(error)}`);
      throw error;
    }

    // Every chunk carries the time the range was collected, not the time it is sent: the controller compares it with
    // newer usage, and a chunk sent late (after retries) must not look newer than the collection it came from.
    const generatedAt = this.dependencies.now().toISOString();
    let sent = 0;
    for (let index = 0; index < dates.length; index += COLD_CHUNK_DAYS) {
      if (this.stopped) return;
      const chunk = dates.slice(index, index + COLD_CHUNK_DAYS);
      const days: IngestDay[] = chunk.map((date) => ({ date, data: documents.get(date) ?? { daily: [] } }));
      const label = `${chunk.at(-1)}..${chunk[0]}`;
      const chunkStartedAt = Date.now();
      this.logCold(job.runId, `chunk ${label} start days=${chunk.length}`, !verbose);
      await this.sendColdChunk(job, { category: "cold", runId: job.runId, generatedAt, days }, label);
      sent += chunk.length;
      this.logCold(job.runId, `chunk ${label} end elapsed=${((Date.now() - chunkStartedAt) / 1000).toFixed(3)}s`, !verbose);
    }
    this.logCold(job.runId, `summary sent=${sent} days`, !verbose);
  }

  /** Send one cold chunk, retrying network and server failures with backoff. Auth and gateway failures are not retried. */
  private async sendColdChunk(job: UsageJob, run: IngestRun, label: string): Promise<void> {
    const delays = this.config.coldRetryDelaysMs;
    for (let attempt = 0; ; attempt += 1) {
      try {
        await this.send({ run });
        return;
      } catch (error) {
        const retryable = error instanceof RemoteHttpError && error.retryable;
        if (!retryable || attempt >= delays.length || this.stopped) {
          this.logCold(job.runId, `chunk ${label} failure attempts=${attempt + 1} error=${safeError(error)}`);
          throw error;
        }
        this.logCold(job.runId, `chunk ${label} retry in ${delays[attempt]}ms error=${safeError(error)}`, true);
        // Stopping ends the wait at once, so a shutdown is not held up by a retry delay.
        await Promise.race([this.dependencies.sleep(delays[attempt]), this.stopSignal]);
        if (this.stopped) {
          this.logCold(job.runId, `chunk ${label} abandoned reason=stopping`);
          throw error;
        }
      }
    }
  }

  private async stopNow(): Promise<void> {
    const wasStarted = this.started;
    this.stopped = true;
    this.signalStop();
    for (const timer of [this.timer, this.coldTimer, this.pollTimer]) if (timer) clearInterval(timer);
    this.timer = null;
    this.coldTimer = null;
    this.pollTimer = null;
    await this.triggerServer?.stop().catch(() => undefined);
    this.triggerServer = null;
    await Promise.all([this.hotInFlight?.catch(() => undefined), this.coldInFlight?.catch(() => undefined), this.pollInFlight?.catch(() => undefined)]);
    if (!wasStarted) return;
    // Best effort: tell the controller this host is going away, so it shows offline at once instead of after the stale window.
    try {
      await this.send({ status: "offline" }, { timeoutMs: OFFLINE_CHECK_IN_TIMEOUT_MS, processCommands: false });
    } catch (error) {
      this.log(`offline check-in failed: ${safeError(error)}`, true);
    }
  }

  async closeLog(timeoutMs = 2_000): Promise<void> {
    await this.dependencies.closeLog?.(timeoutMs);
  }
}

export async function runRemotePublisher(): Promise<RemoteHttpPublisher> {
  const publisher = new RemoteHttpPublisher();
  await publisher.start();
  return publisher;
}
