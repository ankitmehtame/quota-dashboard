/** The agent's opt-in /trigger listener. A trigger carries no instructions: it only makes the agent fetch its commands. */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { timingSafeEqual, createHash } from "node:crypto";

import { REMOTE_TRIGGER_PATH } from "./protocol.js";

export const DEFAULT_TRIGGER_MIN_INTERVAL_MS = 5_000;
const MAX_TRIGGER_BODY_BYTES = 4_096;

export type TriggerBind = { host: string; port: number };

export type TriggerServerOptions = {
  bind: TriggerBind;
  token: string;
  /** Origins a loopback caller may come from, such as the dashboard PWA. */
  allowedOrigins: readonly string[];
  onTrigger: () => void;
  minIntervalMs?: number;
  log?: (message: string) => void;
  now?: () => number;
};

/** Parse REMOTE_TRIGGER_BIND: "port", "host:port" or "[ipv6]:port". */
export function parseTriggerBind(value: string): TriggerBind {
  const text = value.trim();
  const portOnly = /^\d+$/.test(text);
  const bracketed = /^\[([^\]]+)\]:(\d+)$/.exec(text);
  const plain = /^([^:\s]+):(\d+)$/.exec(text);
  const host = portOnly ? "127.0.0.1" : bracketed?.[1] ?? plain?.[1];
  const port = Number(portOnly ? text : bracketed?.[2] ?? plain?.[2]);
  if (!host || !Number.isInteger(port) || port < 1 || port > 65_535) throw new Error("REMOTE_TRIGGER_BIND must be a port or host:port, such as 127.0.0.1:4174");
  return { host, port };
}

/** Normalize an origin list entry. Throws on anything that is not a plain http(s) origin. */
export function parseOrigin(value: string): string {
  const url = new URL(value.trim());
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error(`Allowed trigger origin must be http(s): ${value}`);
  return url.origin;
}

export function isLoopbackAddress(address: string | undefined): boolean {
  if (!address) return false;
  const normalized = address.startsWith("::ffff:") ? address.slice(7) : address;
  return normalized === "::1" || /^127\./.test(normalized);
}

function tokenMatches(header: string | undefined, token: string): boolean {
  const match = /^Bearer\s+(.+)$/i.exec(header?.trim() ?? "");
  if (!match || !token) return false;
  // Compare digests, so the comparison takes the same time whatever the lengths.
  const given = createHash("sha256").update(match[1]).digest();
  const expected = createHash("sha256").update(token).digest();
  return timingSafeEqual(given, expected);
}

export class TriggerServer {
  private server: Server | null = null;
  private lastTriggerAt = -Infinity;
  /** A trigger inside the rate limit is not dropped: one more wake runs when the limit allows. */
  private trailing: NodeJS.Timeout | null = null;
  private readonly allowedOrigins: Set<string>;
  private readonly minIntervalMs: number;
  private readonly now: () => number;

  constructor(private readonly options: TriggerServerOptions) {
    this.allowedOrigins = new Set(options.allowedOrigins);
    this.minIntervalMs = options.minIntervalMs ?? DEFAULT_TRIGGER_MIN_INTERVAL_MS;
    this.now = options.now ?? Date.now;
  }

  get address(): { host: string; port: number } | null {
    const address = this.server?.address();
    return address && typeof address === "object" ? { host: address.address, port: address.port } : null;
  }

  async start(): Promise<void> {
    if (this.server) return;
    const server = createServer((request, response) => this.handle(request, response));
    server.requestTimeout = 10_000;
    server.headersTimeout = 10_000;
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.options.bind.port, this.options.bind.host, () => {
        server.off("error", reject);
        resolve();
      });
    });
    this.server = server;
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = null;
    if (this.trailing) clearTimeout(this.trailing);
    this.trailing = null;
    if (!server) return;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  private log(message: string): void {
    try { this.options.log?.(message); } catch { /* Logging cannot change trigger handling. */ }
  }

  private handle(request: IncomingMessage, response: ServerResponse): void {
    const path = (request.url ?? "").split("?")[0];
    if (path !== REMOTE_TRIGGER_PATH) return this.reply(response, 404, { ok: false });
    const origin = typeof request.headers.origin === "string" ? request.headers.origin : undefined;
    // A reverse proxy on this machine makes every caller look like loopback. A forwarded request is treated as remote,
    // so it needs the token.
    const forwarded = ["forwarded", "x-forwarded-for", "x-real-ip", "cf-connecting-ip"].some((name) => request.headers[name] !== undefined);
    const loopback = !forwarded && isLoopbackAddress(request.socket.remoteAddress);
    const originAllowed = origin !== undefined && this.allowedOrigins.has(origin);
    const corsHeaders: Record<string, string> = originAllowed && loopback
      ? { "Access-Control-Allow-Origin": origin, Vary: "Origin" }
      : { Vary: "Origin" };

    if (request.method === "OPTIONS") {
      if (!loopback || !originAllowed) return this.reply(response, 403, { ok: false }, { Vary: "Origin" });
      return this.reply(response, 204, null, {
        ...corsHeaders,
        "Access-Control-Allow-Methods": "POST",
        "Access-Control-Allow-Headers": "Content-Type, Authorization",
        "Access-Control-Allow-Private-Network": "true",
        "Access-Control-Max-Age": "600",
      });
    }
    if (request.method !== "POST") return this.reply(response, 405, { ok: false }, { ...corsHeaders, Allow: "POST, OPTIONS" });

    // Loopback callers need an allowed Origin (the PWA) or the token (a local curl). Everyone else needs the token.
    // A request from a non-matching Origin is refused even on loopback, unless it also carries the token.
    const authorized = tokenMatches(request.headers.authorization, this.options.token)
      || (loopback && originAllowed);
    if (!authorized) {
      this.log(`trigger rejected reason=${loopback ? "origin" : "token"}`);
      request.resume();
      return this.reply(response, 403, { ok: false }, corsHeaders);
    }
    let size = 0;
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_TRIGGER_BODY_BYTES) request.destroy();
    });
    request.on("end", () => {
      const now = this.now();
      if (now - this.lastTriggerAt >= this.minIntervalMs) {
        this.log(`trigger accepted source=${loopback ? (originAllowed ? "loopback-origin" : "loopback-token") : "token"}`);
        this.fire();
      } else if (!this.trailing) {
        // The command that prompted this trigger may have been queued after the last wake's fetch: fetch once more.
        this.log("trigger coalesced reason=rate-limit");
        this.trailing = setTimeout(() => { this.trailing = null; if (this.server) this.fire(); }, this.minIntervalMs - (now - this.lastTriggerAt));
        this.trailing.unref?.();
      } else {
        this.log("trigger coalesced reason=rate-limit");
      }
      this.reply(response, 200, { ok: true }, corsHeaders);
    });
    request.on("error", () => undefined);
  }

  private fire(): void {
    if (this.trailing) clearTimeout(this.trailing);
    this.trailing = null;
    this.lastTriggerAt = this.now();
    try { this.options.onTrigger(); } catch { /* The trigger only wakes the agent. */ }
  }

  private reply(response: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
    if (response.headersSent) return;
    response.writeHead(status, { ...(body === null ? {} : { "Content-Type": "application/json; charset=utf-8" }), "Cache-Control": "no-store", ...headers });
    response.end(body === null ? undefined : JSON.stringify(body));
  }
}
