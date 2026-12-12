/**
 * MySQL × @xtandard/events — the Drizzle MySQL store (MySQL 8.0+ / MariaDB 10.6+) on a live
 * server. Set MYSQL_URL (e.g. `mysql://root:root@127.0.0.1:3306/events`); the demo works in a
 * database of its own and drops it afterwards. Without MYSQL_URL it skips.
 *
 *   docker run -d --name mysql -e MYSQL_ROOT_PASSWORD=root -p 3306:3306 mysql:8
 *   MYSQL_URL=mysql://root:root@127.0.0.1:3306 bun run demo
 */
import { drizzle } from "drizzle-orm/mysql2";
import mysql from "mysql2/promise";
import { createEvents } from "@xtandard/events";
import { createMysqlEventStore } from "@xtandard/events/store/mysql";
import { equal, info, runDemo, step } from "../../shared/demo-kit.ts";
import { PROJECT, WRITE_KEY } from "../../shared/data.ts";
import { checkReports, ingestDataset } from "../../shared/reports.ts";

runDemo("MySQL × @xtandard/events", async () => {
  const url = process.env.MYSQL_URL;
  if (!url) {
    info("MYSQL_URL is unset: skipping (start mysql:8 or mariadb:11 and set it to run the demo)");
    return;
  }
  const database = `xtandard_events_example_${Date.now()}`;
  const admin = await mysql.createConnection(url);
  await admin.query(`CREATE DATABASE \`${database}\``);
  const pool = mysql.createPool({ uri: url, database });
  try {
    const store = createMysqlEventStore({ db: drizzle({ client: pool }) });

    step("Create the tables");
    await store.migrate(); // idempotent: CREATE TABLE IF NOT EXISTS, indexes inline
    await store.migrate();
    const [tables] = await pool.query(
      "SELECT table_name AS name FROM information_schema.tables WHERE table_schema = ? ORDER BY 1",
      [database],
    );
    info(
      "tables",
      (tables as { name: string }[]).map((r) => r.name),
    );

    const events = createEvents({
      store,
      storage: store.kv(), // projects and write keys in the same database
      projects: [{ id: PROJECT, writeKeys: [WRITE_KEY] }],
    });

    await ingestDataset(events);
    await checkReports(events);

    step("Plain SQL: the same numbers, for a BI tool or an agent");
    const [rows] = await pool.query(
      `SELECT COALESCE(JSON_UNQUOTE(JSON_EXTRACT(properties, '$.plan')), '(none)') AS plan, COUNT(*) AS n
         FROM xtandard_events_events
        WHERE project = ? AND event = 'Signed Up' AND bot = 0
        GROUP BY plan ORDER BY n DESC, plan`,
      [PROJECT],
    );
    equal(
      (rows as { plan: string; n: number }[]).map((r) => ({ plan: r.plan, n: Number(r.n) })),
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
    await pool.end();
    await admin.query(`DROP DATABASE IF EXISTS \`${database}\``);
    await admin.end();
  }
});
