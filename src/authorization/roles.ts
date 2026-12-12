/**
 * Role-based {@link AuthorizationProvider}: each panel role maps to the {@link EventsAction}s it
 * grants; an action is allowed when any of the principal's roles grants it. These are **panel
 * operator** roles (what `basicAuth` users carry).
 *
 * Without a `policy`, {@link DEFAULT_ROLE_POLICY} applies:
 *
 * | Role      | Grants                                                                          |
 * | --------- | ------------------------------------------------------------------------------- |
 * | `viewer`  | reports, events, persons, accounts, projects and keys (read-only)               |
 * | `analyst` | viewer + exports, minting viewer tokens and saving cohorts (`cohorts:write`)     |
 * | `admin`   | `"*"`: everything (deleting persons, projects and write keys included)          |
 *
 * `readonly` denies every mutating action regardless of role.
 *
 * @module
 */

import {
  rolesAuthorization as kitRoles,
  type RolePolicy as KitRolePolicy,
} from "@xtandard/kit/authorization/roles";
import {
  ALL_ACTIONS,
  isMutatingAction,
  type AuthorizationProvider,
  type EventsAction,
  type EventsResource,
} from "./contract.ts";

export { ALL_ACTIONS };

/** The read actions (`*:read`). */
export const READ_ACTIONS: readonly EventsAction[] = [
  "events:read",
  "persons:read",
  "projects:read",
  "keys:read",
];

/** A role policy: each role maps to an explicit action list or the `"*"` wildcard. */
export type RolePolicy = KitRolePolicy<EventsAction>;

/** Reports, events, persons, accounts, projects and keys, read-only. */
export const VIEWER_ACTIONS: readonly EventsAction[] = READ_ACTIONS;

/** Viewer + exports, viewer tokens and saved cohorts. */
export const ANALYST_ACTIONS: readonly EventsAction[] = [
  ...READ_ACTIONS,
  "persons:export",
  "export:run",
  "viewer-token:create",
  "cohorts:write",
];

/** The default role policy (see the module table). */
export const DEFAULT_ROLE_POLICY: RolePolicy = {
  viewer: VIEWER_ACTIONS,
  analyst: ANALYST_ACTIONS,
  admin: "*",
};

/** Options for {@link rolesAuthorization}. */
export interface RolesAuthorizationOptions {
  /** Role → granted actions (`"*"` = all). Default {@link DEFAULT_ROLE_POLICY}. */
  policy?: RolePolicy;
  /** Deny every mutating action regardless of roles. Default `false`. */
  readonly?: boolean;
}

/**
 * Create a role-based {@link AuthorizationProvider}. Order: readonly + mutating → deny; no
 * principal → deny; any role grants the action → allow; else deny.
 *
 * @example
 * ```ts
 * import { rolesAuthorization } from "@xtandard/events/authorization/roles";
 *
 * rolesAuthorization(); // viewer / analyst / admin
 * rolesAuthorization({ policy: { support: ["persons:read", "persons:write"] } });
 * ```
 */
export function rolesAuthorization(options: RolesAuthorizationOptions = {}): AuthorizationProvider {
  return kitRoles<EventsAction, EventsResource>({
    policy: options.policy ?? DEFAULT_ROLE_POLICY,
    actions: { isMutatingAction },
    readonly: options.readonly,
  });
}
