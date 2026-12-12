/**
 * The TimescaleDB event store: the full conformance suite against a live server
 * (`TIMESCALE_URL`, Docker `timescale/timescaledb:latest-pg16`; the `stores` CI workflow), and the
 * same layout (message-key table instead of a unique index) on PGlite without the extension, so
 * the main CI covers it too.
 */
import { PGlite } from "@electric-sql/pglite";
import { drizzle as drizzlePg } from "drizzle-orm/node-postgres";
import { drizzle as drizzlePglite } from "drizzle-orm/pglite";
import pg from "pg";
import { afterAll, describe, expect, test, vi } from "vitest";
import {
  createTimescaleEventStore,
  type TimescaleEventStore,
} from "../src/entry-store-timescale.ts";
import { runEventStoreConformance } from "../src/testing.ts";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

const pglite = new PGlite();
let layout: Promise<TimescaleEventStore> | undefined;
const makeLayout = () =>
  (layout ??= (async () => {
    const store = createTimescaleEventStore({
      db: drizzlePglite(pglite),
      tablePrefix: "ts_",
      hypertable: false,
    });
    await store.migrate();
    await store.migrate(); // idempotent
    return store;
  })());

runEventStoreConformance({ describe, test, expect }, makeLayout, {
  name: "timescale layout (PGlite, no extension)",
});

describe("timescale layout extras (PGlite)", () => {
  test("message ids live in their own table; deletePerson and deleteProject clear them", async () => {
    const s = await makeLayout();
    const ev = (messageId: string, distinctId: string) => ({
      id: `evt_${messageId}`,
      project: "mk",
      messageId,
      type: "track" as const,
      event: "E",
      distinctId,
      userId: null,
      anonymousId: distinctId,
      groupId: null,
      timestamp: 1_000 + messageId.length,
      receivedAt: 2_000,
      sentAt: null,
      properties: {},
      traits: null,
      context: {},
      ip: null,
      country: null,
      region: null,
      city: null,
      bot: false,
    });
    const keys = async () =>
      (await pglite.query<{ n: number }>("SELECT COUNT(*)::int AS n FROM ts_message_ids")).rows[0]!
        .n;
    const before = await keys();
    expect((await s.insertEvents([ev("a", "x"), ev("b", "y")])).inserted).toEqual(["a", "b"]);
    // A retry with another timestamp is still a duplicate (the key is (project, message_id)).
    expect(await s.insertEvents([{ ...ev("a", "x"), id: "evt_other", timestamp: 9 }])).toEqual({
      inserted: [],
      duplicates: ["a"],
    });
    expect(await keys()).toBe(before + 2);
    const { personId } = await s.ensurePerson("mk", "x", 1);
    await s.deletePerson("mk", personId);
    expect(await keys()).toBe(before + 1);
    expect((await s.insertEvents([ev("a", "x")])).inserted).toEqual(["a"]);
    await s.deleteProject("mk");
    expect(await keys()).toBe(before);
  });

  test("pruneMessageIds drops the keys whose events are gone (after a retention policy)", async () => {
    const s = await makeLayout();
    const ev = (project: string, messageId: string) => ({
      id: `evt_${project}_${messageId}`,
      project,
      messageId,
      type: "track" as const,
      event: "E",
      distinctId: "d",
      userId: null,
      anonymousId: "d",
      groupId: null,
      timestamp: 5_000,
      receivedAt: 5_000,
      sentAt: null,
      properties: {},
      traits: null,
      context: {},
      ip: null,
      country: null,
      region: null,
      city: null,
      bot: false,
    });
    await s.insertEvents([ev("pr1", "old"), ev("pr1", "kept"), ev("pr2", "old")]);
    // What a dropped chunk does: the events go, their keys stay.
    await pglite.query("DELETE FROM ts_events WHERE message_id = 'old'");
    expect(await s.insertEvents([ev("pr1", "old")])).toEqual({ inserted: [], duplicates: ["old"] });
    expect(await s.pruneMessageIds({ project: "pr1" })).toBe(1);
    expect(await s.pruneMessageIds()).toBe(1); // pr2's
    expect(await s.pruneMessageIds()).toBe(0);
    expect((await s.insertEvents([ev("pr1", "old")])).inserted).toEqual(["old"]);
    expect((await s.insertEvents([ev("pr1", "kept")])).duplicates).toEqual(["kept"]);
    await s.deleteProject("pr1");
    await s.deleteProject("pr2");
  });

  test("rejects a bad chunk interval", () => {
    expect(() =>
      createTimescaleEventStore({ db: drizzlePglite(pglite), chunkIntervalMs: 0 }),
    ).toThrow(/chunkIntervalMs/);
  });
});

const url = process.env.TIMESCALE_URL;
describe.skipIf(!url)("timescale (live TIMESCALE_URL)", () => {
  const pool = url ? new pg.Pool({ connectionString: url }) : undefined;
  const prefix = `xe_${Math.random().toString(36).slice(2, 8)}_`;
  let live: Promise<TimescaleEventStore> | undefined;
  const makeLive = () =>
    (live ??= (async () => {
      const store = createTimescaleEventStore({ db: drizzlePg(pool!), tablePrefix: prefix });
      await store.migrate();
      await store.migrate(); // idempotent
      return store;
    })());

  runEventStoreConformance({ describe, test, expect }, makeLive, { name: "timescale (live)" });

  test("events is a hypertable with an integer now function", async () => {
    const store = await makeLive();
    const { rows } = await pool!.query<{ n: number; now: string | null }>(
      `SELECT COUNT(*)::int AS n, MAX(integer_now_func) AS now FROM timescaledb_information.dimensions WHERE hypertable_name = $1`,
      [store.tables.events],
    );
    expect(rows[0]!.n).toBe(1);
    expect(rows[0]!.now).toBe(`${store.tables.events}_now_ms`);
  });

  afterAll(async () => {
    if (!pool) return;
    const store = await live;
    if (store) {
      for (const t of Object.values(store.tables))
        await pool.query(`DROP TABLE IF EXISTS ${t} CASCADE`);
      await pool.query(`DROP FUNCTION IF EXISTS ${store.tables.events}_now_ms()`);
    }
    await pool.end();
  });
});

afterAll(async () => {
  await pglite.close();
});
