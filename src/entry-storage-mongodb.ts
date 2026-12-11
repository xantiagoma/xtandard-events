/**
 * MongoDB state storage: one `{ _id: key, value }` collection over the
 * `mongodb` driver, with single-update compare-and-swap.
 *
 * Import from `@xtandard/events/storage/mongodb`.
 *
 * @module storage/mongodb
 */

export { createMongoStorage } from "./storage/mongodb.ts";
export type { MongoEventsStorage, MongoStorageOptions } from "./storage/mongodb.ts";
