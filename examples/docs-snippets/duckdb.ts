// STORE / EXPORT: the DuckDB store, Parquet out and back, any store's events to Parquet.
import { DuckDBInstance } from "@duckdb/node-api";
import { createEvents } from "@xtandard/events";
import { createFileStorage } from "@xtandard/events/storage/file";
import {
  createDuckdbEventStore,
  readEventsParquet,
  writeEventsParquet,
} from "@xtandard/events/store/duckdb";
import type { EventStore } from "@xtandard/events";

const store = createDuckdbEventStore({ path: "./events.duckdb" }); // or nothing: in memory
await store.migrate(); // CREATE TABLE IF NOT EXISTS — idempotent

// The DuckDB store has no KV table: config goes to any kit storage.
export const events = createEvents({
  store,
  storage: createFileStorage({ dir: "./.events/config" }),
});

// Share an instance you already have (the store opens its own connection on it).
const instance = await DuckDBInstance.create("./warehouse.duckdb");
createDuckdbEventStore({ instance, tablePrefix: "analytics_" });

// Plain SQL on the store's connection ($1, $2… bind the params).
const byPlan = await store.query<{ plan: string; n: number }>(
  `SELECT COALESCE(json_extract_string(properties, '$.plan'), '(none)') AS plan, COUNT(*) AS n
     FROM xtandard_events_events
    WHERE project = $1 AND event = 'Signed Up' AND NOT bot
    GROUP BY 1 ORDER BY 2 DESC`,
  ["default"],
);
console.log(byPlan);

// Parquet: a month to a local file, or to S3 / R2 / GCS with credentials.
await events.exportParquet({
  project: "default",
  from: "2026-11-01",
  to: "2026-12-01",
  path: "./nov.parquet",
});
await store.exportParquet({
  project: "default",
  path: "r2://archive/events/2026-11.parquet",
  credentials: {
    type: "r2",
    accountId: process.env.R2_ACCOUNT_ID!,
    keyId: process.env.R2_ACCESS_KEY_ID!,
    secret: process.env.R2_SECRET_ACCESS_KEY!,
  },
});

// … and back (idempotent by messageId; `project` re-targets the rows).
await store.importParquet("./nov.parquet", { project: "staging" });

// Any store (Postgres, SQLite…) to Parquet, and back, through an in-memory DuckDB.
declare const postgresStore: EventStore;
await writeEventsParquet(postgresStore.exportEvents({ project: "default" }), {
  path: "./all.parquet",
});
const batch = [];
for await (const event of readEventsParquet("./all.parquet")) batch.push(event);
await postgresStore.insertEvents(batch);
