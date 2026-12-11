# Ingest

`@xtandard/events` accepts the [Segment spec](https://segment.com/docs/connections/spec/) as is
(ADR 0006). This page covers the **pipeline** — `events.ingest()`, the core every entry point uses.
The HTTP routes (`/v1/batch`, `/v1/track`, analytics.js short routes, the beacon, settings) call it
with the request's write key, IP and user agent.

```ts
const result = await events.ingest(messages, {
  writeKey, // resolves the project (HTTP); or `project`
  ip, // the client IP as your adapter determined it (see clientIp)
  userAgent, // the request's User-Agent
  request, // for header-based geo
  type, // the route's call type, e.g. "track" for /v1/track
  sentAt, // batch-level sentAt
  context, // batch-level context
});
// { accepted, duplicates, dropped, rejected: [{ index, messageId?, code, reason, issues? }] }
```

One bad message never fails the batch: it is listed in `rejected` (codes `invalid`, `too_large`,
`catalog_violation`, `unknown_event`; over HTTP also `invalid_write_key`) and the rest are stored — Segment's tolerance. The whole call
throws only for `InvalidWriteKeyError` (unknown, revoked, or another project's key),
`UnknownProjectError`, `PayloadTooLargeError` (batch over 500 KB), `ReadonlyError`, a
non-array batch (`ValidationError`), or a `before("ingest")` hook that denies.

## In-process calls

```ts
await events.track({ userId: "u1", event: "Signed Up", properties: { plan: "pro" } });
await events.identify({ userId: "u1", anonymousId: "a1", traits: { email } });
await events.page({ anonymousId: "a1", name: "Pricing", properties: { path: "/pricing" } });
await events.screen({ userId: "u1", name: "Home" });
await events.group({ userId: "u1", groupId: "acme", traits: { name: "Acme" } });
await events.alias({ previousId: "old-id", userId: "u1" });
```

Each takes an optional `project` (default `defaultProject`) and goes through `ingest()`. By default
a call is ingested before it resolves and **throws** when its message is rejected
(`ValidationError`, or `CatalogViolationError` for the tracking plan). With
`createEvents({ batch: { maxSize: 100, intervalMs: 1000 } })` calls are queued and resolve at once;
queues flush by size, by timer, on `flush()` and on `close()`, and failures go to `onError`.

Every call is stamped when it is made (also when batching): `messageId` defaults to a new ULID
and `timestamp` to now. Two identical calls are two events; pass your own `messageId` to make a
retried call idempotent.

## HTTP

Mount the handler ([HTTP_API.md](./HTTP_API.md#the-handler)) and point any Segment SDK at it: the
routes are Segment's (`/v1/batch`, `/v1/track`…, analytics.js `/v1/{t,i,p,s,g,a}`, the beacon
`/v1/b`, `/v1/projects/:writeKey/settings`), authenticated with a project's write key. Responses
are `200 { success: true }` (plus `rejected` when some messages were skipped); retries with the same
`messageId` are deduplicated. Full route and error list:
[HTTP_API.md](./HTTP_API.md#ingest-routes).

**analytics.js** (`@segment/analytics-next`): set `cdnURL` to your mount. The SDK fetches
`{cdnURL}/v1/projects/{writeKey}/settings`, and the settings name this server as `apiHost`, so
every call comes back here:

```ts
import { AnalyticsBrowser } from "@segment/analytics-next";

export const analytics = AnalyticsBrowser.load({
  writeKey: "wk_…",
  cdnURL: "https://example.com/events", // the mount: settings + apiHost come from it
});
analytics.page();
analytics.identify("user_1", { email: "ada@example.com" });
analytics.track("Signed Up", { plan: "pro" });
```

Behind a proxy or CDN, set `trustProxy` (the advertised host comes from `X-Forwarded-Host` /
`X-Forwarded-Proto`) or `publicUrl`. Without loading settings, pass the host yourself:
`{ integrations: { "Segment.io": { apiHost: "example.com/events/v1", protocol: "https" } } }`.
Batching (`deliveryStrategy: { strategy: "batching" }`) posts to `/v1/b` with `keepalive` on page
hide: supported.

**Server SDKs** (`@segment/analytics-node` and the other languages' libraries): `host` is the
origin, and the SDK resolves `path` against it, **dropping any path in `host`**. A mount under a
base path therefore goes in `path`:

```ts
import { Analytics } from "@segment/analytics-node";

const analytics = new Analytics({
  writeKey: "wk_…",
  host: "https://example.com",
  path: "/events/v1/batch", // basePath + /v1/batch (default "/v1/batch" for a root mount)
});
analytics.track({ userId: "user_1", event: "Invoice Paid", properties: { amount: 30 } });
await analytics.closeAndFlush();
```

**curl** (the HTTP API is plain JSON; the write key is the Basic username):

```sh
curl https://example.com/events/v1/track -u 'wk_…:' -H 'content-type: application/json' \
  -d '{"userId":"user_1","event":"Signed Up","properties":{"plan":"pro"}}'
```

The IP the pipeline sees is the socket's (from the adapter) or, with `trustProxy`, the first
forwarding hop ([Client IP](#client-ip)). Headless browsers (`HeadlessChrome`, …) are bots and are
dropped under the default `botMode: "drop"`; the response is still `200`.

## The pipeline

1. **Write key → project.** `meta.writeKey` is looked up (cached 30 s); else `meta.project`; else
   the default project.
2. **Size.** A batch over 500 KB throws `PayloadTooLargeError`; a message over 32 KB is rejected
   (`too_large`). Bytes are UTF-8 JSON.
3. **Normalize** each message:
   - **type** — the route's (`meta.type`) wins, else the message's `type`;
   - **required** — `userId` or `anonymousId` always; `event` for `track` (not one of the reserved
     `$page`, `$screen`, `$identify`, `$group`, `$alias`); `groupId` for `group`; `previousId` and
     `userId` for `alias`. Ids may be strings or finite numbers (coerced), ≤ 200 characters;
     `properties`, `traits` and `context` must be objects;
   - **`distinctId`** = `userId ?? anonymousId` (`alias`: `userId`);
   - **page / screen** — top-level `name` and `category` are copied into `properties`; **alias** —
     `previousId` is copied into `properties.previousId` (an export replays the merge);
   - **messageId** — the message's. Without one, a message with a client timestamp (`timestamp`
     or `originalTimestamp`) gets `h_` + 32 hex characters of a SHA-256 over the canonical message
     without `sentAt`, `receivedAt`, `writeKey` and `context.ip`: a retry of the same message
     dedupes. A message with neither gets a random ULID, so it is never deduplicated — like
     Segment's HTTP API, which only dedupes on `messageId`. Raw HTTP clients that retry should send
     a `messageId` (every Segment SDK does);
   - **context** — the batch `context` under the message's; `context.ip` is removed (it is the
     client IP — see below).
4. **Clock skew** (Segment's correction). With a `sentAt` (message or batch) and a client timestamp
   (`originalTimestamp ?? timestamp`):
   `timestamp = receivedAt − (sentAt − clientTimestamp)`, and the client value is kept as
   `context.originalTimestamp`. Without `sentAt` the given `timestamp` is used as is (server SDKs,
   historical imports); without any, `receivedAt`. A timestamp more than **1 hour in the future** is
   clamped to `receivedAt`, and so is a skew-corrected one that lands before 1970 or more than
   **10 years** before `receivedAt` (a wild `sentAt`); `context.originalTimestamp` keeps the client
   value. A time outside the JavaScript `Date` range (±8.64e15 ms) rejects the message
   (`invalid`), like any other unreadable message — the rest of the batch is still stored.
   `receivedAt` is the server clock (`meta.receivedAt` or `now()`).
   With a write key and the project's `clientGroups: "ignore"`, `context.groupId` is ignored and
   `group` calls are dropped (counted in `dropped`) — see
   [IDENTITY.md](./IDENTITY.md#who-may-name-an-account).
5. **Tracking plan** (`track` only, when a catalog is set) — see [TRACKING_PLAN.md](./TRACKING_PLAN.md).
6. **Bots.** The user agent is `context.userAgent`, else `meta.userAgent`. With the project's
   `botMode: "drop"` (default) bot messages are skipped and counted in `dropped`; with `"keep"` they
   are stored with `bot: true` and `context.bot = true`, skip identity, and no report counts them.
7. **Geo, then IP.** The `geo` lookup runs on the raw IP, then the project's `ipMode` applies.
8. **Hooks.** `before("ingest")` receives the prepared events (it may deny the batch).
9. **Identity** (serialized per project, together with step 10) — [IDENTITY.md](./IDENTITY.md); it also sets each event's
   `groupId`.
10. **Store.** `store.insertEvents` — idempotent by `(project, messageId)`; duplicates (also within
    one batch) are counted in `duplicates`, not stored twice. `after("ingest")` gets the stored
    events, `duplicates`, `dropped` and `rejected`.

Event ids are ULIDs (`@xtandard/kit/util` `createIdGenerator`, monotonic), stamped with
`receivedAt`: they sort by receive order.

## Bots

```ts
import { isBot, isPreviewBot } from "@xtandard/events";

createEvents({
  store,
  bots: {
    mode: "drop", // default botMode for projects
    patterns: ["InternalProbe", /synthetic/i], // extra patterns on top of the built-ins
    // detect: (userAgent) => boolean,       // or replace detection entirely
  },
});
```

The built-in list matches crawlers, link-preview unfurlers, uptime monitors, headless browsers and
scanners. Ingest uses the **lenient** check (`isBot(ua, { strict: false })`): a missing user agent,
a non-browser one (native apps) or an HTTP library (`node-fetch`, `curl`, `python-requests` — server
SDKs and scripts) is **not** a bot. `isBot(ua)` without options is the strict check shared with
`@xtandard/links` (where a link click from `curl` _is_ a bot).

## Client IP

```ts
import { clientIp } from "@xtandard/events";

const ip = clientIp(request, { trustProxy: true, fallback: server.requestIP(request)?.address });
await events.ingest(batch, { writeKey, ip, request });
```

`clientIp` reads `CF-Connecting-IP`, `True-Client-IP`, `X-Real-IP`, `Fly-Client-IP`, then the first
`X-Forwarded-For` entry — **only with `trustProxy`** (anyone can send those headers otherwise);
without it, it returns `fallback` (the socket address). A message's own `context.ip` (server-side
SDKs forwarding the end user's IP) wins over the request IP.

## IP modes

Per project, `ipMode`:

| Mode     | Stored `ip`                                                                              |
| -------- | ---------------------------------------------------------------------------------------- |
| `"hash"` | default: `SHA-256("{salt}:{YYYY-MM-DD}\|ip\|{project}\|{ip}")`, first 16 bytes as 32 hex |
| `"drop"` | `null`                                                                                   |
| `"keep"` | the IP as is                                                                             |

The hash's day is the UTC day of `receivedAt`, so it counts uniques within a day and can't be joined
across days or projects. `ip.salt` is a secret mixed in so hashes can't be brute-forced from the
IPv4 space; **set it in production** — without one, a per-process random salt is used, and hashes
then differ across processes and restarts. The raw IP never reaches the store unless the mode is
`"keep"` (and it is always removed from `context`).

## Geo

```ts
import { headerGeo, type GeoLookup } from "@xtandard/events";

createEvents({ store, geo: headerGeo() }); // Cloudflare cf-ipcountry / cf-region / cf-ipcity,
//                                           then Vercel x-vercel-ip-country / -country-region / -city
createEvents({ store, geo: headerGeo({ country: "x-country", city: "x-city" }) });

const maxmind: GeoLookup = async (_request, ip) => (ip ? lookupInYourDb(ip) : null);
```

A `GeoLookup` is `(request | undefined, ip | undefined) => { country?, region?, city? } | null`
(sync or async). It runs before the IP is hashed or dropped; errors are swallowed (the event keeps
no geo). Countries are stored uppercase (ISO 3166-1 alpha-2). There is no lookup by default.

## Shared with `@xtandard/links`

`isBot`, `isPreviewBot`, `clientIp` (with `trustProxy: true`), `truncateIp`, `dailySalt` and
`headerGeo(names)` keep `@xtandard/links`' signatures and semantics so both can move to a kit
`request-meta` subpath. Differences: `isBot` takes options (ingest uses `strict: false`);
`clientIp` ignores forwarding headers without `trustProxy`; the IP hash adds the project and is
32 hex characters of `"{salt}:{day}|ip|{project}|{ip}"`; a `GeoLookup` may receive no request and
may return `null`; `GeoInfo` has only country / region / city.
