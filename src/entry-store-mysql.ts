/**
 * The MySQL / MariaDB event store: `createMysqlEventStore({ db, tablePrefix?, collation? })` on any
 * Drizzle `mysql-core` database (mysql2; MySQL 8.0+ or MariaDB 10.6+), the Drizzle schema of its
 * tables (`eventsMysqlSchema()`) and `store.kv()` for project config on the same database.
 *
 * Import from `@xtandard/events/store/mysql`. Needs the `drizzle-orm` and `mysql2` peers.
 *
 * @module store/mysql
 */

export {
  createMysqlEventStore,
  eventsMysqlSchema,
  type EventsMysqlSchemaOptions,
  type MysqlEventStoreOptions,
} from "./store/mysql.ts";
export type { MysqlCollation } from "./store/sql/dialect-mysql.ts";
export type { DrizzleEventStore, TableNames } from "./store/drizzle-types.ts";
export { DEFAULT_TABLE_PREFIX } from "./store/sql/schema.ts";
