// GETTING_STARTED / STORE: the Postgres store.
import { drizzle } from "drizzle-orm/node-postgres";
import { createEvents } from "@xtandard/events";
import { createPostgresEventStore } from "@xtandard/events/store/postgres";

const store = createPostgresEventStore({ db: drizzle(process.env.DATABASE_URL!) });
await store.migrate(); // CREATE TABLE / INDEX IF NOT EXISTS — idempotent

export const events = createEvents({ store, storage: store.kv() }); // config on the same database
