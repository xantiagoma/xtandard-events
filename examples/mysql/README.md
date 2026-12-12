# MySQL × @xtandard/events

The Drizzle MySQL event store on a live MySQL 8.0+ or MariaDB 10.6+ server (`mysql2`). The demo
creates a database of its own, runs everything there and drops it.

```ts
import { drizzle } from "drizzle-orm/mysql2";
import mysql from "mysql2/promise";
import { createMysqlEventStore } from "@xtandard/events/store/mysql";

const store = createMysqlEventStore({
  db: drizzle({ client: mysql.createPool(process.env.MYSQL_URL!) }),
});
```

## What it shows

1. `store.migrate()` creating the `xtandard_events_*` tables (InnoDB, utf8mb4, binary collation).
2. `createEvents({ store, storage: store.kv() })`: events and config in one database.
3. A week of Segment messages ingested, then trends, a funnel, weekly retention, accounts and a
   person's timeline checked against fixed numbers ([`../shared/data.ts`](../shared/data.ts)).
4. The same answer in plain SQL (`JSON_EXTRACT`) —
   [SQL access](../../docs/STORE.md#mysql--mariadb).
5. A GDPR erase.

## Run it

```bash
docker run -d --name mysql -e MYSQL_ROOT_PASSWORD=root -p 3306:3306 mysql:8
MYSQL_URL=mysql://root:root@127.0.0.1:3306 bun run examples:mysql --demo   # exits 0
```

Without `MYSQL_URL` the demo prints a note and exits 0. On MariaDB, `store.kv()` waits on a kit
fix (see [STORE.md](../../docs/STORE.md#mysql--mariadb)): pass another `storage` there.
