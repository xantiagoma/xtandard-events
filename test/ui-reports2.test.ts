import { describe, expect, test } from "vitest";
import { bandPath, sankeyLayout } from "../src/ui/charts/sankey.ts";
import {
  builderToFilter,
  emptyBuilder,
  filterToBuilder,
  newCondition,
} from "../src/ui/lib/cohorts.ts";
import {
  funnelBody,
  normalizeFunnels,
  normalizeInsights,
  normalizePaths,
  pathsBody,
  trendsBody,
} from "../src/ui/lib/report.ts";
import type { PathsResult, Where } from "../src/store/contract.ts";

const NOW = Date.parse("2026-12-11T15:30:00Z");
const plan = {
  field: "traits.plan",
  filter: { kind: "text", operator: "eq", value: "pro" },
} as const satisfies Where[number];

describe("report state: cohorts, order, paths (ADR 0016)", () => {
  test("cohort and order ride along only when set", () => {
    const i = normalizeInsights({ cohort: "coh_1" });
    expect(trendsBody(i, (e) => e, NOW)).toMatchObject({ cohort: "coh_1" });
    expect(trendsBody(normalizeInsights({}), (e) => e, NOW)).not.toHaveProperty("cohort");
    const f = normalizeFunnels({ steps: ["A", "B"], order: "unordered", cohort: 5 });
    expect(f).toMatchObject({ order: "unordered", cohort: "" });
    expect(funnelBody(f, NOW)).toMatchObject({ order: "unordered" });
    expect(funnelBody(normalizeFunnels({ steps: ["A", "B"] }), NOW)).not.toHaveProperty("order");
  });

  test("paths: defaults, clamping, anchor direction", () => {
    const p = normalizePaths({ steps: 99, limit: 0, exclude: ["x", 3, ""] });
    expect(p).toMatchObject({
      anchor: "$any",
      direction: "after",
      steps: 6,
      limit: 1,
      exclude: ["x"],
      range: { preset: "30d" },
    });
    const body = pathsBody(p, NOW);
    expect(body).not.toHaveProperty("start");
    expect(body).not.toHaveProperty("end");
    expect(body).toMatchObject({ steps: 6, limit: 1, exclude: ["x"] });
    expect(pathsBody({ ...p, anchor: "Signed Up" }, NOW)).toMatchObject({ start: "Signed Up" });
    expect(
      pathsBody({ ...p, anchor: "Purchased", direction: "before", collapseRepeats: true }, NOW),
    ).toMatchObject({ end: "Purchased", collapseRepeats: true });
  });
});

describe("cohort builder", () => {
  test("one condition is the leaf; several join by match; incomplete is null", () => {
    expect(builderToFilter(emptyBuilder())).toBeNull();
    const did = { ...newCondition(), event: "Purchased", atLeast: 3, within: 30 };
    expect(builderToFilter({ match: "and", conditions: [did] })).toEqual({
      type: "did",
      event: "Purchased",
      atLeast: 3,
      within: 30,
    });
    const traits = { ...newCondition("traits"), where: [plan] };
    const not = { ...newCondition("didNot"), event: "Churned", within: 0 };
    const f = builderToFilter({ match: "or", conditions: [did, traits, not] });
    expect(f).toEqual({
      type: "or",
      filters: [
        { type: "did", event: "Purchased", atLeast: 3, within: 30 },
        { type: "traits", where: [plan] },
        { type: "didNot", event: "Churned" },
      ],
    });
    expect(builderToFilter(filterToBuilder(f!)!)).toEqual(f);
  });

  test("nested filters can't be edited in the builder", () => {
    expect(
      filterToBuilder({
        type: "and",
        filters: [{ type: "or", filters: [{ type: "did", event: "a" }] }],
      }),
    ).toBeNull();
  });
});

describe("sankey layout", () => {
  const result: PathsResult = {
    direction: "after",
    units: 10,
    nodes: [
      { step: 0, event: "A", count: 10, dropOff: 2 },
      { step: 1, event: "B", count: 6, dropOff: 6 },
      { step: 1, event: "C", count: 2, dropOff: 2 },
    ],
    links: [
      { step: 0, from: "A", to: "C", count: 2, avgSeconds: 1 },
      { step: 0, from: "A", to: "B", count: 6, avgSeconds: 2 },
    ],
  };

  test("one scale; nodes stacked; bands leave in target order and arrive at their nodes", () => {
    const l = sankeyLayout(result, { width: 200, height: 110, nodeWidth: 10, gap: 10 });
    expect(l.steps).toBe(2);
    // Column 0: 10 units in 110px → 11 px/unit; column 1: 8 units + 10 gap → 12.5. Min = 11.
    const [a, b, c] = l.nodes;
    expect(a).toMatchObject({ x: 0, y: 0, height: 110 });
    expect(b).toMatchObject({ x: 190, y: 0, height: 66 });
    expect(c).toMatchObject({ x: 190, y: 76, height: 22 });
    const toB = l.links.find((x) => x.to === "B")!;
    const toC = l.links.find((x) => x.to === "C")!;
    expect(toB).toMatchObject({ x0: 10, y0: 0, x1: 190, y1: 0, thickness: 66 });
    expect(toC).toMatchObject({ x0: 10, y0: 66, x1: 190, y1: 76, thickness: 22 });
    expect(toB.d).toBe(bandPath(10, 0, 190, 0, 66));
  });

  test("empty", () => {
    expect(
      sankeyLayout({ direction: "after", units: 0, nodes: [], links: [] }, { width: 1, height: 1 }),
    ).toMatchObject({ nodes: [], links: [], steps: 0 });
  });
});
