/**
 * Delegated {@link AuthorizationProvider}: wraps a decision function (sync or async), so any policy
 * works (per-project ownership, an external policy engine) without implementing the interface.
 *
 * @module
 */

import { delegatedAuthorization as kitDelegated } from "@xtandard/kit/authorization/delegated";
import type { AuthorizationProvider, AuthorizeInput } from "./contract.ts";

/** Options for {@link delegatedAuthorization}. */
export interface DelegatedAuthorizationOptions {
  /** Return `true` to allow the {@link AuthorizeInput}. May be async. */
  authorize: (input: AuthorizeInput) => Promise<boolean> | boolean;
}

/**
 * Create an {@link AuthorizationProvider} from a plain decision function.
 *
 * @example
 * ```ts
 * import { delegatedAuthorization } from "@xtandard/events/authorization/delegated";
 *
 * // Each team sees only its own project.
 * const authz = delegatedAuthorization({
 *   authorize: ({ principal, resource }) =>
 *     resource.project !== undefined && principal?.metadata?.project === resource.project,
 * });
 * ```
 */
export function delegatedAuthorization(
  options: DelegatedAuthorizationOptions,
): AuthorizationProvider {
  return kitDelegated(options);
}
