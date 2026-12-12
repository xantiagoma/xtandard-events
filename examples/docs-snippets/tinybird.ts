// STORE "Tinybird" and "Companion identity" (and examples/tinybird/README.md).
import { drizzle } from "drizzle-orm/node-postgres";
import { createEvents } from "@xtandard/events";
import { createPostgresEventStore } from "@xtandard/events/store/postgres";
import { createTinybirdEventStore, tinybirdDatasource } from "@xtandard/events/store/tinybird";

// once: write the data source file into your Tinybird project and `tb deploy`
await Bun.write("datasources/xtandard_events.datasource", tinybirdDatasource());

const companion = createPostgresEventStore({ db: drizzle(process.env.DATABASE_URL!) });
export const store = createTinybirdEventStore({
  token: process.env.TINYBIRD_TOKEN!, // can append to, read and delete from the data source
  host: "https://api.us-east.aws.tinybird.co", // your region; default https://api.tinybird.co
  datasource: "xtandard_events", // default
  companion,
  maxDistinctIds: 10_000, // default: a report resolves at most this many ids, else ReportLimitError
});
await store.migrate(); // checks the data source exists (Classic workspaces: creates it)

export const events = createEvents({ store, storage: companion.kv() });

// Your own SQL against the same workspace (the Query API).
export const perDay = await store.client.sql(
  `SELECT intDiv(timestamp, 86400000) * 86400000 AS day_ms, count() AS events
     FROM ${store.datasource} WHERE project = 'default' AND bot = 0 GROUP BY day_ms ORDER BY day_ms`,
);
