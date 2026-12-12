/**
 * Report builder state ↔ API bodies: what the Insights / Funnels / Retention views keep in the URL,
 * how untrusted URL state is normalized, and the request body each sends. Pure.
 *
 * @module
 */

import type { ColumnFilter } from "@xtandard/lib/filters";
import type {
  FunnelQuery,
  Interval,
  PathsQuery,
  RetentionQuery,
  TrendsQuery,
  TrendsSeries,
  Where,
} from "../types.ts";
import { normalizeRange, rangeBounds, type DateRange } from "./range.ts";

/** A series' math as the builder shows it (`groups` = uniques of accounts). */
export type MathKey = "total" | "uniques" | "groups" | "sum";

/** One Insights series. */
export interface SeriesState {
  event: string;
  math: MathKey;
  /** For `sum`: a `properties.` path. */
  property?: string;
}

/** The Insights builder. */
export interface InsightsState {
  series: SeriesState[];
  interval: Interval;
  /** Breakdown field; `""` for none. */
  breakdown: string;
  where: Where;
  range: DateRange;
  chart: "line" | "bar";
  /** IANA zone of the buckets; `""` = the project's. */
  timeZone: string;
  /** A saved cohort id; `""` for everyone (ADR 0016). */
  cohort: string;
}

/** The Funnels builder. */
export interface FunnelsState {
  steps: string[];
  /** Conversion window in ms. */
  windowMs: number;
  unit: "person" | "group";
  /** `"unordered"`: the steps in any order (ADR 0016). */
  order: "ordered" | "unordered";
  breakdown: string;
  where: Where;
  range: DateRange;
  /** A saved cohort id; `""` for everyone. */
  cohort: string;
}

/** The Retention builder. */
export interface RetentionState {
  /** `""` = first seen. */
  startEvent: string;
  returnEvent: string;
  interval: Interval;
  periods: number;
  where: Where;
  range: DateRange;
  /** IANA zone of the cohorts; `""` = the project's. */
  timeZone: string;
  /** A saved cohort id; `""` for everyone. */
  cohort: string;
}

/** The Paths builder (ADR 0016). */
export interface PathsState {
  /** Paths after this event, or before it (`direction: "before"`); `"$any"` = each unit's first. */
  anchor: string;
  direction: "after" | "before";
  steps: number;
  windowMs: number;
  unit: "person" | "group";
  /** Events per step. */
  limit: number;
  collapseRepeats: boolean;
  exclude: string[];
  where: Where;
  range: DateRange;
  cohort: string;
}

export const PATH_WINDOW_OPTIONS: { value: number; label: string }[] = [
  { value: 30 * 60_000, label: "30 minutes" },
  { value: 60 * 60_000, label: "1 hour" },
  { value: 24 * 60 * 60_000, label: "1 day" },
  { value: 7 * 24 * 60 * 60_000, label: "7 days" },
  { value: 30 * 24 * 60 * 60_000, label: "30 days" },
];

export const MATH_OPTIONS: { value: MathKey; label: string }[] = [
  { value: "total", label: "Total events" },
  { value: "uniques", label: "Unique people" },
  { value: "groups", label: "Unique accounts" },
  { value: "sum", label: "Sum of property" },
];

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

export const WINDOW_OPTIONS: { value: number; label: string }[] = [
  { value: HOUR, label: "1 hour" },
  { value: DAY, label: "1 day" },
  { value: 7 * DAY, label: "7 days" },
  { value: 14 * DAY, label: "14 days" },
  { value: 30 * DAY, label: "30 days" },
  { value: 90 * DAY, label: "90 days" },
];

const isObj = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown, fallback = ""): string => (typeof v === "string" ? v : fallback);

/** Keep well-formed column filters only. */
export function normalizeWhere(v: unknown): Where {
  if (!Array.isArray(v)) return [];
  return v.filter(
    (f): f is ColumnFilter =>
      isObj(f) &&
      typeof f.field === "string" &&
      isObj(f.filter) &&
      typeof f.filter.kind === "string" &&
      typeof f.filter.operator === "string",
  );
}

const interval = (v: unknown): Interval => (v === "week" ? "week" : "day");

/** A time-zone override from the URL: a known zone name, else `""` (the project's). */
function zoneOf(v: unknown): string {
  if (typeof v !== "string" || v === "") return "";
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: v });
    return v;
  } catch {
    return "";
  }
}

/** Normalize Insights state from the URL. */
export function normalizeInsights(raw: unknown, defaultEvent = "$any"): InsightsState {
  const r = isObj(raw) ? raw : {};
  const series = (Array.isArray(r.series) ? r.series : [])
    .filter(isObj)
    .slice(0, 5)
    .map((s): SeriesState => {
      const math = MATH_OPTIONS.some((m) => m.value === s.math) ? (s.math as MathKey) : "total";
      return {
        event: str(s.event, defaultEvent) || defaultEvent,
        math,
        ...(math === "sum" ? { property: str(s.property) } : {}),
      };
    });
  return {
    series: series.length ? series : [{ event: defaultEvent, math: "total" }],
    interval: interval(r.interval),
    breakdown: str(r.breakdown),
    where: normalizeWhere(r.where),
    range: normalizeRange(r.range),
    chart: r.chart === "bar" ? "bar" : "line",
    timeZone: zoneOf(r.timeZone),
    cohort: str(r.cohort),
  };
}

/** Normalize Funnels state from the URL. */
export function normalizeFunnels(raw: unknown, maxSteps = 6): FunnelsState {
  const r = isObj(raw) ? raw : {};
  const steps = (Array.isArray(r.steps) ? r.steps : []).map((s) => str(s)).slice(0, maxSteps);
  while (steps.length < 2) steps.push("");
  const windowMs = WINDOW_OPTIONS.some((w) => w.value === r.windowMs)
    ? (r.windowMs as number)
    : 14 * DAY;
  return {
    steps,
    windowMs,
    unit: r.unit === "group" ? "group" : "person",
    order: r.order === "unordered" ? "unordered" : "ordered",
    breakdown: str(r.breakdown),
    where: normalizeWhere(r.where),
    range: normalizeRange(r.range),
    cohort: str(r.cohort),
  };
}

/** Normalize Retention state from the URL. */
export function normalizeRetention(raw: unknown): RetentionState {
  const r = isObj(raw) ? raw : {};
  const periods =
    typeof r.periods === "number" && Number.isInteger(r.periods)
      ? Math.min(26, Math.max(1, r.periods))
      : 8;
  const iv = interval(r.interval ?? "week");
  return {
    startEvent: str(r.startEvent),
    returnEvent: str(r.returnEvent, "$any") || "$any",
    interval: iv,
    periods,
    where: normalizeWhere(r.where),
    range: normalizeRange(r.range, { preset: iv === "week" ? "90d" : "30d" }),
    timeZone: zoneOf(r.timeZone),
    cohort: str(r.cohort),
  };
}

/** Normalize Paths state from the URL. */
export function normalizePaths(raw: unknown): PathsState {
  const r = isObj(raw) ? raw : {};
  const int = (v: unknown, min: number, max: number, fallback: number): number =>
    typeof v === "number" && Number.isInteger(v) ? Math.min(max, Math.max(min, v)) : fallback;
  return {
    anchor: str(r.anchor) || "$any",
    direction: r.direction === "before" ? "before" : "after",
    steps: int(r.steps, 2, 6, 4),
    windowMs: PATH_WINDOW_OPTIONS.some((w) => w.value === r.windowMs)
      ? (r.windowMs as number)
      : DAY,
    unit: r.unit === "group" ? "group" : "person",
    limit: int(r.limit, 1, 50, 8),
    collapseRepeats: r.collapseRepeats === true,
    exclude: (Array.isArray(r.exclude) ? r.exclude : [])
      .filter((x): x is string => typeof x === "string" && x !== "")
      .slice(0, 20),
    where: normalizeWhere(r.where),
    range: normalizeRange(r.range),
    cohort: str(r.cohort),
  };
}

/** The label of a series in results and the legend. */
export function seriesLabel(s: SeriesState, eventLabel: (e: string) => string): string {
  const ev = eventLabel(s.event);
  switch (s.math) {
    case "uniques":
      return `${ev} · people`;
    case "groups":
      return `${ev} · accounts`;
    case "sum":
      return `${ev} · sum of ${s.property || "?"}`;
    default:
      return ev;
  }
}

/**
 * The `POST trends` body; `null` while a series is incomplete. `projectZone` is the project's
 * `timezone` (the default when the state names none): the range is local days of the zone used.
 */
export function trendsBody(
  state: InsightsState,
  eventLabel: (e: string) => string,
  now?: number,
  projectZone = "UTC",
): Omit<TrendsQuery, "project"> | null {
  const timeZone = state.timeZone || projectZone;
  const series: TrendsSeries[] = [];
  for (const s of state.series) {
    if (!s.event) return null;
    if (s.math === "sum" && !s.property) return null;
    series.push({
      event: s.event,
      math: s.math === "groups" ? "uniques" : s.math,
      ...(s.math === "groups" ? { unit: "group" as const } : {}),
      ...(s.math === "sum"
        ? {
            property: s.property!.startsWith("properties.")
              ? s.property!
              : `properties.${s.property}`,
          }
        : {}),
      label: seriesLabel(s, eventLabel),
    });
  }
  return {
    ...rangeBounds(state.range, now, timeZone),
    interval: state.interval,
    timeZone,
    series,
    ...(state.breakdown.trim() ? { breakdown: { field: state.breakdown.trim() } } : {}),
    ...(state.where.length ? { where: state.where } : {}),
    ...(state.cohort ? { cohort: state.cohort } : {}),
  };
}

/**
 * The `POST funnel` body; `null` while fewer than two steps are picked. The range is local days of
 * `projectZone` (funnels have no buckets).
 */
export function funnelBody(
  state: FunnelsState,
  now?: number,
  projectZone = "UTC",
): Omit<FunnelQuery, "project"> | null {
  const steps = state.steps.filter(Boolean);
  if (steps.length < 2) return null;
  return {
    ...rangeBounds(state.range, now, projectZone),
    steps: steps.map((event) => ({ event })),
    windowMs: state.windowMs,
    unit: state.unit,
    ...(state.order === "unordered" ? { order: "unordered" as const } : {}),
    ...(state.breakdown.trim() ? { breakdown: { field: state.breakdown.trim() } } : {}),
    ...(state.where.length ? { where: state.where } : {}),
    ...(state.cohort ? { cohort: state.cohort } : {}),
  };
}

/** The `POST retention` body (`projectZone`: as in {@link trendsBody}). */
export function retentionBody(
  state: RetentionState,
  now?: number,
  projectZone = "UTC",
): Omit<RetentionQuery, "project"> {
  const timeZone = state.timeZone || projectZone;
  return {
    ...rangeBounds(state.range, now, timeZone),
    interval: state.interval,
    timeZone,
    periods: state.periods,
    returnEvent: state.returnEvent,
    ...(state.startEvent ? { startEvent: state.startEvent } : {}),
    ...(state.where.length ? { where: state.where } : {}),
    ...(state.cohort ? { cohort: state.cohort } : {}),
  };
}

/** The `POST paths` body (the range is local days of `projectZone`). */
export function pathsBody(
  state: PathsState,
  now?: number,
  projectZone = "UTC",
): Omit<PathsQuery, "project"> {
  return {
    ...rangeBounds(state.range, now, projectZone),
    ...(state.anchor && state.anchor !== "$any"
      ? { [state.direction === "before" ? "end" : "start"]: state.anchor }
      : {}),
    steps: state.steps,
    windowMs: state.windowMs,
    unit: state.unit,
    limit: state.limit,
    ...(state.collapseRepeats ? { collapseRepeats: true } : {}),
    ...(state.exclude.length ? { exclude: state.exclude } : {}),
    ...(state.where.length ? { where: state.where } : {}),
    ...(state.cohort ? { cohort: state.cohort } : {}),
  };
}
