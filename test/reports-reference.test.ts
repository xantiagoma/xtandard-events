import { describe, expect, test } from "vitest";
import { decodeCursor, encodeCursor } from "../src/reports/cursor.ts";
import {
  andFilters,
  breakdownValue,
  compileWhere,
  fieldName,
  filterPredicate,
  parseField,
  typedValue,
} from "../src/reports/fields.ts";
import { normalizeEventList } from "../src/reports/list.ts";
import { referenceFunnel, referenceTrends, type ReportData } from "../src/reports/reference.ts";
import { bucketList, bucketStart, DAY_MS, iso, toMs, weekStart } from "../src/reports/time.ts";
import { validateFunnel, validateRetention, validateTrends } from "../src/reports/validate.ts";
import type { StoredEvent } from "../src/schema.ts";

const ev = (over: Partial<StoredEvent>): StoredEvent => ({
  id: "e",
  project: "p",
  messageId: "m",
  type: "track",
  event: "A",
  distinctId: "d",
  userId: null,
  anonymousId: "d",
  groupId: null,
  timestamp: 0,
  receivedAt: 0,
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

describe("time", () => {
  test("toMs parses ISO strings and epoch ms, rejects the rest", () => {
    expect(toMs("2026-03-02T00:00:00Z")).toBe(Date.UTC(2026, 2, 2));
    expect(toMs(12.9)).toBe(12);
    expect(() => toMs("nope")).toThrow(/ISO/);
    expect(() => toMs(Number.NaN)).toThrow();
    // Outside the Date range (±8.64e15 ms) → ValidationError, never a driver error.
    expect(toMs(8.64e15)).toBe(8.64e15);
    expect(() => toMs(8.64e15 + 1)).toThrow(expect.objectContaining({ name: "ValidationError" }));
    expect(() => toMs(-1e20)).toThrow(expect.objectContaining({ name: "ValidationError" }));
  });

  test("ISO weeks start on Monday, also before 1970", () => {
    expect(iso(weekStart(Date.UTC(2026, 2, 8, 23)))).toBe("2026-03-02T00:00:00.000Z"); // Sunday
    expect(iso(weekStart(Date.UTC(2026, 2, 9)))).toBe("2026-03-09T00:00:00.000Z"); // Monday
    expect(iso(weekStart(0))).toBe("1969-12-29T00:00:00.000Z");
    expect(iso(bucketStart(-1, "day"))).toBe("1969-12-31T00:00:00.000Z");
  });

  test("bucketList covers [from, to) contiguously", () => {
    const from = Date.UTC(2026, 2, 2, 12);
    expect(bucketList(from, from + 2 * DAY_MS, "day").map(iso)).toEqual([
      "2026-03-02T00:00:00.000Z",
      "2026-03-03T00:00:00.000Z",
      "2026-03-04T00:00:00.000Z",
    ]);
    expect(bucketList(from, from, "day")).toEqual([]);
  });
});

describe("fields", () => {
  test("grammar", () => {
    expect(parseField("country")).toEqual({ type: "column", column: "country" });
    expect(parseField("properties.a.b-c.$d")).toEqual({
      type: "json",
      root: "properties",
      path: ["a", "b-c", "$d"],
    });
    for (const bad of [
      "password",
      "properties.",
      "properties.a..b",
      "properties.a'b",
      "ip",
      "x.y",
      3,
      // All-digit segments (array indexes on Postgres only) are refused.
      "properties.items.0.sku",
      "properties.0",
    ]) {
      expect(parseField(bad)).toBeNull();
    }
    expect(parseField("properties.a1.2b")).toMatchObject({ path: ["a1", "2b"] });
    expect(fieldName(parseField("traits.email")!)).toBe("traits.email");
  });

  test("typed reads: no coercion between strings, numbers and booleans", () => {
    const e = ev({ properties: { n: 5, s: "5", b: true, o: { x: 1 } } });
    const ref = (p: string) => parseField(`properties.${p}`)!;
    expect(typedValue(e, ref("n"), "number")).toBe(5);
    expect(typedValue(e, ref("s"), "number")).toBeNull();
    expect(typedValue(e, ref("n"), "text")).toBeNull();
    expect(typedValue(e, ref("b"), "boolean")).toBe(true);
    expect(breakdownValue(e, ref("n"))).toBe("5");
    expect(breakdownValue(e, ref("b"))).toBe("true");
    expect(breakdownValue(e, ref("o"))).toBe("(none)");
    expect(breakdownValue(e, ref("missing"))).toBe("(none)");
  });

  test("compileWhere validates fields, kinds, operators and arguments", () => {
    expect(compileWhere(undefined, "where")).toBeNull();
    expect(compileWhere([], "where")).toBeNull();
    const bad = [
      [{ field: "nope", filter: { kind: "text", operator: "eq", value: "x" } }],
      [{ field: "country", filter: { kind: "number", operator: "eq", value: 1 } }],
      [{ field: "properties.a", filter: { kind: "array", operator: "isNull" } }],
      [{ field: "properties.a", filter: { kind: "text", operator: "gt", value: "x" } }],
      [{ field: "properties.a", filter: { kind: "number", operator: "eq", value: "1" } }],
    ];
    for (const where of bad) {
      expect(() => compileWhere(where as never, "where")).toThrow(
        expect.objectContaining({ name: "ValidationError" }),
      );
    }
  });

  test("predicates follow SQL three-valued logic", () => {
    const pass = filterPredicate(
      compileWhere(
        [{ field: "properties.plan", filter: { kind: "text", operator: "ne", value: "pro" } }],
        "where",
      ),
    );
    expect(pass(ev({ properties: { plan: "free" } }))).toBe(true);
    expect(pass(ev({ properties: { plan: "pro" } }))).toBe(false);
    expect(pass(ev({ properties: {} }))).toBe(false); // NULL <> 'pro' is UNKNOWN
  });

  test("andFilters keeps both sides' fields apart", () => {
    const a = compileWhere(
      [{ field: "country", filter: { kind: "text", operator: "eq", value: "US" } }],
      "w",
    );
    const b = compileWhere(
      [{ field: "properties.n", filter: { kind: "number", operator: "gt", value: 1 } }],
      "w",
    );
    const both = filterPredicate(andFilters(a, b));
    expect(both(ev({ country: "US", properties: { n: 2 } }))).toBe(true);
    expect(both(ev({ country: "US", properties: { n: 1 } }))).toBe(false);
    expect(andFilters(null, b)).toBe(b);
  });
});

describe("cursors", () => {
  test("round-trip and reject garbage", () => {
    const c = encodeCursor([1772409600000, "01J/é"]);
    expect(c).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(decodeCursor(c)).toEqual([1772409600000, "01J/é"]);
    for (const bad of [
      "",
      "!!",
      encodeCursor([1, 2] as never),
      btoa("[1]"),
      encodeCursor([1.5, "z"]),
      encodeCursor([1e20, "z"]),
      encodeCursor([2 ** 53, "z"]),
    ]) {
      expect(() => decodeCursor(bad)).toThrow(expect.objectContaining({ name: "ValidationError" }));
    }
    expect(() => normalizeEventList({ project: "p", cursor: "a", after: "b" })).toThrow();
  });
});

describe("validation", () => {
  const range = { project: "p", from: 0, to: DAY_MS };
  test("defaults", () => {
    const f = validateFunnel({ ...range, steps: [{ event: "A" }, { event: "B", label: "Bee" }] });
    expect(f.windowMs).toBe(14 * DAY_MS);
    expect(f.unit).toBe("person");
    expect(f.steps.map((s) => s.label)).toEqual(["A", "Bee"]);
    const r = validateRetention({ ...range, interval: "day" });
    expect([r.periods, r.returnEvent, r.startEvent]).toEqual([8, "$any", null]);
    const t = validateTrends({
      ...range,
      interval: "week",
      series: [{ event: "A", math: "uniques" }],
    });
    expect(t.series[0]!.filtered).toBe(false);
    expect(t.breakdown).toBeNull();
  });

  test("a query-level where reaches every series and step", () => {
    const where = [
      { field: "country", filter: { kind: "text" as const, operator: "eq" as const, value: "US" } },
    ];
    const t = validateTrends({
      ...range,
      interval: "day",
      series: [{ event: "A", math: "total" }],
      where,
    });
    expect(t.series[0]!.filtered).toBe(true);
    const data: ReportData = {
      events: [ev({ id: "1", country: "US" }), ev({ id: "2", country: "DE" })],
      personOf: () => undefined,
      persons: [],
    };
    expect(referenceTrends(t, data).lines[0]!.total).toBe(1);
    const f = validateFunnel({ ...range, steps: [{ event: "A" }, { event: "A" }], where });
    expect(referenceFunnel(f, data).overall.steps[0]!.count).toBe(1);
  });
});
