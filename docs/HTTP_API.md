# HTTP API

One web-standard handler serves three surfaces under a base path:

- **Ingest** (`/v1/*`): the Segment HTTP API, write-key authenticated, CORS `*`
  ([INGEST.md](./INGEST.md#http)).
- **The query + admin API** (`/api/*`): reports, events, persons, accounts, projects, write keys and
  viewer tokens, behind your auth and authorization ([AUTHORIZATION.md](./AUTHORIZATION.md)).
- **The panel** (`/`, `/config`): the admin SPA and its bootstrap ([UI.md](./UI.md)).

It is the kit's panel handler around a declarative route table: the same table drives routing,
authorization, validation and the OpenAPI 3.1 document served at `{basePath}/api/openapi.json`
(ingest routes included).

## The handler

```ts
import { createEvents, createFetchHandler } from "@xtandard/events";
import { createSqliteEventStore } from "@xtandard/events/store/sqlite";

const events = createEvents({ store, storage, projects: [{ id: "app", writeKeys: ["wk_…"] }] });
const panel = createFetchHandler({ events, basePath: "/events" });

Bun.serve({ port: 3000, fetch: panel.fetch }); // Bun passes its server: the socket IP
```

`createFetchHandler` returns `{ fetch(request, info?), events, openapi(), close() }`. Every adapter
wraps it ([ADAPTERS.md](./ADAPTERS.md)); the CLI's `serve` and the Docker image run it.

| Option                                    | Default            | What                                                                                                                                                        |
| ----------------------------------------- | ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `events`                                  | built from options | The engine. Or pass `store` (+ `storage`, `projects`, … any `createEvents` option) to build one.                                                            |
| `basePath`                                | `""`               | Mount prefix, e.g. `"/events"`.                                                                                                                             |
| `auth`, `authorization`                   | anonymous, allow   | Kit providers for `/api/*` ([AUTHORIZATION.md](./AUTHORIZATION.md)). Ingest never uses them: write keys do.                                                 |
| `viewer: { secret, allow, maxExpiresIn }` | off                | Viewer tokens (`evt_…`): verified on `/api/*`, minted at `POST …/viewer-tokens` (`expiresIn` ≤ `maxExpiresIn`, default 30 days) ([WIDGET.md](./WIDGET.md)). |
| `readonly`                                | `false`            | Admin writes answer `423`. **Ingest still works** (the engine's own `readonly` is what blocks ingest).                                                      |
| `trustProxy`                              | `false`            | Read the client IP and host from `X-Forwarded-*` / `X-Real-IP`. Only behind a proxy that sets them.                                                         |
| `publicUrl`                               | per request        | The public URL of this mount, advertised as analytics.js' `apiHost` in `/v1/projects/:key/settings`.                                                        |
| `ingest`                                  | `true`             | `false` leaves `/v1/*` alone (serve ingest elsewhere with `createIngestHandler`).                                                                           |
| `cors`                                    | off                | CORS for `/api/*` (a cross-origin widget or dashboard). Ingest always answers `*`.                                                                          |
| `csrf`                                    | on                 | The CSRF check on `/api/*` mutations ([below](#csrf)); `{ allowedOrigins }` trusts more origins, `false` turns it off.                                      |
| `title`, `logoUrl`, `uiDir`               | —                  | The SPA's title and logo; where the built UI is served from.                                                                                                |

**The client IP.** The handler takes it from its second argument: Bun's server (`requestIP`) or
`{ ip }` from an adapter (every `@xtandard/events` and `@xtandard/kit` adapter, and the CLI's
server, pass it). With `trustProxy`, the forwarding headers win. Without either (Next.js route
handlers without `trustProxy`), events carry no IP (and no IP-based geo).

### CSRF

The panel checks every `/api/*` request that is not `GET`, `HEAD` or `OPTIONS` before it runs (the
kit's [CSRF check](https://me.xantiagoma.com/xtandard-kit/), **on by default**): with cookie
sessions, a page on another site could otherwise post a form to `POST …/keys` and the browser would
attach the cookies. A cross-site _form-style_ request (a form post, a bodyless `POST`, a
`text/plain` body) without a bearer token answers `403 { code: "CSRF" }`.

What passes: JSON bodies, `PUT` / `PATCH` / `DELETE`, the `X-Xtandard-Csrf` header (all of these
need a CORS preflight cross-origin), `Authorization: Bearer …` (viewer tokens, your API keys),
same-origin requests, and non-browser clients (no `Origin`, no `Sec-Fetch-Site`: curl, servers,
the CLI). `Basic` credentials are checked like cookies, because browsers replay them.

```ts
createFetchHandler({
  events,
  csrf: { allowedOrigins: ["https://app.example.com"] }, // or (origin) => boolean
  // csrf: false,                                        // off (e.g. bearer-only APIs)
});
```

Origins allowed by `cors` are trusted too. The panel UI, the React embed and the widget send
`X-Xtandard-Csrf: 1` on their bodyless `POST`s, so they keep working cross-origin; if your
framework answers the CORS preflight instead of the panel, allow that header there.

**Ingest is never checked.** `/v1/*` is public by design (the write key is the credential, and
analytics.js sends `text/plain` beacons from every site), so it is answered before the panel and
the check.

### Ingest only

```ts
import { createIngestHandler } from "@xtandard/events";

// e.g. a public ingest worker in front, the panel on an internal host.
const ingest = createIngestHandler({ events, basePath: "/e", trustProxy: true });
Bun.serve({ fetch: (req, server) => ingest.fetch(req, server) });
```

`ingest.handle(request, path, info)` returns `null` outside `/v1/*`, to compose with your router.

## Ingest routes

| Route                                                                 | Body                                                          |
| --------------------------------------------------------------------- | ------------------------------------------------------------- |
| `POST /v1/batch`, `/v1/import`, `/v1/b`                               | `{ batch: Message[], context?, sentAt?, writeKey? }` or `[…]` |
| `POST /v1/track`, `/identify`, `/page`, `/screen`, `/group`, `/alias` | one message (the route sets `type`)                           |
| `POST /v1/t`, `/i`, `/p`, `/s`, `/g`, `/a`                            | the same, analytics.js' short routes                          |
| `GET /v1/projects/:writeKey/settings`                                 | analytics.js settings (`cdnURL` points here)                  |
| `POST /v1/m`                                                          | analytics.js metrics: accepted and ignored                    |

- **Write key**: HTTP Basic (`base64(writeKey:)`), else `writeKey` in the body, else each
  message's own `writeKey` (a mixed batch is split per key; indexes are kept). Per-message keys
  are all resolved before anything is stored: messages with a missing, unknown or revoked key are
  listed in `rejected` (`invalid_write_key`) and the rest are stored; when no key is valid the
  request answers `401`.
- **Bodies**: JSON whatever the `content-type` (`text/plain` beacons included), optionally
  `Content-Encoding: gzip`; over 500 KB → `413`.
- **Responses**: `200 { success: true }`; when some messages were skipped,
  `{ success: true, rejected: [{ index, messageId?, code, reason, issues? }] }`. Retries are safe:
  a `messageId` seen before counts as a duplicate, not a new event. Bots dropped by `botMode` also
  answer `200` (as Segment does).
- **Errors**: `401 MISSING_WRITE_KEY` / `INVALID_WRITE_KEY` (unknown or revoked), `404
UNKNOWN_PROJECT`, `413 PAYLOAD_TOO_LARGE`, `423 READONLY` (the engine is read-only), `400
INVALID_MESSAGE` / `413 MESSAGE_TOO_LARGE` on the single-message routes.
- **CORS**: every `/v1` response has `Access-Control-Allow-Origin: *`; preflights answer `204`.

## API routes

Every `/api/*` route is authorized with an action and a resource `{ type, project, id? }`
([AUTHORIZATION.md](./AUTHORIZATION.md)). Paths are relative to `basePath`.

| Method + path                                | Action                | Returns                                                                                                                            |
| -------------------------------------------- | --------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `GET /config`, `GET /api/config`             | —                     | The panel bootstrap (below)                                                                                                        |
| `GET /api/projects`                          | `projects:read`       | `{ projects }` (stored + declared in code, filtered by `events:read`)                                                              |
| `POST /api/projects`                         | `projects:write`      | `201` the project. Body `{ id, name?, ipMode?, botMode?, clientGroups?, timezone? }`                                               |
| `GET /api/projects/:p`                       | `projects:read`       | The project                                                                                                                        |
| `PATCH /api/projects/:p`                     | `projects:write`      | The project. Body `{ name?, ipMode?, botMode?, clientGroups?, timezone? }`; declared → `423`                                       |
| `DELETE /api/projects/:p`                    | `projects:delete`     | `204`; its keys, events and persons are gone                                                                                       |
| `GET /api/projects/:p/keys`                  | `keys:read`           | `{ keys }` (revoked ones included, `revokedAt` set)                                                                                |
| `POST /api/projects/:p/keys`                 | `keys:write`          | `201` the `WriteKey` (with `key`). Body `{ label? }`                                                                               |
| `DELETE /api/projects/:p/keys/:key`          | `keys:write`          | The revoked `WriteKey` (soft: kept, ingest with it → `401`)                                                                        |
| `POST /api/projects/:p/viewer-tokens`        | `viewer-token:create` | `201 { token, project, group?, allow, expiresAt }`; `expiresIn` above `maxExpiresIn` → `400`                                       |
| `POST /api/projects/:p/trends`               | `events:read`         | `TrendsResult` ([STORE.md](./STORE.md))                                                                                            |
| `POST /api/projects/:p/funnel`               | `events:read`         | `FunnelResult`; `501` when the store has no funnels                                                                                |
| `POST /api/projects/:p/retention`            | `events:read`         | `RetentionResult`                                                                                                                  |
| `POST /api/projects/:p/paths`                | `events:read`         | `PathsResult` ([REPORTS.md](./REPORTS.md#paths)); `501` when the store has no paths                                                |
| `GET /api/projects/:p/cohorts`               | `events:read`         | `{ cohorts }` by name ([REPORTS.md](./REPORTS.md#saved-cohorts))                                                                   |
| `POST /api/projects/:p/cohorts`              | `cohorts:write`       | `201` the `Cohort`. Body `{ name, description?, filter }`                                                                          |
| `POST /api/projects/:p/cohorts/preview`      | `events:read`         | `{ items, next, size }` of an unsaved `{ filter, asOf?, limit? }`; ids need `persons:read`                                         |
| `GET /api/projects/:p/cohorts/:id`           | `events:read`         | The `Cohort`                                                                                                                       |
| `PATCH /api/projects/:p/cohorts/:id`         | `cohorts:write`       | The `Cohort`. Body `{ name?, description?, filter? }` (`description: ""` clears it)                                                |
| `DELETE /api/projects/:p/cohorts/:id`        | `cohorts:write`       | `204`                                                                                                                              |
| `GET /api/projects/:p/cohorts/:id/members`   | `persons:read`        | `{ items, next, size }` person ids; `cursor`, `limit` (≤ 1000), `asOf`; also `events:read`                                         |
| `POST /api/projects/:p/experiments`          | `events:read`         | `ExperimentReport` of a flag ([ECOSYSTEM.md](./ECOSYSTEM.md#flags--bridgesflags))                                                  |
| `GET /api/projects/:p/events`                | `events:read`         | `{ items, next }` newest first, or the live stream (`after`)                                                                       |
| `GET /api/projects/:p/event-names`           | `events:read`         | `{ events: [{ event, type, count, lastSeen }] }` (bounded, cached 10 s)                                                            |
| `GET /api/projects/:p/property-keys?event=`  | `events:read`         | `{ keys }`: `properties.<key>` paths (a group viewer: its account's)                                                               |
| `GET /api/projects/:p/catalog`               | `events:read`         | `{ events, unknown, onViolation }` (the tracking plan)                                                                             |
| `GET /api/projects/:p/export?from&to&format` | `export:run`          | NDJSON stream, oldest first, bots included; `format=parquet` streams a Parquet file (stores with `capabilities.parquet`, else 501) |
| `GET /api/projects/:p/persons`               | `persons:read`        | `{ items, next }`; `search`, `groupId`, `cursor`, `limit`                                                                          |
| `GET /api/projects/:p/persons/:id`           | `persons:read`        | The person                                                                                                                         |
| `GET /api/projects/:p/persons/:id/events`    | `persons:read`        | Its timeline (every distinct id), newest first                                                                                     |
| `DELETE /api/projects/:p/persons/:id`        | `persons:write`       | GDPR erase: `{ events, identities }` deleted                                                                                       |
| `GET /api/projects/:p/persons/:id/export`    | `persons:export`      | GDPR access: `{ person, groups, events }` as a JSON download (streamed)                                                            |
| `GET /api/projects/:p/groups`                | `persons:read`        | Accounts `{ items, next }`; `search`, `cursor`, `limit`                                                                            |
| `GET /api/projects/:p/groups/:id`            | `persons:read`        | The account (`memberCount`, traits)                                                                                                |
| `GET /api/projects/:p/groups/:id/events`     | `persons:read`        | The account's events, newest first                                                                                                 |

Reports take the engine's queries as JSON bodies (`project` comes from the path):

```sh
curl -X POST localhost:3000/events/api/projects/app/trends -H 'content-type: application/json' -d '{
  "from": "2026-11-01", "to": "2026-12-01", "interval": "day",
  "series": [{ "event": "Signed Up", "math": "uniques" }],
  "breakdown": "properties.plan",
  "where": [{ "field": "country", "filter": { "kind": "text", "operator": "eq", "value": "US" } }]
}'
```

**Time zones** (ADR 0014). Trends and retention bucket by local days and ISO weeks of an IANA zone:
the body's `timeZone`, else the project's `timezone` (default `"UTC"`; set it with
`PATCH /api/projects/:p { "timezone": "America/New_York" }`). `from` / `to` are instants, so send
local midnights for whole local days. Bucket `at` values carry the zone's offset:

```sh
curl -X POST localhost:3000/events/api/projects/app/trends -H 'content-type: application/json' -d '{
  "from": "2026-03-07T00:00:00-05:00", "to": "2026-03-10T00:00:00-04:00", "interval": "day",
  "timeZone": "America/New_York", "series": [{ "event": "$any", "math": "total" }]
}'
# buckets: 2026-03-07T00:00:00.000-05:00, 2026-03-08T00:00:00.000-05:00 (23 h), 2026-03-09T00:00:00.000-04:00
```

An unknown zone is a `400` (`VALIDATION`); a zone on a store without `capabilities.timeZones` is a
`400` (`REPORT_LIMIT`).

**The event list** (`GET …/events`) takes `limit`, `cursor`, `event` (repeatable), `type`,
`personId`, `groupId`, `distinctId`, `from` / `to` (ISO or epoch ms), `where` (JSON filters) and
`includeBots`. **Live**: `after=` (empty) answers `{ items: [], next }` positioned at "now"; poll
with `after=<next>` for the events received since, **oldest first**.

### `/config`

```json
{
  "title": "@xtandard/events",
  "basePath": "/events",
  "readonly": false,
  "authenticated": true,
  "principal": { "id": "ops", "roles": ["admin"] },
  "allowed": ["events:read", "persons:read", "…"],
  "viewer": null,
  "projects": [{ "id": "app", "name": "App", "timezone": "UTC" }],
  "capabilities": { "funnels": true, "maxFunnelSteps": 6, "…": "…" },
  "viewerTokens": true
}
```

`allowed` is what the principal may do (minus writes when read-only); with a viewer token it is the
token's `allow`, `viewer` is `{ project, group?, expiresAt }` and `projects` is that project only.
The SPA reads the same object from `window.__EVENTS_CONFIG__`.

## Errors

JSON `{ error, code?, … }`, mapped by error **name** (so a custom store's errors map too):

| Status | Code                                              | When                                                                                  |
| ------ | ------------------------------------------------- | ------------------------------------------------------------------------------------- |
| 400    | `VALIDATION`, `REPORT_LIMIT`, `CATALOG_VIOLATION` | Bad body or query; a report over its limits; tracking plan                            |
| 401    | — / `VIEWER_TOKEN`                                | No or bad credentials (with the auth's challenge); an invalid or expired viewer token |
| 403    | — / `CSRF`                                        | Authorization said no: `{ error: "Forbidden", action }`; a cross-site form post       |
| 404    | `NOT_FOUND`, `UNKNOWN_PROJECT`                    | No such person / account / key; no such project                                       |
| 405    | —                                                 | Wrong method (`Allow` lists the right ones)                                           |
| 413    | `PAYLOAD_TOO_LARGE`                               | Body over the limit                                                                   |
| 423    | `READONLY`                                        | A read-only panel, or a project declared in code                                      |
| 501    | `UNSUPPORTED`                                     | The store lacks the capability; viewer tokens not configured                          |

## OpenAPI

`GET {basePath}/api/openapi.json` (or `panel.openapi()`) is a complete OpenAPI 3.1 document: every
route above with its schemas, the ingest routes (tag `ingest`, Basic write-key security) and the
error responses. Feed it to your client generator or an API explorer.
