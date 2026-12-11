/**
 * The root entry point: the engine (`createEvents`), the data model, the event-store port and
 * typed errors. Stores live behind their own subpaths (`@xtandard/events/store/postgres`, …).
 *
 * @module events
 */

export * from "./schema.ts";
export * from "./store/contract.ts";
export * from "./errors.ts";
