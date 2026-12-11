/**
 * File-system state storage: one JSON file per key under a base directory,
 * write-then-rename, `fs.watch` change events, in-process compare-and-swap.
 *
 * Import from `@xtandard/events/storage/file`.
 *
 * @module storage/file
 */

export { clearFileStorage, createFileStorage } from "./storage/file.ts";
export type { FileEventsStorage, FileStorageOptions } from "./storage/file.ts";
