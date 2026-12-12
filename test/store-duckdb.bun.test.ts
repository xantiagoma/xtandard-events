import { describe, expect, test } from "bun:test";
import { createDuckdbEventStore, type DuckdbEventStore } from "../src/entry-store-duckdb.ts";
import { runEventStoreConformance } from "../src/testing.ts";

// The same suite under Bun: @duckdb/node-api is an N-API addon and loads in both runtimes.
let shared: Promise<DuckdbEventStore> | undefined;
const makeStore = () =>
  (shared ??= (async () => {
    const store = createDuckdbEventStore();
    await store.migrate();
    return store;
  })());

runEventStoreConformance({ describe, test, expect }, makeStore, { name: "duckdb (bun)" });
