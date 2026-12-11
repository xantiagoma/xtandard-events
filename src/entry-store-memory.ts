/**
 * The in-memory event store: `createMemoryEventStore()`. The reference every other store is
 * tested against (ADR 0003): its reports are `src/reports/reference.ts`. Nothing persists.
 *
 * Import from `@xtandard/events/store/memory`.
 *
 * @module store/memory
 */

export { createMemoryEventStore, type MemoryEventStoreOptions } from "./store/memory.ts";
