import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { drizzle } from "drizzle-orm/libsql";
import { afterAll, describe, expect, test, vi } from "vitest";
import { createSqliteEventStore } from "../src/entry-store-sqlite.ts";
import type { DrizzleEventStore } from "../src/store/drizzle-types.ts";
import { runEventStoreConformance } from "../src/testing.ts";

vi.setConfig({ testTimeout: 60_000 });

// A file database: libsql transactions open a new connection, which `:memory:` can't share.
const dir = mkdtempSync(join(tmpdir(), "xtandard-events-libsql-"));
const client = createClient({ url: `file:${join(dir, "events.db")}` });
let shared: Promise<DrizzleEventStore> | undefined;
const makeStore = () =>
  (shared ??= (async () => {
    const store = createSqliteEventStore({ db: drizzle(client) });
    await store.migrate();
    return store;
  })());

runEventStoreConformance({ describe, test, expect }, makeStore, { name: "sqlite (libsql)" });

afterAll(() => {
  client.close();
  rmSync(dir, { recursive: true, force: true });
});
