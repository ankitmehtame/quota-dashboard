import { execFile } from "node:child_process";
import type { ExecFileOptions } from "node:child_process";

export const DEFAULT_CCUSAGE_TIMEOUT_MS = 30_000;
export const DEFAULT_HOT_CCUSAGE_TIMEOUT_MS = 10 * 60 * 1000;
/** The online hot attempt fails fast so the offline fallback starts promptly. */
export const DEFAULT_HOT_ONLINE_CCUSAGE_TIMEOUT_MS = 2 * 60 * 1000;
export const HOT_PRICING_FALLBACK_WARNING = "Pricing fetch failed; using cached pricing";
export const DEFAULT_COLD_CCUSAGE_TIMEOUT_MS = 30 * 60 * 1000;
export const DEFAULT_CCUSAGE_MAX_BUFFER = 32 * 1024 * 1024;
export const DEFAULT_ROLLING_DAYS = 370;
const CCUSAGE_RETRY_DELAYS_MS = [500, 1000];

export type CcusageRange = {
  from: string;
  to: string;
  timezone: string;
};

export type CcusageCommandResult = {
  document: unknown;
  stdout: string;
  stderr: string;
};

type ExecFileCallback = (error: NodeJS.ErrnoException | null, stdout: string | Buffer, stderr: string | Buffer) => void;
export type ExecFileRunner = (
  file: string,
  args: string[],
  options: ExecFileOptions,
  callback: ExecFileCallback,
) => unknown;

export type Sleep = (milliseconds: number) => Promise<void>;

export function ccusageArgs(range: CcusageRange, options: { offline?: boolean } | boolean = {}): string[] {
  const offline = typeof options === "boolean" ? options : options.offline;
  return [
    "daily",
    "--json",
    "--by-agent",
    "--since",
    range.from,
    "--until",
    range.to,
    "--timezone",
    range.timezone,
    offline ? "--offline" : "--no-offline",
  ];
}

export function rollingDateRange(
  timezone: string,
  now = new Date(),
  days = DEFAULT_ROLLING_DAYS,
): CcusageRange {
  const safeDays = Number.isInteger(days) && days > 0 ? days : DEFAULT_ROLLING_DAYS;
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  const today = `${values.year}-${values.month}-${values.day}`;
  const start = new Date(`${today}T12:00:00Z`);
  start.setUTCDate(start.getUTCDate() - safeDays + 1);

  return {
    from: start.toISOString().slice(0, 10),
    to: today,
    timezone,
  };
}

function executeFile(
  runner: ExecFileRunner,
  binary: string,
  args: string[],
  options: ExecFileOptions,
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    runner(binary, args, options, (error, stdout, stderr) => {
      if (error) {
        reject(error);
        return;
      }
      resolve({ stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Return only the daily rows for one date, or an empty document when absent. */
export function sliceCcusageDocument(document: unknown, date: string): Record<string, unknown> {
  if (!isObject(document) || !Array.isArray(document.daily)) throw new Error("ccusage response must contain a top-level daily array");
  const daily = document.daily.filter((row) => {
    if (!isObject(row)) return false;
    const rowDate = row.date ?? row.period;
    return rowDate === date;
  });
  // Carry pricing hints, never the costs or tokens for the full collection range.
  const unpricedModels = isObject(document.totals) ? document.totals.unpricedModels : undefined;
  return { daily, ...(Array.isArray(unpricedModels) ? { totals: { unpricedModels } } : {}) };
}

export async function runCcusage({
  binary = process.env.CCUSAGE_BIN?.trim() || "ccusage",
  range,
  timeoutMs = DEFAULT_CCUSAGE_TIMEOUT_MS,
  maxBuffer = DEFAULT_CCUSAGE_MAX_BUFFER,
  offline = false,
  retry = true,
  runner = execFile as unknown as ExecFileRunner,
  sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
}: {
  binary?: string;
  range: CcusageRange;
  timeoutMs?: number;
  maxBuffer?: number;
  offline?: boolean;
  /** Set to false to fail on the first error instead of retrying. */
  retry?: boolean;
  runner?: ExecFileRunner;
  sleep?: Sleep;
}): Promise<CcusageCommandResult> {
  let attempt = 0;
  while (true) {
    try {
      const { stdout, stderr } = await executeFile(runner, binary, ccusageArgs(range, { offline }), {
        timeout: timeoutMs,
        maxBuffer,
        windowsHide: true,
        killSignal: "SIGTERM",
        encoding: "utf8",
      });

      return {
        document: JSON.parse(stdout),
        stdout,
        stderr,
      };
    } catch (error) {
      const delay = retry ? CCUSAGE_RETRY_DELAYS_MS[attempt] : undefined;
      if (delay === undefined) throw error;
      await sleep(delay);
      attempt += 1;
    }
  }
}

/** Failures offline would repeat: a missing or unrunnable binary, invalid JSON, or output past the buffer limit. */
const OFFLINE_REPEATED_FAILURE_CODES = new Set(["ENOENT", "EACCES", "ERR_CHILD_PROCESS_STDIO_MAXBUFFER"]);

/**
 * Whether a failed online hot run should be tried again offline. Anything but a failure offline would repeat goes to
 * the offline run: a timeout, a non-zero exit, a kill the dashboard did not send (such as the OOM killer) or a
 * transient spawn error (EAGAIN, ENOMEM). The online attempt has no retries of its own, so the offline run, which keeps
 * them, also covers transient failures.
 */
export function isOfflineRecoverableFailure(error: unknown): boolean {
  if (error instanceof SyntaxError) return false;
  if (!isObject(error) && !(error instanceof Error)) return false;
  const { code } = error as { code?: unknown };
  return !(typeof code === "string" && OFFLINE_REPEATED_FAILURE_CODES.has(code));
}

export type HotCcusageResult = CcusageCommandResult & {
  /** Set when the online run failed and the result comes from cached pricing. */
  fallback?: { warning: string; error: unknown };
};

/** Run hot usage online, falling back to cached pricing when the online run fails in a way offline can fix. */
export async function runHotCcusage({
  offline = false,
  timeoutMs = DEFAULT_HOT_CCUSAGE_TIMEOUT_MS,
  onlineTimeoutMs = DEFAULT_HOT_ONLINE_CCUSAGE_TIMEOUT_MS,
  onFallback,
  run = runCcusage,
  ...options
}: Parameters<typeof runCcusage>[0] & {
  onlineTimeoutMs?: number;
  onFallback?: (error: unknown) => void;
  /** Injectable for tests. */
  run?: typeof runCcusage;
}): Promise<HotCcusageResult> {
  if (offline) return run({ ...options, timeoutMs, offline: true });
  try {
    return await run({ ...options, timeoutMs: Math.min(timeoutMs, onlineTimeoutMs), offline: false, retry: false });
  } catch (error) {
    if (!isOfflineRecoverableFailure(error)) throw error;
    onFallback?.(error);
    const result = await run({ ...options, timeoutMs, offline: true });
    return { ...result, fallback: { warning: HOT_PRICING_FALLBACK_WARNING, error } };
  }
}

export function ccusageErrorMessage(error: unknown, binary: string): string {
  if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
    return `${binary} was not found`;
  }
  if (error && typeof error === "object" && "message" in error && typeof error.message === "string") {
    return error.message;
  }
  return "ccusage failed";
}
