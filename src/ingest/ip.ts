/**
 * Client IP extraction and the per-project IP modes (ADR 0006 §7).
 *
 * `clientIp`, `truncateIp` and `dailySalt` share their signatures and semantics with
 * `@xtandard/links` (`src/clicks/geo.ts`, `src/clicks/privacy.ts`) so they can move to a kit
 * `request-meta` subpath mechanically. Differences: `clientIp` reads forwarding headers only when
 * `trustProxy` is set (links always reads them), and the hash includes the project id.
 *
 * Hashing: `SHA-256("{secret}:{YYYY-MM-DD}|ip|{project}|{ip}")`, the first 16 bytes as hex (32
 * characters). The UTC-day salt rotates daily, so a hash counts uniques within a day and can't be
 * joined across days or projects; without the secret it can't be brute-forced from the IPv4
 * space. Web Crypto only: works on Node ≥ 20, Bun, Deno, Workers.
 *
 * @module
 */

import type { IpMode } from "../schema.ts";

/** Options for {@link clientIp}. */
export interface ClientIpOptions {
  /**
   * Read `CF-Connecting-IP`, `True-Client-IP`, `X-Real-IP`, `Fly-Client-IP`, then the first
   * `X-Forwarded-For` entry. Only safe behind a proxy that sets them (anyone can send them
   * otherwise). Default `false`: return `fallback`.
   */
  trustProxy?: boolean;
  /** The socket address from the adapter (`server.requestIP(req)` on Bun), used otherwise. */
  fallback?: string;
}

/**
 * Best-effort client IP. With `trustProxy`, this is `@xtandard/links`' `clientIp(request)`;
 * without it, the forwarding headers are ignored and `options.fallback` is returned.
 */
export function clientIp(request: Request, options: ClientIpOptions = {}): string | undefined {
  if (!options.trustProxy) return options.fallback || undefined;
  const h = request.headers;
  const direct =
    h.get("cf-connecting-ip") ??
    h.get("true-client-ip") ??
    h.get("x-real-ip") ??
    h.get("fly-client-ip");
  if (direct) return direct.trim();
  const xff = h.get("x-forwarded-for");
  if (xff) return xff.split(",")[0]?.trim() || options.fallback || undefined;
  return options.fallback || undefined;
}

const processSalt = (() => {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
})();

/**
 * The salt for a given UTC day: `{secret}:{YYYY-MM-DD}`. Without a secret, a per-process random
 * one (hashes then differ across processes and restarts — set `ip.salt` in production).
 */
export function dailySalt(secret: string | undefined, at: number): string {
  return `${secret ?? processSalt}:${new Date(at).toISOString().slice(0, 10)}`;
}

/** Truncate an IP: last IPv4 octet → 0; IPv6 keeps the first 3 hextets. */
export function truncateIp(ip: string): string {
  if (ip.includes(".") && !ip.includes(":")) {
    const parts = ip.split(".");
    if (parts.length === 4) return `${parts.slice(0, 3).join(".")}.0`;
    return ip;
  }
  const hextets = ip.split(":").filter((p, i, a) => p !== "" || i === 0 || i === a.length - 1);
  return `${hextets.slice(0, 3).join(":")}::`;
}

/** Lowercase hex SHA-256 of a UTF-8 string (Web Crypto). */
export async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Options for {@link hashIp} / {@link protectIp}. */
export interface IpHashOptions {
  /** The project the event belongs to (part of the hash input). */
  project: string;
  /** Secret mixed into the daily salt. Default: a per-process random value. */
  salt?: string;
}

/** The daily-salted, project-scoped IP hash: 32 hex characters (16 bytes). */
export async function hashIp(ip: string, options: IpHashOptions, at: number): Promise<string> {
  const digest = await sha256Hex(`${dailySalt(options.salt, at)}|ip|${options.project}|${ip}`);
  return digest.slice(0, 32);
}

/** Apply a project's IP mode: `"hash"` → {@link hashIp}, `"drop"` → `null`, `"keep"` → as-is. */
export async function protectIp(
  ip: string | null | undefined,
  mode: IpMode,
  options: IpHashOptions,
  at: number,
): Promise<string | null> {
  if (!ip) return null;
  switch (mode) {
    case "drop":
      return null;
    case "keep":
      return ip;
    case "hash":
      return hashIp(ip, options, at);
  }
}
