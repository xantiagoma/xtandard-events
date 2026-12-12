# MongoDB × @xtandard/events

The MongoDB event store on the official `mongodb` driver: events, persons and daily rollups in
plain collections, every report an aggregation pipeline, and project config (write keys) in the
same database through `store.kv()`.

```ts
import { MongoClient } from "mongodb";
import { createEvents } from "@xtandard/events";
import { createMongoEventStore } from "@xtandard/events/store/mongodb";

const client = new MongoClient(process.env.MONGO_URL!);
const store = createMongoEventStore({ db: client.db("app") });
await store.migrate(); // indexes, idempotent

const events = createEvents({ store, storage: store.kv() });
```

## What it shows

1. `store.migrate()` creating the indexes of the `*_events`, identity and rollup collections.
2. A week of Segment messages ingested, then trends, a funnel, weekly retention, accounts and a
   person's timeline checked against fixed numbers ([`../shared/data.ts`](../shared/data.ts)).
3. The same answer as a plain aggregation pipeline — what a BI tool or an agent would run
   ([query access](../../docs/STORE.md#mongodb-query-access)).
4. A GDPR erase (the rollups are decremented).

The demo uses a fresh database and drops it at the end.

## Run it

It needs a MongoDB server (6.0+); without `MONGO_URL` the demo prints a note and exits 0.

```bash
docker run -d --name mongo -p 27017:27017 mongo:7
MONGO_URL=mongodb://localhost:27017 bun run examples:mongodb --demo   # from the repo root; exits 0
docker rm -f mongo
```
