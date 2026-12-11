/**
 * `bun:sqlite` drivers (storage, and Drizzle over bun:sqlite). Runs via
 * `bun test` (bun:sqlite is unavailable under Node); the vitest-based
 * conformance suites run unchanged because Bun maps `vitest` to `bun:test`.
 *
 *   bun test test/sqlite.bun.test.ts
 */
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { sqliteEventsKvTable } from "../src/drizzle/sqlite.ts";
import { isCompareAndSwap } from "../src/storage/contract.ts";
import { createDrizzleStorage } from "../src/storage/drizzle.ts";
import { createSqliteStorage } from "../src/storage/sqlite.ts";
import { runStorageContractTests } from "./storage-contract.ts";

const t = { describe, test, expect };
const capabilities = { compareAndSwap: true, watch: false };

/** The database behind each storage, for writing legacy (non-canonical) rows directly. */
const databases = new WeakMap<object, { db: Database; table: string }>();
const seedLegacy = async (storage: object, key: string, rawJson: string): Promise<void> => {
  const { db, table } = databases.get(storage)!;
  db.query(`INSERT OR REPLACE INTO ${table} (key, value) VALUES (?, ?)`).run(key, rawJson);
};

const makeSqlite = async () => {
  const db = new Database(":memory:");
  const storage = createSqliteStorage({ database: db, table: "kv" });
  await storage.getKeys(""); // the table is created on first use
  databases.set(storage, { db, table: "kv" });
  return storage;
};

const makeDrizzle = () => {
  const db = new Database(":memory:");
  db.run("CREATE TABLE xtandard_events_kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  const storage = createDrizzleStorage({ db: drizzle(db), table: sqliteEventsKvTable() });
  databases.set(storage, { db, table: "xtandard_events_kv" });
  return storage;
};

runStorageContractTests("sqlite (bun:sqlite)", makeSqlite, { t, capabilities, seedLegacy });
runStorageContractTests("drizzle (bun:sqlite)", makeDrizzle, { t, capabilities, seedLegacy });

describe("sqlite storage", () => {
  test("persists to a borrowed database and leaves it open", async () => {
    const db = new Database(":memory:");
    const storage = createSqliteStorage({ database: db });
    await storage.setItem("evt/projects/a", { b: 1, a: 2 });
    expect(isCompareAndSwap(storage)).toBe(true);
    storage.close();
    const row = db.query("SELECT value FROM xtandard_events_kv").get() as { value: string };
    expect(row.value).toBe('{"a":2,"b":1}'); // canonical JSON
    db.close();
  });

  test("rejects unsafe table names", () => {
    expect(() => createSqliteStorage({ table: "bad; drop" })).toThrow();
  });
});
