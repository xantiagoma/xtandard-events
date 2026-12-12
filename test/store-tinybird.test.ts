import { describe, expect, test } from "vitest";
import { createMemoryEventStore } from "../src/entry-store-memory.ts";
import {
  createTinybirdClient,
  DEFAULT_TINYBIRD_DATASOURCE,
  createTinybirdEventStore,
  TINYBIRD_COLUMNS,
  tinybirdDatasource,
  TinybirdError,
  type TinybirdEventStore,
} from "../src/entry-store-tinybird.ts";
import { EVENT_COLUMNS } from "../src/store/clickhouse/sql.ts";
import { runEventStoreConformance } from "../src/testing.ts";
import { reportFixtures } from "../src/testing/fixtures.ts";
import { deployTinybirdDatasource, tinybirdLocalToken } from "./tinybird-local.ts";

interface Captured {
  url: URL;
  init: RequestInit;
  body: string;
}

function mockFetch(respond: (req: Captured) => Response | unknown) {
  const calls: Captured[] = [];
  const fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const req = { url: new URL(String(input)), init, body: String(init.body ?? "") };
    calls.push(req);
    const out = respond(req);
    if (out instanceof Response) return out;
    return new Response(out === undefined ? "" : JSON.stringify(out), { status: 200 });
  }) as typeof globalThis.fetch;
  return { fetch, calls };
}

const form = (req: Captured) => new URLSearchParams(req.body);

describe("tinybird data source and client (mocked fetch)", () => {
  test("the .datasource file lists every event column with its JSON path", () => {
    expect(TINYBIRD_COLUMNS.map(([c]) => c)).toEqual([...EVENT_COLUMNS]);
    const file = tinybirdDatasource({
      ttl: "toDateTime(intDiv(timestamp, 1000)) + INTERVAL 1 YEAR",
    });
    expect(file).toContain("SCHEMA >");
    expect(file).toContain("    `message_id` String `json:$.message_id`,");
    expect(file).toContain("    `bot` Bool `json:$.bot`\n");
    expect(file).toContain('ENGINE "MergeTree"');
    expect(file).toContain('ENGINE_SORTING_KEY "project, event, timestamp, id"');
    expect(file).toContain('ENGINE_TTL "toDateTime(intDiv(timestamp, 1000)) + INTERVAL 1 YEAR"');
    expect(tinybirdDatasource()).not.toContain("ENGINE_TTL");
  });

  test("sql posts q= with FORMAT JSON and a bearer token; errors carry the API message", async () => {
    const { fetch, calls } = mockFetch((req) =>
      form(req).get("q")!.includes("boom")
        ? new Response(JSON.stringify({ error: "Unknown identifier boom" }), { status: 400 })
        : { data: [{ n: 1 }] },
    );
    const client = createTinybirdClient({ token: "t0k", host: "http://tb.test/", fetch });
    expect(await client.sql("SELECT 1 AS n")).toEqual([{ n: 1 }]);
    expect(calls[0]!.url.toString()).toBe("http://tb.test/v0/sql");
    expect(form(calls[0]!).get("q")).toBe("SELECT 1 AS n\nFORMAT JSON");
    expect(new Headers(calls[0]!.init.headers).get("Authorization")).toBe("Bearer t0k");
    const error = await client.sql("SELECT boom").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TinybirdError);
    expect((error as TinybirdError).name).toBe("TinybirdError");
    expect((error as TinybirdError).status).toBe(400);
    expect((error as Error).message).toContain("Unknown identifier boom");
  });

  test("append sends NDJSON with wait=true; quarantined rows are an error", async () => {
    let quarantine = 0;
    const { fetch, calls } = mockFetch(() => ({
      successful_rows: 2,
      quarantined_rows: quarantine,
    }));
    const client = createTinybirdClient({ token: "t", host: "http://tb.test", fetch });
    await client.append("ev", [{ a: 1 }, { a: "x\ny" }], true);
    expect(calls[0]!.url.search).toBe("?name=ev&wait=true");
    expect(calls[0]!.body).toBe('{"a":1}\n{"a":"x\\ny"}');
    await client.append("ev", [{ a: 1 }], false);
    expect(calls[1]!.url.search).toBe("?name=ev");
    quarantine = 1;
    await expect(client.append("ev", [{ a: 1 }], true)).rejects.toThrow(/ev_quarantine/);
  });

  test("deleteWhere starts a job and polls it until done (or failed)", async () => {
    let polls = 0;
    let fail = false;
    const { fetch, calls } = mockFetch((req) => {
      if (req.url.pathname.endsWith("/delete"))
        return { job_id: "j1", job_url: "http://elsewhere/x" };
      polls++;
      return { status: polls < 3 ? "working" : fail ? "error" : "done", error: "nope" };
    });
    const client = createTinybirdClient({ token: "t", host: "http://tb.test", fetch });
    await client.deleteWhere("ev", "project = 'p'");
    expect(form(calls[0]!).get("delete_condition")).toBe("project = 'p'");
    expect(calls.slice(1).map((c) => c.url.pathname)).toEqual(Array(3).fill("/v0/jobs/j1"));
    polls = 0;
    fail = true;
    await expect(client.deleteWhere("ev", "1")).rejects.toThrow(/delete job j1 error/);
  });

  test("migrate: present → nothing; missing on Classic → created; missing on Forward → how to deploy", async () => {
    let state: "present" | "classic" | "forward" = "present";
    const { fetch, calls } = mockFetch((req) => {
      if (req.init.method === undefined) {
        return state === "present" ? { name: "ev" } : new Response("{}", { status: 404 });
      }
      if (state === "forward") {
        return new Response(
          JSON.stringify({
            error:
              "Adding or modifying data sources to this workspace can only be done via deployments.",
          }),
          { status: 403 },
        );
      }
      return { datasource: {} };
    });
    const store = createTinybirdEventStore({
      token: "t",
      host: "http://tb.test",
      datasource: "ev",
      companion: createMemoryEventStore(),
      fetch,
    });
    await store.migrate();
    expect(calls).toHaveLength(1);
    state = "classic";
    await store.migrate();
    const create = form(calls[2]!);
    expect(create.get("mode")).toBe("create");
    expect(create.get("format")).toBe("ndjson");
    expect(create.get("schema")).toContain("`distinct_id` String `json:$.distinct_id`");
    expect(create.get("engine_sorting_key")).toBe("project, event, timestamp, id");
    state = "forward";
    await expect(store.migrate()).rejects.toThrow(/tinybirdDatasource\(\).*tb deploy/);
  });

  test("capabilities: companion identity, full reports, exact; no rollups, no parquet", () => {
    const store = createTinybirdEventStore({
      token: "t",
      companion: createMemoryEventStore(),
      fetch: (() => {
        throw new Error("no requests");
      }) as never,
    });
    expect(store.datasource).toBe("xtandard_events");
    expect(store.capabilities).toMatchObject({
      identity: "companion",
      rollups: false,
      trends: true,
      funnels: true,
      retention: true,
      timelines: true,
      exactUniques: true,
      timeZones: true,
      dedupe: true,
      deletes: true,
      parquet: false,
      identityLocks: false,
      transactions: false,
    });
    expect(store.withProjectLock).toBeUndefined();
    expect(() =>
      createTinybirdEventStore({
        token: "t",
        datasource: "x; drop",
        companion: createMemoryEventStore(),
      }),
    ).toThrow(/Invalid datasource/);
    expect(() => createTinybirdEventStore({ token: "t", companion: store })).toThrow(
      /companion store must keep identities/,
    );
  });

  test("a report over maxDistinctIds is a ReportLimitError; no user value reaches the SQL unescaped", async () => {
    const statements: string[] = [];
    const { fetch } = mockFetch((req) => {
      const q = form(req).get("q")!;
      statements.push(q);
      return {
        data: q.startsWith("SELECT DISTINCT e.distinct_id")
          ? [{ d: "a" }, { d: "b" }, { d: "c" }]
          : [],
      };
    });
    const store = createTinybirdEventStore({
      token: "t",
      host: "http://tb.test",
      companion: createMemoryEventStore(),
      fetch,
      maxDistinctIds: 2,
    });
    const query = {
      project: "p'; DROP TABLE x --",
      from: "2026-03-02",
      to: "2026-03-09",
      interval: "day" as const,
      series: [{ event: "A'--", math: "uniques" as const }],
    };
    const error = await store.trends(query).catch((e: unknown) => e);
    expect((error as Error).name).toBe("ReportLimitError");
    expect(statements[0]).toContain("LIMIT 3");
    expect(statements[0]).toContain("'p\\'; DROP TABLE x --'");
    expect(statements[0]).toContain("'A\\'--'");
    // totals need no identity map
    statements.length = 0;
    await store.trends({ ...query, series: [{ event: "A", math: "total" }] });
    expect(statements).toHaveLength(2);
    expect(statements.some((s) => s.startsWith("SELECT DISTINCT"))).toBe(false);
  });
});

const url = process.env.TINYBIRD_URL;

describe.skipIf(!url)("tinybird (live TINYBIRD_URL)", () => {
  // The default data source, shared with the example demo: a tinybird-local deployment replaces
  // the whole project, so both deploy the same one (projects keep their rows apart).
  const datasource = DEFAULT_TINYBIRD_DATASOURCE;
  let ready: Promise<string> | undefined;
  const token = () =>
    (ready ??= (async () => {
      const t = process.env.TINYBIRD_TOKEN ?? (await tinybirdLocalToken(url!));
      await deployTinybirdDatasource(url!, t, datasource, tinybirdDatasource());
      return t;
    })());

  const make = (companion: () => ReturnType<typeof createMemoryEventStore>) => {
    let store: Promise<TinybirdEventStore> | undefined;
    return () =>
      (store ??= (async () => {
        const s = createTinybirdEventStore({
          token: await token(),
          host: url!,
          datasource,
          companion: companion(),
        });
        await s.migrate();
        await s.migrate(); // idempotent
        return s;
      })());
  };

  runEventStoreConformance({ describe, test, expect }, make(createMemoryEventStore), {
    name: "tinybird (live, memory companion)",
    timeout: 120_000,
  });

  test("the inlined identity map: an alias counts as its person in uniques", async () => {
    const s = await make(createMemoryEventStore)();
    const p = `tbx_${Math.random().toString(36).slice(2, 10)}`;
    const events = reportFixtures.events(p).slice(0, 9); // P1: a1 + u1
    await s.insertEvents(events);
    const a = await s.ensurePerson(p, "a1", 1);
    const u = await s.ensurePerson(p, "u1", 2);
    const q = {
      project: p,
      from: "2026-03-02",
      to: "2026-03-23",
      interval: "week" as const,
      series: [{ event: "$any", math: "uniques" as const }],
    };
    expect((await s.trends(q)).lines[0]!.total).toBe(2);
    await s.mergePersons(p, a.personId, u.personId);
    expect((await s.trends(q)).lines[0]!.total).toBe(1);
  }, 120_000);
});
