import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseRetryAfter } from "./claude.js";
import { type ProviderResult, type QuotaWindow, usageWindow } from "./core.js";

type ObjectValue = Record<string, unknown>;
const object = (value: unknown): ObjectValue => value !== null && typeof value === "object" && !Array.isArray(value) ? value as ObjectValue : {};
const loginGuidance = "Run grok on the dashboard host to renew the login, or grok login to sign in again.";
export const GROK_BILLING_ENDPOINT = "https://cli-chat-proxy.grok.com/v1/billing?format=credits";
export type GrokCredentials = { configured: boolean; identity: string; accessToken?: string; error?: string; errorKind?: ProviderResult["errorKind"] };

function timestamp(value: unknown): number {
  if (typeof value !== "string") return NaN;
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|[+-](\d{2}):(\d{2}))$/.exec(value);
  if (!match) return NaN;
  const [, year, month, day, hour, minute, second, offsetHour = "0", offsetMinute = "0"] = match;
  // Date.parse rolls impossible dates such as Feb 31 into the next month, so check the calendar first.
  const days = new Date(Date.UTC(Number(year), Number(month), 0)).getUTCDate();
  if (Number(month) < 1 || Number(month) > 12 || Number(day) < 1 || Number(day) > days || Number(hour) > 23 || Number(minute) > 59
    || Number(second) > 59 || Number(offsetHour) > 23 || Number(offsetMinute) > 59) return NaN;
  // Date.parse handles at most millisecond precision; Grok writes nanoseconds.
  return Date.parse(value.replace(/(\.\d{3})\d+/, "$1"));
}

// The Grok CLI keeps one entry per OIDC login, keyed by "<issuer>::<user>", and may also keep a plain API key
// under "xai::api_key". Only OIDC logins carry subscription usage. Only equality metadata leaves the resolver.
export async function resolveGrokCredentials(env: NodeJS.ProcessEnv = process.env, now = Date.now(), home = homedir()): Promise<GrokCredentials> {
  if (env.GROK_AUTH_PATH === "") return { configured: false, identity: "grok:empty-path", error: "GROK_AUTH_PATH is empty", errorKind: "configuration" };
  // Same lookup order as the CLI: GROK_AUTH_PATH, then $GROK_HOME/auth.json, then ~/.grok/auth.json.
  const grokHome = env.GROK_HOME?.trim() ? env.GROK_HOME : undefined;
  const path = resolve(env.GROK_AUTH_PATH ?? join(grokHome ?? join(home, ".grok"), "auth.json"));
  const source = `${env.GROK_AUTH_PATH !== undefined ? "auth-path" : grokHome !== undefined ? "grok-home" : "default"}:${path}`;
  const fail = (message: string, kind: ProviderResult["errorKind"] = "configuration", configured = false, identity = source): GrokCredentials =>
    ({ configured, identity, error: message, errorKind: kind });
  let document: ObjectValue;
  try {
    document = object(JSON.parse(await readFile(path, "utf8")));
  } catch {
    return fail(`Grok credential file is missing, unreadable, or invalid. ${loginGuidance}`);
  }
  const logins = Object.entries(document).flatMap(([account, raw]) => {
    const entry = object(raw);
    // An API key has no refresh token and cannot read the subscription pool, so it is never sent to the billing endpoint.
    const oidc = entry.auth_mode !== "api_key" && typeof entry.refresh_token === "string" && entry.refresh_token.trim() !== "";
    return oidc && typeof entry.key === "string" ? [{ account, token: entry.key, expiresAt: entry.expires_at }] : [];
  });
  if (!logins.length) return fail(`Grok credential file has no grok.com login. Run grok login on the dashboard host; an API key alone has no subscription usage.`);
  // Several logins only happen after switching accounts; the one that expires last is the one the CLI refreshed most recently.
  const login = logins.reduce((best, entry) => (timestamp(entry.expiresAt) || 0) > (timestamp(best.expiresAt) || 0) ? entry : best);
  const account = `${source}:${login.account}`;
  if (!login.token.trim() || /[\x00-\x20\x7f]/.test(login.token)) return fail(`Grok access token is missing or invalid. ${loginGuidance}`, "configuration", false, account);
  const identity = `${account}:${createHash("sha256").update(login.token).digest("hex")}`;
  if (login.expiresAt !== undefined) {
    const expiry = timestamp(login.expiresAt);
    if (!Number.isFinite(expiry)) return fail("Grok login expiry metadata is invalid", "configuration", true, identity);
    if (expiry <= now) return fail(`Grok login token has expired and the dashboard could not renew it with the Grok CLI. ${loginGuidance}`, "authentication", true, identity);
  }
  return { configured: true, identity, accessToken: login.token };
}

export type GrokCommandRunner = (binary: string, args: string[], options: { env: NodeJS.ProcessEnv; timeout: number; killGraceMs?: number }) => Promise<void>;

// Resolves when the process exits or the timeout fires, and rejects only when it could not start,
// so the next location is tried: a spawn error (missing, not executable), or exit 126/127, which is how glibc's /bin/sh
// fallback reports a binary in the wrong format. Other non-zero exits can still follow a successful token refresh.
// stdio is ignored, so a grandchild holding a pipe open cannot keep this pending. At the timeout grok gets SIGTERM and
// a grace period before SIGKILL, so it is not killed halfway through writing a rotated refresh token to auth.json; the
// caller stops waiting at the timeout either way.
export const runGrokCommand: GrokCommandRunner = (binary, args, options) => new Promise((resolve, reject) => {
  let child: ReturnType<typeof spawn>;
  try {
    child = spawn(binary, args, { env: options.env, stdio: "ignore", windowsHide: true });
  } catch (error) {
    reject(error);
    return;
  }
  let started = false;
  const timer = setTimeout(() => {
    child.kill("SIGTERM");
    resolve();
    const kill = setTimeout(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); }, options.killGraceMs ?? 5_000);
    kill.unref?.();
  }, options.timeout);
  timer.unref?.();
  child.once("spawn", () => { started = true; });
  // on, not once: a failed SIGTERM and a later failed SIGKILL each emit "error", and an unhandled one would crash.
  child.on("error", (error) => { clearTimeout(timer); if (started) resolve(); else reject(error); });
  child.once("exit", (code) => {
    clearTimeout(timer);
    if (code === 126 || code === 127) reject(Object.assign(new Error(`${binary} could not be executed`), { code: "ENOEXEC" }));
    else resolve();
  });
});

/**
 * Best effort: run `grok models` so the CLI renews its short-lived access token with the stored refresh token and
 * writes it back to auth.json. The CLI owns the file and its refresh-token rotation; the dashboard only re-reads it.
 * The installer puts grok in $GROK_HOME/bin (default ~/.grok/bin), which is often not on a service's PATH.
 * Returns whether a grok binary started. Never throws. Waits at most 30s, since callers block on it.
 */
export async function renewGrokLogin(env: NodeJS.ProcessEnv = process.env, home = homedir(), run: GrokCommandRunner = runGrokCommand,
  budgetMs = 30_000, now: () => number = () => performance.now()): Promise<boolean> {
  const grokHome = env.GROK_HOME?.trim() ? env.GROK_HOME : join(home, ".grok");
  // One deadline for all locations, so a slow failure at the first does not add a second full timeout. The clock is
  // monotonic, so a wall-clock correction cannot stretch it.
  const deadline = now() + budgetMs;
  for (const binary of [join(grokHome, "bin", "grok"), "grok"]) {
    const remaining = deadline - now();
    if (remaining <= 0) return false;
    try {
      await run(binary, ["models"], { env, timeout: remaining });
      return true;
    } catch {
      // Not installed here; try the next location.
    }
  }
  return false;
}

/**
 * Wraps the resolver so an expired login triggers one CLI renewal and a re-read. Concurrent callers share a renewal,
 * and attempts are spaced out so a login that can no longer refresh does not spawn grok on every request.
 */
export function createRenewingGrokResolver(options: {
  resolve: () => Promise<GrokCredentials>;
  renew: () => Promise<unknown>;
  now?: () => number;
  minIntervalMs?: number;
}): () => Promise<GrokCredentials> {
  // Monotonic, so a wall-clock correction cannot hold off renewals.
  const now = options.now ?? (() => performance.now());
  const minIntervalMs = options.minIntervalMs ?? 300_000;
  let pending: Promise<unknown> | undefined;
  let lastAttempt = -Infinity;
  return async () => {
    const credentials = await options.resolve();
    // The resolver reports only an expired token as an authentication error.
    if (credentials.errorKind !== "authentication") return credentials;
    if (!pending) {
      if (now() - lastAttempt < minIntervalMs) return credentials;
      lastAttempt = now();
      pending = options.renew().catch(() => undefined).finally(() => { pending = undefined; });
    }
    await pending;
    return options.resolve();
  };
}

const productNames: Record<string, string> = { GrokBuild: "Grok Build", Cursor: "Cursor" };
const periodNames: Record<string, [string, number]> = {
  USAGE_PERIOD_TYPE_DAILY: ["Daily", 86_400],
  USAGE_PERIOD_TYPE_WEEKLY: ["Weekly", 604_800],
  USAGE_PERIOD_TYPE_MONTHLY: ["Monthly", 2_592_000],
};

function percentLabel(value: number): string {
  return `${Math.round(value * 10) / 10}%`;
}

export function parseGrokQuota(payload: unknown): QuotaWindow[] {
  const config = object(object(payload).config);
  const period = object(config.currentPeriod);
  const start = timestamp(period.start);
  const end = timestamp(period.end);
  const valid = Number.isFinite(start) && Number.isFinite(end) && end > start;
  // Seen live: the endpoint leaves out zero-valued numbers in config (nested values such as prepaidBalance: { val: 0 }
  // are still sent), so a subscription period with no usage yet has no creditUsagePercent.
  // Only that case reads as 0%: it needs a valid period and no product reporting usage. A present but malformed
  // value, a response without a subscription period, products with usage but no total, or a product entry that is not
  // an object do not. An entry with no usagePercent counts as unused, since that is how a zero is left out.
  const noProductUsage = config.productUsage === undefined
    || Array.isArray(config.productUsage) && config.productUsage.every((raw) => object(raw) === raw && [undefined, 0].includes(object(raw).usagePercent as number | undefined));
  const unused = config.isUnifiedBillingUser === true && valid && noProductUsage;
  const percent = config.creditUsagePercent === undefined && unused ? 0 : config.creditUsagePercent;
  if (typeof percent !== "number" || !Number.isFinite(percent)) return [];
  const [name, nominalSeconds] = typeof period.type === "string" && Object.hasOwn(periodNames, period.type) ? periodNames[period.type] : ["Usage", null];
  const products = Array.isArray(config.productUsage) ? config.productUsage.flatMap((raw) => {
    const product = object(raw);
    const id = typeof product.product === "string" ? product.product.trim() : "";
    if (!id || typeof product.usagePercent !== "number" || !Number.isFinite(product.usagePercent)) return [];
    return [`${Object.hasOwn(productNames, id) ? productNames[id] : id} ${percentLabel(product.usagePercent)}`];
  }) : [];
  return [usageWindow({
    name,
    usedPercent: percent,
    windowStart: valid ? new Date(start).toISOString() : null,
    windowEnd: valid ? new Date(end).toISOString() : null,
    resetAt: valid ? new Date(end).toISOString() : null,
    // usageWindow reads null as 0, so an unknown duration is left out instead.
    ...(valid || nominalSeconds !== null ? { windowSeconds: valid ? (end - start) / 1000 : nominalSeconds! } : {}),
    valueLabel: products.length ? products.join(" · ") : null,
  })];
}

export async function fetchGrok(credentials?: GrokCredentials): Promise<ProviderResult> {
  const auth = credentials ?? await resolveGrokCredentials();
  const fail = (errorKind: ProviderResult["errorKind"], error: string, cooldownUntil?: number): ProviderResult => ({
    configured: auth.configured, status: "error", errorKind, error, fetchedAt: new Date().toISOString(), windows: [],
    ...(cooldownUntil !== undefined && cooldownUntil > Date.now() ? { cooldownUntil } : {}),
  });
  if (auth.error || !auth.accessToken) return fail(auth.errorKind ?? "configuration", auth.error ?? "Grok login is not configured");
  const version = process.env.GROK_CLIENT_VERSION ?? "1.0.92";
  if (!/^[0-9A-Za-z.+-]{1,64}$/.test(version)) return fail("configuration", "GROK_CLIENT_VERSION must be a version string such as 1.0.92");
  let response: Response;
  try {
    response = await fetch(GROK_BILLING_ENDPOINT, {
      headers: { Authorization: `Bearer ${auth.accessToken}`, Accept: "application/json", "x-grok-client-version": version },
      redirect: "error", signal: AbortSignal.timeout(30_000),
    });
  } catch {
    return fail("network", "Grok usage request failed or timed out");
  }
  const cooldown = parseRetryAfter(response.headers.get("retry-after"));
  if (!response.ok) {
    if (response.status === 401 || response.status === 403) return fail("authentication", `Grok rejected usage access (HTTP ${response.status}). ${loginGuidance}`, cooldown);
    return fail(response.status === 429 ? "rate_limit" : response.status >= 500 ? "server" : "response", `Grok usage returned HTTP ${response.status}`, cooldown);
  }
  let payload: unknown;
  try { payload = await response.json(); } catch (error) {
    return error instanceof SyntaxError ? fail("response", "Grok usage response was not valid JSON", cooldown)
      : fail("network", "Grok usage response could not be received", cooldown);
  }
  // Defensive: no live response from a login outside The X Subscription has been seen. If one sends
  // isUnifiedBillingUser: false, any usage percentage it carries is not a shared pool, so this check comes before parsing.
  if (object(object(payload).config).isUnifiedBillingUser === false) return fail("response", "This Grok login is not on The X Subscription, so it has no shared usage pool", cooldown);
  const windows = parseGrokQuota(payload);
  if (!windows.length) return fail("response", "Grok usage response did not include a usage percentage", cooldown);
  return { configured: true, status: "ok", error: null, windows, fetchedAt: new Date().toISOString(),
    ...(cooldown !== undefined && cooldown > Date.now() ? { cooldownUntil: cooldown } : {}) };
}
