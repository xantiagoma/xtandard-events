/**
 * The "no authorization" {@link AuthorizationProvider}: every action is allowed, whoever asks.
 *
 * Right for embedded usage and local development where the API is not exposed to untrusted
 * callers (commonly with `noAuth()`). Never for a network-exposed panel: use
 * `rolesAuthorization()` or a delegated provider.
 *
 * @module
 */

import { noAuthorization as kitNoAuthorization } from "@xtandard/kit/authorization/none";
import type { AuthorizationProvider } from "./contract.ts";

/**
 * Create an {@link AuthorizationProvider} that authorizes everything.
 *
 * @example
 * ```ts
 * import { noAuthorization } from "@xtandard/events/authorization/none";
 *
 * createFetchHandler({ events, authorization: noAuthorization() });
 * ```
 */
export function noAuthorization(): AuthorizationProvider {
  return kitNoAuthorization();
}
