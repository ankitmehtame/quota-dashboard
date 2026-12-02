import { spawn } from "node:child_process";
import { access, constants } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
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

/** Whether the agy binary is executable, found the same way spawn finds it. Never runs it. */
export async function isAgyInstalled(env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  const binary = agyBinary(env);
  const candidates = binary.includes("/") ? [binary]
    : (env.PATH ?? "").split(delimiter).filter((directory) => isAbsolute(directory)).map((directory) => join(directory, binary));
  for (const candidate of candidates) {
    try {
      await access(candidate, constants.X_OK);
      return true;
    } catch {
      // Try the next PATH entry.
    }
  }
  return false;
}

export type AgyRun = { exitCode: number | null; stdout: string; stderr: string; timedOut: boolean };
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
  const output = { stdout: "", stderr: "" };
  const collect = (key: keyof typeof output) => (chunk: Buffer) => {
    if (output[key].length < maxOutputBytes) output[key] += chunk.toString("utf8").slice(0, maxOutputBytes - output[key].length);
  };
  child.stdout?.on("data", collect("stdout"));
  child.stderr?.on("data", collect("stderr"));
  let started = false;
  let settled = false;
  const finish = (run: Omit<AgyRun, "stdout" | "stderr">) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    resolve({ ...run, ...output });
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
  child.once("close", (code) => finish({ exitCode: code, timedOut: false }));
});

function timestamp(value: unknown): number {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return NaN;
  return Date.parse(value.replace(/(\.\d{3})\d+/, "$1"));
}

/** One window per bucket in `command.data.groups[].buckets[]`, named after agy's group and bucket. */
export function parseAntigravityQuota(payload: unknown, now = Date.now()): QuotaWindow[] {
  const groups = object(object(object(payload).command).data).groups;
  if (!Array.isArray(groups)) return [];
  return groups.flatMap((rawGroup) => {
    const group = object(rawGroup);
    const groupName = typeof group.name === "string" ? group.name.trim() : "";
    return (Array.isArray(group.buckets) ? group.buckets : []).flatMap((rawBucket) => {
      const bucket = object(rawBucket);
      const fraction = bucket.remaining_fraction;
      if (typeof fraction !== "number" || !Number.isFinite(fraction)) return [];
      // The card shows the share used, so agy's "… Remaining" suffix is dropped.
      const bucketName = (typeof bucket.name === "string" ? bucket.name : "").trim().replace(/\s+remaining$/i, "")
        || (typeof bucket.id === "string" ? bucket.id.trim() : "");
      const name = [groupName, bucketName].filter(Boolean).join(" · ") || "Usage";
      const seconds = typeof bucket.window === "string" && Object.hasOwn(windowSeconds, bucket.window) ? windowSeconds[bucket.window] : null;
      // An unused bucket reports the Unix epoch, and an elapsed window keeps its old reset time: neither is a reset to show.
      const reset = timestamp(bucket.reset_time);
      const active = Number.isFinite(reset) && reset > now;
      const resetAt = active ? new Date(reset).toISOString() : null;
      return [usageWindow({
        name,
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
function cleanMessage(value: string): string {
  const text = value.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "").replace(/[\x00-\x1f\x7f]+/g, " ")
    .replace(/[^\s@]+@[^\s@]+\.[^\s@]+/g, "[account]").replace(/\s+/g, " ").trim();
  return text.length > 200 ? `${text.slice(0, 199)}…` : text;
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

export async function fetchAntigravity(env: NodeJS.ProcessEnv = process.env, run: AgyRunner = runAgy, now: () => number = Date.now): Promise<ProviderResult> {
  const fail = (errorKind: ProviderResult["errorKind"], error: string, configured = true): ProviderResult =>
    ({ configured, status: "error", errorKind, error, fetchedAt: new Date().toISOString(), windows: [] });
  const binary = agyBinary(env);
  let result: AgyRun;
  try {
    result = await run(binary, ["usage", "--json"], { env, timeout: AGY_TIMEOUT_MS });
  } catch {
    return fail("configuration", `The Antigravity CLI (agy) was not found or could not start. Install it on the dashboard host, or set AGY_PATH.`, false);
  }
  if (result.timedOut) return fail("network", `agy usage did not finish within ${AGY_TIMEOUT_MS / 1000}s`);
  let payload: ObjectValue | undefined;
  try { payload = object(JSON.parse(result.stdout)); } catch { payload = undefined; }
  const failed = result.exitCode !== 0 || !payload || payload.status !== "SUCCESS";
  if (failed) {
    const detail = cleanMessage((payload ? payloadMessage(payload) : "") || result.stderr || (payload ? "" : result.stdout));
    if (/\b(log(?:ged)? ?in|sign(?:ed)? ?in|auth\w*|credential\w*|unauthori[sz]ed|token)\b/i.test(detail)) {
      return fail("authentication", `agy is not signed in: ${detail}. ${loginGuidance}`);
    }
    if (!payload && result.exitCode === 0) return fail("response", "agy usage did not return valid JSON");
    const reason = result.exitCode !== 0 ? `exited with code ${result.exitCode}` : `reported status ${typeof payload?.status === "string" ? cleanMessage(payload.status) : "unknown"}`;
    return fail("response", `agy usage ${reason}${detail ? `: ${detail}` : ""}`);
  }
  const windows = parseAntigravityQuota(payload, now());
  if (!windows.length) return fail("response", "agy usage did not report any quota buckets");
  return { configured: true, status: "ok", error: null, windows, fetchedAt: new Date().toISOString() };
}
