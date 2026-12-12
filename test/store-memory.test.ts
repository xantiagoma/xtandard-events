import { describe, expect, test } from "vitest";
import { createMemoryEventStore } from "../src/entry-store-memory.ts";
import { runEventStoreConformance } from "../src/testing.ts";

runEventStoreConformance({ describe, test, expect }, () => createMemoryEventStore(), {
  name: "memory store",
});

describe("memory store without rollups", () => {
  runEventStoreConformance(
    { describe, test, expect },
    () => createMemoryEventStore({ capabilities: { rollups: false } }),
    { name: "memory store (rollups off)" },
  );
});

describe("memory store reporting UTC only", () => {
  runEventStoreConformance(
    { describe, test, expect },
    () => createMemoryEventStore({ capabilities: { timeZones: false } }),
    { name: "memory store (timeZones off)" },
  );
});
