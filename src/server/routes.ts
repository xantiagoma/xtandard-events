/**
 * The query and admin API (ADR 0007): the route table on the kit's declarative router
 * (`@xtandard/kit/server/router`), wired to authentication, viewer tokens (ADR 0008),
 * authorization, the panel's readonly switch (423) and valibot body validation. Returns `null`
 * for non-API paths so the panel falls through to static assets / the SPA.
 *
 * Every route is one entry of {@link API_ROUTES}: method, path, action, resource
 * (`{ type, project, id? }`) and handler; the OpenAPI document is generated from the same table.
 *
 * **Viewer tokens.** A `Bearer evt_…` request is a viewer: the token's grant decides alone (the
 * host's provider is never consulted), only the token's project is reachable, and a token with a
 * `group` is force-scoped to that account: reports and event lists get `groupId = group` added to
 * their `where`, retention cohorts start at the account's first activity, person lists are that
 * account's members, account lists that account.
 *
 * The actor of every write is the authenticated principal.
 *
 * @module
 */

import { durationToMs, ValidationError, type Actor, type Duration } from "@xtandard/kit/util";
import {
  error,
  intParam,
  json,
  mapError as kitMapError,
  type ErrorMap,
} from "@xtandard/kit/server";
import { noContent } from "@xtandard/kit/server";
import {
  createRouter,
  type Call as KitCall,
  type Route,
  type RouteMethod as KitRouteMethod,
  type RouteQueryParam as KitRouteQueryParam,
  type RouteSpec as KitRouteSpec,
  type Router,
} from "@xtandard/kit/server/router";
import type { TokenSecret } from "@xtandard/kit/tokens";
import type { AuthProvider, Principal } from "../auth/contract.ts";
import {
  ALL_ACTIONS,
  isMutatingAction,
  type AuthorizationProvider,
  type EventsAction,
  type EventsResource,
  type EventsResourceType,
} from "../authorization/contract.ts";
import { personExportJson, toNdjson } from "../engine.ts";
import { NotFoundError, UnknownProjectError, UnsupportedError } from "../errors.ts";
import type { EventType, Group, Person, Project } from "../schema.ts";
import type { Cohort } from "../cohorts.ts";
import type {
  CohortFilter,
  EventListQuery,
  EventStoreCapabilities,
  FunnelQuery,
  FunnelStep,
  PathsQuery,
  RetentionQuery,
  TrendsQuery,
  Where,
} from "../store/contract.ts";
import {
  createViewerToken,
  DEFAULT_VIEWER_ACTIONS,
  VIEWER_GRANTABLE_ACTIONS,
  VIEWER_TOKEN_PREFIX,
  verifyViewerToken,
} from "../viewer.ts";
import { experimentReport, type FunnelRunner } from "../bridges/flags.ts";
import type { AnyEvents } from "./ingest.ts";
import {
  cohortPreviewBodySchema,
  createCohortBodySchema,
  createKeyBodySchema,
  createProjectBodySchema,
  updateCohortBodySchema,
  experimentBodySchema,
  reportBodySchema,
  updateProjectBodySchema,
  viewerTokenBodySchema,
} from "./validation.ts";

/** Viewer-token settings of a panel (ADR 0008). */
export interface ViewerOptions {
  /** The HMAC secret (or a rotation list: the first signs, all verify). */
  secret: TokenSecret;
  /**
   * What a token that names no `allow` may do. Default `["events:read"]`. Only
   * `events:read` and `persons:read` are grantable.
   */
  allow?: EventsAction[];
  /**
   * The longest `expiresIn` `POST …/viewer-tokens` accepts (a duration such as `"7d"`, or ms);
   * above it the request is a `400`. Default {@link DEFAULT_VIEWER_MAX_EXPIRES_IN} (30 days).
   * Tokens can't be revoked one by one (only by rotating the secret), so keep it short.
   */
  maxExpiresIn?: Duration;
}

/** The default `viewer.maxExpiresIn`: 30 days. */
export const DEFAULT_VIEWER_MAX_EXPIRES_IN: Duration = "30d";

/** Everything the API router needs. */
export interface ApiContext {
  events: AnyEvents;
  authorization: AuthorizationProvider;
  title: string;
  logoUrl?: string;
  basePath: string;
  /** The panel's readonly switch (admin mutations only; never ingest). */
  readonly: boolean;
  viewer: ViewerOptions | null;
  /** The document served at `/api/openapi.json`. */
  openapi?: () => Record<string, unknown>;
}

/** A verified viewer token, as the router hands it to handlers. */
export interface ViewerGrant {
  project: string;
  group: string | null;
  allow: ReadonlySet<EventsAction>;
  /** Unix epoch ms. */
  expiresAt: number;
}

/** `GET /config` (and `/api/config`): the SPA bootstrap. */
export interface PanelConfig {
  title: string;
  logoUrl?: string;
  basePath: string;
  /** The panel blocks admin mutations (423). */
  readonly: boolean;
  authenticated: boolean;
  /** The caller; `null` when not authenticated. */
  principal: { id: string; name?: string; email?: string; roles?: string[] } | null;
  /** The actions the caller may perform (mutating ones left out when readonly). */
  allowed: EventsAction[];
  /** Set for a viewer-token caller (widget mode): its scope. */
  viewer: { project: string; group?: string; expiresAt: string } | null;
  /** Projects the caller can read (a viewer: its own), with their report time zone. */
  projects: { id: string; name: string; timezone: string }[];
  /** The event store's capabilities (the UI hides what the store can't do). */
  capabilities: EventStoreCapabilities;
  /** Whether the panel mints viewer tokens (`viewer.secret` is set). */
  viewerTokens: boolean;
}

/** Route tags (OpenAPI grouping). */
export type RouteTag =
  | "panel"
  | "reports"
  | "cohorts"
  | "events"
  | "persons"
  | "groups"
  | "projects"
  | "keys";

/** HTTP methods the router serves. */
export type RouteMethod = KitRouteMethod;
/** A query parameter a route documents. */
export type RouteQueryParam = KitRouteQueryParam;
/** The documented shape of one route (consumed by the OpenAPI builder). */
export type RouteSpec = KitRouteSpec<EventsAction, RouteTag>;

type Call = KitCall<ApiContext, ViewerGrant>;
type ApiRoute = Route<EventsAction, EventsResource, ApiContext, ViewerGrant, RouteTag>;

// ─── Helpers ────────────────────────────────────────────────────────────────────────────────

/** The actor of a write: the authenticated principal. */
function actorOf(c: Call): Actor | null {
  const p = c.principal;
  if (!p) return null;
  return {
    id: p.id,
    type: "user",
    ...(p.name !== undefined ? { name: p.name } : {}),
    ...(p.email !== undefined ? { email: p.email } : {}),
  };
}

const projectOf = (c: Call): string => c.params.project!;

/** The resource of a project-scoped route. */
const res =
  (type: EventsResourceType, idParam?: string) =>
  (c: Call): EventsResource => ({
    type,
    project: projectOf(c),
    ...(idParam && c.params[idParam] !== undefined ? { id: c.params[idParam] } : {}),
  });

const queryOf = (c: Call, name: string): string | undefined => c.query.get(name) || undefined;

/** A time query param: epoch ms when numeric, else the ISO string (the engine validates it). */
const timeOf = (c: Call, name: string): number | string | undefined => {
  const raw = queryOf(c, name);
  if (raw === undefined) return undefined;
  return /^-?\d+$/.test(raw) ? Number(raw) : raw;
};

/** `?where=` — a JSON-encoded `ColumnFilter[]`. */
function whereOf(c: Call): Where | undefined {
  const raw = queryOf(c, "where");
  if (raw === undefined) return undefined;
  try {
    return JSON.parse(raw) as Where;
  } catch {
    throw new ValidationError([{ path: "where", message: "must be a JSON array of filters" }]);
  }
}

/** The `groupId = group` filter a group-scoped viewer gets on every report and list. */
export const groupFilter = (group: string): Where[number] => ({
  field: "groupId",
  filter: { kind: "text", operator: "eq", value: group },
});

/** The viewer's account, or `null` (host principals and project-wide tokens). */
const scopedGroup = (c: Call): string | null => c.scoped?.group ?? null;

/** `where` plus the viewer's account filter (when group-scoped). */
function scopedWhere(c: Call, where: unknown): Where | undefined {
  const group = scopedGroup(c);
  if (group === null) return where as Where | undefined;
  const list = where === undefined ? [] : Array.isArray(where) ? (where as Where) : null;
  if (list === null) {
    throw new ValidationError([{ path: "where", message: "must be an array of filters" }]);
  }
  return [...list, groupFilter(group)];
}

async function requireProject(c: Call): Promise<Project> {
  const project = await c.ctx.events.projects.get(projectOf(c));
  if (!project) throw new UnknownProjectError(projectOf(c));
  return project;
}

/** The event-list query of `GET …/events` (and timelines). */
function eventListOf(c: Call, extra: Partial<EventListQuery> = {}): EventListQuery {
  const events = c.query.getAll("event").filter(Boolean);
  const types = c.query.getAll("type").filter(Boolean) as EventType[];
  const limit = intParam(c.query.get("limit"), { name: "limit" });
  const from = timeOf(c, "from");
  const to = timeOf(c, "to");
  const cursor = queryOf(c, "cursor");
  const after = c.query.get("after"); // "" = start from now
  const where = scopedWhere(c, whereOf(c));
  const q: EventListQuery = {
    project: projectOf(c),
    ...(events.length ? { events } : {}),
    ...(types.length ? { types } : {}),
    ...(queryOf(c, "personId") ? { personId: queryOf(c, "personId")! } : {}),
    ...(queryOf(c, "groupId") ? { groupId: queryOf(c, "groupId")! } : {}),
    ...(queryOf(c, "distinctId") ? { distinctId: queryOf(c, "distinctId")! } : {}),
    ...(from !== undefined ? { from } : {}),
    ...(to !== undefined ? { to } : {}),
    ...(cursor !== undefined ? { cursor } : {}),
    ...(after !== null ? { after } : {}),
    ...(limit !== undefined ? { limit } : {}),
    ...(where ? { where } : {}),
    ...(c.query.get("includeBots") === "true" ? { includeBots: true } : {}),
    ...extra,
  };
  return q;
}

/** A person, unless a group-scoped viewer can't see it (not a member of its account). */
async function visiblePerson(c: Call): Promise<Person> {
  const person = await c.ctx.events.persons.get(projectOf(c), c.params.id!);
  const group = scopedGroup(c);
  if (!person || (group !== null && !person.groups.includes(group))) {
    throw new NotFoundError(`Person ${JSON.stringify(c.params.id)} not found`);
  }
  // A group-scoped viewer never learns the person's other accounts.
  return group === null ? person : { ...person, groups: [group] };
}

async function visibleGroup(c: Call): Promise<Group> {
  const id = c.params.id!;
  const group = scopedGroup(c);
  const found =
    group !== null && group !== id ? null : await c.ctx.events.groups.get(projectOf(c), id);
  if (!found) throw new NotFoundError(`Account ${JSON.stringify(id)} not found`);
  return found;
}

/** Property keys as filter fields (`properties.<key>`), whatever the store returns. */
const asField = (key: string): string =>
  /^(properties|context|traits)\./.test(key) ? key : `properties.${key}`;

const EMPTY_PAGE = { items: [], next: null };

/** The resource every action is evaluated on for the bootstrap's `allowed` list. */
const COLLECTION: Record<EventsAction, EventsResource> = {
  "events:read": { type: "events" },
  "persons:read": { type: "person" },
  "persons:write": { type: "person" },
  "persons:export": { type: "person" },
  "export:run": { type: "export" },
  "projects:read": { type: "project" },
  "projects:write": { type: "project" },
  "projects:delete": { type: "project" },
  "keys:read": { type: "key" },
  "keys:write": { type: "key" },
  "viewer-token:create": { type: "viewer-token" },
  "cohorts:write": { type: "cohort" },
};

/** Whether the caller may also perform `action` on this route's project (a second check). */
async function can(c: Call, action: EventsAction): Promise<boolean> {
  const resource: EventsResource = { type: "events", project: projectOf(c) };
  if (c.scoped) return viewerAllows(c.scoped, action, resource);
  if (!c.principal) return false;
  return c.ctx.authorization.authorize({
    principal: c.principal,
    action,
    resource,
    request: c.request,
  });
}

/** A saved cohort of the route's project, or 404. */
async function requireCohort(c: Call): Promise<Cohort> {
  const cohort = await c.ctx.events.cohorts.get(projectOf(c), c.params.id!);
  if (!cohort) throw new NotFoundError(`Cohort ${JSON.stringify(c.params.id)} not found`);
  return cohort;
}

/** `{ items, next, size }` of a cohort (a group-scoped viewer: its account's members only). */
async function cohortPage(
  c: Call,
  cohort: string | CohortFilter,
  options: { asOf?: number | string; cursor?: string; limit?: number },
): Promise<{ items: string[]; next: string | null; size: number }> {
  const { cohorts } = c.ctx.events;
  const group = scopedGroup(c);
  const scope = {
    ...(options.asOf !== undefined ? { asOf: options.asOf } : {}),
    ...(group !== null ? { groupId: group } : {}),
  };
  const [page, size] = await Promise.all([
    cohorts.members(projectOf(c), cohort, {
      ...scope,
      ...(options.cursor !== undefined ? { cursor: options.cursor } : {}),
      ...(options.limit !== undefined ? { limit: options.limit } : {}),
    }),
    cohorts.count(projectOf(c), cohort, scope),
  ]);
  return { ...page, size };
}

/** What a viewer grant allows (ADR 0008): its actions, on its project only. */
export function viewerAllows(
  grant: ViewerGrant,
  action: EventsAction,
  resource: EventsResource,
): boolean {
  return grant.allow.has(action) && resource.project === grant.project;
}

async function panelConfig(c: Call): Promise<PanelConfig> {
  const { ctx, principal, scoped, request } = c;
  const allowed: EventsAction[] = [];
  let projects: { id: string; name: string; timezone: string }[] = [];
  if (scoped) {
    for (const action of ALL_ACTIONS) {
      if (scoped.allow.has(action) && !(ctx.readonly && isMutatingAction(action))) {
        allowed.push(action);
      }
    }
    const project = await ctx.events.projects.get(scoped.project);
    projects = project ? [{ id: project.id, name: project.name, timezone: project.timezone }] : [];
  } else if (principal) {
    const decisions = await Promise.all(
      ALL_ACTIONS.map((action) =>
        ctx.readonly && isMutatingAction(action)
          ? false
          : ctx.authorization.authorize({
              principal,
              action,
              resource: COLLECTION[action],
              request,
            }),
      ),
    );
    ALL_ACTIONS.forEach((action, i) => decisions[i] && allowed.push(action));
    const all = await ctx.events.projects.list();
    const readable = await Promise.all(
      all.map((p) =>
        ctx.authorization.authorize({
          principal,
          action: "events:read",
          resource: { type: "project", project: p.id },
          request,
        }),
      ),
    );
    projects = all
      .filter((_, i) => readable[i])
      .map((p) => ({ id: p.id, name: p.name, timezone: p.timezone }));
  }
  return {
    title: ctx.title,
    ...(ctx.logoUrl !== undefined ? { logoUrl: ctx.logoUrl } : {}),
    basePath: ctx.basePath,
    readonly: ctx.readonly,
    authenticated: principal !== null,
    principal: principal
      ? {
          id: principal.id,
          ...(principal.name !== undefined ? { name: principal.name } : {}),
          ...(principal.email !== undefined ? { email: principal.email } : {}),
          ...(principal.roles !== undefined ? { roles: principal.roles } : {}),
        }
      : null,
    allowed,
    viewer: scoped
      ? {
          project: scoped.project,
          ...(scoped.group !== null ? { group: scoped.group } : {}),
          expiresAt: new Date(scoped.expiresAt).toISOString(),
        }
      : null,
    projects,
    capabilities: ctx.events.capabilities,
    viewerTokens: ctx.viewer !== null,
  };
}

const EVENT_LIST_QUERY: RouteQueryParam[] = [
  { name: "cursor", type: "string", description: "Next page (older events) from `next`." },
  {
    name: "after",
    type: "string",
    description:
      'Live stream: events received after this cursor, oldest first (`""` starts from now; poll with `next`).',
  },
  { name: "limit", type: "integer", description: "Default 50, max 500." },
  { name: "event", type: "string", description: "Only these event names (repeatable)." },
  { name: "type", type: "string", description: "Only these call types (repeatable)." },
  { name: "personId", type: "string", description: "A person's timeline." },
  { name: "groupId", type: "string", description: "An account's events." },
  { name: "distinctId", type: "string", description: "One distinct id's events." },
  { name: "from", type: "string", description: "ISO-8601 or epoch ms, inclusive." },
  { name: "to", type: "string", description: "ISO-8601 or epoch ms, exclusive." },
  { name: "where", type: "string", description: "JSON-encoded `ColumnFilter[]`." },
  { name: "includeBots", type: "string", description: "`true` to include kept bot events." },
];

const PAGE_QUERY: RouteQueryParam[] = [
  { name: "cursor", type: "string", description: "From the previous page's `next`." },
  { name: "limit", type: "integer", description: "Default 50, max 200." },
];

// ─── Routes ─────────────────────────────────────────────────────────────────────────────────

const report =
  (kind: "trends" | "funnel" | "retention" | "paths") =>
  async (c: Call): Promise<Response> => {
    const body = await c.body(reportBodySchema);
    const { project: _ignored, ...rest } = body;
    const where = scopedWhere(c, rest.where);
    const q: Record<string, unknown> = {
      ...rest,
      project: projectOf(c),
      ...(where ? { where } : {}),
    };
    const { query } = c.ctx.events;
    if (kind === "trends") return json(await query.trends(q as unknown as TrendsQuery));
    if (kind === "funnel") return json(await query.funnel(q as unknown as FunnelQuery));
    if (kind === "paths") return json(await query.paths(q as unknown as PathsQuery));
    // A group-scoped cohort starts at the account's first activity (person `firstSeen` is global).
    const retention = (scopedGroup(c) !== null && q.startEvent === undefined
      ? { ...q, startEvent: "$any" }
      : q) as unknown as RetentionQuery;
    return json(await query.retention(retention));
  };

const ROUTES: ApiRoute[] = [
  // --- Panel ----------------------------------------------------------------------------------
  {
    method: "GET",
    path: "/healthcheck",
    operationId: "healthcheck",
    summary: "Liveness probe",
    tag: "panel",
    response: { status: 200, schema: "Health", description: "Alive" },
    handle: () => json({ ok: true }),
  },
  {
    method: "GET",
    path: "/api/openapi.json",
    operationId: "getOpenApi",
    summary: "This OpenAPI 3.1 document",
    tag: "panel",
    response: { status: 200, schema: { type: "object" }, description: "OpenAPI 3.1" },
    handle: (c) => json(c.ctx.openapi?.() ?? {}),
  },

  // --- Projects -------------------------------------------------------------------------------
  {
    method: "GET",
    path: "/api/projects",
    operationId: "listProjects",
    summary: "Every project (stored and declared in code)",
    tag: "projects",
    action: "projects:read",
    resource: () => ({ type: "project" }),
    response: { status: 200, schema: "ProjectList", description: "Projects" },
    handle: async (c) => json({ projects: await c.ctx.events.projects.list() }),
  },
  {
    method: "POST",
    path: "/api/projects",
    operationId: "createProject",
    summary: "Create a project",
    tag: "projects",
    action: "projects:write",
    resource: () => ({ type: "project" }),
    body: "CreateProject",
    response: { status: 201, schema: "Project", description: "The new project" },
    async handle(c) {
      const body = await c.body(createProjectBodySchema);
      return json(await c.ctx.events.projects.create(body, { actor: actorOf(c) }), 201);
    },
  },
  {
    method: "GET",
    path: "/api/projects/:project",
    operationId: "getProject",
    summary: "A project",
    tag: "projects",
    action: "projects:read",
    resource: res("project"),
    response: { status: 200, schema: "Project", description: "Project" },
    handle: async (c) => json(await requireProject(c)),
  },
  {
    method: "PATCH",
    path: "/api/projects/:project",
    operationId: "updateProject",
    summary: "Rename a project or change its IP / bot modes",
    tag: "projects",
    action: "projects:write",
    resource: res("project"),
    body: "UpdateProject",
    response: { status: 200, schema: "Project", description: "The updated project" },
    async handle(c) {
      const body = await c.body(updateProjectBodySchema);
      return json(await c.ctx.events.projects.update(projectOf(c), body, { actor: actorOf(c) }));
    },
  },
  {
    method: "DELETE",
    path: "/api/projects/:project",
    operationId: "deleteProject",
    summary: "Delete a project, its write keys and ALL its events and persons",
    tag: "projects",
    action: "projects:delete",
    resource: res("project"),
    response: { status: 204, description: "Deleted" },
    async handle(c) {
      await c.ctx.events.projects.delete(projectOf(c), { actor: actorOf(c) });
      return noContent();
    },
  },
  {
    method: "GET",
    path: "/api/projects/:project/keys",
    operationId: "listKeys",
    summary: "A project's write keys (revoked ones included)",
    tag: "keys",
    action: "keys:read",
    resource: res("key"),
    response: { status: 200, schema: "WriteKeyList", description: "Write keys" },
    async handle(c) {
      await requireProject(c);
      return json({ keys: await c.ctx.events.keys.list(projectOf(c)) });
    },
  },
  {
    method: "POST",
    path: "/api/projects/:project/keys",
    operationId: "createKey",
    summary: "Create a write key",
    tag: "keys",
    action: "keys:write",
    resource: res("key"),
    body: "CreateKey",
    bodyRequired: false,
    response: { status: 201, schema: "WriteKey", description: "The new write key" },
    async handle(c) {
      const body = await c.body(createKeyBodySchema);
      return json(await c.ctx.events.keys.create(projectOf(c), body, { actor: actorOf(c) }), 201);
    },
  },
  {
    method: "DELETE",
    path: "/api/projects/:project/keys/:key",
    operationId: "revokeKey",
    summary: "Revoke a write key (idempotent; ingest with it answers 401)",
    tag: "keys",
    action: "keys:write",
    resource: res("key", "key"),
    response: { status: 200, schema: "WriteKey", description: "The revoked key" },
    async handle(c) {
      const keys = await c.ctx.events.keys.list(projectOf(c));
      if (!keys.some((k) => k.key === c.params.key)) throw new NotFoundError("Write key not found");
      return json(await c.ctx.events.keys.revoke(c.params.key!, { actor: actorOf(c) }));
    },
  },
  {
    method: "POST",
    path: "/api/projects/:project/viewer-tokens",
    operationId: "createViewerToken",
    summary: "Mint a viewer token (evt_…) for the widget, scoped to this project (and an account)",
    description:
      "The minter can only delegate actions it holds itself on the project. `501` when the panel has no `viewer.secret`.",
    tag: "projects",
    action: "viewer-token:create",
    resource: res("viewer-token"),
    body: "CreateViewerToken",
    bodyRequired: false,
    response: { status: 201, schema: "ViewerToken", description: "The token" },
    async handle(c) {
      const viewer = c.ctx.viewer;
      if (!viewer) {
        throw new UnsupportedError("Viewer tokens are not enabled (set `viewer.secret`).");
      }
      const body = await c.body(viewerTokenBodySchema);
      const project = (await requireProject(c)).id;
      const allow = (body.allow ?? viewer.allow ?? [...DEFAULT_VIEWER_ACTIONS]) as EventsAction[];
      const bad = allow.filter((a) => !VIEWER_GRANTABLE_ACTIONS.includes(a));
      if (bad.length) {
        throw new ValidationError([
          {
            path: "allow",
            message: `cannot grant ${bad.join(", ")} (grantable: ${VIEWER_GRANTABLE_ACTIONS.join(", ")})`,
          },
        ]);
      }
      let expiresInMs = 3_600_000;
      if (body.expiresIn !== undefined) {
        try {
          expiresInMs = durationToMs(body.expiresIn as never);
          if (!(expiresInMs > 0)) throw new Error("non-positive");
        } catch {
          throw new ValidationError([
            { path: "expiresIn", message: 'must be a duration like "1h" or "7d"' },
          ]);
        }
        const max = viewer.maxExpiresIn ?? DEFAULT_VIEWER_MAX_EXPIRES_IN;
        if (expiresInMs > durationToMs(max)) {
          throw new ValidationError([
            { path: "expiresIn", message: `must be at most ${String(max)} (viewer.maxExpiresIn)` },
          ]);
        }
      }
      // A minter can only delegate what it holds itself.
      if (c.principal && !c.scoped) {
        for (const action of allow) {
          const ok = await c.ctx.authorization.authorize({
            principal: c.principal,
            action,
            resource: { type: action === "events:read" ? "events" : "person", project },
            request: c.request,
          });
          if (!ok) return error(403, "Forbidden", { action });
        }
      }
      const token = await createViewerToken(viewer.secret, {
        project,
        ...(body.group !== undefined ? { group: body.group } : {}),
        allow,
        expiresIn: expiresInMs,
      });
      return json(
        {
          token,
          project,
          ...(body.group !== undefined ? { group: body.group } : {}),
          allow,
          expiresAt: new Date(Date.now() + expiresInMs).toISOString(),
        },
        201,
      );
    },
  },

  // --- Reports --------------------------------------------------------------------------------
  {
    method: "POST",
    path: "/api/projects/:project/trends",
    operationId: "trends",
    summary: "Trends: totals, uniques or sums per day / week, with breakdowns",
    tag: "reports",
    action: "events:read",
    resource: res("events"),
    body: "TrendsQuery",
    response: { status: 200, schema: "TrendsResult", description: "Lines" },
    handle: report("trends"),
  },
  {
    method: "POST",
    path: "/api/projects/:project/funnel",
    operationId: "funnel",
    summary: "Funnel: conversion through 2–6 ordered steps within a window",
    tag: "reports",
    action: "events:read",
    resource: res("events"),
    body: "FunnelQuery",
    response: { status: 200, schema: "FunnelResult", description: "Steps" },
    handle: report("funnel"),
  },
  {
    method: "POST",
    path: "/api/projects/:project/retention",
    operationId: "retention",
    summary: "Retention: cohorts by first activity and their return per period",
    tag: "reports",
    action: "events:read",
    resource: res("events"),
    body: "RetentionQuery",
    response: { status: 200, schema: "RetentionResult", description: "Cohorts" },
    handle: report("retention"),
  },
  {
    method: "POST",
    path: "/api/projects/:project/paths",
    operationId: "paths",
    summary: "Paths: the top events after a start event, before an end event, or from the first",
    tag: "reports",
    action: "events:read",
    resource: res("events"),
    body: "PathsQuery",
    response: { status: 200, schema: "PathsResult", description: "Nodes and links" },
    handle: report("paths"),
  },

  // --- Cohorts (ADR 0016) ---------------------------------------------------------------------
  {
    method: "GET",
    path: "/api/projects/:project/cohorts",
    operationId: "listCohorts",
    summary: "A project's saved cohorts, by name",
    tag: "cohorts",
    action: "events:read",
    resource: res("cohort"),
    response: { status: 200, schema: "CohortList", description: "Saved cohorts" },
    async handle(c) {
      await requireProject(c);
      return json({ cohorts: await c.ctx.events.cohorts.list(projectOf(c)) });
    },
  },
  {
    method: "POST",
    path: "/api/projects/:project/cohorts",
    operationId: "createCohort",
    summary: "Save a cohort",
    tag: "cohorts",
    action: "cohorts:write",
    resource: res("cohort"),
    body: "CreateCohort",
    response: { status: 201, schema: "Cohort", description: "The new cohort" },
    async handle(c) {
      const body = await c.body(createCohortBodySchema);
      const input = { ...body, filter: body.filter as unknown as CohortFilter };
      return json(
        await c.ctx.events.cohorts.create(projectOf(c), input, { actor: actorOf(c) }),
        201,
      );
    },
  },
  {
    method: "POST",
    path: "/api/projects/:project/cohorts/preview",
    operationId: "previewCohort",
    summary:
      "The size of an unsaved cohort filter, and its first page of members with `persons:read`",
    tag: "cohorts",
    action: "events:read",
    resource: res("cohort"),
    body: "CohortPreview",
    response: { status: 200, schema: "CohortMembers", description: "Size (and members)" },
    async handle(c) {
      const body = await c.body(cohortPreviewBodySchema);
      const filter = body.filter as unknown as CohortFilter;
      if (!(await can(c, "persons:read"))) {
        const group = scopedGroup(c);
        const size = await c.ctx.events.cohorts.count(projectOf(c), filter, {
          ...(body.asOf !== undefined ? { asOf: body.asOf } : {}),
          ...(group !== null ? { groupId: group } : {}),
        });
        return json({ items: [], next: null, size });
      }
      return json(await cohortPage(c, filter, body));
    },
  },
  {
    method: "GET",
    path: "/api/projects/:project/cohorts/:id",
    operationId: "getCohort",
    summary: "A saved cohort",
    tag: "cohorts",
    action: "events:read",
    resource: res("cohort", "id"),
    response: { status: 200, schema: "Cohort", description: "The cohort" },
    handle: async (c) => json(await requireCohort(c)),
  },
  {
    method: "PATCH",
    path: "/api/projects/:project/cohorts/:id",
    operationId: "updateCohort",
    summary: "Rename a cohort or change its filter",
    tag: "cohorts",
    action: "cohorts:write",
    resource: res("cohort", "id"),
    body: "UpdateCohort",
    response: { status: 200, schema: "Cohort", description: "The updated cohort" },
    async handle(c) {
      const body = await c.body(updateCohortBodySchema);
      const { filter, ...rest } = body;
      const patch = { ...rest, ...(filter ? { filter: filter as unknown as CohortFilter } : {}) };
      return json(
        await c.ctx.events.cohorts.update(projectOf(c), c.params.id!, patch, {
          actor: actorOf(c),
        }),
      );
    },
  },
  {
    method: "DELETE",
    path: "/api/projects/:project/cohorts/:id",
    operationId: "deleteCohort",
    summary: "Delete a saved cohort (reports naming it then answer 404)",
    tag: "cohorts",
    action: "cohorts:write",
    resource: res("cohort", "id"),
    response: { status: 204, description: "Deleted" },
    async handle(c) {
      await c.ctx.events.cohorts.delete(projectOf(c), c.params.id!, { actor: actorOf(c) });
      return noContent();
    },
  },
  {
    method: "GET",
    path: "/api/projects/:project/cohorts/:id/members",
    operationId: "cohortMembers",
    summary: "A cohort's member person ids (by id, keyset-paged) and its size",
    tag: "cohorts",
    action: "persons:read",
    resource: res("cohort", "id"),
    query: [
      { name: "cursor", type: "string", description: "From the previous page's `next`." },
      { name: "limit", type: "integer", description: "Default 100, max 1000." },
      { name: "asOf", type: "string", description: "ISO-8601 or epoch ms. Default now." },
    ],
    response: { status: 200, schema: "CohortMembers", description: "Members and size" },
    async handle(c) {
      if (!(await can(c, "events:read"))) {
        return error(403, "Forbidden", { action: "events:read" });
      }
      await requireCohort(c);
      const limit = intParam(c.query.get("limit"), { name: "limit" });
      const asOf = timeOf(c, "asOf");
      const cursor = queryOf(c, "cursor");
      return json(
        await cohortPage(c, c.params.id!, {
          ...(asOf !== undefined ? { asOf } : {}),
          ...(cursor !== undefined ? { cursor } : {}),
          ...(limit !== undefined ? { limit } : {}),
        }),
      );
    },
  },
  {
    method: "POST",
    path: "/api/projects/:project/experiments",
    operationId: "experimentReport",
    summary:
      "Experiment readout of a flag: per-variant conversion, lift vs control, p-values, sample size",
    tag: "reports",
    action: "events:read",
    resource: res("events"),
    body: "ExperimentQuery",
    response: { status: 200, schema: "ExperimentReport", description: "Variants" },
    async handle(c) {
      const body = await c.body(experimentBodySchema);
      const { funnel } = c.ctx.events.query;
      // A group-scoped viewer reads its account's exposures and conversions only.
      const runner: FunnelRunner = {
        query: {
          funnel: (q) => {
            const where = scopedWhere(c, q.where);
            return funnel({ ...q, ...(where ? { where } : {}) });
          },
        },
      };
      const { conversion, ...rest } = body;
      return json(
        await experimentReport(runner, {
          ...rest,
          conversion: conversion as string | FunnelStep,
          project: projectOf(c),
        }),
      );
    },
  },

  // --- Events ---------------------------------------------------------------------------------
  {
    method: "GET",
    path: "/api/projects/:project/events",
    operationId: "listEvents",
    summary: "Events, newest first (or the live stream with `after`)",
    tag: "events",
    action: "events:read",
    resource: res("events"),
    query: EVENT_LIST_QUERY,
    response: { status: 200, schema: "EventPage", description: "A page of events" },
    handle: async (c) => json(await c.ctx.events.query.events(eventListOf(c))),
  },
  {
    method: "GET",
    path: "/api/projects/:project/event-names",
    operationId: "eventNames",
    summary: "Event names seen in the project, by volume (pickers)",
    tag: "events",
    action: "events:read",
    resource: res("events"),
    response: { status: 200, schema: "EventNameList", description: "Event names" },
    handle: async (c) => {
      const names = await c.ctx.events.query.eventNames(projectOf(c));
      // A group-scoped viewer gets the names only: the counts are project-wide (other accounts').
      if (scopedGroup(c) === null) return json({ events: names });
      return json({ events: names.map((n) => ({ ...n, count: 0, lastSeen: 0 })) });
    },
  },
  {
    method: "GET",
    path: "/api/projects/:project/property-keys",
    operationId: "propertyKeys",
    summary: "Property paths seen recently (`properties.<key>`), optionally for one event",
    tag: "events",
    action: "events:read",
    resource: res("events"),
    query: [{ name: "event", type: "string", description: "Only this event's properties." }],
    response: { status: 200, schema: "PropertyKeyList", description: "Property paths" },
    async handle(c) {
      // A group-scoped viewer samples its account's events only (others' property names stay hidden).
      const group = scopedGroup(c) ?? undefined;
      const keys = await c.ctx.events.query.propertyKeys(projectOf(c), queryOf(c, "event"), group);
      return json({ keys: [...new Set(keys.map(asField))].sort() });
    },
  },
  {
    method: "GET",
    path: "/api/projects/:project/catalog",
    operationId: "catalog",
    summary: "The tracking plan: declared event names and policies",
    tag: "events",
    action: "events:read",
    resource: res("events"),
    response: { status: 200, schema: "CatalogView", description: "Tracking plan" },
    async handle(c) {
      await requireProject(c);
      const catalog = c.ctx.events.catalog as
        | { names: readonly string[]; unknown: string; onViolation: string }
        | undefined;
      return json({
        events: (catalog?.names ?? []).map((name) => ({ name })),
        unknown: catalog?.unknown ?? "allow",
        onViolation: catalog?.onViolation ?? "allow",
      });
    },
  },
  {
    method: "GET",
    path: "/api/projects/:project/export",
    operationId: "exportEvents",
    summary: "Every event in range as NDJSON (streamed, oldest first, bots included)",
    tag: "events",
    action: "export:run",
    resource: res("export"),
    query: [
      { name: "from", type: "string", description: "ISO-8601 or epoch ms, inclusive." },
      { name: "to", type: "string", description: "ISO-8601 or epoch ms, exclusive." },
      {
        name: "format",
        type: "string",
        description:
          "`ndjson` (default) or `parquet` (stores with `capabilities.parquet`, e.g. DuckDB; 501 otherwise).",
      },
    ],
    response: {
      status: 200,
      description:
        "`application/x-ndjson`: one StoredEvent per line; with `format=parquet`, a Parquet file (`application/vnd.apache.parquet`)",
    },
    async handle(c) {
      const project = (await requireProject(c)).id;
      const from = timeOf(c, "from");
      const to = timeOf(c, "to");
      const format = c.query.get("format") ?? "ndjson";
      if (format !== "ndjson" && format !== "parquet") {
        throw new ValidationError([
          {
            path: "format",
            message: `must be "ndjson" or "parquet", got ${JSON.stringify(format)}`,
          },
        ]);
      }
      if (format === "parquet") {
        if (!c.ctx.events.capabilities.parquet) {
          throw new UnsupportedError("This event store has no Parquet export");
        }
        const file = await parquetExportFile(c.ctx.events, {
          project,
          ...(from !== undefined ? { from } : {}),
          ...(to !== undefined ? { to } : {}),
        });
        return new Response(file.stream, {
          headers: {
            "content-type": "application/vnd.apache.parquet",
            "content-length": String(file.size),
            "content-disposition": `attachment; filename="${project}-events.parquet"`,
            "cache-control": "no-store",
          },
        });
      }
      const stream = c.ctx.events.export({
        project,
        ...(from !== undefined ? { from } : {}),
        ...(to !== undefined ? { to } : {}),
      });
      return new Response(toNdjson(stream), {
        headers: {
          "content-type": "application/x-ndjson; charset=utf-8",
          "content-disposition": `attachment; filename="${project}-events.ndjson"`,
          "cache-control": "no-store",
        },
      });
    },
  },

  // --- Persons --------------------------------------------------------------------------------
  {
    method: "GET",
    path: "/api/projects/:project/persons",
    operationId: "listPersons",
    summary: "Persons by last seen (search ids, email, name; filter by account)",
    tag: "persons",
    action: "persons:read",
    resource: res("person"),
    query: [
      {
        name: "search",
        type: "string",
        description: "Substring of a distinct id or of the email / name traits.",
      },
      { name: "groupId", type: "string", description: "Only members of this account." },
      ...PAGE_QUERY,
    ],
    response: { status: 200, schema: "PersonPage", description: "A page of persons" },
    async handle(c) {
      const group = scopedGroup(c);
      const requested = queryOf(c, "groupId");
      if (group !== null && requested !== undefined && requested !== group) {
        return json(EMPTY_PAGE);
      }
      const groupId = group ?? requested;
      const search = queryOf(c, "search");
      const cursor = queryOf(c, "cursor");
      const limit = intParam(c.query.get("limit"), { name: "limit" });
      return json(
        await c.ctx.events.persons.list({
          project: projectOf(c),
          ...(search !== undefined ? { search } : {}),
          ...(groupId !== undefined ? { groupId } : {}),
          ...(cursor !== undefined ? { cursor } : {}),
          ...(limit !== undefined ? { limit } : {}),
        }),
      );
    },
  },
  {
    method: "GET",
    path: "/api/projects/:project/persons/:id",
    operationId: "getPerson",
    summary: "A person: distinct ids, traits, accounts, first / last seen",
    tag: "persons",
    action: "persons:read",
    resource: res("person", "id"),
    response: { status: 200, schema: "Person", description: "Person" },
    handle: async (c) => json(await visiblePerson(c)),
  },
  {
    method: "GET",
    path: "/api/projects/:project/persons/:id/events",
    operationId: "personEvents",
    summary: "A person's timeline (every distinct id mapped to it), newest first",
    tag: "persons",
    action: "persons:read",
    resource: res("person", "id"),
    query: EVENT_LIST_QUERY.filter((p) => !["personId", "after"].includes(p.name)),
    response: { status: 200, schema: "EventPage", description: "A page of events" },
    async handle(c) {
      const person = await visiblePerson(c);
      const { personId: _p, after: _a, ...q } = eventListOf(c);
      return json(await c.ctx.events.persons.timeline({ ...q, personId: person.id }));
    },
  },
  {
    method: "DELETE",
    path: "/api/projects/:project/persons/:id",
    operationId: "deletePerson",
    summary: "GDPR erase: the person's events (all its ids), identities and memberships",
    tag: "persons",
    action: "persons:write",
    resource: res("person", "id"),
    response: { status: 200, schema: "DeletePersonResult", description: "What was deleted" },
    handle: async (c) =>
      json(await c.ctx.events.persons.delete(projectOf(c), c.params.id!, { actor: actorOf(c) })),
  },
  {
    method: "GET",
    path: "/api/projects/:project/persons/:id/export",
    operationId: "exportPerson",
    summary: "GDPR access: the person, its accounts and all its events (JSON download)",
    tag: "persons",
    action: "persons:export",
    resource: res("person", "id"),
    response: { status: 200, schema: "PersonExport", description: "Everything about the person" },
    async handle(c) {
      const exported = await c.ctx.events.persons.export(projectOf(c), c.params.id!, {
        actor: actorOf(c),
      });
      // Streamed: the events are written as they are read, never buffered.
      return new Response(personExportJson(exported), {
        headers: {
          "content-type": "application/json; charset=utf-8",
          "content-disposition": `attachment; filename="person-${encodeURIComponent(c.params.id!)}.json"`,
          "cache-control": "no-store",
        },
      });
    },
  },

  // --- Accounts (groups) ----------------------------------------------------------------------
  {
    method: "GET",
    path: "/api/projects/:project/groups",
    operationId: "listGroups",
    summary: "Accounts (Segment groups) by last seen",
    tag: "groups",
    action: "persons:read",
    resource: res("group"),
    query: [
      { name: "search", type: "string", description: "Substring of the id or the name trait." },
      ...PAGE_QUERY,
    ],
    response: { status: 200, schema: "GroupPage", description: "A page of accounts" },
    async handle(c) {
      const group = scopedGroup(c);
      const search = queryOf(c, "search");
      if (group !== null) {
        const found = await c.ctx.events.groups.get(projectOf(c), group);
        const s = search?.toLowerCase();
        const matches =
          found &&
          (s === undefined ||
            found.id.toLowerCase().includes(s) ||
            String(found.traits.name ?? "")
              .toLowerCase()
              .includes(s));
        return json({ items: matches ? [found] : [], next: null });
      }
      const cursor = queryOf(c, "cursor");
      const limit = intParam(c.query.get("limit"), { name: "limit" });
      return json(
        await c.ctx.events.groups.list({
          project: projectOf(c),
          ...(search !== undefined ? { search } : {}),
          ...(cursor !== undefined ? { cursor } : {}),
          ...(limit !== undefined ? { limit } : {}),
        }),
      );
    },
  },
  {
    method: "GET",
    path: "/api/projects/:project/groups/:id",
    operationId: "getGroup",
    summary: "An account: traits, member count, first / last seen",
    tag: "groups",
    action: "persons:read",
    resource: res("group", "id"),
    response: { status: 200, schema: "Group", description: "Account" },
    handle: async (c) => json(await visibleGroup(c)),
  },
  {
    method: "GET",
    path: "/api/projects/:project/groups/:id/events",
    operationId: "groupEvents",
    summary: "An account's events, newest first",
    tag: "groups",
    action: "persons:read",
    resource: res("group", "id"),
    query: EVENT_LIST_QUERY.filter((p) => !["groupId", "after"].includes(p.name)),
    response: { status: 200, schema: "EventPage", description: "A page of events" },
    async handle(c) {
      const group = await visibleGroup(c);
      const { groupId: _g, after: _a, ...q } = eventListOf(c);
      return json(await c.ctx.events.groups.timeline({ ...q, groupId: group.id }));
    },
  },
];

/** The documented route table (every API route, in match order). */
export const API_ROUTES: readonly RouteSpec[] = ROUTES;

/** The paths served as the bootstrap config (not in {@link API_ROUTES}). */
export const CONFIG_PATHS: readonly string[] = ["/config", "/api/config"];

const CONFIG_ROUTES: ApiRoute[] = CONFIG_PATHS.map((path) => ({
  method: "GET",
  path,
  operationId: path === "/config" ? "getConfig" : "getApiConfig",
  summary: "SPA bootstrap config: the caller, its allowed actions, projects, viewer scope",
  tag: "panel",
  authenticate: true,
  hidden: true,
  response: { status: 200, schema: "PanelConfig", description: "Panel config" },
  handle: async (c) => json(await panelConfig(c)),
}));

/** Domain errors by name (ADR 0007); see `@xtandard/kit/server` `mapError`. */
export const ERRORS: ErrorMap = {
  ReportLimitError: { status: 400, code: "REPORT_LIMIT" },
  CatalogViolationError: { status: 400, code: "CATALOG_VIOLATION" },
  InvalidWriteKeyError: { status: 401, code: "INVALID_WRITE_KEY" },
  ViewerTokenError: { status: 401, code: "VIEWER_TOKEN" },
  NotFoundError: { status: 404, code: "NOT_FOUND" },
  UnknownProjectError: { status: 404, code: "UNKNOWN_PROJECT" },
  PayloadTooLargeError: { status: 413, code: "PAYLOAD_TOO_LARGE" },
  ReadonlyError: { status: 423, code: "READONLY" },
  UnsupportedError: { status: 501, code: "UNSUPPORTED" },
};

/** Build the API router for one panel. */
export function createApiRouter(
  ctx: ApiContext,
  auth: AuthProvider,
): Router<EventsAction, EventsResource, ApiContext, ViewerGrant, RouteTag> {
  const viewer = ctx.viewer;
  const defaultAllow = viewer?.allow ?? DEFAULT_VIEWER_ACTIONS;
  return createRouter<EventsAction, EventsResource, ApiContext, ViewerGrant, RouteTag>({
    routes: [...CONFIG_ROUTES, ...ROUTES],
    context: ctx,
    readonly: ctx.readonly,
    isMutatingAction,
    readonlyStatus: 423,
    readonlyMessage: (route) =>
      `Cannot ${route.operationId}: the @xtandard/events panel is in readonly mode.`,
    auth,
    authorization: ctx.authorization,
    ...(viewer
      ? {
          scoped: {
            prefix: VIEWER_TOKEN_PREFIX,
            async verify(token: string): Promise<ViewerGrant> {
              const claims = await verifyViewerToken(viewer.secret, token);
              const granted = claims.allow ?? defaultAllow;
              return {
                project: claims.project,
                group: claims.group ?? null,
                allow: new Set(granted.filter((a) => VIEWER_GRANTABLE_ACTIONS.includes(a))),
                expiresAt: claims.exp,
              };
            },
            principal: (grant: ViewerGrant): Principal => ({
              id: `viewer:${grant.project}${grant.group !== null ? `:${grant.group}` : ""}`,
              roles: ["viewer"],
              metadata: { viewer: true, project: grant.project, group: grant.group },
            }),
            allows: viewerAllows,
          },
        }
      : {}),
    errors: ERRORS,
  });
}

/** Map domain errors to HTTP responses (ADR 0007), by name across bundles. */
export function mapError(err: unknown): Response {
  return kitMapError(err, ERRORS);
}

/**
 * Write a Parquet export to a private temporary file and stream it back; the file (and its
 * directory) is removed when the stream ends or is cancelled.
 */
async function parquetExportFile(
  events: AnyEvents,
  q: { project: string; from?: number | string; to?: number | string },
): Promise<{ stream: ReadableStream<Uint8Array>; size: number }> {
  const [{ mkdtemp, open, rm, stat }, { tmpdir }, { join }] = await Promise.all([
    import("node:fs/promises"),
    import("node:os"),
    import("node:path"),
  ]);
  const dir = await mkdtemp(join(tmpdir(), "xtandard-events-parquet-"));
  const path = join(dir, "events.parquet");
  const cleanup = () => rm(dir, { recursive: true, force: true });
  try {
    await events.exportParquet({ ...q, path });
    const { size } = await stat(path);
    const handle = await open(path, "r");
    let closed = false;
    const finish = async () => {
      if (closed) return;
      closed = true;
      await handle.close().catch(() => {});
      await cleanup();
    };
    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        const buffer = new Uint8Array(64 * 1024);
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
        if (bytesRead === 0) {
          controller.close();
          await finish();
        } else controller.enqueue(buffer.subarray(0, bytesRead));
      },
      async cancel() {
        await finish();
      },
    });
    return { stream, size };
  } catch (error) {
    await cleanup();
    throw error;
  }
}
