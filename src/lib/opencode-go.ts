import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import { clampPercent, usageWindow, type ProviderResult, type QuotaWindow } from "./core.js";

type JsonObject = Record<string, unknown>;

export type OpenCodeConsoleCredential = {
  access: string;
  orgID: string;
  expires: number | null;
};

export type OpenCodeGoApiKey = {
  key: string;
  consoleKey: boolean;
};

export type ResolvedOpenCodeGoCredentials = {
  envApiKey: OpenCodeGoApiKey | null;
  consoleOAuth: OpenCodeConsoleCredential | null;
  consoleApiKey: OpenCodeGoApiKey | null;
  goApiKey: OpenCodeGoApiKey | null;
};

const CONSOLE_STATUS_URL = "https://opencode.ai/console/api/go/status";
const API_KEY_USAGE_URL = "https://opencode.ai/zen/go/v1/usage";
const CONSOLE_SERVER = "https://opencode.ai/console";
const ORGANIZATION_ID_PATTERN = /^(?:org|wrk)_[A-Za-z0-9]+$/;
const CONSOLE_PRODUCTS = new Set(["go", "go-plus", "go-teams"]);
const REQUEST_TIMEOUT_MS = 15_000;

const NO_CONSOLE_SUBSCRIPTION = "No active OpenCode Go subscription on the selected OpenCode Console account";
const CONSOLE_SIGN_IN_EXPIRED = "OpenCode Console sign-in expired; run opencode auth login again";
const API_KEY_EXPIRED = "OpenCode Go API key expired; create a new key in OpenCode Console";
const KEY_AUTH_FAILED = "OpenCode Go authentication failed";
const KEY_REFUSALS = new Set([NO_CONSOLE_SUBSCRIPTION, API_KEY_EXPIRED, KEY_AUTH_FAILED]);

const CONSOLE_WINDOW_METERS = [
  ["5h", "fiveHour", 18_000],
  ["weekly", "week", 604_800],
  ["monthly", "month", 2_592_000],
] as const;

const API_KEY_WINDOW_FIELDS = [
  ["5h", "rolling", 18_000],
  ["weekly", "weekly", 604_800],
  ["monthly", "monthly", 2_592_000],
] as const;

function objectValue(value: unknown): JsonObject {
  return value && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : {};
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function strictNumber(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function parseTimestamp(value: unknown): string | null {
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
  }
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    const ms = value < 1e12 ? value * 1000 : value;
    return new Date(ms).toISOString();
  }
  return null;
}

function errorMessage(error: unknown, fallback: string): string {
  return error && typeof error === "object" && "message" in error && typeof error.message === "string" ? error.message : fallback;
}

function result(configured: boolean, windows: QuotaWindow[] = [], error: string | null = null): ProviderResult {
  return {
    configured,
    status: error ? "error" : "ok",
    error,
    fetchedAt: new Date().toISOString(),
    windows,
  };
}

function unwrapAuthEntry(raw: unknown): JsonObject {
  const entry = objectValue(raw);
  if (typeof entry.type === "string" || typeof entry.key === "string" || typeof entry.token === "string" || typeof entry.access === "string") {
    return entry;
  }
  return objectValue(entry.auth);
}

function readApiKeyEntry(auth: JsonObject, id: "opencode" | "opencode-go"): OpenCodeGoApiKey | null {
  const entry = unwrapAuthEntry(auth[id]);
  if (!Object.keys(entry).length || entry.type === "oauth") return null;
  const key = nonEmptyString(entry.key) ?? nonEmptyString(entry.token);
  return key ? { key, consoleKey: id === "opencode" } : null;
}

function readConsoleOAuthEntry(auth: JsonObject): OpenCodeConsoleCredential | null {
  const entry = unwrapAuthEntry(auth.opencode);
  if (!Object.keys(entry).length || entry.type !== "oauth") return null;
  const access = nonEmptyString(entry.access);
  const orgID = nonEmptyString(entry.orgID);
  if (!access || entry.server !== CONSOLE_SERVER || !orgID || !ORGANIZATION_ID_PATTERN.test(orgID)) return null;
  return { access, orgID, expires: strictNumber(entry.expires) };
}

export async function resolveOpenCodeGoCredentials(env: NodeJS.ProcessEnv = process.env): Promise<ResolvedOpenCodeGoCredentials> {
  const envKey = nonEmptyString(env.OPENCODE_GO_API_KEY);
  const envApiKey = envKey ? { key: envKey, consoleKey: false } : null;
  let auth: JsonObject = {};
  try {
    const authPath = nonEmptyString(env.OPENCODE_AUTH_PATH) || join(homedir(), ".local", "share", "opencode", "auth.json");
    auth = objectValue(JSON.parse(await readFile(authPath, "utf8")));
  } catch {
    auth = {};
  }
  return {
    envApiKey,
    consoleOAuth: readConsoleOAuthEntry(auth),
    consoleApiKey: readApiKeyEntry(auth, "opencode"),
    goApiKey: readApiKeyEntry(auth, "opencode-go"),
  };
}

export async function isOpenCodeGoConfigured(env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  const creds = await resolveOpenCodeGoCredentials(env);
  return Boolean(creds.envApiKey || creds.consoleOAuth || creds.consoleApiKey || creds.goApiKey);
}

export function parseOpenCodeGoConsoleStatus(payload: unknown): QuotaWindow[] {
  const root = objectValue(payload);
  const access = objectValue(root.access);
  const meters = objectValue(access.meters);
  if (!Object.keys(meters).length) return [];
  const windows: QuotaWindow[] = [];
  for (const [name, field, windowSeconds] of CONSOLE_WINDOW_METERS) {
    const meter = objectValue(meters[field]);
    if (!Object.keys(meter).length) continue;
    const limit = strictNumber(meter.limitMicroCents);
    const used = strictNumber(meter.usedMicroCents);
    const resetAt = parseTimestamp(meter.resetsAt);
    if (limit === null || limit <= 0 || used === null || used < 0 || resetAt === null) continue;
    const usedPercent = clampPercent(Math.round((used / limit) * 10_000) / 100);
    windows.push(usageWindow({ name, usedPercent, resetAt, windowSeconds }));
  }
  return windows;
}

export function parseOpenCodeGoUsage(payload: unknown): QuotaWindow[] {
  const usage = objectValue(objectValue(payload).usage);
  if (!Object.keys(usage).length) return [];
  const windows: QuotaWindow[] = [];
  for (const [name, field, windowSeconds] of API_KEY_WINDOW_FIELDS) {
    const entry = objectValue(usage[field]);
    if (!Object.keys(entry).length) continue;
    const percent = strictNumber(entry.percent);
    const resetAt = parseTimestamp(entry.resetsAt);
    if (percent === null || resetAt === null) continue;
    windows.push(usageWindow({ name, usedPercent: clampPercent(percent), resetAt, windowSeconds }));
  }
  return windows;
}

function isConsoleSignInExpired(expires: number | null): boolean {
  return expires !== null && expires > 0 && expires <= Date.now();
}

async function isExpiredKeyResponse(response: Response): Promise<boolean> {
  const payload = objectValue(await response.json().catch(() => null));
  return payload.code === "api_key_expired" || objectValue(payload.error).code === "api_key_expired";
}

async function fetchConsoleGoUsageWithKey(apiKey: string): Promise<QuotaWindow[] | null> {
  try {
    const response = await fetch(CONSOLE_STATUS_URL, {
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${apiKey}`,
        "User-Agent": "QuotaDashboard/1.0",
      },
      redirect: "manual",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) return null;
    const payload = objectValue(await response.json().catch(() => null));
    if (typeof payload.product !== "string" || !CONSOLE_PRODUCTS.has(payload.product)) return null;
    const windows = parseOpenCodeGoConsoleStatus(payload);
    return windows.length ? windows : null;
  } catch {
    return null;
  }
}

async function fetchOpenCodeGoUsageApi(apiKey: string, consoleKey: boolean): Promise<QuotaWindow[]> {
  const response = await fetch(API_KEY_USAGE_URL, {
    headers: {
      Accept: "application/json",
      Authorization: `Bearer ${apiKey}`,
      "x-opencode-session": "quota-dashboard-usage",
      "User-Agent": "QuotaDashboard/1.0",
    },
    redirect: "manual",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (response.status === 403 && consoleKey) throw new Error(NO_CONSOLE_SUBSCRIPTION);
  if (response.status === 401 && await isExpiredKeyResponse(response)) throw new Error(API_KEY_EXPIRED);
  if (response.status === 401 || response.status === 403) throw new Error(KEY_AUTH_FAILED);
  if (!response.ok) throw new Error(`OpenCode Go usage API returned HTTP ${response.status}`);
  const windows = parseOpenCodeGoUsage(await response.json().catch(() => null));
  if (!windows.length) throw new Error("OpenCode Go usage data could not be parsed");
  return windows;
}

async function fetchKeyUsage({ key, consoleKey }: OpenCodeGoApiKey): Promise<QuotaWindow[]> {
  return (await fetchConsoleGoUsageWithKey(key)) ?? await fetchOpenCodeGoUsageApi(key, consoleKey);
}

async function fetchConsoleGoUsage({ access, orgID, expires }: OpenCodeConsoleCredential): Promise<QuotaWindow[]> {
  if (isConsoleSignInExpired(expires)) throw new Error(CONSOLE_SIGN_IN_EXPIRED);
  const response = await fetch(CONSOLE_STATUS_URL, {
    headers: {
      Accept: "application/json",
      Authorization: `Bearer ${access}`,
      "x-org-id": orgID,
      "User-Agent": "QuotaDashboard/1.0",
    },
    redirect: "manual",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (response.status === 401 || response.status === 403) throw new Error(CONSOLE_SIGN_IN_EXPIRED);
  if (!response.ok) throw new Error(`OpenCode Console Go status returned HTTP ${response.status}`);
  const raw = await response.json().catch(() => null);
  const payload = objectValue(raw);
  if (!Object.keys(payload).length) throw new Error("OpenCode Console Go status returned an unreadable response");
  if (typeof payload.product !== "string" || !CONSOLE_PRODUCTS.has(payload.product) || payload.access == null) {
    throw new Error(NO_CONSOLE_SUBSCRIPTION);
  }
  if (!Object.keys(objectValue(payload.access)).length) {
    throw new Error("OpenCode Console Go status returned an unreadable response");
  }
  const windows = parseOpenCodeGoConsoleStatus(payload);
  if (!windows.length) throw new Error("OpenCode Go usage data could not be parsed");
  return windows;
}

export async function fetchOpenCodeGo(env: NodeJS.ProcessEnv = process.env): Promise<ProviderResult> {
  const { envApiKey, consoleOAuth, consoleApiKey, goApiKey } = await resolveOpenCodeGoCredentials(env);
  if (!envApiKey && !consoleOAuth && !consoleApiKey && !goApiKey) {
    return result(false, [], "OpenCode Go credentials are not configured");
  }
  try {
    if (envApiKey) {
      return result(true, await fetchKeyUsage(envApiKey));
    }
    let consoleError: unknown = null;
    if (consoleOAuth) {
      try {
        return result(true, await fetchConsoleGoUsage(consoleOAuth));
      } catch (error) {
        if (!goApiKey) throw error;
        consoleError = error;
      }
    } else if (consoleApiKey) {
      try {
        return result(true, await fetchKeyUsage(consoleApiKey));
      } catch (error) {
        if (!goApiKey || !(error instanceof Error) || !KEY_REFUSALS.has(error.message)) throw error;
      }
    }
    if (!goApiKey) {
      return result(false, [], "OpenCode Go credentials are not configured");
    }
    try {
      return result(true, await fetchKeyUsage(goApiKey));
    } catch (keyError) {
      if (consoleError && keyError instanceof Error && keyError.message === API_KEY_EXPIRED) {
        throw consoleError;
      }
      throw keyError;
    }
  } catch (error) {
    return result(true, [], errorMessage(error, "OpenCode Go request failed"));
  }
}
