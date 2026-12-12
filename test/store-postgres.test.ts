import { PGlite } from "@electric-sql/pglite";
import { drizzle as drizzlePglite } from "drizzle-orm/pglite";
import { drizzle as drizzlePg } from "drizzle-orm/node-postgres";
import pg from "pg";
import { afterAll, describe, expect, test, vi } from "vitest";
import { createPostgresEventStore } from "../src/entry-store-postgres.ts";
import type { DrizzleEventStore } from "../src/store/drizzle-types.ts";
import { runEventStoreConformance } from "../src/testing.ts";
import { mergeHookWritingElsewhere } from "./merge-hook.ts";

// PGlite boots and runs single-threaded WASM; give loaded CI machines room.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const pglite = new PGlite();
let pgliteStore: Promise<DrizzleEventStore> | undefined;
const makePglite = () =>
  (pgliteStore ??= (async () => {
    const store = createPostgresEventStore({ db: drizzlePglite(pglite), tablePrefix: "cf_" });
    await store.migrate();
    await store.migrate(); // idempotent
    return store;
  })());

runEventStoreConformance({ describe, test, expect }, makePglite, { name: "postgres (PGlite)" });

describe("postgres store extras (PGlite)", () => {
  test("a before(person.merge) hook writing to another project doesn't deadlock (I5)", async () => {
    const store = await makePglite();
    expect(store.capabilities.identityLocks).toBe(true);
    expect(await mergeHookWritingElsewhere(store, { tag: "pgl_ok" })).toEqual({
      finished: true,
      hookCalls: 1,
      merged: true,
      audit: ["Merge Requested"],
    });
    // A denying hook's own write stands (it ran outside the lock); the merge is skipped.
    expect(await mergeHookWritingElsewhere(store, { tag: "pgl_deny", deny: true })).toEqual({
      finished: true,
      hookCalls: 1,
      merged: false,
      audit: ["Merge Requested"],
    });
  });
  test("kv() is a kit KV storage on the same database", async () => {
    const store = await makePglite();
    const kv = store.kv();
    await kv.setItem("evt/projects/a", { id: "a" });
    expect(await kv.getItem("evt/projects/a")).toEqual({ id: "a" });
    const rows = await pglite.query<{ n: number }>("SELECT COUNT(*)::int AS n FROM cf_kv");
    expect(rows.rows[0]!.n).toBe(1);
  });

  test("rejects an unsafe table prefix", () => {
    expect(() =>
      createPostgresEventStore({ db: drizzlePglite(pglite), tablePrefix: "x; drop" }),
    ).toThrow(/tablePrefix/);
  });
});

const url = process.env.POSTGRES_URL;
describe.skipIf(!url)("postgres (live POSTGRES_URL)", () => {
  const pool = url ? new pg.Pool({ connectionString: url }) : undefined;
  const prefix = `xe_${Math.random().toString(36).slice(2, 8)}_`;
  let live: Promise<DrizzleEventStore> | undefined;
  const makeLive = () =>
    (live ??= (async () => {
      const store = createPostgresEventStore({ db: drizzlePg(pool!), tablePrefix: prefix });
      await store.migrate();
      return store;
    })());
  afterAll(async () => {
    if (!pool) return;
    const store = await live;
    if (store) {
      for (const t of Object.values(store.tables)) await pool.query(`DROP TABLE IF EXISTS ${t}`);
    }
    await pool.end();
  });
  runEventStoreConformance({ describe, test, expect }, makeLive, { name: "postgres (live)" });
});

afterAll(async () => {
  await pglite.close();
});
