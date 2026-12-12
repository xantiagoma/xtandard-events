/**
 * The MySQL / MariaDB event store against live servers: the full conformance suite on MySQL 8
 * (`MYSQL_URL`, the kit CI service; locally Docker `mysql:8`) and on MariaDB 11 (`MARIADB_URL`,
 * Docker `mariadb:11`; the `stores` CI workflow). Each run works in its own database, dropped
 * afterwards. Skips when the URL is unset.
 */
import { drizzle } from "drizzle-orm/mysql2";
import mysql from "mysql2/promise";
import { afterAll, describe, expect, test, vi } from "vitest";
import { createMysqlEventStore, type MysqlCollation } from "../src/entry-store-mysql.ts";
import type { DrizzleEventStore } from "../src/store/drizzle-types.ts";
import { likeToBang } from "../src/store/sql/dialect-mysql.ts";
import { runEventStoreConformance } from "../src/testing.ts";
import { mergeHookWritingElsewhere } from "./merge-hook.ts";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

test("likeToBang: backslash escapes become ! escapes", () => {
  expect(likeToBang("Pro\\_x")).toBe("Pro!_x");
  expect(likeToBang("100\\%")).toBe("100!%");
  expect(likeToBang("a!b%")).toBe("a!!b%");
  expect(likeToBang("\\\\")).toBe("\\");
  expect(likeToBang("a\\")).toBe("a\\");
  expect(likeToBang("\\a")).toBe("a");
});

// Test servers only (Docker / CI on localhost): the first caching_sha2_password login needs the
// server's RSA key, which mysql2 refuses to fetch over plain TCP unless allowed.
const conn = (uri: string) => ({ uri, allowPublicKeyRetrieval: true });

function liveSuite(label: string, url: string | undefined, collation: MysqlCollation) {
  describe.skipIf(!url)(`${label} (live)`, () => {
    const dbName = `xe_store_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    let pool: mysql.Pool | undefined;
    let store: Promise<DrizzleEventStore> | undefined;
    const make = () =>
      (store ??= (async () => {
        const admin = await mysql.createConnection(conn(url!));
        await admin.query(`CREATE DATABASE IF NOT EXISTS \`${dbName}\``);
        await admin.end();
        pool = mysql.createPool({ ...conn(url!), database: dbName, connectionLimit: 8 });
        const s = createMysqlEventStore({ db: drizzle({ client: pool }), collation });
        await s.migrate();
        await s.migrate(); // idempotent
        return s;
      })());

    runEventStoreConformance({ describe, test, expect }, make, { name: label });

    describe(`${label} extras`, () => {
      // On MariaDB too since @xtandard/kit 0.1.4 (its Drizzle KV no longer needs `CAST(… AS json)`).
      test("kv() is a kit KV storage on the same database", async () => {
        const s = await make();
        await s.kv().setItem("evt/projects/Acme", { id: "Acme" });
        await s.kv().setItem("evt/projects/acme", { id: "acme" });
        await s.kv().setItem("evt/projects/acme", { id: "acme", v: 2 });
        expect(await s.kv().getItem("evt/projects/Acme")).toEqual({ id: "Acme" });
        expect(await s.kv().getItem("evt/projects/acme")).toEqual({ id: "acme", v: 2 });
        expect(
          await s.kv().compareAndSwap?.({
            key: "evt/projects/acme",
            expected: { v: 2, id: "acme" },
            next: { id: "acme", v: 3 },
          }),
        ).toBe(true);
        const [rows] = await pool!.query(`SELECT COUNT(*) AS n FROM ${s.tables.kv}`);
        expect(Number((rows as { n: number }[])[0]!.n)).toBe(2);
      });

      test("ids are case-sensitive (binary collation)", async () => {
        const s = await make();
        const a = await s.ensurePerson("cs", "Ada", 1);
        const b = await s.ensurePerson("cs", "ada", 1);
        expect(a.personId).not.toBe(b.personId);
        expect(b.created).toBe(true);
      });

      test("a single connection (not a pool) serializes transactions", async () => {
        const single = await mysql.createConnection({ ...conn(url!), database: dbName });
        try {
          const s = createMysqlEventStore({
            db: drizzle({ client: single }),
            tablePrefix: "single_",
            collation,
          });
          await s.migrate();
          const got = await Promise.all(
            Array.from({ length: 6 }, () => s.ensurePerson("single", "same", 1)),
          );
          expect(new Set(got.map((g) => g.personId)).size).toBe(1);
          expect(got.filter((g) => g.created)).toHaveLength(1);
        } finally {
          await single.end();
        }
      });

      test("single connection: a before(person.merge) hook writing elsewhere doesn't deadlock (I5)", async () => {
        await make(); // creates the database
        const single = await mysql.createConnection({ ...conn(url!), database: dbName });
        try {
          const s = createMysqlEventStore({
            db: drizzle({ client: single }),
            tablePrefix: "single_",
            collation,
          });
          await s.migrate();
          expect(await mergeHookWritingElsewhere(s, { tag: "my" })).toEqual({
            finished: true,
            hookCalls: 1,
            merged: true,
            audit: ["Merge Requested"],
          });
        } finally {
          await single.end().catch(() => undefined);
        }
      });
    });

    afterAll(async () => {
      if (!pool) return;
      await pool.query(`DROP DATABASE IF EXISTS \`${dbName}\``);
      await pool.end();
    });
  });
}

liveSuite("mysql", process.env.MYSQL_URL, "utf8mb4_bin");
liveSuite("mariadb", process.env.MARIADB_URL, "utf8mb4_nopad_bin");
