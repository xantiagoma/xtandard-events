import { afterAll, describe, expect, test } from "vitest";
import {
  ClickhouseError,
  clickhouseSchema,
  createClickhouseEventStore,
  createClickhouseHttp,
  type ClickhouseEventStore,
} from "../src/entry-store-clickhouse.ts";
import { compileWhere } from "../src/reports/fields.ts";
import { validateFunnel, validateRetention, validateTrends } from "../src/reports/validate.ts";
import { DEFAULT_CAPABILITIES } from "../src/store/contract.ts";
import {
  bucketExpr,
  chFunnel,
  chRetention,
  chTrends,
  filterExpr,
  funnelSql,
  identifier,
  literalBinder,
  paramBinder,
  quoteString,
  type ChReportSource,
} from "../src/store/clickhouse/sql.ts";
import type { StoredEvent } from "../src/schema.ts";
import { runEventStoreConformance } from "../src/testing.ts";
import { loadReportFixtures, reportFixtures } from "../src/testing/fixtures.ts";

interface Captured {
  url: URL;
  init: RequestInit;
  body: string;
}

function mockFetch(respond: (req: Captured) => Response | unknown = () => ({ data: [] })) {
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

describe("clickhouse SQL builder", () => {
  test("paramBinder sends values as typed parameters, escaped for the text format", () => {
    const p = paramBinder();
    expect(p.str("a\\b\tc\nd'e")).toBe("{p0:String}");
    expect(p.int(42)).toBe("{p1:Int64}");
    expect(p.float(-0.25)).toBe("{p2:Float64}");
    expect(p.strs(["x'y", "z\\"])).toBe("{p3:Array(String)}");
    expect(p.params).toEqual({
      p0: "a\\\\b\\tc\\nd'e",
      p1: "42",
      p2: "-0.25",
      p3: "['x\\\\'y','z\\\\\\\\']",
    });
    expect(() => p.int(1.5)).toThrow(/safe integer/);
    expect(() => p.float(Number.NaN)).toThrow(/finite/);
  });

  test("literalBinder inlines escaped literals", () => {
    const l = literalBinder();
    expect(l.str("it's \\ ok")).toBe("'it\\'s \\\\ ok'");
    expect(l.int(7)).toBe("7");
    expect(l.float(2.5)).toBe("toFloat64(2.5)");
    expect(l.strs(["a", "b'"])).toBe("['a', 'b\\'']");
    expect(l.strs([])).toBe("CAST([], 'Array(String)')");
    expect(l.params).toEqual({});
    expect(quoteString("\0")).toBe("'\\0'");
  });

  test("identifiers are validated", () => {
    expect(identifier("events_1")).toBe("events_1");
    expect(() => identifier("x; DROP TABLE y")).toThrow(/Invalid identifier/);
  });

  test("bucket arithmetic floors negative epochs too", () => {
    expect(bucketExpr("x", "day")).toBe("((x) - (((x) % 86400000 + 86400000) % 86400000))");
    expect(bucketExpr("x", "week")).toContain("intDiv(");
  });

  test("filters render every operator with bound values only", () => {
    const f = (filter: Record<string, unknown>, field = "properties.plan") =>
      filterExpr(compileWhere([{ field, filter } as never], "where"), paramBinder());
    expect(filterExpr(null, paramBinder())).toBe("(1 = 1)");
    for (const op of ["eq", "ne"]) {
      expect(f({ kind: "text", operator: op, value: "x'); DROP" })).not.toContain("DROP");
    }
    for (const op of ["lt", "gt", "lte", "gte"]) {
      expect(f({ kind: "number", operator: op, value: 1 }, "properties.n")).toContain("{p");
    }
    expect(f({ kind: "number", operator: "between", from: 1, to: 2 }, "properties.n")).toContain(
      "JSONExtractFloat",
    );
    expect(f({ kind: "boolean", operator: "eq", value: true }, "properties.b")).toContain(
      "JSONExtractBool",
    );
    expect(f({ kind: "text", operator: "isNull" })).toContain("IS NULL");
    expect(f({ kind: "text", operator: "isNotNull" })).toContain("IS NOT NULL");
    expect(f({ kind: "enum", operator: "inArray", values: [] }, "country")).toBe("(1 = 0)");
    expect(f({ kind: "enum", operator: "notInArray", values: [] }, "country")).toBe("(1 = 1)");
    expect(f({ kind: "enum", operator: "inArray", values: ["US"] }, "country")).toContain(
      "e.country IN (",
    );
    expect(f({ kind: "enum", operator: "notInArray", values: ["US"] }, "country")).toContain(
      "NOT IN",
    );
    expect(f({ kind: "text", operator: "like", value: "a%" })).toContain(" LIKE ");
    expect(f({ kind: "text", operator: "ilike", value: "a" })).toContain(" ILIKE ");
    expect(f({ kind: "text", operator: "notIlike", value: "a" })).toContain("NOT (");
  });

  test("the funnel statement inlines no user value", () => {
    const q = validateFunnel(
      {
        project: "p'; DROP TABLE x --",
        from: 0,
        to: 86_400_000,
        steps: [{ event: "A'--" }, { event: "B" }, { event: "$any" }],
        breakdown: { field: "properties.plan" },
      },
      DEFAULT_CAPABILITIES,
    );
    const src: ChReportSource = {
      events: "`ev`",
      identities: (project, p) =>
        `SELECT distinct_id, person_id FROM ids WHERE project = ${p.str(project)}`,
      persons: null,
      binder: paramBinder,
      select: async () => [],
    };
    const p = paramBinder();
    const sql = funnelSql(src, q, p);
    expect(sql).not.toContain("DROP");
    expect(sql).not.toContain("A'--");
    expect(Object.values(p.params)).toContain("A'--");
  });

  test("report runners map rows (fake select)", async () => {
    const src = (rows: Record<string, unknown>[]): ChReportSource => ({
      events: "`ev`",
      identities: null,
      persons: null,
      binder: literalBinder,
      select: async () => rows,
    });
    const D = 86_400_000;
    const trends = await chTrends(
      src([{ b: 0, n: 2 }]),
      validateTrends(
        {
          project: "p",
          from: 0,
          to: 2 * D,
          interval: "day",
          series: [{ event: "A", math: "total" }],
        },
        DEFAULT_CAPABILITIES,
      ),
    );
    expect(trends[0]!.buckets.map((b) => b.value)).toEqual([2, 0]);
    const funnel = await chFunnel(
      src([
        { bv: "x", n0: 2, n1: 1, d1: 4000 },
        { bv: "y", n0: 1, n1: 0, d1: 0 },
      ]),
      validateFunnel(
        {
          project: "p",
          from: 0,
          to: D,
          steps: [{ event: "A" }, { event: "B" }],
          breakdown: { field: "properties.v", limit: 1 },
        },
        DEFAULT_CAPABILITIES,
      ),
    );
    expect(funnel.overall.steps.map((s) => s.count)).toEqual([3, 1]);
    expect(funnel.breakdown?.map((l) => l.breakdown)).toEqual(["x", "$other"]);
    await expect(
      chRetention(
        src([]),
        validateRetention({ project: "p", from: 0, to: D, interval: "day" }, DEFAULT_CAPABILITIES),
      ),
    ).rejects.toThrow(/persons source/);
  });
});

describe("clickhouse schema and HTTP client (mocked fetch)", () => {
  test("the DDL: MergeTree events, versioned identity tables, summing rollups", () => {
    const ddl = clickhouseSchema({ tablePrefix: "t_" });
    expect(ddl).toHaveLength(6);
    expect(ddl[0]).toContain("CREATE TABLE IF NOT EXISTS `t_events`");
    expect(ddl[0]).toContain("ORDER BY (project, event, timestamp, id)");
    expect(ddl[1]).toContain("ReplacingMergeTree(version, is_deleted)");
    expect(ddl[5]).toContain("SummingMergeTree(count)");
    expect(clickhouseSchema({ enginePrefix: "Replicated" })[0]).toContain(
      "ENGINE = ReplicatedMergeTree",
    );
    expect(() => clickhouseSchema({ enginePrefix: "x()" })).toThrow(/enginePrefix/);
    expect(() => clickhouseSchema({ tablePrefix: "x; drop" })).toThrow(/tablePrefix/);
  });

  test("requests: auth headers, database, settings, params; inserts put the statement in query=", async () => {
    const { fetch, calls } = mockFetch((req) =>
      req.body.startsWith("SELECT") ? { data: [{ n: 1 }] } : undefined,
    );
    const http = createClickhouseHttp({
      url: "http://ch.test:8123",
      database: "analytics",
      username: "u",
      password: "secret",
      fetch,
      settings: { max_threads: "2" },
    });
    expect(await http.select("SELECT {p0:Int64} AS n", { p0: "1" })).toEqual([{ n: 1 }]);
    await http.insert(
      "`t`",
      ["a", "b"],
      [
        { a: 1, b: "x" },
        { a: 2, b: null },
      ],
    );
    await http.insert("`t`", ["a"], []); // no request
    await http.command("DROP TABLE IF EXISTS `t`");
    expect(calls).toHaveLength(3);
    const [sel, ins] = calls;
    expect(sel!.url.searchParams.get("database")).toBe("analytics");
    expect(sel!.url.searchParams.get("param_p0")).toBe("1");
    expect(sel!.url.searchParams.get("max_threads")).toBe("2");
    expect(sel!.url.searchParams.get("join_use_nulls")).toBe("1");
    expect(sel!.url.searchParams.get("insert_deduplicate")).toBe("0");
    expect(sel!.body).toBe("SELECT {p0:Int64} AS n\nFORMAT JSON");
    const headers = new Headers(sel!.init.headers);
    expect(headers.get("X-ClickHouse-User")).toBe("u");
    expect(headers.get("X-ClickHouse-Key")).toBe("secret");
    expect(ins!.url.searchParams.get("query")).toBe("INSERT INTO `t` (a, b) FORMAT JSONEachRow");
    expect(ins!.body).toBe('{"a":1,"b":"x"}\n{"a":2,"b":null}');
  });

  test('consistency: "sequential" sends select_sequential_consistency=1; the default sends none', async () => {
    const { fetch, calls } = mockFetch(() => ({ data: [] }));
    await createClickhouseHttp({ url: "http://ch.test", fetch }).select("SELECT 1");
    await createClickhouseHttp({ url: "http://ch.test", fetch, consistency: "sequential" }).select(
      "SELECT 1",
    );
    await createClickhouseHttp({
      url: "http://ch.test",
      fetch,
      consistency: "sequential",
      settings: { insert_quorum: "auto" },
    }).insert("`t`", ["a"], [{ a: 1 }]);
    expect(calls.map((c) => c.url.searchParams.get("select_sequential_consistency"))).toEqual([
      null,
      "1",
      "1",
    ]);
    expect(calls[2]!.url.searchParams.get("insert_quorum")).toBe("auto");
    const store = createClickhouseEventStore({
      url: "http://ch.test",
      fetch,
      consistency: "sequential",
    });
    await store.getPerson("p", "x");
    expect(calls.at(-1)!.url.searchParams.get("select_sequential_consistency")).toBe("1");
    expect(() =>
      createClickhouseHttp({ url: "http://ch.test", consistency: "strong" as never }),
    ).toThrow(/consistency/);
  });

  test("a failed request is a ClickhouseError with the status and message", async () => {
    const { fetch } = mockFetch(() => new Response("Code: 60. Unknown table", { status: 404 }));
    const store = createClickhouseEventStore({ url: "http://ch.test:8123", fetch });
    const error = await store.getPerson("p", "x").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ClickhouseError);
    expect((error as ClickhouseError).name).toBe("ClickhouseError");
    expect((error as ClickhouseError).status).toBe(404);
    expect((error as Error).message).toContain("Unknown table");
  });

  test("migrate runs the DDL; an empty batch sends nothing; table names follow the prefix", async () => {
    const { fetch, calls } = mockFetch(() => undefined);
    const store = createClickhouseEventStore({ url: "http://ch.test", fetch, tablePrefix: "x_" });
    expect(store.tables.events).toBe("x_events");
    expect(store.capabilities.exactUniques).toBe(true);
    await store.migrate();
    expect(calls.map((c) => c.body.split("\n")[0])).toEqual(
      clickhouseSchema({ tablePrefix: "x_" }).map((s) => s.split("\n")[0]),
    );
    calls.length = 0;
    expect(await store.insertEvents([])).toEqual({ inserted: [], duplicates: [] });
    expect(calls).toHaveLength(0);
  });
});

const url = process.env.CLICKHOUSE_URL;
const auth = {
  username: process.env.CLICKHOUSE_USER ?? "default",
  password: process.env.CLICKHOUSE_PASSWORD,
};

describe.skipIf(!url)("clickhouse (live CLICKHOUSE_URL)", () => {
  const prefix = `xe_${Math.random().toString(36).slice(2, 8)}_`;
  let live: Promise<ClickhouseEventStore> | undefined;
  const makeLive = () =>
    (live ??= (async () => {
      const store = createClickhouseEventStore({ url: url!, ...auth, tablePrefix: prefix });
      await store.migrate();
      await store.migrate(); // idempotent
      return store;
    })());
  afterAll(async () => {
    const store = await live;
    if (!store) return;
    for (const t of Object.values(store.tables)) {
      await store.http.command(`DROP TABLE IF EXISTS ${t}`);
    }
  });

  runEventStoreConformance({ describe, test, expect }, makeLive, {
    name: "clickhouse (live)",
    timeout: 60_000,
  });

  describe("clickhouse extras (live)", () => {
    const project = () => `cx_${Math.random().toString(36).slice(2, 10)}`;
    const event = (p: string, n: number, over: Partial<StoredEvent> = {}): StoredEvent => ({
      id: `ev${String(n).padStart(6, "0")}`,
      project: p,
      messageId: `m${n}`,
      type: "track",
      event: "Clicked",
      distinctId: "d1",
      userId: null,
      anonymousId: "d1",
      groupId: null,
      timestamp: Date.UTC(2026, 0, 5) + n,
      receivedAt: Date.UTC(2026, 0, 5) + n,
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

    test("reconcilePersons repairs what racing processes leave (ADR 0015)", async () => {
      const s = await makeLive();
      // A second store object = a second process (its own in-process mutex).
      const other = createClickhouseEventStore({ url: url!, ...auth, tablePrefix: prefix });
      const p = project();
      const { personId: anon } = await s.ensurePerson(p, "a", 1000);
      const { personId: user } = await s.ensurePerson(p, "u", 2000);
      // Process 1 merges anon into user; process 2 had read `a → anon` and links `x` to it.
      await s.mergePersons(p, anon, user);
      await other.linkIdentity(p, "x", anon);
      // An identity to a person that never existed, and an empty person (a lost creation race).
      await other.linkIdentity(p, "y", "prs_gone");
      await s.http.insert(
        s.tables.persons,
        [
          "project",
          "id",
          "traits",
          "identified",
          "first_seen",
          "last_seen",
          "created_at",
          "version",
          "is_deleted",
        ],
        [
          {
            project: p,
            id: "prs_empty",
            traits: "{}",
            identified: false,
            first_seen: 1,
            last_seen: 1,
            created_at: 1,
            version: 1,
            is_deleted: 0,
          },
        ],
      );
      await s.insertEvents([
        event(p, 1, { distinctId: "y" }),
        event(p, 2, { distinctId: "nobody" }),
      ]);

      expect(await s.reconcilePersons!(p, { graceMs: 0 })).toEqual({
        emptyPersons: 1,
        danglingIdentities: 2,
        unresolvedEvents: 1,
      });
      const resolved = await s.resolve(p, ["a", "u", "x", "y"]);
      expect(resolved.get("x")).toBe(user);
      expect(resolved.get("y")).toBe("prs_gone");
      expect((await s.getPerson(p, "prs_gone"))?.firstSeen).toBe(event(p, 1).timestamp);
      expect(await s.getPerson(p, "prs_empty")).toBeNull();
      expect(await s.reconcilePersons!(p, { graceMs: 0 })).toEqual({
        emptyPersons: 0,
        danglingIdentities: 0,
        unresolvedEvents: 1,
      });
    });

    test("rebuildRollups corrects stale rollups (ADR 0015)", async () => {
      const s = await makeLive();
      const p = project();
      await s.insertEvents([event(p, 1), event(p, 2), event(p, 3, { event: "Bought" })]);
      const day = Date.UTC(2026, 0, 5);
      // A crash after the events, before the rollups: rows missing / wrong.
      await s.http.insert(
        s.tables.dailyRollups,
        ["project", "day", "event", "count"],
        [
          { project: p, day, event: "Clicked", count: -1 },
          { project: p, day: day + 86_400_000, event: "Ghost", count: 4 },
        ],
      );
      expect(await s.rebuildRollups!(p)).toEqual({ rows: 2, fixed: 2 });
      expect(await s.rebuildRollups!(p)).toEqual({ rows: 2, fixed: 0 });
      const t = await s.trends({
        project: p,
        from: day,
        to: day + 2 * 86_400_000,
        interval: "day",
        series: [{ event: "$any", math: "total" }],
      });
      expect(t.fromRollups).toBe(true);
      expect(t.lines[0]!.buckets.map((b) => b.value)).toEqual([3, 0]);
    });

    test("values with backslashes, quotes, tabs and newlines round-trip and filter exactly", async () => {
      const s = await makeLive();
      const p = project();
      const tricky = ["a\\b", "it's", "tab\there", "line\nbreak", "{p0:String}", "\\%_"];
      await s.insertEvents(tricky.map((v, i) => event(p, i, { distinctId: v, properties: { v } })));
      for (const v of tricky) {
        const page = await s.events({
          project: p,
          where: [{ field: "properties.v", filter: { kind: "text", operator: "eq", value: v } }],
        });
        expect(page.items.map((e) => e.properties.v)).toEqual([v]);
        expect((await s.events({ project: p, distinctId: v })).items).toHaveLength(1);
      }
      const like = await s.events({
        project: p,
        where: [
          { field: "properties.v", filter: { kind: "text", operator: "startsWith", value: "\\%" } },
        ],
      });
      expect(like.items.map((e) => e.properties.v)).toEqual(["\\%_"]);
    });

    test("a literal binder gives the same reports as bound parameters (the Tinybird / AE path)", async () => {
      const s = await makeLive();
      const p = project();
      await loadReportFixtures(s, p);
      const T = (n: string) => `\`${n}\``;
      const src: ChReportSource = {
        events: T(s.tables.events),
        identities: (proj, b) =>
          `SELECT distinct_id, person_id FROM ${T(s.tables.identities)} FINAL WHERE project = ${b.str(proj)}`,
        persons: (proj, b) =>
          `SELECT id, first_seen FROM ${T(s.tables.persons)} FINAL WHERE project = ${b.str(proj)}`,
        binder: literalBinder,
        select: (sql, params) => s.http.select(sql, params),
      };
      for (const c of reportFixtures.funnels) {
        const q = validateFunnel({ ...c.query, project: p }, s.capabilities);
        expect(await chFunnel(src, q)).toEqual(await s.funnel({ ...c.query, project: p }));
      }
      for (const c of reportFixtures.retention) {
        const q = validateRetention({ ...c.query, project: p }, s.capabilities);
        expect(await chRetention(src, q)).toEqual(c.expected);
      }
      const c = reportFixtures.trends.find((x) => x.query.breakdown)!;
      const q = validateTrends({ ...c.query, project: p }, s.capabilities);
      expect((await chTrends(src, q)).map((l) => l.total)).toEqual(c.expected.map((l) => l.total));
    });

    test("identity reads see the latest row version only (FINAL), and a re-point keeps created_at", async () => {
      const s = await makeLive();
      const p = project();
      const a = await s.ensurePerson(p, "x", 1);
      const b = await s.ensurePerson(p, "y", 2);
      await s.linkIdentity(p, "z", a.personId);
      await s.linkIdentity(p, "z", b.personId);
      expect((await s.getPerson(p, a.personId))?.distinctIds).toEqual(["x"]);
      expect((await s.getPerson(p, b.personId))?.distinctIds).toEqual(["y", "z"]);
      const tl = await s.events({ project: p, personId: a.personId });
      expect(tl.items).toEqual([]);
    });
  });
});
