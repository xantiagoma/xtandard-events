/**
 * The "no authentication" `AuthProvider`: every request is the fixed `{ id: "anonymous" }`
 * principal, so authorization still runs (e.g. readonly denials). For embedded usage, local
 * development, or a panel fronted by a gateway / VPN.
 *
 * @module
 */

export { ANONYMOUS_PRINCIPAL, noAuth } from "@xtandard/kit/auth/none";
