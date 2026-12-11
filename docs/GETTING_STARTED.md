# Getting started

From nothing to events flowing in from the real Segment SDKs, a funnel, and a dashboard — on one
SQLite file, in about ten minutes. Every TypeScript snippet on this page compiles: they live in
[`examples/docs-snippets/`](../examples/docs-snippets/) and `bun run typecheck` checks them.

## 1. Install

```sh
bun add @xtandard/events drizzle-orm   # or npm i / pnpm add
```

Optional peers are only needed by the subpath that uses them: `drizzle-orm` for the Postgres and
SQLite stores (plus your driver: `pg`, `postgres`, `@electric-sql/pglite`, `@libsql/client`, or
`bun:sqlite` built in); `react` / `react-dom` for the hooks and embeds; `hono`, `express`, `elysia`
for those adapters; `redis`, `mongodb`, `unstorage` for config storage drivers.

## 2. Create a store and the engine

The **event store** holds events, people, accounts and rollups (ADR 0003); `store.kv()` keeps
projects and write keys in the same database.

```ts
// events.ts
import { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { createEvents } from "@xtandard/events";
import { createSqliteEventStore } from "@xtandard/events/store/sqlite";

const store = createSqliteEventStore({ db: drizzle(new Database("events.db")) });
await store.migrate(); // CREATE TABLE IF NOT EXISTS — safe on every boot

export const events = createEvents({
  store,
  storage: store.kv(),
  // A project declared in code, with a write key the SDKs will use.
  projects: [{ id: "default", name: "My app", writeKeys: [process.env.EVENTS_WRITE_KEY!] }],
  ip: { salt: process.env.EVENTS_IP_SALT! }, // IPs are stored as daily-salted hashes
});
```

On Postgres, swap the store: `createPostgresEventStore({ db: drizzle(process.env.DATABASE_URL!) })`
from `@xtandard/events/store/postgres` ([Event stores](./STORE.md)).

## 3. Track from your server

The six Segment calls are methods on the engine:

```ts
await events.identify({ userId: "u1", traits: { email: "ana@example.com", plan: "pro" } });
await events.group({ userId: "u1", groupId: "acme", traits: { name: "Acme Inc." } });
await events.track({ userId: "u1", event: "Signed Up", properties: { plan: "pro" } });
await events.page({ anonymousId: "a1", name: "Pricing" });
```

Each call is validated and stored before it resolves. For hot paths, `createEvents({ batch: true })`
queues calls and flushes every second (or every 100); `await events.close()` on shutdown. A typed
[tracking plan](./TRACKING_PLAN.md) turns event names and properties into compile-time checks.

## 4. Serve ingest and the panel

One handler serves the Segment ingest routes (`/v1/batch`, `/v1/track`, the analytics.js routes,
the settings endpoint), the query and admin API, and the admin panel:

```ts
// server.ts
import { eventsPanel } from "@xtandard/events/bun";
import { basicAuth } from "@xtandard/events/auth/basic";
import { rolesAuthorization } from "@xtandard/events/authorization/roles";
import { events } from "./events";

const panel = eventsPanel({
  events,
  basePath: "/events",
  // the panel and /api need a login; ingest only needs a write key
  auth: basicAuth({
    users: [{ username: "admin", passwordHash: process.env.ADMIN_HASH!, roles: ["admin"] }],
  }),
  authorization: rolesAuthorization(), // viewer / analyst / admin
  viewer: { secret: process.env.EVENTS_VIEWER_SECRET! }, // accept widget tokens (step 7)
});

Bun.serve({ port: 3000, routes: { "/events": panel.fetch, "/events/*": panel.fetch } });
```

Hono, Express, Elysia and Next.js have one-line adapters too ([Adapters](./ADAPTERS.md)); the
standalone server and Docker image need no code at all ([Deployment](./DEPLOYMENT.md)).

## 5. Point the Segment SDKs at it

Nothing to learn: the official SDKs work unchanged, pointed at your host instead of Segment's.

```ts
// Node — @segment/analytics-node
import { Analytics } from "@segment/analytics-node";

const analytics = new Analytics({
  writeKey: process.env.EVENTS_WRITE_KEY!,
  host: "http://localhost:3000",
  path: "/events/v1/batch",
});
analytics.track({ userId: "u1", event: "Order Completed", properties: { total: 42 } });
await analytics.closeAndFlush();
```

```html
<!-- Browser — analytics.js: the settings endpoint tells it where to send -->
<script type="module">
  import { AnalyticsBrowser } from "https://esm.sh/@segment/analytics-next";
  const analytics = AnalyticsBrowser.load({
    writeKey: "wk_…",
    cdnURL: "http://localhost:3000/events",
  });
  analytics.page();
  analytics.track("Clicked Upgrade", { plan: "pro" });
</script>
```

Retries are safe (messages are deduplicated by `messageId`), the browser's IP and user agent are
read from the request (bots dropped, IPs hashed), and the anonymous visitor becomes the user the
moment you call `identify` — their earlier page views included ([Identity](./IDENTITY.md),
[Ingest](./INGEST.md)).

## 6. Ask questions

Open `http://localhost:3000/events` for Insights, Funnels, Retention, People, Accounts and the live
stream — or ask in code:

```ts
const signups = await events.query.trends({
  project: "default",
  from: "2026-12-01",
  to: "2026-12-15",
  interval: "day",
  series: [{ event: "Signed Up", math: "uniques" }],
  breakdown: { field: "properties.plan" },
});

const funnel = await events.query.funnel({
  project: "default",
  from: "2026-12-01",
  to: "2026-12-15",
  steps: [{ event: "Signed Up" }, { event: "Order Completed" }],
});
console.log(funnel.overall.steps.map((s) => `${s.label}: ${s.count}`));
```

Semantics, with worked examples: [Reports](./REPORTS.md). Plain SQL works too:
[Export](./EXPORT.md).

## 7. Show customers their own usage

Mint a **viewer token** scoped to the customer's account on your server, render the widget in your
app:

```ts
import { createViewerToken } from "@xtandard/events";

const token = await createViewerToken(process.env.EVENTS_VIEWER_SECRET!, {
  project: "default",
  group: "acme", // the signed-in customer's account: only its events
  expiresIn: "1h",
});
```

```tsx
import { EventsWidget } from "@xtandard/events/react/embed";
import "@xtandard/events/react/styles.css";

<EventsWidget apiBaseUrl="/events" token={token} />;
```

→ [Widget](./WIDGET.md) · [React hooks](./REACT.md) (your own charts).

## Next

- [Architecture](./ARCHITECTURE.md) — how ingest, identity, the store and the reports fit.
- [Hooks](./HOOKS.md) and [Ecosystem](./ECOSYSTEM.md) — audit logs, webhooks destinations,
  experiments with `@xtandard/flags`.
- [Testing](./TESTING.md) — the memory store in your tests.
- [Deployment](./DEPLOYMENT.md) — the CLI, Docker, Postgres in production.
