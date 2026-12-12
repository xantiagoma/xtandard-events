import { describe, expect, test } from "vitest";
import { validateRetention, validateTrends } from "../src/reports/validate.ts";
import {
  bucketGrid,
  isoInZone,
  isTimeZone,
  keySpans,
  normalizeTimeZone,
  timeZoneNames,
  zoneOffset,
  zoneSpans,
} from "../src/reports/zone.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const CAPS = { maxFunnelSteps: 6, maxRangeDays: 366, timeZones: true };

describe("normalizeTimeZone", () => {
  test("accepts IANA names, fixes the case of UTC, keeps aliases as written", () => {
    expect(normalizeTimeZone(undefined)).toBe("UTC");
    expect(normalizeTimeZone(undefined, "tz", "Europe/Berlin")).toBe("Europe/Berlin");
    expect(normalizeTimeZone("utc")).toBe("UTC");
    expect(normalizeTimeZone("America/New_York")).toBe("America/New_York");
    expect(normalizeTimeZone("Asia/Kolkata")).toBe("Asia/Kolkata");
    expect(normalizeTimeZone("Asia/Calcutta")).toBe("Asia/Calcutta");
    expect(normalizeTimeZone("Etc/GMT-5")).toBe("Etc/GMT-5");
  });

  test("rejects unknown zones, offsets and non-strings", () => {
    for (const bad of ["Mars/Olympus", "+05:30", "", " UTC", 5, null, "a".repeat(65)]) {
      expect(() => normalizeTimeZone(bad)).toThrow(/time zone/);
      expect(isTimeZone(bad)).toBe(false);
    }
    expect(isTimeZone("Europe/Paris")).toBe(true);
  });

  test("timeZoneNames lists UTC first, once", () => {
    const names = timeZoneNames();
    expect(names[0]).toBe("UTC");
    expect(names.filter((z) => z === "UTC")).toHaveLength(1);
    expect(names.length).toBeGreaterThan(300);
  });
});

describe("offsets and spans", () => {
  test("zoneOffset across New York's 2026 changes", () => {
    expect(zoneOffset("America/New_York", Date.parse("2026-03-08T06:59:59Z"))).toBe(-5 * HOUR);
    expect(zoneOffset("America/New_York", Date.parse("2026-03-08T07:00:00Z"))).toBe(-4 * HOUR);
    expect(zoneOffset("Asia/Kolkata", 0)).toBe(5.5 * HOUR);
    expect(zoneOffset("UTC", 123)).toBe(0);
  });

  test("zoneSpans finds transitions to the second", () => {
    const spans = zoneSpans("America/New_York", Date.UTC(2026, 0, 1), Date.UTC(2026, 11, 31));
    expect(spans).toEqual([
      { until: Date.parse("2026-03-08T07:00:00Z"), offsetMs: -5 * HOUR },
      { until: Date.parse("2026-11-01T06:00:00Z"), offsetMs: -4 * HOUR },
      { until: Infinity, offsetMs: -5 * HOUR },
    ]);
  });

  test("keySpans delays a fall-back that crosses a local midnight", () => {
    // a synthetic zone: +01:00 until local 00:30 of day 1, then back to +00:00 (local 23:30)
    const T = DAY + 30 * 60_000 - HOUR;
    const raw = [
      { until: T, offsetMs: HOUR },
      { until: Infinity, offsetMs: 0 },
    ];
    // the clock reaches midnight of day 1 again (offset 0) at instant DAY
    expect(keySpans(raw)).toEqual([
      { until: DAY, offsetMs: HOUR },
      { until: Infinity, offsetMs: 0 },
    ]);
    // a fall-back exactly at midnight (24:00 → 23:00) crosses nothing
    const atMidnight = [
      { until: DAY - HOUR, offsetMs: HOUR },
      { until: Infinity, offsetMs: 0 },
    ];
    expect(keySpans(atMidnight)).toEqual(atMidnight);
  });

  test("isoInZone renders local time with the offset (Z for 0)", () => {
    const t = Date.parse("2026-03-09T04:00:00Z");
    expect(isoInZone(t, -4 * HOUR)).toBe("2026-03-09T00:00:00.000-04:00");
    expect(isoInZone(t, 5.5 * HOUR)).toBe("2026-03-09T09:30:00.000+05:30");
    expect(isoInZone(t, 0)).toBe("2026-03-09T04:00:00.000Z");
    expect(isoInZone(t, 1000)).toBe("2026-03-09T04:00:00.000Z"); // seconds offsets: UTC form
  });
});

describe("bucketGrid", () => {
  test("New York days: a 23 h day and labels with offsets", () => {
    const g = bucketGrid(
      "America/New_York",
      "day",
      Date.parse("2026-03-07T12:00:00Z"),
      Date.parse("2026-03-09T12:00:00Z"),
      1,
    );
    expect(g.count).toBe(3);
    expect(g.labels).toEqual([
      "2026-03-07T00:00:00.000-05:00",
      "2026-03-08T00:00:00.000-05:00",
      "2026-03-09T00:00:00.000-04:00",
      "2026-03-10T00:00:00.000-04:00",
    ]);
    expect(g.starts[2]! - g.starts[1]!).toBe(23 * HOUR);
    expect(g.end).toBe(Date.parse("2026-03-11T04:00:00Z"));
    expect(g.utc).toBe(false);
    expect(g.indexOf(g.starts[0]! - 1)).toBe(-1);
    expect(g.indexOf(g.end)).toBe(-1);
  });

  test("UTC grids are the UTC arithmetic", () => {
    const g = bucketGrid("UTC", "week", Date.UTC(2026, 0, 7), Date.UTC(2026, 0, 20));
    expect(g.utc).toBe(true);
    expect(g.labels).toEqual([
      "2026-01-05T00:00:00.000Z",
      "2026-01-12T00:00:00.000Z",
      "2026-01-19T00:00:00.000Z",
    ]);
    expect(g.keys).toEqual(g.starts);
  });

  test("a skipped calendar day (Samoa, 2011-12-30) is an empty bucket", () => {
    const g = bucketGrid(
      "Pacific/Apia",
      "day",
      Date.parse("2011-12-29T12:00:00Z"),
      Date.parse("2011-12-31T12:00:00Z"),
    );
    const i = g.keys.indexOf(Date.UTC(2011, 11, 30));
    expect(i).toBeGreaterThan(0);
    expect(g.starts[i]).toBe(g.starts[i + 1]);
    // nothing maps to it
    for (let t = g.starts[0]!; t < g.end; t += 15 * 60_000) {
      expect(g.indexOf(t)).not.toBe(i);
      expect(g.indexOfKey(g.keyOf(t))).toBe(g.indexOf(t));
    }
    // Its label is its own date (the contract: the first ten characters are the local date) at
    // its start instant, not a copy of the next bucket's label.
    expect(g.labels[i]).toBe("2011-12-30T00:00:00.000-10:00");
    expect(Date.parse(g.labels[i]!)).toBe(g.starts[i]);
    expect(g.labels[i + 1]).toBe("2011-12-31T00:00:00.000+14:00");
    expect(new Set(g.labels).size).toBe(g.labels.length);
    g.labels.forEach((l, j) =>
      expect(l.slice(0, 10)).toBe(new Date(g.keys[j]!).toISOString().slice(0, 10)),
    );
  });

  test("every zone: the SQL key of an instant is the bucket of the last boundary <= it", () => {
    let checked = 0;
    for (const tz of timeZoneNames()) {
      for (const interval of ["day", "week"] as const) {
        const g = bucketGrid(tz, interval, Date.UTC(2026, 0, 1), Date.UTC(2026, 11, 31), 2);
        for (let t = g.starts[0]!; t < g.end; t += 3 * HOUR + 7 * 60_000) {
          const i = g.indexOf(t);
          if (g.indexOfKey(g.keyOf(t)) !== i) throw new Error(`${tz} ${interval} ${t}`);
          checked++;
        }
        // boundaries are local midnights (or the first instant after a skipped one)
        for (let i = 0; i < g.starts.length; i++) {
          const wall = g.starts[i]! + zoneOffset(tz, g.starts[i]!);
          expect(wall >= g.keys[i]! && wall < g.keys[i]! + DAY).toBe(true);
        }
      }
    }
    expect(checked).toBeGreaterThan(1_000_000);
  }, 60_000);
});

describe("validation", () => {
  test("reports carry the zone and its grid", () => {
    const t = validateTrends(
      {
        project: "p",
        from: "2026-03-07T00:00:00-05:00",
        to: "2026-03-10T00:00:00-04:00",
        interval: "day",
        series: [{ event: "A", math: "total" }],
        timeZone: "America/New_York",
      },
      CAPS,
    );
    expect(t.timeZone).toBe("America/New_York");
    expect(t.grid.count).toBe(3);
    const r = validateRetention(
      { project: "p", from: 0, to: 2 * DAY, interval: "day", periods: 4, timeZone: "utc" },
      CAPS,
    );
    expect(r.timeZone).toBe("UTC");
    expect(r.grid.count).toBe(2);
    expect(r.grid.starts).toHaveLength(5);
  });

  test("a UTC-only store rejects other zones with a ReportLimitError", () => {
    const q = {
      project: "p",
      from: 0,
      to: DAY,
      interval: "day" as const,
      series: [{ event: "A", math: "total" as const }],
    };
    expect(() =>
      validateTrends({ ...q, timeZone: "Europe/Paris" }, { ...CAPS, timeZones: false }),
    ).toThrow(expect.objectContaining({ name: "ReportLimitError" }));
    expect(validateTrends({ ...q, timeZone: "UTC" }, { ...CAPS, timeZones: false }).timeZone).toBe(
      "UTC",
    );
    expect(() => validateTrends({ ...q, timeZone: "Nope/Nope" }, CAPS)).toThrow(
      expect.objectContaining({ name: "ValidationError" }),
    );
  });
});
