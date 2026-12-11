# ADR 0007 — HTTP query and admin API on the kit router

**Status:** Accepted (mirrors `@xtandard/entitlements` / `@xtandard/permissions` ADR 0008)

## Decision

- One `createFetchHandler()` built on the kit `createPanelHandler` (healthcheck, static UI, SPA
  fallback, CORS, OpenAPI), with the ingest routes (ADR 0006) answered before the router and the
  `/api/*` routes on the declarative `createRouter`, so dispatch, auth, authorization, readonly
  (423), body validation and `/api/openapi.json` come from one table.
- Every query route is project-scoped: `/api/projects/:project/...`. Reports are `POST` with a JSON
  body (queries are structured); lists are `GET` with keyset cursors.
- **Actions** (resource `{ type, project, id? }`): `events:read`, `persons:read`, `persons:write`,
  `persons:export`, `export:run`, `projects:read`, `projects:write`, `keys:read`, `keys:write`,
  `viewer-token:create`. The kit `rolesAuthorization` maps `viewer` → reads, `admin` → all.
- `/api/projects/:project/export` streams NDJSON (`application/x-ndjson`).
- Errors map by name: `ValidationError` 400, `ReportLimitError` 400, `NotFoundError` /
  `UnknownProjectError` 404, `ReadonlyError` 423, `ViewerTokenError` 401, capability missing 501.

## Consequences

- The OpenAPI document cannot drift from the routes.
- Adapters (`bun`, `elysia`, `elysia2`, `hono`, `express`, `next`) only mount the fetch handler.
