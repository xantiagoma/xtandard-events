import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { createSqliteEventStore } from "../src/entry-store-sqlite.ts";
import type { DrizzleEventStore } from "../src/store/drizzle-types.ts";
import { runEventStoreConformance } from "../src/testing.ts";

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
