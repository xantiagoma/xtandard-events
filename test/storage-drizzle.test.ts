import { createClient } from "@libsql/client";
import { getTableName } from "drizzle-orm";
import { drizzle as drizzleLibsql } from "drizzle-orm/libsql";
import { text } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/pglite";
import { describe, expect, test } from "vitest";
import { mysqlEventsKvTable } from "../src/drizzle/mysql.ts";
import { pgEventsKvTable } from "../src/drizzle/pg.ts";
import { sqliteEventsKvTable } from "../src/drizzle/sqlite.ts";
import { isWatchable } from "../src/storage/contract.ts";
import { createDrizzleStorage, detectDrizzleDialect } from "../src/storage/drizzle.ts";
import { pglite, uniqueTable } from "./pglite.ts";
import { runStorageContractTests } from "./storage-contract.ts";

/** A fresh KV table in the shared PGlite. */
async function pgTable() {
  const name = uniqueTable("kv");
  await pglite().exec(
    `CREATE TABLE ${name} (key text COLLATE "C" PRIMARY KEY, value jsonb NOT NULL)`,
  );
  return pgEventsKvTable(name);
}

/**
 * The shared contract suite over a Postgres Drizzle database (in-process
 * PGlite) and a SQLite one (libSQL `:memory:`). The test creates the table
 * (mirroring a consumer's migration — the adapter issues no DDL); this also
 * proves real Drizzle dbs satisfy the adapter's structural `db` type.
 */
const t = { describe, test, expect };
const capabilities = { compareAndSwap: true, watch: false };

runStorageContractTests(
  "drizzle (pg/pglite)",
  async () => createDrizzleStorage({ db: drizzle(pglite()), table: await pgTable() }),
  { t, capabilities },
);

/** The libSQL client behind each sqlite storage, for writing legacy rows directly. */
const sqliteClients = new WeakMap<object, ReturnType<typeof createClient>>();

runStorageContractTests(
  "drizzle (sqlite/libsql)",
  async () => {
    const client = createClient({ url: ":memory:" });
    await client.execute(
      "CREATE TABLE xtandard_events_kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
    );
    const storage = createDrizzleStorage({
      db: drizzleLibsql(client),
      table: sqliteEventsKvTable("xtandard_events_kv"),
    });
    sqliteClients.set(storage, client);
    return storage;
  },
  {
    t,
    capabilities,
    // Rows written before canonical JSON (key order as the caller gave it).
    seedLegacy: async (storage, key, rawJson) => {
      await sqliteClients.get(storage)!.execute({
        sql: "INSERT OR REPLACE INTO xtandard_events_kv (key, value) VALUES (?, ?)",
        args: [key, rawJson],
      });
    },
  },
);

describe("createDrizzleStorage", () => {
  test("detects the dialect from the db, or refuses", () => {
    expect(detectDrizzleDialect(drizzle(pglite()))).toBe("pg");
    expect(detectDrizzleDialect(drizzleLibsql(createClient({ url: ":memory:" })))).toBe("sqlite");
    expect(() => detectDrizzleDialect({})).toThrow(/dialect/);
    expect(() =>
      createDrizzleStorage({ db: {}, table: sqliteEventsKvTable() }).getItem("k"),
    ).toThrow(/@xtandard\/events\/storage\/drizzle/);
    expect(() => detectDrizzleDialect(null)).toThrow(/dialect/);
  });

  test("an explicit dialect skips detection", async () => {
    const storage = createDrizzleStorage({
      db: drizzle(pglite()),
      table: await pgTable(),
      dialect: "pg",
    });
    await storage.setItem("evt/k", { n: 1 });
    await storage.setItem("evt/k", { n: 2 });
    expect(await storage.getItem("evt/k")).toEqual({ n: 2 });
    expect(isWatchable(storage)).toBe(false);
  });
});

describe("table factories — shape", () => {
  test("all three dialects expose the required columns", () => {
    for (const t of [pgEventsKvTable(), mysqlEventsKvTable(), sqliteEventsKvTable()]) {
      expect(t.key).toBeDefined();
      expect(t.value).toBeDefined();
    }
  });

  test("default table names say events", () => {
    for (const t of [pgEventsKvTable(), mysqlEventsKvTable(), sqliteEventsKvTable()]) {
      expect(getTableName(t)).toBe("xtandard_events_kv");
    }
  });

  test("keys are case-sensitive by construction (collations)", () => {
    expect(pgEventsKvTable().key.getSQLType()).toBe('text COLLATE "C"');
    expect(mysqlEventsKvTable().key.getSQLType()).toBe(
      "varchar(512) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin",
    );
    expect(mysqlEventsKvTable("kv", { keyLength: 191 }).key.getSQLType()).toContain("varchar(191)");
    expect(mysqlEventsKvTable("kv", { keyCollation: "utf8mb4_0900_bin" }).key.getSQLType()).toBe(
      "varchar(512) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin",
    );
  });

  test("schema, extraColumns and extraIndexes extend the tables", () => {
    const t = pgEventsKvTable("kv", {
      schema: "auth",
      extraColumns: () => ({ tenantId: text("tenant_id") }),
    });
    expect((t as unknown as Record<string, unknown>).tenantId).toBeDefined();
    expect(() => mysqlEventsKvTable("kv", { extraIndexes: () => [] })).not.toThrow();
    expect(() => sqliteEventsKvTable("kv", { extraIndexes: () => [] })).not.toThrow();
  });
});
