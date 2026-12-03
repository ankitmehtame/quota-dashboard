import { spawn } from "node:child_process";
import { access, constants, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, isAbsolute } from "node:path";
import { type ProviderResult, type QuotaWindow, usageWindow } from "./core.js";

// Quota comes only from the official Antigravity CLI (`agy usage --json`). The dashboard never reads agy's login or
// calls a Google endpoint itself: agy owns its credentials and its API traffic.

type ObjectValue = Record<string, unknown>;
const object = (value: unknown): ObjectValue => value !== null && typeof value === "object" && !Array.isArray(value) ? value as ObjectValue : {};
const loginGuidance = "Run agy on the dashboard host to sign in.";
const windowSeconds: Record<string, number> = { "5h": 18_000, weekly: 604_800 };
export const AGY_TIMEOUT_MS = 30_000;
const maxOutputBytes = 1_048_576;

export function agyBinary(env: NodeJS.ProcessEnv = process.env): string {
  return env.AGY_PATH?.trim() || "agy";
}

const defaultPath = "/bin:/usr/bin";

/**
 * The absolute path of the executable regular file agy would run as, or null. A relative AGY_PATH or PATH entry is
 * resolved against the server's working directory, and the fetch spawns this exact path, so detection and the run
 * cannot disagree even though agy runs from the home directory. Never runs it.
 */
export async function resolveAgyBinary(env: NodeJS.ProcessEnv = process.env, cwd = process.cwd()): Promise<string | null> {
  const binary = agyBinary(env);
  // Joined as text, not with path.resolve, so ".." is left for the kernel to follow after symlinks, as exec does.
  const absolute = (path: string) => isAbsolute(path) ? path : `${cwd.replace(/\/+$/, "")}/${path}`;
  // An empty PATH entry means the current directory, as in execvp; an unset PATH falls back to the libc default path.
  const candidates = binary.includes("/") ? [absolute(binary)]
    : (env.PATH ?? defaultPath).split(delimiter).map((directory) => absolute(`${directory || "."}/${binary}`));
  for (const candidate of candidates) {
    try {
      // access(X_OK) also passes for a directory, which spawn cannot run.
      if ((await stat(candidate)).isFile()) {
        await access(candidate, constants.X_OK);
        return candidate;
      }
    } catch {
      // Try the next PATH entry.
    }
  }
  return null;
}

export async function isAgyInstalled(env: NodeJS.ProcessEnv = process.env, cwd = process.cwd()): Promise<boolean> {
  return await resolveAgyBinary(env, cwd) !== null;
}

export type AgyRun = { exitCode: number | null; signal?: NodeJS.Signals | null; stdout: string; stderr: string; timedOut: boolean };
export type AgyRunner = (binary: string, args: string[], options: { env: NodeJS.ProcessEnv; timeout: number; killGraceMs?: number }) => Promise<AgyRun>;

// Rejects only when the binary could not start. At the timeout agy gets SIGTERM and a grace period before SIGKILL; the
// caller stops waiting at the timeout either way, so a grandchild holding a pipe open cannot keep this pending.
export const runAgy: AgyRunner = (binary, args, options) => new Promise((resolve, reject) => {
  let child: ReturnType<typeof spawn>;
  try {
    child = spawn(binary, args, { env: options.env, cwd: homedir(), stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  } catch (error) {
    reject(error);
    return;
  }
  // Chunks are kept as bytes and decoded once, so a multibyte character split across reads stays intact.
  const output = { stdout: [] as Buffer[], stderr: [] as Buffer[] };
  const size = { stdout: 0, stderr: 0 };
  const collect = (key: keyof typeof output) => (chunk: Buffer) => {
    if (size[key] >= maxOutputBytes) return;
    const kept = chunk.subarray(0, maxOutputBytes - size[key]);
    output[key].push(kept);
    size[key] += kept.length;
  };
  child.stdout?.on("data", collect("stdout"));
  child.stderr?.on("data", collect("stderr"));
  let started = false;
  let settled = false;
  const finish = (run: Omit<AgyRun, "stdout" | "stderr">) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    resolve({ ...run, stdout: Buffer.concat(output.stdout).toString("utf8"), stderr: Buffer.concat(output.stderr).toString("utf8") });
  };
  const timer = setTimeout(() => {
    child.kill("SIGTERM");
    finish({ exitCode: null, timedOut: true });
    const kill = setTimeout(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); }, options.killGraceMs ?? 5_000);
    kill.unref?.();
  }, options.timeout);
  timer.unref?.();
  child.once("spawn", () => { started = true; });
  // on, not once: a failed SIGTERM and a later failed SIGKILL each emit "error", and an unhandled one would crash.
  child.on("error", (error) => {
    if (started) finish({ exitCode: null, timedOut: false });
    else if (!settled) { settled = true; clearTimeout(timer); reject(error); }
  });
  child.once("close", (code, signal) => finish({ exitCode: code, signal, timedOut: false }));
});

function timestamp(value: unknown): number {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return NaN;
  return Date.parse(value.replace(/(\.\d{3})\d+/, "$1"));
}

/** The length of a bucket's window in seconds, or null when agy reports a window the dashboard does not know. */
function bucketSeconds(bucket: ObjectValue): number | null {
  return typeof bucket.window === "string" && Object.hasOwn(windowSeconds, bucket.window) ? windowSeconds[bucket.window] : null;
}

/** One window per bucket in `command.data.groups[].buckets[]`, named after agy's group and bucket. */
export function parseAntigravityQuota(payload: unknown, now = Date.now()): QuotaWindow[] {
  const groups = object(object(object(payload).command).data).groups;
  if (!Array.isArray(groups)) return [];
  return groups.flatMap((rawGroup) => {
    const group = object(rawGroup);
    const groupName = typeof group.name === "string" ? group.name.trim() : "";
    const buckets = (Array.isArray(group.buckets) ? group.buckets : []).map(object);
    // Shortest window first within a group, as the Claude and Codex cards show 5-hour before weekly. agy lists weekly
    // first; buckets with an unknown window keep their order after the known ones (the sort is stable).
    const length = (bucket: ObjectValue) => bucketSeconds(bucket) ?? Infinity;
    return buckets.sort((left, right) => length(left) === length(right) ? 0 : length(left) - length(right)).flatMap((bucket) => {
      const fraction = bucket.remaining_fraction;
      if (typeof fraction !== "number" || !Number.isFinite(fraction)) return [];
      // The card shows the share used, so agy's "… Remaining" suffix is dropped.
      const bucketName = (typeof bucket.name === "string" ? bucket.name : "").trim().replace(/\s+remaining$/i, "")
        || (typeof bucket.id === "string" ? bucket.id.trim() : "");
      const name = [groupName, bucketName].filter(Boolean).join(" · ") || "Usage";
      const seconds = bucketSeconds(bucket);
      // An unused bucket reports the Unix epoch, and an elapsed window keeps its old reset time: neither is a reset to show.
      const reset = timestamp(bucket.reset_time);
      const active = Number.isFinite(reset) && reset > now;
      const resetAt = active ? new Date(reset).toISOString() : null;
      return [usageWindow({
        name,
        ...(groupName ? { group: groupName } : {}),
        usedPercent: (1 - fraction) * 100,
        resetAt,
        windowEnd: resetAt,
        windowStart: active && seconds !== null ? new Date(reset - seconds * 1000).toISOString() : null,
        // usageWindow reads null as 0, so an unknown duration is left out instead.
        ...(seconds !== null ? { windowSeconds: seconds } : {}),
      })];
    });
  });
}

// agy's messages can name the signed-in account; keep them short, printable, and without email addresses.
// Only the start of a message is shown, so at most this much is scanned; this runs synchronously on the server.
const maxMessageInput = 4_000;

function cleanMessage(value: string): string {
  let input = value.slice(0, maxMessageInput);
  // The word cut by the limit may be the part of an address before its "@", so it is dropped.
  if (value.length > maxMessageInput) {
    // A backward scan, since /\S*$/ rescans from every start position.
    let end = input.length;
    while (end > 0 && !/\s/.test(input[end - 1])) end--;
    input = input.slice(0, end);
  }
  const words = input.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "").replace(/[\x00-\x1f\x7f]+/g, " ").split(/\s+/);
  // Any word with an "@" is treated as an account: a linear scan, and it also catches dot-less or long addresses.
  const text = words.map((word) => word.includes("@") ? "[account]" : word).join(" ").trim();
  return (text.length > 200 ? `${text.slice(0, 199)}…` : text).replace(/[.\s]+$/, "");
}

function payloadMessage(payload: ObjectValue): string {
  for (const key of ["error", "message", "response"]) {
    const value = payload[key];
    if (typeof value === "string" && value.trim()) return value;
    const nested = object(value).message;
    if (typeof nested === "string" && nested.trim()) return nested;
  }
  return "";
}

// Transport-level failures only, checked before the login patterns, so "failed to refresh token: dial tcp …" is an
// outage, not a signed-out account, while "login timed out" or "model unavailable" are not outages.
const networkFailure = /\b(dial tcp|no such host|connection (?:refused|reset)|network (?:is )?unreachable|i\/o timeout|connection timed out|TLS handshake timeout|Client\.Timeout exceeded|context deadline exceeded|code = (?:Unavailable|DeadlineExceeded)|service unavailable|temporary failure in name resolution|ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN)\b/i;
const loginFailure = /\b(log(?:ged)? ?in|sign(?:ed)? ?in|unauthenticated|unauthori[sz]ed|credentials?|invalid_grant|authenticat\w*|reauth\w*|token (?:(?:has )?been |is |has )?(?:expired|revoked|invalid)|(?:expired|revoked|invalid) (?:access |refresh )?token)\b/i;
// An instruction names agy (or a path to it) right after its verb and does not cross a clause, so "Failed to use saved
// login credentials", "Failed to run agy: login required" and "…/agy/login credentials" are not instructions.
const signInInstruction = /\b(?:run|use)\s+[`'"]?(?:[^\s`'"]*\/)?agy(?![\w/.-])[^.;:]*?\b(?:to (?:log ?in|sign ?in|auth(?:enticate)?)|auth login|login)\b/i;
// gRPC-style status codes agy may report in place of SUCCESS.
const statusKinds: Record<string, ProviderResult["errorKind"]> = { UNAUTHENTICATED: "authentication", UNAVAILABLE: "network", DEADLINE_EXCEEDED: "network" };

export async function fetchAntigravity(env: NodeJS.ProcessEnv = process.env, run: AgyRunner = runAgy, now: () => number = Date.now,
  resolveBinary: (env: NodeJS.ProcessEnv) => Promise<string | null> = resolveAgyBinary): Promise<ProviderResult> {
  const fail = (errorKind: ProviderResult["errorKind"], error: string, configured = true): ProviderResult =>
    ({ configured, status: "error", errorKind, error, fetchedAt: new Date().toISOString(), windows: [] });
  const missing = () => fail("configuration", "The Antigravity CLI (agy) was not found or could not start. Install it on the dashboard host, or set AGY_PATH.", false);
  const binary = await resolveBinary(env);
  if (!binary) return missing();
  let result: AgyRun;
  try {
    result = await run(binary, ["usage", "--json"], { env, timeout: AGY_TIMEOUT_MS });
  } catch {
    return missing();
  }
  if (result.timedOut) return fail("network", `agy usage did not finish within ${AGY_TIMEOUT_MS / 1000}s`);
  // Only a JSON object is a usage document; null, arrays and scalars are unreadable output.
  let payload: ObjectValue | undefined;
  try {
    const parsed: unknown = JSON.parse(result.stdout);
    payload = parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as ObjectValue : undefined;
  } catch { payload = undefined; }
  if (result.exitCode === 0 && !payload) return fail("response", "agy usage did not return valid JSON");
  if (result.exitCode !== 0 || payload?.status !== "SUCCESS") {
    const status = typeof payload?.status === "string" ? cleanMessage(payload.status) : "";
    const detail = cleanMessage((payload ? payloadMessage(payload) : "") || result.stderr || (payload ? "" : result.stdout));
    // The status stands in for a missing message, both for classification and in the error text.
    const text = detail || status;
    const statusKind = Object.hasOwn(statusKinds, status.toUpperCase()) ? statusKinds[status.toUpperCase()] : undefined;
    if (statusKind === "network" || (!statusKind && networkFailure.test(text))) return fail("network", `agy could not reach the Antigravity service: ${text}`);
    // agy's own sign-in instruction is not repeated.
    if (statusKind === "authentication" || loginFailure.test(text)) {
      return fail("authentication", `agy is not signed in: ${text}${signInInstruction.test(text) ? "" : `. ${loginGuidance}`}`);
    }
    const reason = result.signal ? `was stopped by ${result.signal}`
      : result.exitCode === null ? "failed while running"
      : result.exitCode !== 0 ? `exited with code ${result.exitCode}`
      : `reported status ${status || "unknown"}`;
    // An unexplained failure is treated like a server error, so the last good reading stays on the card as stale.
    // A reason that already names the status does not repeat it.
    return fail("server", `agy usage ${reason}${text && !(text === status && reason.includes(status)) ? `: ${text}` : ""}`);
  }
  const windows = parseAntigravityQuota(payload, now());
  if (!windows.length) return fail("response", "agy usage did not report any quota buckets");
  return { configured: true, status: "ok", error: null, windows, fetchedAt: new Date().toISOString() };
}
