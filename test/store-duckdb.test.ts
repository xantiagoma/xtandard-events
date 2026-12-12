import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DuckDBInstance } from "@duckdb/node-api";
import { afterAll, describe, expect, test, vi } from "vitest";
import {
  createDuckdbEventStore,
  isRemoteParquetPath,
  parquetSecretSql,
  readEventsParquet,
  writeEventsParquet,
  type DuckdbEventStore,
} from "../src/entry-store-duckdb.ts";
import { createMemoryEventStore } from "../src/entry-store-memory.ts";
import type { StoredEvent } from "../src/schema.ts";
import { loadReportFixtures, runEventStoreConformance } from "../src/testing.ts";

vi.setConfig({ testTimeout: 60_000 });

const dir = mkdtempSync(join(tmpdir(), "xtandard-events-duckdb-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

let shared: Promise<DuckdbEventStore> | undefined;
const makeStore = () =>
  (shared ??= (async () => {
    const store = createDuckdbEventStore();
    await store.migrate();
    await store.migrate();
    return store;
  })());

runEventStoreConformance({ describe, test, expect }, makeStore, { name: "duckdb (node-api)" });

describe("duckdb store without rollups", () => {
  let store: Promise<DuckdbEventStore> | undefined;
  runEventStoreConformance(
    { describe, test, expect },
    () =>
      (store ??= (async () => {
        const s = createDuckdbEventStore({ capabilities: { rollups: false } });
        await s.migrate();
        return s;
      })()),
    { name: "duckdb (rollups off)" },
  );
});

const event = (over: Partial<StoredEvent> = {}): StoredEvent => ({
  id: "e1",
  project: "x",
  messageId: "m1",
  type: "track",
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
  ...over,
});

describe("duckdb store extras", () => {
  test("a failed transaction rolls back (events and rollups)", async () => {
    const store = await makeStore();
    const e = event({ id: "rb1", project: "rollback", messageId: "rb" });
    await store.insertEvents([e]);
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
    // the connection is usable after the rollback
    expect((await store.insertEvents([{ ...e, id: "rb4", messageId: "rb4" }])).inserted).toEqual([
      "rb4",
    ]);
  });

  test("a database file persists across stores; close() is idempotent", async () => {
    const path = join(dir, "persist.duckdb");
    const a = createDuckdbEventStore({ path });
    await a.migrate();
    await a.insertEvents([event({ project: "file" })]);
    await a.close();
    await a.close();
    await expect(a.insertEvents([event()])).rejects.toThrow(/closed/);
    const b = createDuckdbEventStore({ path });
    await b.migrate();
    expect((await b.events({ project: "file" })).items.map((e) => e.id)).toEqual(["e1"]);
    await b.close();
  });

  test("a shared instance with two table prefixes; query() reads the tables", async () => {
    const instance = await DuckDBInstance.create(":memory:");
    const one = createDuckdbEventStore({ instance, tablePrefix: "one_" });
    const two = createDuckdbEventStore({ instance, tablePrefix: "two_" });
    await one.migrate();
    await two.migrate();
    await one.insertEvents([event({ project: "p" })]);
    expect((await two.events({ project: "p" })).items).toEqual([]);
    expect(one.tables.events).toBe("one_events");
    const rows = await two.query<{ n: number }>(
      "SELECT COUNT(*) AS n FROM one_events WHERE project = $1",
      ["p"],
    );
    expect(rows).toEqual([{ n: 1 }]);
    const [row] = await one.query<{ v: string }>(
      "SELECT json_extract_string(properties, '$.a') AS v FROM one_events WHERE project = 'p'",
    );
    expect(row).toEqual({ v: null });
    await one.close();
    await two.close();
    // the store never closes an instance it did not open
    const conn = await instance.connect();
    expect((await conn.runAndReadAll("SELECT 1 AS x")).getRowObjectsJS()).toEqual([{ x: 1 }]);
    conn.closeSync();
    instance.closeSync();
  });

  test("capabilities: parquet on, overridable", async () => {
    const store = await makeStore();
    expect(store.capabilities).toMatchObject({ parquet: true, sql: true, rollups: true });
    expect(createDuckdbEventStore({ capabilities: { parquet: false } }).capabilities.parquet).toBe(
      false,
    );
  });

  test("remote paths and secret SQL (escaped, scoped to the bucket)", () => {
    expect(isRemoteParquetPath("s3://b/k.parquet")).toBe(true);
    expect(isRemoteParquetPath("r2://b/k.parquet")).toBe(true);
    expect(isRemoteParquetPath("./k.parquet")).toBe(false);
    expect(
      parquetSecretSql(
        "s1",
        {
          type: "s3",
          keyId: "AK",
          secret: "it's",
          region: "us-east-1",
          endpoint: "localhost:9000",
          urlStyle: "path",
          useSsl: false,
        },
        "s3://bucket/dir/x.parquet",
      ),
    ).toBe(
      "CREATE OR REPLACE TEMPORARY SECRET s1 (TYPE s3, KEY_ID 'AK', SECRET 'it''s', REGION 'us-east-1', ENDPOINT 'localhost:9000', URL_STYLE 'path', USE_SSL false, SCOPE 's3://bucket')",
    );
    expect(parquetSecretSql("s2", { type: "r2", keyId: "k", secret: "s", accountId: "acc" })).toBe(
      "CREATE OR REPLACE TEMPORARY SECRET s2 (TYPE r2, KEY_ID 'k', SECRET 's', ACCOUNT_ID 'acc')",
    );
    expect(() => parquetSecretSql("bad name", { type: "gcs", keyId: "k", secret: "s" })).toThrow();
  });

  test("invalid credential types never reach SQL; DuckDB errors never echo the secret", async () => {
    const bad = [
      { type: "s3 x", keyId: "AKIAEXAMPLE", secret: "TOPSECRET123" },
      { type: "s3", keyId: "AKIAEXAMPLE", secret: "TOPSECRET123", urlStyle: "bogus" },
    ] as never[];
    for (const credentials of bad) {
      expect(() => parquetSecretSql("s", credentials)).toThrow(/type|urlStyle/);
    }
    const store = await makeStore();
    for (const credentials of bad) {
      const error = (await store
        .exportParquet({ project: "p", path: "s3://bucket/x.parquet", credentials })
        .catch((e: Error) => e)) as Error;
      expect(error).toBeInstanceOf(Error);
      expect(error.message).not.toContain("TOPSECRET123");
    }
    // A value DuckDB itself refuses (a malformed endpoint) is redacted from its error too.
    const error = (await store
      .exportParquet({
        project: "p",
        path: "s3://bucket/x.parquet",
        credentials: {
          type: "s3",
          keyId: "AKIAEXAMPLE",
          secret: "TOPSECRET123",
          useSsl: "x" as never,
        },
      })
      .catch((e: Error) => e)) as Error | { rows: number };
    if (error instanceof Error) expect(error.message).not.toContain("TOPSECRET123");
  });

  test("a temporary secret is created for the call and dropped after", async () => {
    const store = await makeStore();
    const path = join(dir, "secret.parquet");
    await store.exportParquet({
      project: "none",
      path,
      credentials: { type: "s3", keyId: "k", secret: "s", endpoint: "localhost:1" },
    });
    expect(await store.query("SELECT name FROM duckdb_secrets()")).toEqual([]);
  });

  test("writeEventsParquet / readEventsParquet move any store's events", async () => {
    const memory = createMemoryEventStore();
    await loadReportFixtures(memory, "mem");
    const path = join(dir, "memory.parquet");
    const written = await writeEventsParquet(memory.exportEvents({ project: "mem" }), { path });
    expect(written).toEqual({ rows: 38, path });
    const back: StoredEvent[] = [];
    for await (const e of readEventsParquet(path)) back.push(e);
    const original: StoredEvent[] = [];
    for await (const e of memory.exportEvents({ project: "mem" })) original.push(e);
    expect(back).toEqual(original);
    const renamed: StoredEvent[] = [];
    for await (const e of readEventsParquet(path, { project: "copy" })) renamed.push(e);
    expect(renamed.every((e) => e.project === "copy")).toBe(true);
    const empty = join(dir, "empty.parquet");
    expect((await writeEventsParquet([], { path: empty })).rows).toBe(0);
    await expect(
      writeEventsParquet([event({ project: "a" }), event({ project: "b", messageId: "m2" })], {
        path: empty,
      }),
    ).rejects.toThrow(/more than one project/);
  });
});

describe("engine on the duckdb store", () => {
  test("ingest, reports, exportParquet / importParquet; UnsupportedError elsewhere", async () => {
    const { createEvents } = await import("../src/engine.ts");
    const T0 = Date.UTC(2026, 2, 2, 10);
    const store = createDuckdbEventStore();
    await store.migrate();
    const events = createEvents({ store, now: () => T0 });
    await events.page({ anonymousId: "device", messageId: "m1" });
    await events.identify({ userId: "u1", anonymousId: "device", messageId: "m2" });
    await events.track({ userId: "u1", event: "Purchased", messageId: "m3" });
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
    const path = join(dir, "engine.parquet");
    expect(await events.exportParquet({ project: "default", path })).toEqual({ rows: 3, path });
    expect(await events.importParquet(path, { project: "restored" })).toEqual({
      inserted: 3,
      duplicates: 0,
    });
    const restored: string[] = [];
    for await (const e of events.export({ project: "restored" })) restored.push(e.messageId);
    expect(restored).toEqual(["m1", "m2", "m3"]);
    await events.close();
    await store.close();

    const memory = createEvents({ store: createMemoryEventStore() });
    await expect(memory.exportParquet({ project: "default", path })).rejects.toMatchObject({
      name: "UnsupportedError",
    });
    await expect(memory.importParquet(path)).rejects.toMatchObject({ name: "UnsupportedError" });
    const readonly = createEvents({ store: createDuckdbEventStore(), readonly: true });
    await expect(readonly.importParquet(path)).rejects.toMatchObject({ name: "ReadonlyError" });
  });
});

describe("Parquet over HTTP (GET /api/projects/:project/export?format=parquet)", () => {
  test("streams a Parquet file that imports back into a fresh store", async () => {
    const { createEvents } = await import("../src/engine.ts");
    const { createFetchHandler } = await import("../src/server/create-fetch-handler.ts");
    const store = createDuckdbEventStore();
    await store.migrate();
    const events = createEvents({ store });
    await events.ingest(
      Array.from({ length: 25 }, (_, i) => ({
        type: "track" as const,
        userId: `u${i % 5}`,
        event: i % 2 ? "Clicked" : "Viewed",
        messageId: `m${i}`,
        timestamp: new Date(Date.UTC(2026, 0, 1 + (i % 7))).toISOString(),
      })),
    );
    const { fetch } = createFetchHandler({ events });
    const res = await fetch(new Request("http://x/api/projects/default/export?format=parquet"));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/vnd.apache.parquet");
    const bytes = new Uint8Array(await res.arrayBuffer());
    expect(Number(res.headers.get("content-length"))).toBe(bytes.length);
    const magic = (b: Uint8Array) => new TextDecoder().decode(b);
    expect(magic(bytes.subarray(0, 4))).toBe("PAR1");
    expect(magic(bytes.subarray(bytes.length - 4))).toBe("PAR1");

    const dir = mkdtempSync(join(tmpdir(), "events-parquet-http-"));
    try {
      const path = join(dir, "back.parquet");
      writeFileSync(path, bytes);
      const fresh = createDuckdbEventStore();
      await fresh.migrate();
      await fresh.importParquet!(path);
      const page = await fresh.events({ project: "default", limit: 100 });
      expect(page.items).toHaveLength(25);
      await fresh.close?.();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    await store.close?.();
  });
});
