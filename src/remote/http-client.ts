/** The agent's HTTP client for the controller: auth, custom headers, redirects and secret redaction. */

export const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;

export type CustomHeader = { name: string; value: string };

/** Why a request failed. Auth and gateway failures are not retried: a bad token or Access policy will not fix itself. */
export type RemoteHttpErrorKind = "network" | "auth" | "gateway" | "client" | "server" | "invalid-response";

export class RemoteHttpError extends Error {
  constructor(
    readonly kind: RemoteHttpErrorKind,
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "RemoteHttpError";
  }

  get retryable(): boolean {
    return this.kind === "network" || this.kind === "server";
  }
}

const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const HEADER_KEY_VAR = /^REMOTE_HEADER_KEY_([1-9][0-9]{0,5})$/;
const HEADER_VALUE_VAR = /^REMOTE_HEADER_VALUE_([1-9][0-9]{0,5})$/;

/**
 * Read custom headers from numbered pairs: REMOTE_HEADER_KEY_<n> holds the exact header name and REMOTE_HEADER_VALUE_<n>
 * its value. Gaps in the numbering are allowed. Any mistake throws, so the agent stops at startup instead of failing
 * later with a gateway error.
 */
export function readCustomHeaders(env: NodeJS.ProcessEnv): CustomHeader[] {
  const names = new Map<number, string>();
  const values = new Map<number, string>();
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    const nameMatch = HEADER_KEY_VAR.exec(key);
    if (nameMatch) names.set(Number(nameMatch[1]), value.trim());
    const valueMatch = HEADER_VALUE_VAR.exec(key);
    if (valueMatch) values.set(Number(valueMatch[1]), value);
  }
  const indexes = [...new Set([...names.keys(), ...values.keys()])].sort((left, right) => left - right);
  const headers: CustomHeader[] = [];
  const seen = new Set<string>();
  for (const index of indexes) {
    const name = names.get(index);
    const value = values.get(index);
    if (name === undefined) throw new Error(`REMOTE_HEADER_VALUE_${index} is set without REMOTE_HEADER_KEY_${index}`);
    if (value === undefined) throw new Error(`REMOTE_HEADER_KEY_${index} (${name}) is set without REMOTE_HEADER_VALUE_${index}`);
    if (!HEADER_NAME.test(name)) throw new Error(`REMOTE_HEADER_KEY_${index} is not a valid header name`);
    if (seen.has(name.toLowerCase())) throw new Error(`REMOTE_HEADER_KEY_${index} repeats the header ${name}`);
    if (/[\r\n\0]/.test(value)) throw new Error(`REMOTE_HEADER_VALUE_${index} must not contain line breaks`);
    if (/[\x00-\x08\x0b-\x1f\x7f]/.test(value)) throw new Error(`REMOTE_HEADER_VALUE_${index} must not contain control characters`);
    if (/[^\x00-\xff]/.test(value)) throw new Error(`REMOTE_HEADER_VALUE_${index} must contain only Latin-1 characters; check for curly quotes`);
    seen.add(name.toLowerCase());
    headers.push({ name, value });
  }
  return headers;
}

/** Replace every configured secret, and anything that looks like a credential, in text bound for logs. */
export function redactSecrets(text: string, secrets: readonly string[]): string {
  let result = text;
  for (const secret of [...secrets].filter((value) => value.length >= 4).sort((left, right) => right.length - left.length)) {
    result = result.split(secret).join("[redacted]");
  }
  return result
    .replace(/\bBearer\s+[^\s,;]+/gi, "Bearer [redacted]")
    .replace(/\b(password|passwd|token|secret|authorization|api[-_]?key|access[-_]?token)\s*[:=]\s*[^\s,;]+/gi, "$1=[redacted]");
}

export type RemoteHttpClientOptions = {
  baseUrl: string;
  token: string;
  headers?: readonly CustomHeader[];
  timeoutMs?: number;
  fetch?: typeof fetch;
};

export type RemoteResponse = { status: number; body: unknown };

export class RemoteHttpClient {
  readonly origin: string;
  private readonly baseUrl: URL;
  private readonly headers: Record<string, string>;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  /** Values to keep out of logs: the token and every custom header value. */
  readonly secrets: readonly string[];

  constructor(options: RemoteHttpClientOptions) {
    this.baseUrl = new URL(options.baseUrl);
    if (this.baseUrl.protocol !== "http:" && this.baseUrl.protocol !== "https:") throw new Error("QUOTA_DASHBOARD_URL must be an http(s) URL");
    if (this.baseUrl.username || this.baseUrl.password) throw new Error("QUOTA_DASHBOARD_URL must not contain credentials");
    if (!this.baseUrl.pathname.endsWith("/")) this.baseUrl.pathname += "/";
    this.origin = this.baseUrl.origin;
    // Custom headers come last, so a custom Authorization header replaces the bearer token.
    this.headers = { Authorization: `Bearer ${options.token}` };
    for (const header of options.headers ?? []) {
      for (const existing of Object.keys(this.headers)) if (existing.toLowerCase() === header.name.toLowerCase()) delete this.headers[existing];
      this.headers[header.name] = header.value;
    }
    this.timeoutMs = options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.fetchImpl = options.fetch ?? fetch;
    this.secrets = [options.token, ...(options.headers ?? []).map((header) => header.value)].filter(Boolean);
  }

  /** The controller URL for logs: scheme and host only. */
  get displayUrl(): string {
    return this.origin;
  }

  redact(text: string): string {
    return redactSecrets(text, this.secrets);
  }

  async post(path: string, body: unknown, timeoutMs?: number): Promise<RemoteResponse> {
    return this.request("POST", path, JSON.stringify(body), {}, timeoutMs);
  }

  async get(path: string, query: Record<string, string> = {}): Promise<RemoteResponse> {
    return this.request("GET", path, undefined, query);
  }

  /**
   * Headers for one request. A custom header replaces a default of the same name in any letter case. Content-Type is
   * the exception: the body is always JSON.
   */
  private requestHeaders(hasBody: boolean): Record<string, string> {
    const headers: Record<string, string> = { Accept: "application/json" };
    for (const [name, value] of Object.entries(this.headers)) {
      if (name.toLowerCase() === "content-type") continue;
      for (const existing of Object.keys(headers)) if (existing.toLowerCase() === name.toLowerCase()) delete headers[existing];
      headers[name] = value;
    }
    if (hasBody) headers["Content-Type"] = "application/json";
    return headers;
  }

  private async request(method: string, path: string, body: string | undefined, query: Record<string, string> = {}, timeoutMs = this.timeoutMs): Promise<RemoteResponse> {
    const url = new URL(path.replace(/^\//, ""), this.baseUrl);
    for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method,
        headers: this.requestHeaders(body !== undefined),
        body,
        // An expired Cloudflare Access token gets a 302 to a login page. Following it would end in an HTML parse error.
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      const reason = error instanceof Error && error.name === "TimeoutError" ? "timed out" : `failed (${networkReason(error)})`;
      throw new RemoteHttpError("network", `${method} ${url.pathname} ${reason}`);
    }
    const status = response.status;
    if (status >= 300 && status < 400 || status === 0) {
      await response.body?.cancel().catch(() => undefined);
      throw new RemoteHttpError("gateway", `${method} ${url.pathname} was redirected (HTTP ${status}${redirectHost(response, url)}); check the bearer token and any access gateway headers`, status);
    }
    if (status === 401 || status === 403) {
      await response.body?.cancel().catch(() => undefined);
      throw new RemoteHttpError("auth", `${method} ${url.pathname} was refused (HTTP ${status}); check REMOTE_API_TOKEN and any access gateway headers`, status);
    }
    let text: string;
    try {
      text = await response.text();
    } catch (error) {
      // The connection dropped or timed out mid-body. Reporting success would lose the commands in that body.
      const reason = error instanceof Error && error.name === "TimeoutError" ? "timed out" : `failed (${networkReason(error)})`;
      throw new RemoteHttpError("network", `${method} ${url.pathname} response body ${reason}`, status);
    }
    if (status >= 500) throw new RemoteHttpError("server", `${method} ${url.pathname} failed with HTTP ${status}${errorDetail(text)}`, status);
    if (status >= 400) throw new RemoteHttpError("client", `${method} ${url.pathname} was rejected with HTTP ${status}${errorDetail(text)}`, status);
    if (status === 204 || !text) return { status, body: null };
    try {
      return { status, body: JSON.parse(text) as unknown };
    } catch {
      throw new RemoteHttpError("invalid-response", `${method} ${url.pathname} returned HTTP ${status} with a body that is not JSON; check that QUOTA_DASHBOARD_URL points at the dashboard`, status);
    }
  }
}

function redirectHost(response: Response, requestUrl: URL): string {
  const location = response.headers.get("location");
  if (!location) return "";
  try {
    // A relative Location stays on the host that was asked.
    return ` to ${new URL(location, requestUrl).host}`;
  } catch {
    return "";
  }
}

function errorDetail(text: string): string {
  try {
    const value = JSON.parse(text) as unknown;
    if (value && typeof value === "object" && typeof (value as { error?: unknown }).error === "string") return `: ${(value as { error: string }).error.slice(0, 300)}`;
  } catch {
    // Not a JSON error body.
  }
  return "";
}

function networkReason(error: unknown): string {
  const cause = error instanceof Error ? (error as Error & { cause?: unknown }).cause : undefined;
  if (cause && typeof cause === "object" && "code" in cause && typeof cause.code === "string") return cause.code;
  return error instanceof Error ? error.name : "unknown";
}
