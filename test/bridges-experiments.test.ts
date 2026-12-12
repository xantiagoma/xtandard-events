/**
 * Experiment statistics (bridges/stats) and `experimentReport` (bridges/flags). The expected
 * values are pinned against an independent implementation: Python's `math.erfc`-backed
 * `statistics.NormalDist` (`cdf`, `inv_cdf`) and the textbook formulas evaluated there — e.g.
 * `2 * NormalDist().cdf(-2.102740605622114) = 0.03548845046647473` for 100/1000 vs 130/1000.
 */
import { describe, expect, test } from "vitest";
import { experimentReport, flagsExposureTracker, type FunnelRunner } from "../src/bridges/flags.ts";
import {
  minSampleSize,
  normalCdf,
  normalQuantile,
  twoProportionTest,
  wilsonInterval,
} from "../src/bridges/stats.ts";
import { createEvents } from "../src/engine.ts";
import { createMemoryStorage } from "../src/storage/memory.ts";
import { createMemoryEventStore } from "../src/store/memory.ts";
import type { FunnelQuery, FunnelResult } from "../src/store/contract.ts";

const close = (actual: number | null | undefined, expected: number, digits = 6) =>
  expect(actual).toBeCloseTo(expected, digits);

describe("normal distribution", () => {
  test("Φ against NormalDist().cdf", () => {
    close(normalCdf(0), 0.5);
    close(normalCdf(1.96), 0.9750021048517795);
    close(normalCdf(-3), 0.0013498980316300957);
    // The tails keep their relative precision (p-values of strong effects).
    expect(normalCdf(-6) / 9.865876450377014e-10).toBeCloseTo(1, 5);
    expect(normalCdf(Number.NaN)).toBeNaN();
  });

  test("Φ⁻¹ against NormalDist().inv_cdf", () => {
    close(normalQuantile(0.975), 1.9599639845400534, 8);
    close(normalQuantile(0.8), 0.8416212335729144, 8);
    close(normalQuantile(0.01), -2.3263478740408408, 8);
    close(normalQuantile(0.001), -3.090232306167813, 8);
    close(normalQuantile(0.5), 0, 12);
    expect(normalQuantile(0)).toBe(-Infinity);
    expect(normalQuantile(1)).toBe(Infinity);
    expect(normalQuantile(2)).toBeNaN();
  });
});

describe("wilsonInterval", () => {
  test("100 / 1000 at 95 %", () => {
    const ci = wilsonInterval(100, 1000)!;
    close(ci.low, 0.08290944359309571);
    close(ci.high, 0.1201519631953484);
  });

  test("stays inside [0, 1] at 0 % and 100 %; null without trials", () => {
    expect(wilsonInterval(0, 20)!.low).toBe(0);
    close(wilsonInterval(0, 20)!.high, 0.16112515805281927);
    close(wilsonInterval(20, 20)!.low, 0.8388748419471808);
    expect(wilsonInterval(20, 20)!.high).toBe(1);
    expect(wilsonInterval(0, 0)).toBeNull();
  });

  test("a higher confidence widens it", () => {
    const at95 = wilsonInterval(30, 100)!;
    const at99 = wilsonInterval(30, 100, 0.99)!;
    expect(at99.low).toBeLessThan(at95.low);
    expect(at99.high).toBeGreaterThan(at95.high);
  });
});

describe("twoProportionTest", () => {
  test("100/1000 vs 130/1000: significant at 0.05", () => {
    const t = twoProportionTest({ successes: 100, trials: 1000 }, { successes: 130, trials: 1000 });
    close(t.difference, 0.03, 12);
    close(t.z, 2.102740605622114);
    close(t.pValue, 0.03548845046647473);
    expect(t.test).toBe("z");
    // Newcombe's hybrid score interval (the two Wilson intervals combined).
    close(t.interval!.low, 0.002002348715283018);
    close(t.interval!.high, 0.05807048502220285);
  });

  test("200/1000 vs 210/1000: not significant", () => {
    const t = twoProportionTest({ successes: 200, trials: 1000 }, { successes: 210, trials: 1000 });
    close(t.z, 0.5538912535736553);
    close(t.pValue, 0.5796532713054187);
    close(t.interval!.low, -0.02539967425560264);
    close(t.interval!.high, 0.045374318101512094);
  });

  test("unequal groups: 12/50 vs 30/60", () => {
    const t = twoProportionTest({ successes: 12, trials: 50 }, { successes: 30, trials: 60 });
    close(t.z, 2.794803100353923);
    close(t.pValue, 0.005193133395751992);
    close(t.interval!.low, 0.07825025008385564);
    close(t.interval!.high, 0.4163874176711141);
  });

  test("the sign of z follows B − A; p is symmetric", () => {
    const ab = twoProportionTest(
      { successes: 130, trials: 1000 },
      { successes: 100, trials: 1000 },
    );
    close(ab.z, -2.102740605622114);
    close(ab.pValue, 0.03548845046647473);
  });

  test("tiny samples are not significant: an expected cell under 5 makes the test insufficient", () => {
    // 0/2 vs 2/2: the z-test alone says p = 0.0455 (Fisher's exact test: 0.33).
    const t = twoProportionTest({ successes: 0, trials: 2 }, { successes: 2, trials: 2 });
    expect(t).toMatchObject({ test: "insufficient", z: null, pValue: null });
    close(t.interval!.low, 0.06998519885519972);
    expect(t.interval!.high).toBe(1);
    // 0/3 vs 3/3 (z-test p = 0.014, Fisher 0.1); 1/1 vs 0/1.
    expect(twoProportionTest({ successes: 0, trials: 3 }, { successes: 3, trials: 3 }).test).toBe(
      "insufficient",
    );
    // 5 expected units in every cell is enough; 6/10 vs 5/10 expects 4.5 non-converters per arm.
    expect(twoProportionTest({ successes: 5, trials: 10 }, { successes: 5, trials: 10 }).test).toBe(
      "z",
    );
    expect(twoProportionTest({ successes: 6, trials: 10 }, { successes: 5, trials: 10 }).test).toBe(
      "insufficient",
    );
  });

  test("the interval of the difference is never zero-width and stays inside [-1, 1]", () => {
    const cases: [number, number, number, number, number, number][] = [
      [0, 3, 3, 3, 0.20592328245977842, 1],
      [1, 1, 0, 1, -1, 0.12210872068194178],
      [0, 10, 0, 10, -0.27753279986288903, 0.27753279986288903],
      [1, 2, 2, 2, -0.2725727851131814, 0.9054687942657693],
    ];
    for (const [sa, na, sb, nb, low, high] of cases) {
      const { interval } = twoProportionTest(
        { successes: sa, trials: na },
        { successes: sb, trials: nb },
      );
      close(interval!.low, low);
      close(interval!.high, high);
      expect(interval!.high - interval!.low).toBeGreaterThan(0);
    }
  });

  test("undefined without trials or without variance", () => {
    expect(
      twoProportionTest({ successes: 0, trials: 0 }, { successes: 3, trials: 10 }),
    ).toMatchObject({ difference: 0.3, z: null, pValue: null, interval: null });
    // Nobody converted anywhere: no variance, no test.
    expect(
      twoProportionTest({ successes: 0, trials: 10 }, { successes: 0, trials: 10 }),
    ).toMatchObject({ difference: 0, z: null, pValue: null });
  });
});

describe("minSampleSize", () => {
  test("pinned values", () => {
    // Baseline 10 %, +10 % relative (→ 11 %), α 0.05, power 0.8: 14 750.79 → 14 751.
    expect(minSampleSize({ baseline: 0.1, minDetectableEffect: 0.1 })).toBe(14_751);
    // 20 % → 25 % absolute: 1 093.74 → 1 094.
    expect(minSampleSize({ baseline: 0.2, minDetectableEffect: 0.05, absolute: true })).toBe(1094);
    // 5 % → 6 %, α 0.01, power 0.9: 15 464.65 → 15 465.
    expect(
      minSampleSize({ baseline: 0.05, minDetectableEffect: 0.2, alpha: 0.01, power: 0.9 }),
    ).toBe(15_465);
  });

  test("nonsense inputs are null", () => {
    expect(minSampleSize({ baseline: 0, minDetectableEffect: 0.1 })).toBeNull();
    expect(minSampleSize({ baseline: 1, minDetectableEffect: 0.1 })).toBeNull();
    expect(minSampleSize({ baseline: 0.5, minDetectableEffect: 0 })).toBeNull();
    expect(minSampleSize({ baseline: 0.9, minDetectableEffect: 0.2 })).toBeNull(); // → 108 %
    expect(minSampleSize({ baseline: 0.5, minDetectableEffect: 0.1, alpha: 0 })).toBeNull();
  });
});

/** A funnel runner answering a fixed per-variant result (and recording the query). */
function fixedFunnel(rows: [variant: string, exposed: number, converted: number][]) {
  const seen: FunnelQuery[] = [];
  const line = (breakdown: string | undefined, exposed: number, converted: number) => ({
    ...(breakdown !== undefined ? { breakdown } : {}),
    steps: [
      {
        label: "x",
        event: "Experiment Viewed",
        count: exposed,
        conversion: 1,
        stepConversion: 1,
        avgSecondsFromPrevious: null,
      },
      {
        label: "y",
        event: "Order Completed",
        count: converted,
        conversion: exposed ? converted / exposed : 0,
        stepConversion: exposed ? converted / exposed : 0,
        avgSecondsFromPrevious: converted ? 60 : null,
      },
    ],
  });
  const runner: FunnelRunner = {
    query: {
      funnel: async (q): Promise<FunnelResult> => {
        seen.push(q);
        const exposed = rows.reduce((n, r) => n + r[1], 0);
        const converted = rows.reduce((n, r) => n + r[2], 0);
        return {
          overall: line(undefined, exposed, converted),
          breakdown: rows.map(([v, e, c]) => line(v, e, c)),
        };
      },
    },
  };
  return { runner, seen };
}

describe("experimentReport", () => {
  test("lift, intervals, p-values and significance against the control", async () => {
    const { runner, seen } = fixedFunnel([
      ["on", 1000, 130],
      ["off", 1000, 100],
      ["blue", 1000, 105],
    ]);
    const report = await experimentReport(runner, {
      project: "web",
      flag: "new-checkout",
      conversion: {
        event: "Order Completed",
        where: [
          { field: "properties.amount", filter: { kind: "number", operator: "gte", value: 10 } },
        ],
      },
      from: "2026-12-01",
      to: "2026-12-15",
      windowMs: 86_400_000,
    });
    expect(seen[0]).toMatchObject({
      project: "web",
      windowMs: 86_400_000,
      steps: [
        { event: "Experiment Viewed", where: [{ field: "properties.flag" }] },
        { event: "Order Completed", where: [{ field: "properties.amount" }] },
      ],
    });
    expect(report.control).toBe("off"); // a conventional name beats the most exposed
    expect(report.exposed).toBe(3000);
    const [on, off, blue] = report.variants;
    expect(off).toMatchObject({ variant: "off", control: true, comparison: null, rate: 0.1 });
    close(off!.interval!.low, 0.08290944359309571);
    expect(on!.control).toBe(false);
    close(on!.comparison!.absoluteLift, 0.03, 12);
    close(on!.comparison!.relativeLift, 0.3, 12);
    close(on!.comparison!.pValue, 0.03548845046647473);
    close(on!.comparison!.interval!.low, 0.002002348715283018);
    expect(on!.comparison!.test).toBe("z");
    expect(on!.comparison!.significant).toBe(true);
    expect(blue!.comparison!.significant).toBe(false);
    expect(report.sampleSize).toEqual({
      baselineRate: 0.1,
      minDetectableEffect: 0.1,
      alpha: 0.05,
      power: 0.8,
      perVariant: 14_751,
      sufficient: false,
    });
  });

  test("explicit control, alpha and guidance options; fallback control", async () => {
    const { runner } = fixedFunnel([
      ["b", 1000, 130],
      ["a", 1000, 100],
    ]);
    const strict = await experimentReport(runner, {
      flag: "f",
      conversion: "Paid",
      from: 0,
      to: 1,
      control: "a",
      alpha: 0.01,
      minDetectableEffect: 1, // 10 % → 20 %
    });
    expect(strict.control).toBe("a");
    expect(strict.variants[0]!.comparison!.significant).toBe(false); // p 0.035 ≥ 0.01
    expect(strict.variants[0]!.interval!.low).toBeLessThan(wilsonInterval(130, 1000)!.low);
    expect(strict.sampleSize!.perVariant).toBeLessThan(1000);
    expect(strict.sampleSize!.sufficient).toBe(true);
    // No conventional name: the most exposed (first) variant is the control.
    const auto = await experimentReport(runner, { flag: "f", conversion: "Paid", from: 0, to: 1 });
    expect(auto.control).toBe("b");
    await expect(
      experimentReport(runner, { flag: "f", conversion: "Paid", from: 0, to: 1, alpha: 1 }),
    ).rejects.toThrow(RangeError);
  });

  test("$other (the variants past maxVariants) is reported but never compared or required", async () => {
    const { runner } = fixedFunnel([
      ["control", 1000, 100],
      ["on", 1000, 130],
      ["$other", 10, 9],
    ]);
    const report = await experimentReport(runner, {
      flag: "f",
      conversion: "Paid",
      from: 0,
      to: 1,
      minDetectableEffect: 1, // 10 % → 20 %: ~200 per variant
    });
    const other = report.variants.find((v) => v.variant === "$other")!;
    expect(other).toMatchObject({ exposed: 10, converted: 9, control: false, comparison: null });
    expect(report.variants.find((v) => v.variant === "on")!.comparison).not.toBeNull();
    expect(report.sampleSize!.perVariant).toBeLessThan(1000);
    expect(report.sampleSize!.sufficient).toBe(true); // $other's 10 don't count
  });

  test("a handful of units is never significant (test: insufficient)", async () => {
    const { runner } = fixedFunnel([
      ["control", 3, 0],
      ["on", 3, 3],
    ]);
    const report = await experimentReport(runner, {
      flag: "f",
      conversion: "Paid",
      from: 0,
      to: 1,
    });
    expect(report.variants[1]!.comparison).toMatchObject({
      test: "insufficient",
      z: null,
      pValue: null,
      significant: false,
    });
    const { interval } = report.variants[1]!.comparison!;
    expect(interval!.high - interval!.low).toBeGreaterThan(0);
  });

  test("an unknown control or no exposures: no comparisons, no guidance", async () => {
    const { runner } = fixedFunnel([["on", 10, 2]]);
    const missing = await experimentReport(runner, {
      flag: "f",
      conversion: "Paid",
      from: 0,
      to: 1,
      control: "nope",
    });
    expect(missing.control).toBe("nope");
    expect(missing.variants[0]!.comparison).toBeNull();
    expect(missing.sampleSize).toBeNull();
    const empty = await experimentReport(fixedFunnel([]).runner, {
      flag: "f",
      conversion: "Paid",
      from: 0,
      to: 1,
    });
    expect(empty).toMatchObject({ control: null, variants: [], sampleSize: null, exposed: 0 });
  });

  test("on the real engine, from tracked exposures", async () => {
    const T0 = Date.UTC(2026, 11, 1, 10);
    const DAY = 86_400_000;
    let now = T0;
    const events = createEvents({
      store: createMemoryEventStore(),
      storage: createMemoryStorage(),
      now: () => now,
    });
    const tracker = flagsExposureTracker(events);
    const at = new Date(T0).toISOString();
    for (let i = 0; i < 20; i++) {
      await tracker({
        flagKey: "f",
        variant: i % 2 ? "on" : "control",
        context: { targetingKey: `u${i}` },
        at,
      });
    }
    now += 2 * DAY;
    // control: 2 of 10 convert; on: 8 of 10.
    for (const i of [0, 2, 1, 3, 5, 7, 9, 11, 13, 15]) {
      await events.track({ userId: `u${i}`, event: "Paid", timestamp: T0 + 60_000 });
    }
    const report = await experimentReport(events, {
      flag: "f",
      conversion: "Paid",
      from: T0 - DAY,
      to: T0 + DAY,
    });
    expect(report.control).toBe("control");
    const on = report.variants.find((v) => v.variant === "on")!;
    expect(on).toMatchObject({ exposed: 10, converted: 8, rate: 0.8 });
    // 2/10 vs 8/10: z = 0.6 / sqrt(0.25 · 0.2) = 2.683…, p = 0.0073.
    close(on.comparison!.z, 0.6 / Math.sqrt(0.25 * 0.2), 9);
    expect(on.comparison!.significant).toBe(true);
  });
});
