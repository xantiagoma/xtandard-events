/**
 * The MongoDB event store: `createMongoEventStore({ db | client + dbName | url, collectionPrefix? })`
 * on the official `mongodb` driver (MongoDB 6.0+), every report an aggregation pipeline, and
 * `store.kv()` for project config on the same database.
 *
 * Import from `@xtandard/events/store/mongodb`. Needs the `mongodb` peer.
 *
 * @module store/mongodb
 */

export {
  createMongoEventStore,
  DEFAULT_COLLECTION_PREFIX,
  mongoCollectionNames,
  type MongoCollectionNames,
  type MongoEventStore,
  type MongoEventStoreOptions,
} from "./store/mongodb.ts";
