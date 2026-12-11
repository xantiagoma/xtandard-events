/**
 * Postgres × @xtandard/events — the Drizzle Postgres store on PGlite (Postgres in WASM,
 * in-process), so it runs without a database server. Swap `drizzle(new PGlite())` for
 * `drizzle(process.env.DATABASE_URL!)` (drizzle-orm/node-postgres) and nothing else changes.
 *
 *   bun run demo     # or, from the repo root: bun run examples:postgres --demo
 */
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { createEvents } from "@xtandard/events";
import { createPostgresEventStore } from "@xtandard/events/store/postgres";
import { equal, info, runDemo, step } from "../../shared/demo-kit.ts";
import { PROJECT, WRITE_KEY } from "../../shared/data.ts";
import { checkReports, ingestDataset } from "../../shared/reports.ts";

runDemo("Postgres (PGlite) × @xtandard/events", async () => {
  const pg = new PGlite();
  const store = createPostgresEventStore({ db: drizzle(pg) });

  step("Create the tables");
  await store.migrate(); // idempotent: CREATE TABLE / INDEX IF NOT EXISTS
  await store.migrate();
  const tables = await pg.query<{ table_name: string }>(
    "SELECT table_name FROM information_schema.tables WHERE table_name LIKE 'xtandard_events_%' ORDER BY 1",
  );
  info(
    "tables",
    tables.rows.map((r) => r.table_name),
  );

  const events = createEvents({
    store,
    storage: store.kv(), // projects and write keys in the same database
    projects: [{ id: PROJECT, writeKeys: [WRITE_KEY] }],
  });

  await ingestDataset(events);
  await checkReports(events);

  step("Plain SQL: the same numbers, for a BI tool or an agent");
  const { rows } = await pg.query<{ plan: string; n: number }>(
    `SELECT COALESCE(properties->>'plan', '(none)') AS plan, COUNT(*)::int AS n
       FROM xtandard_events_events
      WHERE project = $1 AND event = 'Signed Up' AND bot = false
      GROUP BY 1 ORDER BY 2 DESC, 1`,
    [PROJECT],
  );
  equal(
    rows,
    [
      { plan: "free", n: 2 },
      { plan: "pro", n: 1 },
    ],
    "sign-ups by plan",
  );

  step("GDPR erase");
  const ana = await events.persons.byDistinctId(PROJECT, "ana");
  const erased = await events.persons.delete(PROJECT, ana!.id);
  info("erased", erased);
  equal(await events.persons.byDistinctId(PROJECT, "anon-ana"), null, "Ana's anonymous id is gone");

  await events.close();
  await pg.close();
});
