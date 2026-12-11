/**
 * Live MySQL suites for the Drizzle storage adapter (`drizzle-orm/mysql2`):
 * the full storage contract — case/accent-distinct keys (utf8mb4_bin) and LIKE
 * metacharacters (`ESCAPE '!'`). Skips unless `MYSQL_URL` is set (CI provides a
 * `mysql:8` service). Each run works in its own database, dropped afterwards.
 */
import { drizzle } from "drizzle-orm/mysql2";
import mysql from "mysql2/promise";
import { afterAll, describe, expect, test, vi } from "vitest";
import { mysqlEventsKvTable } from "../src/drizzle/mysql.ts";
import { createDrizzleStorage } from "../src/storage/drizzle.ts";
import { createTableSql } from "./drizzle-ddl.ts";
import { runStorageContractTests } from "./storage-contract.ts";

const MYSQL_URL = process.env.MYSQL_URL;

// Live round-trips are slow on a loaded machine.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

const dbName = `xtandard_events_test_${Date.now()}`;
let pool: mysql.Pool | undefined;

async function getPool(): Promise<mysql.Pool> {
  if (pool) return pool;
  const admin = await mysql.createConnection({ uri: MYSQL_URL! });
  await admin.query(`CREATE DATABASE IF NOT EXISTS \`${dbName}\``);
  await admin.end();
  pool = mysql.createPool({ uri: MYSQL_URL!, database: dbName, connectionLimit: 16 });
  return pool;
}

let n = 0;
describe.skipIf(!MYSQL_URL)("drizzle mysql (live)", () => {
  const t = { describe, test, expect };
  // A NO PAD key (MySQL 8.0+): keys differing only by trailing spaces stay distinct.
  runStorageContractTests(
    "drizzle (mysql2, utf8mb4_0900_bin key)",
    async () => {
      const p = await getPool();
      const table = mysqlEventsKvTable(`kv_${n++}`, { keyCollation: "utf8mb4_0900_bin" });
      await p.query(createTableSql(table, "`"));
      return createDrizzleStorage({ db: drizzle(p as never), table });
    },
    { t, capabilities: { compareAndSwap: true, watch: false }, timeout: 30_000 },
  );
  // The default (PAD SPACE `utf8mb4_bin`) key: such a colliding write throws KeyCollisionError.
  runStorageContractTests(
    "drizzle (mysql2, default utf8mb4_bin key)",
    async () => {
      const p = await getPool();
      const table = mysqlEventsKvTable(`kv_${n++}`);
      await p.query(createTableSql(table, "`"));
      return createDrizzleStorage({ db: drizzle(p as never), table });
    },
    {
      t,
      capabilities: { compareAndSwap: true, watch: false, padSpaceKeys: true },
      timeout: 30_000,
    },
  );

  afterAll(async () => {
    if (!pool) return;
    await pool.query(`DROP DATABASE IF EXISTS \`${dbName}\``);
    await pool.end();
  });
});
