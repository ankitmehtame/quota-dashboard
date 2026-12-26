import { readFile, realpath, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { fetchClaude, resolveClaudeCredentials } from "./claude.js";
import { fetchGrok, resolveGrokCredentials } from "./grok.js";
import { fetchAntigravity, isAgyInstalled } from "./antigravity.js";
import { fetchOpenRouter, resolveOpenRouterKeys, selectOpenRouterKeys, filterInactiveOpenRouterKeys } from "./openrouter.js";
import { environmentWithAdminKeys, fetchApiSpend, resolveApiSpend, type ApiSpendConfig } from "./openai-costs.js";
import { fetchOpenCodeGo, readOpenCodeChatGptAccountId, resolveOpenCodeGoCredentials } from "./opencode-go.js";
export { fetchClaude, resolveClaudeCredentials, parseClaudeQuota, parseClaudeResetCredits, parseRetryAfter } from "./claude.js";
export { fetchGrok, resolveGrokCredentials, parseGrokQuota } from "./grok.js";
export { fetchOpenCodeGo, resolveOpenCodeGoCredentials, parseOpenCodeGoConsoleStatus, parseOpenCodeGoUsage } from "./opencode-go.js";

import { type ProviderId, formatMoney, numberOrNull, usageWindow, type ProviderResult, type QuotaWindow, type RateLimitResetCredit } from "./core.js";

type JsonObject = Record<string, unknown>;

function objectValue(value: unknown): JsonObject {
  return value && typeof value === "object" ? value as JsonObject : {};
}

function errorMessage(error: unknown, fallback: string): string {
  return error && typeof error === "object" && "message" in error && typeof error.message === "string" ? error.message : fallback;
}

const CODEX_OAUTH_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
const CODEX_OAUTH_TOKEN_ENDPOINT = "https://auth.openai.com/oauth/token";
const CODEX_USAGE_ENDPOINT = "https://chatgpt.com/backend-api/wham/usage";
const CODEX_RESET_CREDITS_ENDPOINT = "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits";

async function readJson(path: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch {
    return null;
  }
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

function strictNumber(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim()) {
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
  }
  return null;
}

export function parseOllamaBalance(payload: unknown): QuotaWindow[] {
  const data = objectValue(payload);
  const included = objectValue(data.included);
  const balance = strictNumber(included.balance_usd);
  const allowance = strictNumber(included.allowance_usd);
  if (balance === null || allowance === null || allowance < 0) return [];
  const used = Math.max(0, allowance - balance);
  const period = objectValue(included.period);
  const dateValue = (value: unknown): string | null =>
    typeof value === "string" && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null;
  const windowStart = dateValue(period.from);
  const windowEnd = dateValue(period.until);
  const validPeriod = windowStart !== null && windowEnd !== null && Date.parse(windowEnd) > Date.parse(windowStart);
  const windows = [usageWindow({
    name: "monthly",
    usedPercent: allowance > 0 ? Math.round(used / allowance * 10000) / 100 : null,
    usedValue: used,
    limitValue: allowance,
    unit: "USD",
    valueLabel: `${formatMoney(balance)} remaining · ${formatMoney(used)} used`,
    windowStart: validPeriod ? windowStart : null,
    windowEnd: validPeriod ? windowEnd : null,
    resetAt: validPeriod ? windowEnd : null,
    ...(validPeriod ? { windowSeconds: (Date.parse(windowEnd!) - Date.parse(windowStart!)) / 1000 } : {}),
  })];
  return windows;
}

export function parseOllamaCreditBalance(payload: unknown): ProviderResult["creditBalance"] {
  const data = objectValue(payload);
  const includedUsd = strictNumber(objectValue(data.included).balance_usd);
  if (includedUsd === null) return undefined;
  return { includedUsd, purchasedUsd: strictNumber(objectValue(data.purchased).balance_usd) };
}

export async function fetchOllama(): Promise<ProviderResult> {
  const key = process.env.OLLAMA_API_KEY?.trim();
  if (!key) return result(false, [], "Ollama Cloud API key is not configured");
  try {
    const response = await fetch("https://ollama.com/api/balance", {
      headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) return result(true, [], `Ollama returned HTTP ${response.status}`);
    const payload: unknown = await response.json();
    const windows = parseOllamaBalance(payload);
    return windows.length ? { ...result(true, windows), creditBalance: parseOllamaCreditBalance(payload) }
      : result(true, [], "Ollama balance response did not include valid monthly credits");
  } catch (error) {
    return result(true, [], errorMessage(error, "Ollama request failed"));
  }
}

/** `apiSpend` holds an admin key, so an account stays server-side. */
export type CodexAccount = { id: string; label: string; path: string; error: string | null; apiSpend: ApiSpendConfig | null };

/** The file a path leads to, and an identifier that is equal for two names of one file (a symlink or a hard link). */
async function loginFile(login: string): Promise<{ path: string; file: string }> {
  // Follow symlinks only here. The account then reads, and saves to, the file that was checked, even if a link moves.
  const path = await realpath(login).catch(() => login);
  try {
    const { dev, ino } = await stat(path, { bigint: true });
    return { path, file: `${dev}:${ino}` };
  } catch { return { path, file: path }; }
}

/** The default Codex login, then the numbered ones. Each account has its own login file: a file listed twice is read
 * once, because two renewals at the same time would each replace the other's refresh token. */
export async function resolveCodexAccounts(env: NodeJS.ProcessEnv = environmentWithAdminKeys(), home = homedir()): Promise<CodexAccount[]> {
  // The .env file is not read by a shell, so "~" is still literal here. The rest of the path is left as it is: folding
  // ".." before the system follows a symlink could lead to another file.
  const expand = (path: string): string => path.startsWith("~/") ? `${home}${path.slice(1)}` : path;
  // A budget alone does not list an account: without a login or an admin key there is nothing for it to apply to.
  const indices = [...new Set(Object.keys(env).flatMap((name) => /^CODEX_ACCOUNT_([0-9]+)_(?:LABEL|AUTH_PATH|API_ADMIN_KEY)$/.exec(name)?.[1] ?? []))]
    .sort((a, b) => a.length - b.length || a.localeCompare(b));
  const main: CodexAccount = { id: "default", label: "Default", path: expand(env.CODEX_AUTH_PATH || "~/.codex/auth.json"), error: null, apiSpend: resolveApiSpend(env, "CODEX_") };
  const { path: mainPath, file: mainFile } = await loginFile(main.path);
  main.path = mainPath;
  const seen = new Map([[mainFile, "the default Codex login"]]);
  const accounts = [main];
  let mainNamed = false;
  for (const index of indices) {
    const pathName = `CODEX_ACCOUNT_${index}_AUTH_PATH`;
    const label = (env[`CODEX_ACCOUNT_${index}_LABEL`] ?? "").replace(/[\x00-\x1f\x7f]/g, " ").trim().slice(0, 200) || `Account ${index}`;
    const configured = env[pathName]?.trim();
    const account: CodexAccount = { id: `account-${index}`, label, path: configured ? expand(configured) : "", error: configured ? null : `${pathName} is missing or empty`,
      apiSpend: resolveApiSpend(env, `CODEX_ACCOUNT_${index}_`) };
    if (configured) {
      const { path, file } = await loginFile(account.path);
      account.path = path;
      if (file === mainFile && !mainNamed) {
        // Listing the default login only gives it a name, and API spend settings that come before the unnumbered ones.
        main.label = label;
        main.apiSpend = resolveApiSpend(env, `CODEX_ACCOUNT_${index}_`, "CODEX_");
        mainNamed = true;
        continue;
      }
      const other = seen.get(file);
      if (other) account.error = `${pathName} is the same login file as ${other}; sign in to each account in its own CODEX_HOME`;
      else seen.set(file, pathName);
    }
    accounts.push(account);
  }
  return accounts;
}

async function hasCodexLogin(account: CodexAccount): Promise<boolean> {
  if (account.error) return false;
  const tokens = objectValue(objectValue(await readJson(account.path)).tokens);
  return Boolean(nonEmptyString(tokens.access_token) && nonEmptyString(tokens.account_id));
}

// Only these messages reach the browser. Other exceptions can quote the login file's path or the request's token.
class CodexError extends Error {}

type CodexCredentials = { accessToken: string; accountId: string };

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}

function codexHeaders({ accessToken, accountId }: CodexCredentials): Record<string, string> {
  return {
    Authorization: `Bearer ${accessToken}`,
    "ChatGPT-Account-Id": accountId,
    Originator: "codex_cli_rs",
    Accept: "application/json",
    "User-Agent": "codex_cli_rs",
  };
}

const CODEX_LOGIN_CHANGED = "The Codex login changed while it was read; try again";
/** Refresh tokens being renewed. Each works once, so sending one twice can end the login. */
const codexRenewals = new Set<string>();

/** Links and overlapping reads can bring two reads to one login, so what counts here is the token, not the file. */
async function refreshCodexCredentials(path: string, auth: unknown, tokens: JsonObject, accountId: string): Promise<CodexCredentials> {
  const refreshToken = nonEmptyString(tokens.refresh_token);
  if (!refreshToken) throw new CodexError("Codex access token expired and no refresh token is available; run codex login again");
  if (codexRenewals.has(refreshToken)) throw new CodexError("The Codex login is already being renewed; try again");
  codexRenewals.add(refreshToken);
  try {
    // A renewal that has just finished saved a new login, so the one read earlier may be used up.
    const saved = objectValue(objectValue(await readJson(path)).tokens);
    if (saved.refresh_token !== refreshToken || saved.access_token !== tokens.access_token) throw new CodexError(CODEX_LOGIN_CHANGED);
    return await renewCodexLogin(path, auth, tokens, accountId, refreshToken);
  } finally {
    codexRenewals.delete(refreshToken);
  }
}

async function renewCodexLogin(path: string, auth: unknown, tokens: JsonObject, accountId: string, refreshToken: string): Promise<CodexCredentials> {
  const response = await fetch(CODEX_OAUTH_TOKEN_ENDPOINT, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json", "User-Agent": "codex_cli_rs" },
    body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken, client_id: CODEX_OAUTH_CLIENT_ID }),
    signal: AbortSignal.timeout(15_000),
  });
  const refreshed = response.ok ? objectValue(await response.json()) : {};
  const rotatedRefreshToken = nonEmptyString(refreshed.refresh_token);
  // Another sign-in or renewal, or a logout, may have changed the file meanwhile. It is newer, so leave it. If only the
  // access token changed, save this renewal just when it replaced the refresh token, since the one in the file then no
  // longer works. A renewal by Codex can also be why this one was refused, so check before reporting that. Do not read the
  // new login here: the file may now lead to another account's, and the next read checks for that first.
  const saved = objectValue(objectValue(await readJson(path)).tokens);
  const replaced = rotatedRefreshToken !== null && rotatedRefreshToken !== refreshToken;
  if (saved.refresh_token !== refreshToken || (saved.access_token !== tokens.access_token && !replaced)) {
    throw new CodexError(CODEX_LOGIN_CHANGED);
  }
  if (!response.ok) {
    const suffix = response.status === 400 || response.status === 401 ? "; run codex login again" : "";
    throw new CodexError(`Codex OAuth refresh returned HTTP ${response.status}${suffix}`);
  }
  const accessToken = nonEmptyString(refreshed.access_token);
  if (!accessToken) throw new CodexError("Codex OAuth refresh response did not include an access token; run codex login again");
  const updatedTokens: JsonObject = { ...tokens, access_token: accessToken };
  if (rotatedRefreshToken) updatedTokens.refresh_token = rotatedRefreshToken;
  const idToken = nonEmptyString(refreshed.id_token);
  if (idToken) updatedTokens.id_token = idToken;
  const updatedAuth = { ...objectValue(auth), tokens: updatedTokens, last_refresh: new Date().toISOString() };
  try {
    await writeFile(path, `${JSON.stringify(updatedAuth, null, 2)}\n`, { mode: 0o600 });
  } catch {
    throw new CodexError("The renewed Codex login could not be saved to its login file; make the file writable and run codex login again");
  }
  return { accessToken, accountId };
}

/** Which listed account OpenCode is using, if that is certain. The IDs compared here never leave the server. */
async function findOpenCodeAccount(ids: Array<string | null>): Promise<{ index: number; unlisted: boolean }> {
  const unknown = { index: -1, unlisted: false };
  const active = await readOpenCodeChatGptAccountId();
  if (!active) return unknown;
  const matches = ids.flatMap((id, index) => id?.trim() === active ? [index] : []);
  // People in one workspace may share an ID, so two matches do not say which account it is.
  if (matches.length) return matches.length === 1 ? { index: matches[0], unlisted: false } : unknown;
  // A row without a readable login could be the account OpenCode uses, so only a full set of IDs rules every row out.
  return { index: -1, unlisted: ids.every((id) => id !== null) };
}

/** One account's result is the provider's own. Several are listed in codexAccounts. The provider then keeps the default
 * account's measurements even when it fails, so an API client never reads another account's quota as its own. Its
 * configured and status cover every account, and its error is the default account's own message or, when only others
 * failed, a general one. */
export async function fetchCodex(): Promise<ProviderResult> {
  const accounts = await resolveCodexAccounts();
  const readings = await Promise.all(accounts.map(async (account): Promise<CodexReading> => {
    // API spend is billed apart from the ChatGPT plan, so neither reading depends on the other.
    const [reading, apiSpend] = await Promise.all([
      account.error ? { result: result(false, [], account.error), accountId: null } : readCodexAccount(account.path),
      account.apiSpend ? fetchApiSpend(account.apiSpend) : undefined,
    ]);
    return apiSpend ? { ...reading, result: { ...reading.result, apiSpend } } : reading;
  }));
  const results = readings.map((reading) => reading.result);
  const [first] = results;
  if (results.length === 1) return first;
  const openCode = await findOpenCodeAccount(readings.map((reading) => reading.accountId));
  const working = results.filter((entry) => entry.status === "ok").length;
  return {
    ...first,
    configured: results.some((entry) => entry.configured),
    status: working === results.length ? "ok" : working ? "partial" : "error",
    error: first.error ?? (working < results.length ? "One or more Codex accounts need attention" : null),
    codexAccounts: results.map((entry, index) => ({ ...entry, id: accounts[index].id, label: accounts[index].label,
      ...(index === openCode.index ? { inUseByOpenCode: true as const } : {}) })),
    ...(openCode.unlisted ? { openCodeAccountUnlisted: true as const } : {}),
  };
}

type CodexReading = { result: ProviderResult; accountId: string | null };

/** The account's quota, with the ID of the account it was requested for. The ID stays server-side. */
async function readCodexAccount(path: string): Promise<CodexReading> {
  const auth = await readJson(path);
  const tokens = objectValue(objectValue(auth).tokens);
  const accessToken = nonEmptyString(tokens.access_token);
  const accountId = nonEmptyString(tokens.account_id);
  if (!accessToken || !accountId) return { result: result(false, [], "Codex ChatGPT OAuth credentials are not configured"), accountId };
  return { result: await fetchCodexAccount(path, auth, tokens, { accessToken, accountId }), accountId };
}

async function fetchCodexAccount(path: string, auth: unknown, tokens: JsonObject, login: CodexCredentials): Promise<ProviderResult> {
  try {
    let credentials = login;
    let response = await fetch(CODEX_USAGE_ENDPOINT, { headers: codexHeaders(credentials), signal: AbortSignal.timeout(15_000) });
    if (response.status === 401) {
      credentials = await refreshCodexCredentials(path, auth, tokens, login.accountId);
      response = await fetch(CODEX_USAGE_ENDPOINT, { headers: codexHeaders(credentials), signal: AbortSignal.timeout(15_000) });
    }
    // The quota was measured when this answered: before its body is read, and before the wait for reset credits, either
    // of which can take the reading past a reset or into another day.
    const fetchedAt = new Date().toISOString();
    if (!response.ok) return result(true, [], `Codex quota returned HTTP ${response.status}`);
    const payload = objectValue(await response.json());
    const windows = parseCodexQuota(payload);
    if (!windows.length) return result(true, [], "Codex quota response did not include a rate-limit window");
    let resetCredits: RateLimitResetCredit[] | undefined;
    try {
      const creditsResponse = await fetch(CODEX_RESET_CREDITS_ENDPOINT, { headers: codexHeaders(credentials), signal: AbortSignal.timeout(15_000) });
      if (creditsResponse.ok) resetCredits = parseCodexResetCredits(await creditsResponse.json());
    } catch {
      // Reset credits are supplementary; quota windows remain useful if this request fails. They are then unknown, not none.
    }
    return {
      ...result(true, windows),
      fetchedAt,
      planType: typeof payload.plan_type === "string" ? payload.plan_type : null,
      subscriptionActiveUntil: parseCodexRenewalDate(payload.subscription_active_until),
      resetCredits,
    };
  } catch (error) {
    return result(true, [], error instanceof CodexError ? error.message
      : error instanceof Error && error.name === "TimeoutError" ? "Codex quota request timed out" : "Codex quota request failed");
  }
}

export function parseCodexRenewalDate(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(Z|[+-]\d{2}:\d{2})?$/.exec(value);
  if (!match || match[0] !== value) return null;
  const [, year, month, day, hour, minute, second = "00", fraction, zone = "Z"] = match;
  const leapYear = Number(year) % 4 === 0 && (Number(year) % 100 !== 0 || Number(year) % 400 === 0);
  const daysInMonth = [31, leapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (Number(month) < 1 || Number(month) > 12 || Number(day) < 1 || Number(day) > daysInMonth[Number(month) - 1]
    || Number(hour) > 23 || Number(minute) > 59 || Number(second) > 59) return null;
  if (zone !== "Z" && (Number(zone.slice(1, 3)) > 23 || Number(zone.slice(4)) > 59)) return null;
  // Unzoned API timestamps are UTC, never the server's local timezone.
  const timestamp = Date.parse(`${year}-${month}-${day}T${hour}:${minute}:${second}${fraction ? `.${fraction}` : ""}${zone}`);
  return Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : null;
}

/** The unused grants, or undefined when the answer has no list or none of its available grants can be read, which is not
 * the same as having none. */
export function parseCodexResetCredits(payload: unknown): RateLimitResetCredit[] | undefined {
  const credits = objectValue(payload).credits;
  if (!Array.isArray(credits)) return undefined;
  const readable = credits.flatMap((rawCredit) => {
    const credit = objectValue(rawCredit);
    if (credit.status !== "available" || typeof credit.id !== "string" || typeof credit.title !== "string") return [];
    return [{
      id: credit.id,
      title: credit.title,
      description: typeof credit.description === "string" ? credit.description : null,
      expiresAt: typeof credit.expires_at === "string" ? credit.expires_at : null,
    }];
  });
  // An entry without a readable status may be available too.
  const maybeAvailable = credits.some((rawCredit) => { const { status } = objectValue(rawCredit); return !nonEmptyString(status) || status === "available"; });
  return readable.length || !maybeAvailable ? readable : undefined;
}

export function parseCodexQuota(payload: unknown): QuotaWindow[] {
  const data = objectValue(payload);
  const rateLimit = objectValue(data.rate_limit ?? data.rateLimit);
  if (!rateLimit || typeof rateLimit !== "object") return [];
  const windows = [];
  for (const [name, rawValue] of [["primary", rateLimit.primary_window], ["secondary", rateLimit.secondary_window]] as const) {
    const value = objectValue(rawValue);
    if (!Object.keys(value).length) continue;
    const windowSeconds = numberOrNull(value.limit_window_seconds);
    const resetAt = numberOrNull(value.reset_at);
    windows.push(usageWindow({
      name: windowSeconds === 18_000 ? "5-hour" : windowSeconds === 604_800 ? "weekly" : name,
      usedPercent: numberOrNull(value.used_percent),
      resetAt: resetAt === null ? null : new Date(resetAt * 1000).toISOString(),
      windowSeconds,
      valueLabel: null,
    }));
  }
  return windows;
}

export const PROVIDER_FETCHERS: Record<ProviderId, () => Promise<ProviderResult>> = { claude: fetchClaude, codex: fetchCodex, openrouter: fetchOpenRouter, "opencode-go": () => fetchOpenCodeGo(), ollama: fetchOllama, grok: () => fetchGrok(), antigravity: () => fetchAntigravity() };

export async function isProviderConfigured(id: ProviderId): Promise<boolean> {
  if (id === "claude") return Boolean((await resolveClaudeCredentials()).accessToken);
  if (id === "grok") return (await resolveGrokCredentials()).configured;
  if (id === "antigravity") return isAgyInstalled();
  if (id === "openrouter") {
    try {
      const all = await resolveOpenRouterKeys();
      const active = new Set(filterInactiveOpenRouterKeys(all, process.env.OPENROUTER_INACTIVE_KEYS).map((entry) => entry.id));
      return selectOpenRouterKeys(all, process.env.OPENROUTER_QUOTA_KEYS, "all").some((entry) => active.has(entry.id) && !entry.error && Boolean(entry.key));
    } catch { return false; }
  }
  if (id === "opencode-go") return (await resolveOpenCodeGoCredentials()).configured;
  if (id === "ollama") return Boolean(process.env.OLLAMA_API_KEY?.trim());
  if (id === "codex") {
    for (const account of await resolveCodexAccounts()) if (await hasCodexLogin(account)) return true;
  }
  return false;
}
