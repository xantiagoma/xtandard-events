/**
 * Delegated `AuthProvider`: wrap your own (sync or async) `authenticate` (sessions, API keys, an
 * existing middleware) without implementing the interface by hand.
 *
 * @module
 */

export { delegatedAuth, type DelegatedAuthOptions } from "@xtandard/kit/auth/delegated";
