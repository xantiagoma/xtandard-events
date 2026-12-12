/**
 * The engines every fixture file passes around, created from the root entry as an app does: an
 * untyped one and one typed by a tracking plan (whose `track()` signature is where two copies of
 * the engine types stop being assignable to each other).
 *
 * @module
 */

import { createEvents, type Events } from "@xtandard/events";
import { defineCatalog, type StandardSchemaV1 } from "@xtandard/events/catalog";
import { createMemoryEventStore } from "@xtandard/events/store/memory";

/** The untyped root-created engine. */
export const events: Events = createEvents({ store: createMemoryEventStore() });

const signedUp: StandardSchemaV1<{ plan: string }> = {
  "~standard": { version: 1, vendor: "fixture", validate: (value) => ({ value: value as never }) },
};

/** A tracking plan. */
export const catalog = defineCatalog({ events: { "Signed Up": signedUp }, unknown: "reject" });

/** The engine typed by {@link catalog}. */
export const typed = createEvents({ store: createMemoryEventStore(), catalog });

/** `true` when `T` is `any` (a declaration that failed to resolve degrades to `any`). */
export type IsAny<T> = 0 extends 1 & T ? true : false;
