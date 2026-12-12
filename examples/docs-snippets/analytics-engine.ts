// STORE "Workers Analytics Engine" (and examples/analytics-engine/README.md).
import { drizzle } from "drizzle-orm/d1";
import { createEvents } from "@xtandard/events";
import {
  createAnalyticsEngineEventStore,
  type AnalyticsEngineDataset,
} from "@xtandard/events/store/analytics-engine";
import { createSqliteEventStore } from "@xtandard/events/store/sqlite";

/** The Worker's bindings (wrangler: analytics_engine_datasets + a D1 database). */
declare const env: {
  EVENTS: AnalyticsEngineDataset;
  DB: Parameters<typeof drizzle>[0];
  CF_ACCOUNT_ID: string;
  CF_ANALYTICS_TOKEN: string;
};

export const store = createAnalyticsEngineEventStore({
  dataset: env.EVENTS, // writes (inside a Worker)
  datasetName: "xtandard_events",
  accountId: env.CF_ACCOUNT_ID, // reads: the SQL API
  apiToken: env.CF_ANALYTICS_TOKEN, // a token with Account Analytics: Read
  companion: createSqliteEventStore({ db: drizzle(env.DB) }), // D1 keeps identities
  maxRows: 100_000, // default: rows a JSON-reading report may fetch, else ReportLimitError
});

export const events = createEvents({ store, projects: [{ id: "default", writeKeys: ["wk_…"] }] });

// Your own SQL (Analytics Engine SQL: one table, blobs and doubles).
export const perDay = await store.sql(
  `SELECT floor(double1 / 86400000) * 86400000 AS day_ms, SUM(_sample_interval) AS events
     FROM xtandard_events WHERE index1 = 'default' AND double4 = 0 GROUP BY day_ms ORDER BY day_ms`,
);
