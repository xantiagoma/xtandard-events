/**
 * The Cohorts view's builder (ADR 0016): a flat "all of" / "any of" list of conditions — did an
 * event (at least N times, within D days), did not, or person traits — and its conversion to and
 * from a `CohortFilter`. Nested filters (made through the API) can't be edited here. Pure.
 *
 * @module
 */

import type { CohortFilter, Where } from "../types.ts";

/** One builder row. */
export interface CohortCondition {
  kind: "did" | "didNot" | "traits";
  /** `did` / `didNot`: the event (`"$any"`: any activity). */
  event: string;
  /** `did`: at least this many times. */
  atLeast: number;
  /** `did` / `didNot`: in the last N days; `0` = ever. */
  within: number;
  /** `did` / `didNot`: event filters; `traits`: `traits.<path>` filters. */
  where: Where;
}

/** The builder: conditions joined by `match`. */
export interface CohortBuilder {
  match: "and" | "or";
  conditions: CohortCondition[];
}

/** The "within" choices, in days (`0` = ever). */
export const WITHIN_OPTIONS: { value: number; label: string }[] = [
  { value: 0, label: "ever" },
  { value: 1, label: "in the last day" },
  { value: 7, label: "in the last 7 days" },
  { value: 30, label: "in the last 30 days" },
  { value: 90, label: "in the last 90 days" },
  { value: 365, label: "in the last year" },
];

/** A new condition of `kind`. */
export const newCondition = (kind: CohortCondition["kind"] = "did"): CohortCondition => ({
  kind,
  event: "",
  atLeast: 1,
  within: 30,
  where: [],
});

/** An empty builder (one "did" row). */
export const emptyBuilder = (): CohortBuilder => ({ match: "and", conditions: [newCondition()] });

function conditionFilter(c: CohortCondition): CohortFilter | null {
  if (c.kind === "traits") return c.where.length ? { type: "traits", where: c.where } : null;
  if (!c.event) return null;
  const within = c.within > 0 ? { within: c.within } : {};
  const where = c.where.length ? { where: c.where } : {};
  if (c.kind === "didNot") return { type: "didNot", event: c.event, ...within, ...where };
  return {
    type: "did",
    event: c.event,
    ...(c.atLeast > 1 ? { atLeast: c.atLeast } : {}),
    ...within,
    ...where,
  };
}

/** The filter of a builder; `null` while a condition is incomplete or there is none. */
export function builderToFilter(b: CohortBuilder): CohortFilter | null {
  const filters: CohortFilter[] = [];
  for (const c of b.conditions) {
    const f = conditionFilter(c);
    if (!f) return null;
    filters.push(f);
  }
  if (filters.length === 0) return null;
  return filters.length === 1 ? filters[0]! : { type: b.match, filters };
}

function leafCondition(f: CohortFilter): CohortCondition | null {
  switch (f.type) {
    case "traits":
      return { ...newCondition("traits"), where: f.where };
    case "did":
    case "didNot":
      return {
        kind: f.type,
        event: f.event,
        atLeast: f.type === "did" ? (f.atLeast ?? 1) : 1,
        within: f.within ?? 0,
        where: f.where ?? [],
      };
    default:
      return null;
  }
}

/** The builder of a filter; `null` when it nests deeper than one `and` / `or`. */
export function filterToBuilder(f: CohortFilter): CohortBuilder | null {
  if (f.type === "and" || f.type === "or") {
    const conditions = f.filters.map(leafCondition);
    if (conditions.some((c) => c === null)) return null;
    return { match: f.type, conditions: conditions as CohortCondition[] };
  }
  const c = leafCondition(f);
  return c ? { match: "and", conditions: [c] } : null;
}
