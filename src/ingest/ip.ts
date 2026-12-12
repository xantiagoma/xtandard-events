/**
 * Client IP extraction and the per-project IP modes (ADR 0006 §7), over
 * `@xtandard/kit/server/request-meta` (shared with `@xtandard/links`).
 *
 * `clientIp` reads forwarding headers only with `trustProxy`; otherwise it returns the socket
 * address (`socketIp`, or the older `fallback`). The IP hash is scoped by the project.
 *
 * Hashing: `SHA-256("{secret}:{YYYY-MM-DD}|ip|{project}|{ip}")`, the first 16 bytes as hex (32
 * characters). The UTC-day salt rotates daily, so a hash counts uniques within a day and can't be
 * joined across days or projects; without the secret it can't be brute-forced from the IPv4
 * space. Web Crypto only: works on Node ≥ 20, Bun, Deno, Workers.
 *
 * @module
 */

import { hashIp as kitHashIp, protectIp as kitProtectIp } from "@xtandard/kit/server/request-meta";
import type { IpMode } from "../schema.ts";

export {
  clientIp,
  dailySalt,
  sha256Hex,
  truncateIp,
  type ClientIpOptions,
} from "@xtandard/kit/server/request-meta";

/** Options for {@link hashIp} / {@link protectIp}. */
export interface IpHashOptions {
  /** The project the event belongs to (part of the hash input). */
  project: string;
  /** Secret mixed into the daily salt. Default: a per-process random value. */
  salt?: string;
}

/** The daily-salted, project-scoped IP hash: 32 hex characters (16 bytes). */
export function hashIp(ip: string, options: IpHashOptions, at: number): Promise<string> {
  return kitHashIp(ip, { scope: options.project, salt: options.salt }, at);
}

/**
 * Apply a project's IP mode: `"hash"` → {@link hashIp}, `"drop"` → `null`, `"keep"` → as-is. A
 * missing IP, and an unknown mode, give `null`.
 */
export async function protectIp(
  ip: string | null | undefined,
  mode: IpMode,
  options: IpHashOptions,
  at: number,
): Promise<string | null> {
  return (await kitProtectIp(ip, mode, { scope: options.project, salt: options.salt }, at)) ?? null;
}
