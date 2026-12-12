# TimescaleDB × @xtandard/events

The Postgres event store with the events table as a TimescaleDB hypertable (weekly chunks on the
epoch-ms `timestamp`). The demo uses its own table prefix and drops its tables afterwards.

```ts
import { drizzle } from "drizzle-orm/node-postgres";
import { createTimescaleEventStore } from "@xtandard/events/store/timescale";

const store = createTimescaleEventStore({ db: drizzle(process.env.TIMESCALE_URL!) });
```

## What it shows

1. `store.migrate()` creating the tables and the hypertable (idempotent).
2. A week of Segment messages ingested, every report checked against fixed numbers
   ([`../shared/data.ts`](../shared/data.ts)).
3. Plain SQL with `time_bucket` over the hypertable —
   [TimescaleDB](../../docs/STORE.md#timescaledb).
4. A GDPR erase.

## Run it

```bash
docker run -d --name timescale -e POSTGRES_PASSWORD=postgres -p 5432:5432 timescale/timescaledb:latest-pg16
TIMESCALE_URL=postgres://postgres:postgres@127.0.0.1:5432/postgres bun run examples:timescale --demo
```

Without `TIMESCALE_URL` the demo prints a note and exits 0.
