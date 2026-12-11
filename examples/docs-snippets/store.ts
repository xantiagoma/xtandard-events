// GETTING_STARTED "2. Create a store and the engine" (shared by the other snippets).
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
