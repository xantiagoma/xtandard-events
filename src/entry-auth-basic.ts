/**
 * HTTP Basic authentication for panel operators: `basicAuth()` checks `Authorization: Basic`
 * against a user list (scrypt hashes via `hashPassword`, a custom verifier, or plaintext for
 * development only). Realm `"xtandard-events"` by default.
 *
 * Import from `@xtandard/events/auth/basic`.
 *
 * @module auth/basic
 */

export * from "./auth/basic.ts";
