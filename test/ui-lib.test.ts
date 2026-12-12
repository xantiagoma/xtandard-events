import { describe, expect, test } from "vitest";
import {
  areaPath,
  barIndexAt,
  barSlot,
  heatLevel,
  labelIndices,
  linePath,
  linePoints,
  nearestLineIndex,
  niceScale,
  percentOfMax,
  valueY,
  type PlotBox,
} from "../src/ui/charts/scale.ts";
import { filterToRow, rowToFilter } from "../src/ui/lib/filters.ts";
import {
  bucketLabel,
  eventLabel,
  formatPercent,
  formatSeconds,
  personName,
} from "../src/ui/lib/format.ts";
import { normalizeRange, rangeBounds } from "../src/ui/lib/range.ts";
import {
  funnelBody,
  normalizeFunnels,
  normalizeInsights,
  normalizeRetention,
  retentionBody,
  trendsBody,
} from "../src/ui/lib/report.ts";

const box: PlotBox = { left: 10, top: 0, width: 100, height: 50 };
const NOW = Date.parse("2026-12-11T15:30:00Z");

describe("chart scale", () => {
  test("niceScale rounds up to 1/2/2.5/5 steps and keeps integer steps for counts", () => {
    expect(niceScale(0)).toEqual({ max: 4, step: 1, ticks: [0, 1, 2, 3, 4] });
    expect(niceScale(87)).toMatchObject({ max: 100, step: 25 });
    expect(niceScale(3)).toMatchObject({ max: 3, step: 1, ticks: [0, 1, 2, 3] });
    expect(niceScale(0.6, 4, false)).toMatchObject({ max: 0.6, step: 0.2 });
    expect(niceScale(Number.NaN).max).toBe(4);
  });

  test("line and bar geometry", () => {
    expect(linePoints([0, 5, 10], 10, box)).toEqual([
      { x: 10, y: 50 },
      { x: 60, y: 25 },
      { x: 110, y: 0 },
    ]);
    expect(linePoints([3], 10, box)[0]!.x).toBe(60);
    expect(valueY(-5, 10, box)).toBe(50);
    expect(valueY(20, 10, box)).toBe(0);
    expect(linePath([])).toBe("");
    expect(
      linePath([
        { x: 1, y: 2 },
        { x: 3.333, y: 4 },
      ]),
    ).toBe("M1,2L3.33,4");
    expect(
      areaPath(
        [
          { x: 1, y: 2 },
          { x: 3, y: 4 },
        ],
        9,
      ),
    ).toBe("M1,2L3,4L3,9L1,9Z");
    expect(nearestLineIndex(5, 60, box)).toBe(2);
    expect(nearestLineIndex(5, -100, box)).toBe(0);
    expect(barSlot(1, 4, box, 0.2)).toEqual({ x: 37.5, width: 20 });
    expect(barIndexAt(4, 50, box)).toBe(1);
    expect(barIndexAt(4, 500, box)).toBe(3);
  });

  test("labelIndices thins labels and always ends on the last bucket without crowding it", () => {
    expect(labelIndices(0, 5)).toEqual([]);
    expect(labelIndices(4, 5)).toEqual([0, 1, 2, 3]);
    expect(labelIndices(30, 15)).toEqual([0, 2, 4, 6, 8, 10, 12, 14, 16, 18, 20, 22, 24, 26, 29]);
    expect(labelIndices(10, 3).at(-1)).toBe(9);
  });

  test("percentOfMax and heatLevel", () => {
    expect(percentOfMax([0, 5, 10])).toEqual([0, 50, 100]);
    expect(percentOfMax([0, 0])).toEqual([0, 0]);
    expect(heatLevel(0)).toBe(0);
    expect(heatLevel(1)).toBe(90);
    expect(heatLevel(0.25)).toBe(49);
    expect(heatLevel(Number.NaN)).toBe(0);
  });
});

describe("format", () => {
  test("buckets, percentages, durations, names", () => {
    expect(bucketLabel("2026-12-07T00:00:00.000Z", "day")).toBe("Dec 7");
    expect(bucketLabel("2026-12-07T00:00:00.000Z", "week", "tooltip")).toBe("Week of Dec 7, 2026");
    expect(bucketLabel("2026-12-07T00:00:00.000Z", "day", "tooltip")).toBe("Mon, Dec 7, 2026");
    // zoned labels read the local date, whatever the viewer's zone
    expect(bucketLabel("2026-03-08T00:00:00.000-05:00", "day", "tooltip")).toBe("Sun, Mar 8, 2026");
    expect(bucketLabel("2026-03-09T00:00:00.000+05:30", "day")).toBe("Mar 9");
    expect(formatPercent(0.4256)).toBe("42.6%");
    expect(formatPercent(0.05)).toBe("5%");
    expect(formatPercent(1)).toBe("100%");
    expect(formatPercent(null)).toBe("—");
    expect(formatSeconds(45)).toBe("45s");
    expect(formatSeconds(200)).toBe("3m 20s");
    expect(formatSeconds(7500)).toBe("2h 5m");
    expect(formatSeconds(100_800)).toBe("1d 4h");
    expect(eventLabel("$page")).toBe("Page view");
    expect(eventLabel("Signed Up")).toBe("Signed Up");
    expect(personName({ id: "p", distinctIds: ["a"], traits: { email: "x@y.z" } })).toBe("x@y.z");
    expect(personName({ id: "p", distinctIds: [], traits: {} })).toBe("p");
  });
});

describe("date ranges", () => {
  test("presets end at the next UTC midnight (exclusive)", () => {
    expect(rangeBounds({ preset: "7d" }, NOW)).toEqual({
      from: "2026-12-05T00:00:00.000Z",
      to: "2026-12-12T00:00:00.000Z",
    });
  });
  test("custom ranges are inclusive of the last day; bad ones fall back", () => {
    expect(rangeBounds({ preset: "custom", from: "2026-11-01", to: "2026-11-30" }, NOW)).toEqual({
      from: "2026-11-01T00:00:00.000Z",
      to: "2026-12-01T00:00:00.000Z",
    });
    expect(normalizeRange({ preset: "custom", from: "nope" })).toEqual({ preset: "30d" });
    expect(normalizeRange({ preset: "90d" })).toEqual({ preset: "90d" });
    expect(normalizeRange("junk")).toEqual({ preset: "30d" });
  });
  test("ranges count local days of a time zone (DST-aware)", () => {
    // NOW is 2026-12-11 in UTC; 7 local days ending today in Kolkata
    expect(rangeBounds({ preset: "7d" }, NOW, "Asia/Kolkata")).toEqual({
      from: "2026-12-04T18:30:00.000Z",
      to: "2026-12-11T18:30:00.000Z",
    });
    // across New York's spring forward: from EST midnight to EDT midnight
    expect(
      rangeBounds(
        { preset: "custom", from: "2026-03-07", to: "2026-03-09" },
        NOW,
        "America/New_York",
      ),
    ).toEqual({ from: "2026-03-07T05:00:00.000Z", to: "2026-03-10T04:00:00.000Z" });
  });
});

describe("filter rows", () => {
  test("rows become typed column filters, incomplete rows none", () => {
    expect(rowToFilter({ field: "country", op: "eq", value: "US" })).toEqual({
      field: "country",
      filter: { kind: "text", operator: "eq", value: "US" },
    });
    expect(rowToFilter({ field: "properties.total", op: "gte", value: "10" })).toEqual({
      field: "properties.total",
      filter: { kind: "number", operator: "gte", value: 10 },
    });
    expect(
      rowToFilter({ field: "properties.plan", op: "inArray", value: "pro, enterprise," }),
    ).toEqual({
      field: "properties.plan",
      filter: { kind: "text", operator: "inArray", values: ["pro", "enterprise"] },
    });
    expect(rowToFilter({ field: "groupId", op: "isNull", value: "" })).toEqual({
      field: "groupId",
      filter: { kind: "text", operator: "isNull" },
    });
    expect(rowToFilter({ field: "", op: "eq", value: "x" })).toBeNull();
    expect(rowToFilter({ field: "properties.total", op: "gt", value: "abc" })).toBeNull();
    expect(rowToFilter({ field: "country", op: "eq", value: "" })).toBeNull();
  });
  test("round trip", () => {
    const row = { field: "properties.plan", op: "inArray" as const, value: "pro, free" };
    expect(filterToRow(rowToFilter(row)!)).toEqual(row);
  });
});

describe("report state", () => {
  test("insights: normalize untrusted URL state and build the trends body", () => {
    const state = normalizeInsights({
      series: [
        { event: "Order Completed", math: "sum", property: "total" },
        { event: "$any", math: "groups" },
        "junk",
      ],
      interval: "week",
      breakdown: " country ",
      where: [
        { field: "country", filter: { kind: "text", operator: "eq", value: "US" } },
        { nope: 1 },
      ],
      range: { preset: "7d" },
    });
    expect(state.series).toHaveLength(2);
    expect(state.where).toHaveLength(1);
    expect(trendsBody(state, (e) => e, NOW)).toEqual({
      from: "2026-12-05T00:00:00.000Z",
      to: "2026-12-12T00:00:00.000Z",
      interval: "week",
      series: [
        {
          event: "Order Completed",
          math: "sum",
          property: "properties.total",
          label: "Order Completed · sum of total",
        },
        { event: "$any", math: "uniques", unit: "group", label: "$any · accounts" },
      ],
      breakdown: { field: "country" },
      where: [{ field: "country", filter: { kind: "text", operator: "eq", value: "US" } }],
      timeZone: "UTC",
    });
    expect(normalizeInsights(undefined).series).toEqual([{ event: "$any", math: "total" }]);
    expect(
      trendsBody(normalizeInsights({ series: [{ event: "x", math: "sum" }] }), (e) => e),
    ).toBeNull();
  });

  test("funnels need two steps; retention defaults", () => {
    const f = normalizeFunnels({ steps: ["A"], windowMs: 123 });
    expect(f.steps).toEqual(["A", ""]);
    expect(f.windowMs).toBe(14 * 86_400_000);
    expect(funnelBody(f)).toBeNull();
    expect(funnelBody({ ...f, steps: ["A", "B"], unit: "group" }, NOW)).toMatchObject({
      steps: [{ event: "A" }, { event: "B" }],
      unit: "group",
    });
    const r = normalizeRetention({ periods: 99 });
    expect(r).toMatchObject({
      periods: 26,
      interval: "week",
      returnEvent: "$any",
      range: { preset: "90d" },
    });
    expect(retentionBody({ ...r, startEvent: "Signed Up" }, NOW)).toMatchObject({
      startEvent: "Signed Up",
      periods: 26,
      timeZone: "UTC",
    });
    // the project's zone is the default; the state's zone overrides it
    expect(retentionBody(r, NOW, "America/New_York").timeZone).toBe("America/New_York");
    expect(retentionBody({ ...r, timeZone: "Asia/Kolkata" }, NOW, "UTC").timeZone).toBe(
      "Asia/Kolkata",
    );
    expect(normalizeRetention({ timeZone: "Mars/Olympus" }).timeZone).toBe("");
    expect(normalizeInsights({ timeZone: "Europe/Paris" }).timeZone).toBe("Europe/Paris");
    expect(funnelBody({ ...f, steps: ["A", "B"] }, NOW, "Asia/Kolkata")).toMatchObject({
      to: "2026-12-11T18:30:00.000Z",
    });
  });
});
