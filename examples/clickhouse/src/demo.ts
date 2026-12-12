/**
 * ClickHouse × @xtandard/events — the ClickHouse event store over the HTTP interface (`fetch`
 * only, no driver). Needs a server: set CLICKHOUSE_URL (and CLICKHOUSE_USER /
 * CLICKHOUSE_PASSWORD); without it the demo explains how to start one and exits 0.
 *
 *   docker run -d --name clickhouse -p 8123:8123 -e CLICKHOUSE_PASSWORD=clickhouse \
 *     clickhouse/clickhouse-server:24
 *   CLICKHOUSE_URL=http://localhost:8123 CLICKHOUSE_PASSWORD=clickhouse bun run demo
 */
import { createEvents } from "@xtandard/events";
import { createClickhouseEventStore } from "@xtandard/events/store/clickhouse";
import { equal, info, runDemo, step } from "../../shared/demo-kit.ts";
import { PROJECT, WRITE_KEY } from "../../shared/data.ts";
import { checkReports, ingestDataset } from "../../shared/reports.ts";

runDemo("ClickHouse × @xtandard/events", async () => {
  const url = process.env.CLICKHOUSE_URL;
  if (!url) {
    info("CLICKHOUSE_URL is not set — skipping (see the README to start a local server)");
    return;
  }
  // A fresh prefix per run, so the demo never touches existing tables.
  const prefix = `xe_demo_${Date.now().toString(36)}_`;
  const store = createClickhouseEventStore({
    url,
    username: process.env.CLICKHOUSE_USER ?? "default",
    password: process.env.CLICKHOUSE_PASSWORD,
    tablePrefix: prefix,
  });

  try {
    step("Create the tables");
    await store.migrate(); // idempotent: CREATE TABLE IF NOT EXISTS
    info("tables", Object.values(store.tables));

    const events = createEvents({
      store,
      projects: [{ id: PROJECT, writeKeys: [WRITE_KEY] }],
    });

    await ingestDataset(events);
    await checkReports(events);

    step("Plain SQL: the same numbers, for a BI tool or an agent");
    const rows = await store.http.select(
      `SELECT coalesce(if(JSONType(properties, 'plan') = 'String', JSONExtractString(properties, 'plan'), NULL), '(none)') AS plan, toInt32(count()) AS n
         FROM ${store.tables.events}
        WHERE project = {project:String} AND event = 'Signed Up' AND bot = 0
        GROUP BY plan ORDER BY n DESC, plan`,
      { project: PROJECT },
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
    equal(
      await events.persons.byDistinctId(PROJECT, "anon-ana"),
      null,
      "Ana's anonymous id is gone",
    );

    await events.close();
  } finally {
    for (const t of Object.values(store.tables))
      await store.http.command(`DROP TABLE IF EXISTS ${t}`);
  }
});
