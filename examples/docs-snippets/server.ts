// README "Quick start" (the server half) and GETTING_STARTED "4. Serve ingest, the API and the panel".
import { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { createEvents } from "@xtandard/events";
import { basicAuth } from "@xtandard/events/auth/basic";
import { rolesAuthorization } from "@xtandard/events/authorization/roles";
import { eventsPanel } from "@xtandard/events/bun";
import { createSqliteEventStore } from "@xtandard/events/store/sqlite";

// README quick start
const store = createSqliteEventStore({ db: drizzle(new Database("events.db")) });
await store.migrate();

export const events = createEvents({
  store,
  storage: store.kv(), // projects and write keys in the same database
  projects: [{ id: "default", writeKeys: ["wk_dev"] }],
});

const panel = eventsPanel({ events, basePath: "/events" }); // add `auth` before you deploy
Bun.serve({ port: 3000, routes: { "/events": panel.fetch, "/events/*": panel.fetch } });

await events.track({ userId: "u1", event: "Signed Up", properties: { plan: "pro" } });

// GETTING_STARTED step 4
export const securedPanel = eventsPanel({
  events,
  basePath: "/events",
  // the panel and /api need a login; ingest only needs a write key
  auth: basicAuth({
    users: [{ username: "admin", passwordHash: process.env.ADMIN_HASH!, roles: ["admin"] }],
  }),
  authorization: rolesAuthorization(), // viewer / analyst / admin
  viewer: { secret: process.env.EVENTS_VIEWER_SECRET! }, // accept widget tokens (step 7)
});

Bun.serve({
  port: 3000,
  routes: { "/events": securedPanel.fetch, "/events/*": securedPanel.fetch },
});
