// TESTING: an app test on the memory store, and a store's conformance run.
import { createEvents, type EventStore } from "@xtandard/events";
import { createMemoryEventStore } from "@xtandard/events/store/memory";
import { runEventStoreConformance } from "@xtandard/events/testing";
import { describe, expect, test } from "vitest";

test("a sign-up reaches the funnel", async () => {
  let now = Date.parse("2026-12-01T10:00:00Z");
  const events = createEvents({ store: createMemoryEventStore(), now: () => now });

  await events.track({ userId: "u1", event: "Signed Up" });
  now += 60_000;
  await events.track({ userId: "u1", event: "Order Completed" });

  const funnel = await events.query.funnel({
    project: "default",
    from: "2026-12-01",
    to: "2026-12-02",
    steps: [{ event: "Signed Up" }, { event: "Order Completed" }],
  });
  expect(funnel.overall.steps.map((s) => s.count)).toEqual([1, 1]);
});

// "Testing a store"
declare function createMyEventStore(options: { url: string }): EventStore;
const store = createMyEventStore({ url: process.env.DATABASE_URL! });
await store.migrate();

runEventStoreConformance({ describe, test, expect }, async () => store, { name: "my store" });
