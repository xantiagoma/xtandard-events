/**
 * DuckDB × @xtandard/events — the in-process analytical store (`@duckdb/node-api`, Node or Bun):
 * every report on a DuckDB file, the same numbers in plain SQL, a Parquet export queried directly
 * (what a notebook, a BI tool or an agent would read), and the archive loaded into a fresh store.
 *
 *   bun run demo     # or, from the repo root: bun run examples:duckdb --demo
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEvents } from "@xtandard/events";
import { createMemoryStorage } from "@xtandard/events/storage/memory";
import { createDuckdbEventStore } from "@xtandard/events/store/duckdb";
import { equal, info, runDemo, step } from "../../shared/demo-kit.ts";
import { EXPECTED, PROJECT, RANGE, WRITE_KEY } from "../../shared/data.ts";
import { checkReports, ingestDataset } from "../../shared/reports.ts";

runDemo("DuckDB × @xtandard/events", async () => {
  const dir = await mkdtemp(join(tmpdir(), "xtandard-events-duckdb-example-"));
  const store = createDuckdbEventStore({ path: join(dir, "events.duckdb") });

  step("Create the tables in a DuckDB file");
  await store.migrate(); // idempotent: CREATE TABLE IF NOT EXISTS
  const tables = await store.query<{ table_name: string }>(
    "SELECT table_name FROM information_schema.tables WHERE table_name LIKE 'xtandard_events_%' ORDER BY 1",
  );
  info(
    "tables",
    tables.map((r) => r.table_name),
  );

  const events = createEvents({
    store,
    // The DuckDB store has no KV table: keep projects and write keys in any kit storage.
    storage: createMemoryStorage(),
    projects: [{ id: PROJECT, writeKeys: [WRITE_KEY] }],
  });

  await ingestDataset(events);
  await checkReports(events);

  step("Plain SQL on the store: the same numbers");
  const byPlan = await store.query<{ plan: string; n: number }>(
    `SELECT COALESCE(json_extract_string(properties, '$.plan'), '(none)') AS plan, COUNT(*) AS n
       FROM xtandard_events_events
      WHERE project = $1 AND event = 'Signed Up' AND bot = false
      GROUP BY 1 ORDER BY 2 DESC, 1`,
    [PROJECT],
  );
  equal(
    byPlan,
    [
      { plan: "free", n: 2 },
      { plan: "pro", n: 1 },
    ],
    "sign-ups by plan",
  );

  step("Export to Parquet and query the file directly");
  const file = join(dir, "events.parquet");
  const exported = await events.exportParquet({ project: PROJECT, ...RANGE, path: file });
  info("exported", exported);
  const [revenue] = await store.query<{ revenue: number }>(
    `SELECT SUM(CAST(json_extract_string(properties, '$.total') AS DOUBLE)) AS revenue
       FROM read_parquet($1)
      WHERE event = 'Order Completed' AND NOT bot`,
    [file],
  );
  equal(revenue?.revenue, EXPECTED.revenue, "revenue straight from the Parquet file");
  const days = await store.query<{ day: string; n: number }>(
    `SELECT strftime(epoch_ms("timestamp"), '%Y-%m-%d') AS day, COUNT(*) AS n
       FROM read_parquet($1) WHERE NOT bot GROUP BY 1 ORDER BY 1 LIMIT 3`,
    [file],
  );
  info("events per day (first 3)", days);

  step("Load the archive into a fresh store");
  const fresh = createDuckdbEventStore(); // in memory
  await fresh.migrate();
  equal(
    await fresh.importParquet(file),
    { inserted: exported.rows, duplicates: 0 },
    "every row imported",
  );
  equal(
    (await fresh.importParquet(file)).inserted,
    0,
    "importing again adds nothing (idempotent by messageId)",
  );
  const signUps = (s: typeof store) =>
    s.trends({
      project: PROJECT,
      ...RANGE,
      interval: "week",
      series: [{ event: "Signed Up", math: "total" }],
    });
  equal((await signUps(fresh)).lines[0]!.total, EXPECTED.signUps, "the archive's sign-ups");

  await events.close();
  await fresh.close();
  await store.close();
  await rm(dir, { recursive: true, force: true });
});
