// STORE "MongoDB" (and examples/mongodb/README.md).
import { MongoClient } from "mongodb";
import { createEvents } from "@xtandard/events";
import { createMongoEventStore } from "@xtandard/events/store/mongodb";

const client = new MongoClient(process.env.MONGO_URL!);
export const store = createMongoEventStore({ db: client.db("app") }); // or { client, dbName } / { url, dbName }
await store.migrate(); // createIndexes — idempotent

export const events = createEvents({ store, storage: store.kv() }); // config in the same database

// A store that owns its client: `close()` closes it.
export const owned = createMongoEventStore({
  url: process.env.MONGO_URL!,
  dbName: "app",
  collectionPrefix: "analytics_",
});
await owned.close();
