// STORE "MySQL / MariaDB" and "TimescaleDB".
import { drizzle as drizzleMysql } from "drizzle-orm/mysql2";
import { drizzle as drizzlePg } from "drizzle-orm/node-postgres";
import mysql from "mysql2/promise";
import { createMysqlEventStore, eventsMysqlSchema } from "@xtandard/events/store/mysql";
import { createTimescaleEventStore } from "@xtandard/events/store/timescale";

const pool = mysql.createPool(process.env.MYSQL_URL!);
export const store = createMysqlEventStore({ db: drizzleMysql({ client: pool }) });
await store.migrate(); // CREATE TABLE IF NOT EXISTS, indexes inline — idempotent

// NO PAD keys for new tables (MySQL 8.0+; MariaDB: "utf8mb4_nopad_bin"), same in the schema.
export const noPad = createMysqlEventStore({
  db: drizzleMysql({ client: pool }),
  collation: "utf8mb4_0900_bin",
});
export const schema = eventsMysqlSchema("xtandard_events_", { collation: "utf8mb4_0900_bin" });

export const timescale = createTimescaleEventStore({ db: drizzlePg(process.env.TIMESCALE_URL!) });
await timescale.migrate(); // extension, tables, create_hypertable(… if_not_exists) — idempotent
