import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { createSqliteEventStore } from "../src/entry-store-sqlite.ts";
import type { DrizzleEventStore } from "../src/store/drizzle-types.ts";
import { runEventStoreConformance } from "../src/testing.ts";
import { mergeHookWritingElsewhere } from "./merge-hook.ts";

const sqlite = new Database(":memory:");
let shared: Promise<DrizzleEventStore> | undefined;
const makeStore = () =>
  (shared ??= (async () => {
    const store = createSqliteEventStore({ db: drizzle(sqlite) });
    await store.migrate();
    await store.migrate();
    return store;
  })());

runEventStoreConformance({ describe, test, expect }, makeStore, { name: "sqlite (bun:sqlite)" });

describe("sqlite store extras (bun:sqlite)", () => {
  test("a before(person.merge) hook writing to another project doesn't deadlock (I5)", async () => {
    const store = await makeStore();
    expect(store.capabilities.identityLocks).toBe(true);
    expect(await mergeHookWritingElsewhere(store, { tag: "sq_ok" })).toEqual({
      finished: true,
      hookCalls: 1,
      merged: true,
      audit: ["Merge Requested"],
    });
    // A denying hook's own write stands (it ran outside the lock); the merge is skipped.
    expect(await mergeHookWritingElsewhere(store, { tag: "sq_deny", deny: true })).toEqual({
      finished: true,
      hookCalls: 1,
      merged: false,
      audit: ["Merge Requested"],
    });
  });
  test("kv() is a kit KV storage on the same database", async () => {
    const store = await makeStore();
    await store.kv().setItem("evt/keys/wk_1", { key: "wk_1" });
    expect(await store.kv().getItem("evt/keys/wk_1")).toEqual({ key: "wk_1" });
    const row = sqlite.query("SELECT COUNT(*) AS n FROM xtandard_events_kv").get() as { n: number };
    expect(row.n).toBe(1);
  });

  test("a failed transaction rolls back", async () => {
    const store = await makeStore();
    const e = {
      id: "rb1",
      project: "rollback",
      messageId: "rb",
      type: "track" as const,
      event: "X",
      distinctId: "d",
      userId: null,
      anonymousId: "d",
      groupId: null,
      timestamp: 1,
      receivedAt: 1,
      sentAt: null,
      properties: {},
      traits: null,
      context: {},
      ip: null,
      country: null,
      region: null,
      city: null,
      bot: false,
    };
    await store.insertEvents([e]);
    // same id, different messageId → primary-key violation inside the transaction
    await expect(
      store.insertEvents([
        { ...e, messageId: "rb2" },
        { ...e, id: "rb3", messageId: "rb3" },
      ]),
    ).rejects.toThrow();
    const page = await store.events({ project: "rollback" });
    expect(page.items.map((x) => x.id)).toEqual(["rb1"]);
    const t = await store.trends({
      project: "rollback",
      from: 0,
      to: 86_400_000,
      interval: "day",
      series: [{ event: "X", math: "total" }],
    });
    expect(t.lines[0]!.total).toBe(1);
  });
});

describe("engine on the sqlite store (bun:sqlite)", () => {
  test("ingest, identity and reports end to end, config on store.kv()", async () => {
    const { createEvents } = await import("../src/engine.ts");
    const T0 = Date.UTC(2026, 2, 2, 10);
    const store = createSqliteEventStore({ db: drizzle(new Database(":memory:")) });
    await store.migrate();
    const events = createEvents({ store, storage: store.kv(), now: () => T0 });
    await events.page({ anonymousId: "device", messageId: "m1" });
    await events.identify({ userId: "u1", anonymousId: "device", messageId: "m2" });
    await events.track({ userId: "u1", event: "Purchased", messageId: "m3" });
    await events.track({ userId: "u1", event: "Purchased", messageId: "m3" }); // duplicate
    const range = { project: "default", from: T0 - 86_400_000, to: T0 + 86_400_000 };
    const trends = await events.query.trends({
      ...range,
      interval: "day",
      series: [
        { event: "$any", math: "uniques" },
        { event: "Purchased", math: "total" },
      ],
    });
    expect(trends.lines.map((l) => l.total)).toEqual([1, 1]);
    const funnel = await events.query.funnel({
      ...range,
      steps: [{ event: "$page" }, { event: "Purchased" }],
    });
    expect(funnel.overall.steps.map((s) => s.count)).toEqual([1, 0]); // same millisecond: not "later"
    expect(await events.projects.list()).toHaveLength(1);
  });
});
