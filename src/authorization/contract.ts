/**
 * Authorization contract of the query and admin API (ADR 0007). Answers: "Can this principal
 * perform this action on this resource?"
 *
 * Every `/api/*` route consults the {@link AuthorizationProvider} with one {@link EventsAction}
 * and the {@link EventsResource} it targets (`{ type, project, id? }`). Viewer tokens (ADR 0008)
 * never reach the provider: their grant decides alone. Ships `none` / `roles` / `delegated`
 * implementations (the kit's, with this product's actions).
 *
 * @module
 */

import {
  defineActions,
  type AuthorizationProvider as KitAuthorizationProvider,
  type AuthorizeInput as KitAuthorizeInput,
} from "@xtandard/kit/authorization";

const ACTIONS = defineActions({
  all: [
    "events:read",
    "persons:read",
    "persons:write",
    "persons:export",
    "export:run",
    "projects:read",
    "projects:write",
    "projects:delete",
    "keys:read",
    "keys:write",
    "viewer-token:create",
    "cohorts:write",
  ],
  mutating: [
    "persons:write",
    "projects:write",
    "projects:delete",
    "keys:write",
    "viewer-token:create",
    "cohorts:write",
  ],
});

/** Every authorizable action of the API. */
export type EventsAction = (typeof ACTIONS.ALL_ACTIONS)[number];

/** What a resource is. */
export type EventsResourceType =
  | "project"
  | "events"
  | "person"
  | "group"
  | "export"
  | "key"
  | "viewer-token"
  | "cohort";

/**
 * The resource an action targets: its type, the project (absent only on `GET /api/projects` and
 * `POST /api/projects`) and the record id when the route names one (person, group, write key).
 */
export interface EventsResource {
  type: EventsResourceType;
  project?: string;
  id?: string;
}

/** Input passed to {@link AuthorizationProvider.authorize}. */
export type AuthorizeInput = KitAuthorizeInput<EventsAction, EventsResource>;

/** Decides whether an action is permitted. */
export type AuthorizationProvider = KitAuthorizationProvider<EventsAction, EventsResource>;

/** Every action, in a stable order (role presets, docs, the UI's `allowed`). */
export const ALL_ACTIONS: readonly EventsAction[] = ACTIONS.ALL_ACTIONS;

/**
 * Actions a readonly panel blocks (423): deleting persons, writing projects and keys, minting
 * viewer tokens. Ingest is never blocked by the panel's `readonly` (only by the engine's).
 */
export const MUTATING_ACTIONS: ReadonlySet<EventsAction> = ACTIONS.MUTATING_ACTIONS;

/** True if the action is blocked by a readonly panel. */
export const isMutatingAction = (action: EventsAction): boolean => ACTIONS.isMutatingAction(action);
