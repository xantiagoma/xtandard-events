/**
 * HTTP Basic `AuthProvider` for panel operators: users with a scrypt `passwordHash` (recommended),
 * a `passwordVerifier`, or a plaintext `password` (development only). Failures are `null`; the
 * challenge is a `401` with `WWW-Authenticate: Basic realm="…"`.
 *
 * The provider is `@xtandard/kit/auth/basic`; this wrapper defaults the realm to
 * `"xtandard-events"`.
 *
 * Basic credentials on the **ingest** routes are write keys (Segment's convention), not panel
 * users: the two never mix.
 *
 * @module
 */

import type { AuthProvider } from "@xtandard/kit/auth";
import * as kit from "@xtandard/kit/auth/basic";

export { hashPassword, verifyPassword, type BasicAuthUser } from "@xtandard/kit/auth/basic";

/** Options for {@link basicAuth}. `realm` defaults to `"xtandard-events"`. */
export type BasicAuthOptions = kit.BasicAuthOptions;

/**
 * Create an HTTP Basic `AuthProvider`. Pair it with `rolesAuthorization()` (the users' `roles`
 * are panel roles: `viewer`, `analyst`, `admin`).
 *
 * @example
 * ```ts
 * import { basicAuth, hashPassword } from "@xtandard/events/auth/basic";
 *
 * const auth = basicAuth({
 *   users: [{ username: "admin", passwordHash: await hashPassword("s3cret"), roles: ["admin"] }],
 * });
 * ```
 */
export function basicAuth(options: BasicAuthOptions): AuthProvider {
  return kit.basicAuth({ ...options, realm: options.realm ?? "xtandard-events" });
}
