/**
 * TimescaleDB × @xtandard/events — the Postgres store with events as a hypertable. Set
 * TIMESCALE_URL (e.g. `postgres://postgres:postgres@127.0.0.1:5432/events`); the demo uses its
 * own table prefix and drops its tables afterwards. Without TIMESCALE_URL it skips.
 *
 *   docker run -d --name timescale -e POSTGRES_PASSWORD=postgres -p 5432:5432 timescale/timescaledb:latest-pg16
 *   TIMESCALE_URL=postgres://postgres:postgres@127.0.0.1:5432/postgres bun run demo
 */
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { createEvents } from "@xtandard/events";
import { createTimescaleEventStore } from "@xtandard/events/store/timescale";
import { equal, info, runDemo, step } from "../../shared/demo-kit.ts";
import { PROJECT, WRITE_KEY } from "../../shared/data.ts";
import { checkReports, ingestDataset } from "../../shared/reports.ts";

runDemo("TimescaleDB × @xtandard/events", async () => {
  const url = process.env.TIMESCALE_URL;
  if (!url) {
    info(
      "TIMESCALE_URL is unset: skipping (start timescale/timescaledb and set it to run the demo)",
    );
    return;
  }
  const pool = new pg.Pool({ connectionString: url });
  const prefix = `example_${Date.now()}_`;
  const store = createTimescaleEventStore({ db: drizzle(pool), tablePrefix: prefix });
  try {
    step("Create the tables and the hypertable");
    await store.migrate(); // idempotent: tables, then create_hypertable(… if_not_exists)
    await store.migrate();
    const { rows: chunks } = await pool.query<{ interval: string }>(
      "SELECT integer_interval::text AS interval FROM timescaledb_information.dimensions WHERE hypertable_name = $1",
      [store.tables.events],
    );
    info("hypertable chunk interval (ms)", chunks[0]?.interval);

    const events = createEvents({
      store,
      storage: store.kv(),
      projects: [{ id: PROJECT, writeKeys: [WRITE_KEY] }],
    });
    await ingestDataset(events);
    await checkReports(events);

    step("Plain SQL: daily sign-ups with time_bucket over the hypertable");
    const { rows } = await pool.query<{ day: string; n: number }>(
      `SELECT time_bucket(86400000, "timestamp")::text AS day, COUNT(*)::int AS n
         FROM ${store.tables.events}
        WHERE project = $1 AND event = 'Signed Up' AND bot = false
        GROUP BY 1 ORDER BY 1`,
      [PROJECT],
    );
    equal(
      rows.reduce((a, r) => a + r.n, 0),
      3,
      "sign-ups over the week",
    );

    step("GDPR erase");
    const ana = await events.persons.byDistinctId(PROJECT, "ana");
    info("erased", await events.persons.delete(PROJECT, ana!.id));
    await events.close();
  } finally {
    for (const t of Object.values(store.tables))
      await pool.query(`DROP TABLE IF EXISTS ${t} CASCADE`);
    await pool.query(`DROP FUNCTION IF EXISTS ${store.tables.events}_now_ms()`);
    await pool.end();
  }
});
