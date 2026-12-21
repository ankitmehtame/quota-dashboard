/*!
 * Request handling adapted from OpenChamber (https://github.com/openchamber/openchamber),
 * packages/web/server/lib/quota/providers/opencode-go.ts, under this license:
 *
 * MIT License
 *
 * Copyright (c) 2025 Bohdan Triapitsyn
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */
import { createHash } from "node:crypto";
import { access as checkAccess, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

import { clampPercent, usageWindow, type ProviderResult, type QuotaWindow } from "./core.js";

type JsonObject = Record<string, unknown>;

export type OpenCodeConsoleCredential = {
  access: string;
  orgID: string;
  expires: number | null;
};

// These types stay server-side. Never spread them into a response or log them.
export type OpenCodeGoCredentials = {
  configured: boolean;
  /** Changes when the account or key changes, but not when OpenCode renews the Console access token. */
  identity: string;
  envApiKey: string | null;
  consoleOAuth: OpenCodeConsoleCredential | null;
  consoleApiKey: string | null;
  goApiKey: string | null;
  error: string | null;
};

const CONSOLE_STATUS_URL = "https://opencode.ai/console/api/go/status";
const API_KEY_USAGE_URL = "https://opencode.ai/inference/go/v1/usage";
const CONSOLE_SERVER = "https://opencode.ai/console";
const ORGANIZATION_ID_PATTERN = /^(?:org|wrk)_[A-Za-z0-9]+$/;
const CONSOLE_PRODUCTS = new Set(["go", "go-plus", "go-teams"]);
const REQUEST_TIMEOUT_MS = 15_000;

// OpenCode v2 records this migration once it has moved auth.json into its database. From then on auth.json is stale.
const CREDENTIAL_IMPORT_MIGRATION = "20260805200742_import_legacy_credentials";

const NOT_CONFIGURED = "OpenCode Go credentials are not configured";
const STORE_UNREADABLE = "OpenCode's credential database could not be read; set OPENCODE_GO_API_KEY instead";
const STORE_UNSUPPORTED = "Reading OpenCode's credential database requires Node.js 22.13 or newer; update Node.js or set OPENCODE_GO_API_KEY";
const SIGN_IN_UNSUPPORTED = "The account selected in OpenCode cannot be used for OpenCode Go quota; sign in to opencode.ai with opencode auth login, or set OPENCODE_GO_API_KEY";
const NO_SUBSCRIPTION = "No active OpenCode Go subscription for this OpenCode account or API key";
const CONSOLE_SIGN_IN_EXPIRED = "OpenCode Console sign-in expired; open OpenCode to renew it, or run opencode auth login";
const API_KEY_EXPIRED = "OpenCode Go API key expired; create a new key in OpenCode Console";
const KEY_AUTH_FAILED = "OpenCode Go authentication failed";

// Only these messages reach the browser. Other exceptions can quote the request, including its Authorization header.
class OpenCodeGoError extends Error {}

// Lengths in seconds. A monthly window has none: it is one calendar month, so its length depends on its reset date.
const CONSOLE_WINDOW_METERS = [
  ["5h", "fiveHour", 18_000],
  ["weekly", "week", 604_800],
  ["monthly", "month", null],
] as const;

const API_KEY_WINDOW_FIELDS = [
  ["5h", "rolling", 18_000],
  ["weekly", "weekly", 604_800],
  ["monthly", "monthly", null],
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
    const date = new Date(value < 1e12 ? value * 1000 : value);
    return Number.isFinite(date.getTime()) ? date.toISOString() : null;
  }
  return null;
}

function errorMessage(error: unknown): string {
  if (error instanceof OpenCodeGoError) return error.message;
  return error instanceof Error && error.name === "TimeoutError" ? "OpenCode Go request timed out" : "OpenCode Go request failed";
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

type StoredCredentials = Pick<OpenCodeGoCredentials, "consoleOAuth" | "consoleApiKey" | "goApiKey"> & {
  account: string | null;
  /** OpenCode has a Console account selected, but it is for another server, has no workspace, or has no usable token. */
  unusableAccount: boolean;
};

/** A credential for another Console server must never be sent to opencode.ai. The retired host maps onto the default one. */
function usesDefaultConsole(metadata: unknown): boolean {
  const server = nonEmptyString(objectValue(metadata).server) ?? CONSOLE_SERVER;
  return server.replace(/^https:\/\/console\.opencode\.ai(?=\/|$)/, CONSOLE_SERVER).replace(/\/+$/, "") === CONSOLE_SERVER;
}

function parseStoredKey(value: JsonObject): string | null {
  return value.type === "key" && usesDefaultConsole(value.metadata) ? nonEmptyString(value.key) : null;
}

function parseConsoleOAuth(value: JsonObject): OpenCodeConsoleCredential | null {
  if (value.type !== "oauth") return null;
  const metadata = objectValue(value.metadata);
  const access = nonEmptyString(value.access);
  const orgID = nonEmptyString(metadata.orgID);
  if (!access || !orgID || !ORGANIZATION_ID_PATTERN.test(orgID) || !usesDefaultConsole(metadata)) return null;
  return { access, orgID, expires: strictNumber(value.expires) };
}

function openCodePaths(env: NodeJS.ProcessEnv): { authPath: string; databasePath: string } {
  const dataHome = nonEmptyString(env.XDG_DATA_HOME) ?? join(homedir(), ".local", "share");
  const authPath = nonEmptyString(env.OPENCODE_AUTH_PATH) ?? join(dataHome, "opencode", "auth.json");
  return { authPath, databasePath: resolve(dirname(authPath), nonEmptyString(env.OPENCODE_DB) ?? "opencode.db") };
}

/** Opens OpenCode v2's SQLite database read-only and passes `use` a reader that returns an integration's selected login.
 * Null means auth.json is still in use. */
async function withDatabaseCredentials<T>(databasePath: string, use: (read: (integration: string) => JsonObject | null) => T): Promise<T | null> {
  try {
    await checkAccess(databasePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  // Imported on demand: older Node.js 22 releases lack this module, and only this provider needs it.
  const { DatabaseSync } = await import("node:sqlite");
  const database = new DatabaseSync(databasePath, { readOnly: true });
  try {
    database.exec("PRAGMA busy_timeout = 1000");
    const tables = database.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('credential', 'migration')").all();
    if (tables.length < 2) return null;
    if (!database.prepare("SELECT id FROM migration WHERE id = ?").get(CREDENTIAL_IMPORT_MIGRATION)) return null;
    // Same choice as OpenCode: the active credential, or the newest when none is marked active.
    const select = database.prepare("SELECT value FROM credential WHERE integration_id = ? ORDER BY active DESC, time_created DESC, id DESC LIMIT 1");
    const read = (integration: string): JsonObject | null => {
      const value = select.get(integration)?.value;
      if (typeof value !== "string") return null;
      try { return objectValue(JSON.parse(value)); } catch { return {}; }
    };
    return use(read);
  } finally {
    database.close();
  }
}

function readDatabaseCredentials(databasePath: string): Promise<StoredCredentials | null> {
  return withDatabaseCredentials(databasePath, (read) => {
    const signIn = read("opencode");
    const consoleOAuth = parseConsoleOAuth(signIn ?? {});
    const consoleApiKey = parseStoredKey(signIn ?? {});
    return {
      consoleOAuth,
      consoleApiKey,
      goApiKey: parseStoredKey(read("opencode-go") ?? {}),
      account: nonEmptyString(objectValue(signIn?.metadata).accountID),
      unusableAccount: signIn !== null && !consoleOAuth && !consoleApiKey,
    };
  });
}

/** The ChatGPT account ID of the OpenAI login OpenCode is using. Null when OpenCode uses an API key or has no such login,
 * and when its database is missing, unreadable or laid out differently. Also null for OpenCode's "Sign in with ChatGPT"
 * (chatgpt-token-sharing), which saves no account ID: its email is no substitute, as one person can have several
 * accounts. The ID stays server-side. */
export async function readOpenCodeChatGptAccountId(env: NodeJS.ProcessEnv = process.env): Promise<string | null> {
  try {
    return await withDatabaseCredentials(openCodePaths(env).databasePath, (read) => {
      const login = read("openai");
      return login?.type === "oauth" ? nonEmptyString(objectValue(login.metadata).accountID) : null;
    });
  } catch {
    return null;
  }
}

/** Reads API keys saved by OpenCode v1. Its OAuth entries carry no workspace, so they cannot be used here. */
async function readLegacyCredentials(authPath: string): Promise<StoredCredentials> {
  let auth: JsonObject = {};
  try {
    auth = objectValue(JSON.parse(await readFile(authPath, "utf8")));
  } catch {
    // A missing or malformed file means there are no saved credentials.
  }
  const read = (id: string): string | null => {
    const entry = objectValue(auth[id]);
    return entry.type === "oauth" || !usesDefaultConsole(entry.metadata) ? null : nonEmptyString(entry.key) ?? nonEmptyString(entry.token);
  };
  const consoleApiKey = read("opencode");
  return { consoleOAuth: null, consoleApiKey, goApiKey: read("opencode-go"), account: null, unusableAccount: auth.opencode !== undefined && !consoleApiKey };
}

export async function resolveOpenCodeGoCredentials(env: NodeJS.ProcessEnv = process.env): Promise<OpenCodeGoCredentials> {
  const envApiKey = nonEmptyString(env.OPENCODE_GO_API_KEY);
  let stored: StoredCredentials = { consoleOAuth: null, consoleApiKey: null, goApiKey: null, account: null, unusableAccount: false };
  let error: string | null = null;
  if (!envApiKey) {
    const { authPath, databasePath } = openCodePaths(env);
    try {
      stored = await readDatabaseCredentials(databasePath) ?? await readLegacyCredentials(authPath);
      // The separate Go key may belong to someone else, so it must not stand in for the selected account.
      if (stored.unusableAccount) error = SIGN_IN_UNSUPPORTED;
    } catch (cause) {
      // Falling back to auth.json here could silently report a previous account, so say what is wrong instead.
      error = (cause as NodeJS.ErrnoException)?.code === "ERR_UNKNOWN_BUILTIN_MODULE" ? STORE_UNSUPPORTED : STORE_UNREADABLE;
    }
  }
  const { consoleOAuth, consoleApiKey, goApiKey, account } = stored;
  const identity = createHash("sha256")
    .update(JSON.stringify([envApiKey, consoleOAuth?.orgID ?? null, account, consoleApiKey, goApiKey, error])).digest("hex");
  return { configured: Boolean(envApiKey || consoleOAuth || consoleApiKey || goApiKey || error), identity, envApiKey, consoleOAuth, consoleApiKey, goApiKey, error };
}

/** The length of a window, and the start of a monthly one: the reported start when it is at most 31 days before the
 * reset. Otherwise a monthly window is taken to start one UTC calendar month before its reset, or on that month's last
 * day when it has no such date. */
function windowPeriod(resetAt: string, seconds: number | null, reportedStart: string | null = null): Partial<Pick<QuotaWindow, "windowStart" | "windowSeconds">> {
  if (seconds !== null) return { windowSeconds: seconds };
  const end = new Date(resetAt);
  let start = new Date(reportedStart ?? NaN);
  const reportedSeconds = (end.getTime() - start.getTime()) / 1000;
  if (!(reportedSeconds > 0 && reportedSeconds <= 31 * 86_400)) {
    start = new Date(end);
    // Day 0 of the reset's month is the last day of the month before.
    start.setUTCDate(0);
    start.setUTCDate(Math.min(start.getUTCDate(), end.getUTCDate()));
  }
  // The month before the earliest date JavaScript can hold is not a date. That window gets no start or length.
  if (!Number.isFinite(start.getTime())) return {};
  return { windowStart: start.toISOString(), windowSeconds: (end.getTime() - start.getTime()) / 1000 };
}

export function parseOpenCodeGoConsoleStatus(payload: unknown): QuotaWindow[] {
  const root = objectValue(payload);
  const access = objectValue(root.access);
  const meters = objectValue(access.meters);
  if (!Object.keys(meters).length) return [];
  // The month meter has no start of its own. The access period can give it when it ends at the meter's reset.
  const accessStart = parseTimestamp(access.startsAt);
  const accessEnd = parseTimestamp(access.endsAt);
  const windows: QuotaWindow[] = [];
  for (const [name, field, windowSeconds] of CONSOLE_WINDOW_METERS) {
    const meter = objectValue(meters[field]);
    if (!Object.keys(meter).length) continue;
    const limit = strictNumber(meter.limitMicroCents);
    const used = strictNumber(meter.usedMicroCents);
    const resetAt = parseTimestamp(meter.resetsAt);
    if (limit === null || limit <= 0 || used === null || used < 0 || resetAt === null) continue;
    const usedPercent = clampPercent(Math.round((used / limit) * 10_000) / 100);
    windows.push(usageWindow({ name, usedPercent, resetAt, ...windowPeriod(resetAt, windowSeconds, accessEnd === resetAt ? accessStart : null) }));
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
    windows.push(usageWindow({ name, usedPercent: clampPercent(percent), resetAt, ...windowPeriod(resetAt, windowSeconds) }));
  }
  return windows;
}

function isConsoleSignInExpired(expires: number | null): boolean {
  return expires !== null && expires > 0 && expires <= Date.now();
}

/** Returns null for a body that is not JSON. A timeout while reading the body is still reported as a timeout. */
async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch (error) {
    if (error instanceof Error && error.name === "TimeoutError") throw error;
    return null;
  }
}

async function isExpiredKeyResponse(response: Response): Promise<boolean> {
  const payload = objectValue(await readJson(response));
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
    const payload = objectValue(await readJson(response));
    if (typeof payload.product !== "string" || !CONSOLE_PRODUCTS.has(payload.product)) return null;
    const windows = parseOpenCodeGoConsoleStatus(payload);
    return windows.length ? windows : null;
  } catch {
    return null;
  }
}

async function fetchOpenCodeGoUsageApi(apiKey: string): Promise<QuotaWindow[]> {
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
  // OpenCode documents 403 as a valid key that Go does not cover.
  if (response.status === 403) throw new OpenCodeGoError(NO_SUBSCRIPTION);
  if (response.status === 401) throw new OpenCodeGoError(await isExpiredKeyResponse(response) ? API_KEY_EXPIRED : KEY_AUTH_FAILED);
  if (!response.ok) throw new OpenCodeGoError(`OpenCode Go usage API returned HTTP ${response.status}`);
  const windows = parseOpenCodeGoUsage(await readJson(response));
  if (!windows.length) throw new OpenCodeGoError("OpenCode Go usage data could not be parsed");
  return windows;
}

async function fetchKeyUsage(key: string): Promise<QuotaWindow[]> {
  return (await fetchConsoleGoUsageWithKey(key)) ?? await fetchOpenCodeGoUsageApi(key);
}

async function fetchConsoleGoUsage({ access, orgID, expires }: OpenCodeConsoleCredential): Promise<QuotaWindow[]> {
  if (isConsoleSignInExpired(expires)) throw new OpenCodeGoError(CONSOLE_SIGN_IN_EXPIRED);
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
  if (response.status === 401 || response.status === 403) throw new OpenCodeGoError(CONSOLE_SIGN_IN_EXPIRED);
  if (!response.ok) throw new OpenCodeGoError(`OpenCode Console Go status returned HTTP ${response.status}`);
  const payload = objectValue(await readJson(response));
  const { product, access: goAccess } = payload;
  const isGo = typeof product === "string" && CONSOLE_PRODUCTS.has(product);
  // Only an explicit answer means there is no subscription, because that lets the separate Go key be used. An account
  // without Go has another product or null, and a cancelled Go plan keeps its product with null access.
  if (product === null || (typeof product === "string" && !isGo) || (isGo && goAccess === null)) {
    throw new OpenCodeGoError(NO_SUBSCRIPTION);
  }
  if (!isGo || !Object.keys(objectValue(goAccess)).length) {
    throw new OpenCodeGoError("OpenCode Console Go status returned an unreadable response");
  }
  const windows = parseOpenCodeGoConsoleStatus(payload);
  if (!windows.length) throw new OpenCodeGoError("OpenCode Go usage data could not be parsed");
  return windows;
}

export async function fetchOpenCodeGo(credentials?: OpenCodeGoCredentials): Promise<ProviderResult> {
  const { configured, envApiKey, consoleOAuth, consoleApiKey, goApiKey, error: storeError } = credentials ?? await resolveOpenCodeGoCredentials();
  if (storeError) return result(true, [], storeError);
  if (!configured) return result(false, [], NOT_CONFIGURED);
  try {
    if (envApiKey) return result(true, await fetchKeyUsage(envApiKey));
    try {
      if (consoleOAuth) return result(true, await fetchConsoleGoUsage(consoleOAuth));
      if (consoleApiKey) return result(true, await fetchKeyUsage(consoleApiKey));
    } catch (error) {
      // The Go key can belong to another account, so use it only when the selected account itself has no Go subscription.
      if (!goApiKey || !(error instanceof OpenCodeGoError) || error.message !== NO_SUBSCRIPTION) throw error;
    }
    if (!goApiKey) return result(false, [], NOT_CONFIGURED);
    return result(true, await fetchKeyUsage(goApiKey));
  } catch (error) {
    return result(true, [], errorMessage(error));
  }
}
