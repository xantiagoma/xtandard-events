/**
 * The Workers Analytics Engine store. No local Analytics Engine SQL API exists, so the live part
 * fakes it: a ClickHouse table shaped like a dataset (`index1`, `blob1..20`, `double1..20`,
 * `timestamp`, `_sample_interval`) receives the data points the binding writes, and the SQL API
 * `fetch` runs the store's statements on it (they use only SQL Analytics Engine supports: one
 * table, no joins, no window or JSON functions). Runs when CLICKHOUSE_URL is set.
 */
import { afterAll, describe, expect, test } from "vitest";
import {
  aeString,
  BLOB_LIMIT,
  createAnalyticsEngineEventStore,
  fromRow,
  NULL_BITS,
  toDataPoint,
  type AnalyticsEngineDataPoint,
  type AnalyticsEngineDataset,
  type AnalyticsEngineEventStore,
} from "../src/entry-store-analytics-engine.ts";
import { createMemoryEventStore } from "../src/entry-store-memory.ts";
import type { StoredEvent } from "../src/schema.ts";
import { runEventStoreConformance } from "../src/testing.ts";

const event = (over: Partial<StoredEvent> = {}): StoredEvent => ({
  id: "ev1",
  project: "p",
  messageId: "m1",
  type: "track",
  event: "Clicked",
  distinctId: "d1",
  userId: null,
  anonymousId: "d1",
  groupId: null,
  timestamp: Date.UTC(2026, 0, 5, 10),
  receivedAt: Date.UTC(2026, 0, 5, 10, 0, 1),
  sentAt: null,
  properties: { plan: "pro" },
  traits: null,
  context: { library: { name: "x" } },
  ip: null,
  country: "US",
  region: null,
  city: null,
  bot: false,
  ...over,
});

/** A point back to the row the SQL API returns. */
const rowOf = (p: AnalyticsEngineDataPoint, weight = 1) => {
  const row: Record<string, unknown> = { _sample_interval: weight };
  p.blobs.forEach((b, i) => (row[`blob${i + 1}`] = b));
  p.doubles.forEach((d, i) => (row[`double${i + 1}`] = d));
  return row;
};

function sqlFetch(respond: (sql: string) => unknown) {
  const calls: { url: string; init: RequestInit; body: string }[] = [];
  const fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const body = String(init.body ?? "");
    calls.push({ url: String(input), init, body });
    const out = respond(body);
    return out instanceof Response ? out : new Response(JSON.stringify(out), { status: 200 });
  }) as typeof globalThis.fetch;
  return { fetch, calls };
}

describe("analytics engine layout and SQL (mocked)", () => {
  test("data points: index1 = project, the documented blobs and doubles, a null mask", () => {
    const e = event({ groupId: "acme", sentAt: 5, traits: { a: 1 } });
    const p = toDataPoint(e);
    expect(p.indexes).toEqual(["p"]);
    expect(p.blobs.slice(0, 8)).toEqual(["ev1", "m1", "track", "Clicked", "d1", "", "d1", "acme"]);
    expect(p.blobs[12]).toBe('{"plan":"pro"}');
    expect(p.doubles).toEqual([
      e.timestamp,
      e.receivedAt,
      5,
      0,
      NULL_BITS.userId | NULL_BITS.ip | NULL_BITS.region | NULL_BITS.city,
    ]);
    // every field round-trips, nulls included (the project comes from the query)
    for (const x of [e, event(), event({ userId: "", traits: {}, bot: true, sentAt: 0 })]) {
      expect(fromRow(rowOf(toDataPoint(x))).event).toEqual({ ...x, project: "" });
    }
  });

  test("the 16 KB blob limit: context is dropped first, then the event is refused", () => {
    const big = event({ context: { ua: "x".repeat(BLOB_LIMIT) } });
    expect(toDataPoint(big).blobs[14]).toBe("{}");
    expect(() => toDataPoint(event({ properties: { x: "y".repeat(BLOB_LIMIT) } }))).toThrow(
      /16 KB blob limit/,
    );
    expect(() => toDataPoint(event({ project: "p".repeat(97) }))).toThrow(/96 bytes/);
  });

  test("insertEvents writes one point per event, drops in-batch duplicates only", async () => {
    const points: unknown[] = [];
    const store = createAnalyticsEngineEventStore({
      companion: createMemoryEventStore(),
      dataset: { writeDataPoint: (p) => void points.push(p) },
      datasetName: "ds",
    });
    expect(
      await store.insertEvents([event(), event({ id: "ev2" }), event({ messageId: "m2" })]),
    ).toEqual({
      inserted: ["m1", "m2"],
      duplicates: ["m1"],
    });
    expect(points).toHaveLength(2);
    // no lookup across batches: Analytics Engine can't dedupe
    expect((await store.insertEvents([event()])).inserted).toEqual(["m1"]);
  });

  test("capabilities: sampled, append-only, trends and timelines only", async () => {
    const store = createAnalyticsEngineEventStore({
      companion: createMemoryEventStore(),
      datasetName: "ds",
    });
    expect(store.capabilities).toMatchObject({
      identity: "companion",
      rollups: false,
      trends: true,
      funnels: false,
      retention: false,
      timelines: true,
      exactUniques: false,
      sampled: true,
      timeZones: true,
      dedupe: false,
      deletes: false,
      identityLocks: false,
    });
    const { personId } = await store.ensurePerson("p", "x", 1);
    expect(await store.deletePerson("p", personId).catch((e: Error) => e.name)).toBe(
      "UnsupportedError",
    );
    await expect(store.insertEvents([event()])).rejects.toThrow(/dataset/);
    await expect(store.events({ project: "p" })).rejects.toThrow(/accountId/);
    expect(() =>
      createAnalyticsEngineEventStore({ companion: createMemoryEventStore(), datasetName: "a-b" }),
    ).toThrow(/Invalid datasetName/);
  });

  test("SQL API requests; a plain total sums _sample_interval per slot", async () => {
    const { fetch, calls } = sqlFetch((sql) =>
      sql.includes("SUM(_sample_interval) AS n")
        ? { data: [{ k: Date.UTC(2026, 0, 5) / 86_400_000, n: "20" }] }
        : { data: [] },
    );
    const store = createAnalyticsEngineEventStore({
      companion: createMemoryEventStore(),
      datasetName: "ds",
      accountId: "acc 1",
      apiToken: "cf",
      fetch,
    });
    const t = await store.trends({
      project: "it's",
      from: "2026-01-05",
      to: "2026-01-07",
      interval: "day",
      series: [{ event: "$any", math: "total" }],
    });
    expect(t.lines[0]!.buckets.map((b) => b.value)).toEqual([20, 0]);
    expect(t.lines[0]!.total).toBe(20);
    expect(calls[0]!.url).toBe(
      "https://api.cloudflare.com/client/v4/accounts/acc%201/analytics_engine/sql",
    );
    expect(new Headers(calls[0]!.init.headers).get("Authorization")).toBe("Bearer cf");
    expect(calls[0]!.body).toContain("FROM ds WHERE index1 = 'it''s' AND double4 = 0");
    expect(calls[0]!.body).toContain("floor(double1 / 86400000) AS k");
    expect(calls[0]!.body.endsWith("\nFORMAT JSON")).toBe(true);
    // a non-UTC zone groups by local day in SQL (the offset inlined), not by 15-minute slots
    await store.trends({
      project: "p",
      from: "2026-01-05",
      to: "2026-01-07",
      interval: "day",
      timeZone: "Asia/Kolkata",
      series: [{ event: "$any", math: "total" }],
    });
    expect(calls[1]!.body).toContain("floor((double1 + 19800000) / 86400000) AS k");
    // a DST transition in range: the offset is picked per row with if()
    await store.trends({
      project: "p",
      from: "2026-03-07",
      to: "2026-03-10",
      interval: "week",
      timeZone: "America/New_York",
      series: [{ event: "$any", math: "uniques" }],
    });
    expect(calls[2]!.body).toContain(
      `floor((double1 + if(double1 < ${Date.UTC(2026, 2, 8, 7)}, -18000000, -14400000)) / 86400000) AS k`,
    );
  });

  /** Hostile values a filter, a route id or a cursor can carry. */
  const HOSTILE = ["'", "\\'", "\\\\'", "' OR 1=1 --", "a\\", "\\", "x' OR index1 != '"];

  test("literals: quotes doubled, backslashes escaped, never a backslash-escaped quote", () => {
    expect(aeString("it's")).toBe(`'it''s'`);
    expect(aeString("\\'")).toBe(`'\\\\'''`);
    expect(aeString("' OR 1=1 --")).toBe(`''' OR 1=1 --'`);
    for (const hostile of HOSTILE) {
      const body = aeString(hostile).slice(1, -1);
      // Standard SQL reading: backslash is a plain character and `''` is a quote, so the literal
      // ends at the last quote only when every inner quote is doubled.
      expect(body.replace(/''/g, "")).not.toContain("'");
      // ClickHouse reading: `\\` is one backslash, `''` one quote; no `\'` is ever produced.
      expect(body.replace(/\\\\/g, "")).not.toContain("\\");
      expect(body.replace(/\\\\/g, "\\").replace(/''/g, "'")).toBe(hostile);
    }
  });

  test("literals: control characters and NUL are a ValidationError, before any request", async () => {
    for (const bad of ["a\nb", "a\rb", "a\0b", "\t", "\u001b[0m", "\u007f"]) {
      expect(() => aeString(bad)).toThrow(expect.objectContaining({ name: "ValidationError" }));
    }
    const { fetch, calls } = sqlFetch(() => ({ data: [] }));
    const store = createAnalyticsEngineEventStore({
      companion: createMemoryEventStore(),
      datasetName: "ds",
      accountId: "a",
      apiToken: "t",
      fetch,
    });
    const error = await store
      .events({ project: "p", events: ["x\n' OR 1=1 --"] })
      .catch((e: Error) => e);
    expect((error as Error).name).toBe("ValidationError");
    expect(calls).toHaveLength(0);
  });

  test("a report over maxRows is a ReportLimitError; SQL API errors carry the status", async () => {
    const { fetch } = sqlFetch((sql) =>
      sql.includes("boom")
        ? new Response("unsupported", { status: 422 })
        : { data: [rowOf(toDataPoint(event())), rowOf(toDataPoint(event({ id: "e2" })))] },
    );
    const store = createAnalyticsEngineEventStore({
      companion: createMemoryEventStore(),
      datasetName: "ds",
      accountId: "a",
      apiToken: "t",
      fetch,
      maxRows: 1,
    });
    const error = await store
      .trends({
        project: "p",
        from: "2026-01-05",
        to: "2026-01-06",
        interval: "day",
        series: [{ event: "Clicked", math: "sum", property: "properties.n" }],
      })
      .catch((e: Error) => e);
    expect((error as Error).name).toBe("ReportLimitError");
    await expect(store.sql("SELECT boom")).rejects.toThrow(/Analytics Engine query failed \(422\)/);
  });

  test("rows standing for more than 10 × maxRows sampled events are a ReportLimitError", async () => {
    const { fetch } = sqlFetch(() => ({ data: [rowOf(toDataPoint(event()), 11)] }));
    const store = createAnalyticsEngineEventStore({
      companion: createMemoryEventStore(),
      datasetName: "ds",
      accountId: "a",
      apiToken: "t",
      fetch,
      maxRows: 1,
    });
    const query = {
      project: "p",
      from: "2026-01-05",
      to: "2026-01-06",
      interval: "day" as const,
      series: [{ event: "Clicked", math: "sum" as const, property: "properties.n" }],
    };
    const error = await store.trends(query).catch((e: Error) => e);
    expect((error as Error).name).toBe("ReportLimitError");
    expect((error as Error).message).toContain("11 sampled events");
  });
});

const url = process.env.CLICKHOUSE_URL;
const auth = {
  "X-ClickHouse-User": process.env.CLICKHOUSE_USER ?? "default",
  ...(process.env.CLICKHOUSE_PASSWORD
    ? { "X-ClickHouse-Key": process.env.CLICKHOUSE_PASSWORD }
    : {}),
};

describe.skipIf(!url)("analytics engine over a fake SQL API (live CLICKHOUSE_URL)", () => {
  const table = `xe_ae_${Math.random().toString(36).slice(2, 8)}`;
  const run = async (sql: string, body?: string) => {
    const u = new URL(url!);
    if (body !== undefined) u.searchParams.set("query", sql);
    const response = await fetch(u, { method: "POST", headers: auth, body: body ?? sql });
    if (!response.ok) throw new Error(`ClickHouse ${response.status}: ${await response.text()}`);
    return response;
  };

  const pending: {
    point: Parameters<AnalyticsEngineDataset["writeDataPoint"]>[0];
    weight: number;
  }[] = [];
  let weight = 1;
  const dataset: AnalyticsEngineDataset = {
    writeDataPoint: (point) => void pending.push({ point, weight }),
  };
  /** Data points land before the next query (Analytics Engine's own lag is seconds). */
  const flush = async () => {
    const points = pending.splice(0);
    if (points.length === 0) return;
    const rows = points.map(({ point, weight: w }) => {
      const row: Record<string, unknown> = { index1: point!.indexes![0], _sample_interval: w };
      point!.blobs!.forEach((b, i) => (row[`blob${i + 1}`] = b));
      point!.doubles!.forEach((d, i) => (row[`double${i + 1}`] = d));
      return JSON.stringify(row);
    });
    await run(`INSERT INTO ${table} FORMAT JSONEachRow`, rows.join("\n"));
  };
  /** The SQL API: the statement runs as is on the emulated dataset. */
  const sqlApi = (async (_input: RequestInfo | URL, init: RequestInit = {}) => {
    await flush();
    const u = new URL(url!);
    return fetch(u, { method: "POST", headers: auth, body: String(init.body) });
  }) as typeof fetch;

  let created: Promise<void> | undefined;
  const createTable = () =>
    (created ??= (async () => {
      const blobs = Array.from({ length: 20 }, (_, i) => `blob${i + 1} String`).join(", ");
      const doubles = Array.from({ length: 20 }, (_, i) => `double${i + 1} Float64`).join(", ");
      await run(
        `CREATE TABLE ${table} (index1 String, ${blobs}, ${doubles}, timestamp DateTime DEFAULT now(), _sample_interval UInt32) ENGINE = MergeTree ORDER BY (index1, double1)`,
      );
    })());
  afterAll(async () => {
    if (created) await run(`DROP TABLE IF EXISTS ${table}`);
  });

  let store: AnalyticsEngineEventStore | undefined;
  const make = async () => {
    await createTable();
    return (store ??= createAnalyticsEngineEventStore({
      companion: createMemoryEventStore(),
      dataset,
      datasetName: table,
      accountId: "acc",
      apiToken: "t",
      fetch: sqlApi,
    }));
  };

  runEventStoreConformance({ describe, test, expect }, make, {
    name: "analytics engine (fake SQL API on ClickHouse)",
    timeout: 60_000,
  });

  test("hostile filter values match literally and never cross the project predicate", async () => {
    const s = await make();
    const p = `ae_${Math.random().toString(36).slice(2, 8)}`;
    const other = `${p}_other`;
    const hostile = ["'", "\\'", "\\\\'", "' OR 1=1 --", "a\\", "x' OR index1 != '"];
    await s.insertEvents([
      ...hostile.map((name, i) =>
        event({ project: p, id: `h${i}`, messageId: `h${i}`, event: name, distinctId: name }),
      ),
      event({ project: other, id: "o1", messageId: "o1", event: "' OR 1=1 --" }),
    ]);
    for (const [i, name] of hostile.entries()) {
      const byEvent = await s.events({ project: p, events: [name] });
      expect(byEvent.items.map((e) => e.id)).toEqual([`h${i}`]);
      const byDistinct = await s.events({ project: p, distinctId: name });
      expect(byDistinct.items.map((e) => e.id)).toEqual([`h${i}`]);
      expect(await s.propertyKeys(p, name)).toEqual(["plan"]);
    }
    expect((await s.events({ project: other })).items.map((e) => e.id)).toEqual(["o1"]);
  });

  test("sampled rows count _sample_interval times in totals and sums, once in uniques", async () => {
    const s = await make();
    const p = `ae_${Math.random().toString(36).slice(2, 8)}`;
    weight = 10;
    try {
      await s.insertEvents([
        event({ project: p, messageId: "a", id: "a", properties: { n: 2 } }),
        event({ project: p, messageId: "b", id: "b", distinctId: "d2", properties: { n: 1 } }),
      ]);
    } finally {
      weight = 1;
    }
    const range = { project: p, from: "2026-01-05", to: "2026-01-06", interval: "day" as const };
    const t = await s.trends({
      ...range,
      series: [
        { event: "Clicked", math: "total" },
        { event: "Clicked", math: "sum", property: "properties.n" },
        { event: "Clicked", math: "uniques" },
        {
          event: "Clicked",
          math: "total",
          where: [{ field: "properties.n", filter: { kind: "number", operator: "gte", value: 2 } }],
        },
      ],
    });
    expect(t.lines.map((l) => l.total)).toEqual([20, 30, 2, 10]);
    expect((await s.eventNames(p))[0]!.count).toBe(20);
  });
});
