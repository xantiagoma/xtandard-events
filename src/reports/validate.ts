/**
 * Report validation shared by every store: limits (`ReportLimitError`), malformed input
 * (`ValidationError`) and normalization into the `Normalized*` shapes the reference and the SQL
 * stores both compute from.
 *
 * @module
 */

import { ValidationError } from "@xtandard/kit/util";
import { ReportLimitError } from "../errors.ts";
import {
  DEFAULT_CAPABILITIES,
  type EventStoreCapabilities,
  type FunnelQuery,
  type Interval,
  type RetentionQuery,
  type TrendsQuery,
  type Unit,
} from "../store/contract.ts";
import { compileWhere, requireField, type CompiledFilter, type FieldRef } from "./fields.ts";
import { DAY_MS, toMs } from "./time.ts";
import { bucketGrid, normalizeTimeZone, UTC, type BucketGrid } from "./zone.ts";

/** The pseudo event matching any activity event (track / page / screen). */
export const ANY_EVENT = "$any";

/** Most trends series. */
export const MAX_SERIES = 5;
/** Default and maximum funnel conversion window. */
export const DEFAULT_FUNNEL_WINDOW_MS = 14 * DAY_MS;
/** Longest funnel conversion window (90 days). */
export const MAX_FUNNEL_WINDOW_MS = 90 * DAY_MS;
/** Default and maximum retention periods. */
export const DEFAULT_RETENTION_PERIODS = 8;
/** Most retention periods. */
export const MAX_RETENTION_PERIODS = 26;
/** Default and maximum breakdown rows (before `"$other"`). */
export const DEFAULT_BREAKDOWN_LIMIT = 10;
/** Largest breakdown `limit`. */
export const MAX_BREAKDOWN_LIMIT = 50;

/** The limits validation needs (a store's capabilities). */
export type ReportLimits = Pick<
  EventStoreCapabilities,
  "maxFunnelSteps" | "maxRangeDays" | "timeZones"
>;

/** A validated breakdown. */
export interface NormalizedBreakdown {
  field: FieldRef;
  limit: number;
}

/** A validated trends series. */
export interface NormalizedSeries {
  event: string;
  math: "total" | "uniques" | "sum";
  /** For `sum`. */
  property: FieldRef | null;
  unit: Unit;
  /** The series' and the query's `where`, ANDed. */
  where: CompiledFilter | null;
  /** Whether the series or the query had a `where` (disables the rollup fast path). */
  filtered: boolean;
  label: string;
}

/** A validated trends query. */
export interface NormalizedTrends {
  project: string;
  from: number;
  to: number;
  interval: Interval;
  series: NormalizedSeries[];
  breakdown: NormalizedBreakdown | null;
  /** The IANA zone the buckets follow (`"UTC"` by default). */
  timeZone: string;
  /** The buckets of `[from, to)` in `timeZone` (ADR 0014). */
  grid: BucketGrid;
}

/** A validated funnel step. */
export interface NormalizedStep {
  event: string;
  label: string;
  /** The step's and the query's `where`, ANDed. */
  where: CompiledFilter | null;
}

/** A validated funnel query. */
export interface NormalizedFunnel {
  project: string;
  from: number;
  to: number;
  steps: NormalizedStep[];
  windowMs: number;
  unit: Unit;
  breakdown: NormalizedBreakdown | null;
}

/** A validated retention query. */
export interface NormalizedRetention {
  project: string;
  from: number;
  to: number;
  interval: Interval;
  startEvent: string | null;
  returnEvent: string;
  periods: number;
  where: CompiledFilter | null;
  /** The IANA zone the cohorts and periods follow (`"UTC"` by default). */
  timeZone: string;
  /**
   * The cohort buckets of `[from, to)` (`grid.count`) followed by `periods − 1` more, so cohort
   * `i`, period `k` is bucket `i + k` (ADR 0014).
   */
  grid: BucketGrid;
}

const invalid = (path: string, message: string): ValidationError =>
  new ValidationError([{ path, message }]);

function requireProject(project: unknown): string {
  if (typeof project !== "string" || project === "") throw invalid("project", "is required");
  return project;
}

function requireRange(
  q: { from: unknown; to: unknown },
  limits: ReportLimits,
): { from: number; to: number } {
  if (q.from === undefined || q.from === null) throw invalid("from", "is required");
  if (q.to === undefined || q.to === null) throw invalid("to", "is required");
  const from = toMs(q.from as number | string, "from");
  const to = toMs(q.to as number | string, "to");
  if (to <= from) throw invalid("to", "must be after from");
  if (to - from > limits.maxRangeDays * DAY_MS) {
    throw new ReportLimitError(`range is longer than ${limits.maxRangeDays} days`);
  }
  return { from, to };
}

function requireInterval(interval: unknown): Interval {
  if (interval !== "day" && interval !== "week")
    throw invalid("interval", 'must be "day" or "week"');
  return interval;
}

function requireTimeZone(timeZone: unknown, limits: ReportLimits): string {
  const zone = normalizeTimeZone(timeZone, "timeZone");
  if (zone !== UTC && !limits.timeZones) {
    throw new ReportLimitError("this store buckets in UTC only (capabilities.timeZones)");
  }
  return zone;
}

function requireEventName(event: unknown, path: string): string {
  if (typeof event !== "string" || event === "" || event.length > 200) {
    throw invalid(path, "must be an event name");
  }
  return event;
}

function requireUnit(unit: unknown, path: string): Unit {
  if (unit === undefined) return "person";
  if (unit !== "person" && unit !== "group") throw invalid(path, 'must be "person" or "group"');
  return unit;
}

function normalizeBreakdown(b: unknown): NormalizedBreakdown | null {
  if (b === undefined || b === null) return null;
  if (typeof b !== "object") throw invalid("breakdown", "must be { field, limit? }");
  const { field, limit } = b as { field?: unknown; limit?: unknown };
  const ref = requireField(field, "breakdown.field");
  let n = DEFAULT_BREAKDOWN_LIMIT;
  if (limit !== undefined) {
    if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1) {
      throw invalid("breakdown.limit", "must be a positive integer");
    }
    if (limit > MAX_BREAKDOWN_LIMIT) {
      throw new ReportLimitError(`breakdown.limit is over ${MAX_BREAKDOWN_LIMIT}`);
    }
    n = limit;
  }
  return { field: ref, limit: n };
}

/** AND two optional where lists by concatenation (both are flat AND lists). */
function concatWhere(a: unknown, b: unknown, path: string): CompiledFilter | null {
  if (a !== undefined && !Array.isArray(a)) throw invalid(path, "must be an array");
  if (b !== undefined && !Array.isArray(b)) throw invalid("where", "must be an array");
  return compileWhere([...((a as unknown[]) ?? []), ...((b as unknown[]) ?? [])] as never, path);
}

/** Validate and normalize a {@link TrendsQuery}. */
export function validateTrends(
  q: TrendsQuery,
  limits: ReportLimits = DEFAULT_CAPABILITIES,
): NormalizedTrends {
  const project = requireProject(q?.project);
  const { from, to } = requireRange(q, limits);
  const interval = requireInterval(q.interval);
  if (!Array.isArray(q.series) || q.series.length === 0) {
    throw invalid("series", "needs at least one series");
  }
  if (q.series.length > MAX_SERIES) throw new ReportLimitError(`more than ${MAX_SERIES} series`);
  if (q.where !== undefined && !Array.isArray(q.where)) throw invalid("where", "must be an array");
  const series = q.series.map((s, i): NormalizedSeries => {
    const at = `series.${i}`;
    const event = requireEventName(s?.event, `${at}.event`);
    const math = s.math;
    if (math !== "total" && math !== "uniques" && math !== "sum") {
      throw invalid(`${at}.math`, 'must be "total", "uniques" or "sum"');
    }
    let property: FieldRef | null = null;
    if (math === "sum") {
      property = requireField(s.property, `${at}.property`);
      if (property.type !== "json" || property.root !== "properties") {
        throw invalid(`${at}.property`, "must be a properties. path");
      }
    }
    const where = concatWhere(s.where, q.where, `${at}.where`);
    return {
      event,
      math,
      property,
      unit: requireUnit(s.unit, `${at}.unit`),
      where,
      filtered: where !== null,
      label: typeof s.label === "string" && s.label !== "" ? s.label : event,
    };
  });
  const timeZone = requireTimeZone(q.timeZone, limits);
  return {
    project,
    from,
    to,
    interval,
    series,
    breakdown: normalizeBreakdown(q.breakdown),
    timeZone,
    grid: bucketGrid(timeZone, interval, from, to),
  };
}

/** Validate and normalize a {@link FunnelQuery}. */
export function validateFunnel(
  q: FunnelQuery,
  limits: ReportLimits = DEFAULT_CAPABILITIES,
): NormalizedFunnel {
  const project = requireProject(q?.project);
  const { from, to } = requireRange(q, limits);
  if (!Array.isArray(q.steps) || q.steps.length < 2) {
    throw invalid("steps", "needs at least two steps");
  }
  if (q.steps.length > limits.maxFunnelSteps) {
    throw new ReportLimitError(`more than ${limits.maxFunnelSteps} funnel steps`);
  }
  if (q.where !== undefined && !Array.isArray(q.where)) throw invalid("where", "must be an array");
  let windowMs = DEFAULT_FUNNEL_WINDOW_MS;
  if (q.windowMs !== undefined) {
    if (typeof q.windowMs !== "number" || !Number.isInteger(q.windowMs) || q.windowMs <= 0) {
      throw invalid("windowMs", "must be a positive integer (ms)");
    }
    if (q.windowMs > MAX_FUNNEL_WINDOW_MS) throw new ReportLimitError("windowMs is over 90 days");
    windowMs = q.windowMs;
  }
  const steps = q.steps.map((s, i): NormalizedStep => {
    const event = requireEventName(s?.event, `steps.${i}.event`);
    return {
      event,
      label: typeof s.label === "string" && s.label !== "" ? s.label : event,
      where: concatWhere(s.where, q.where, `steps.${i}.where`),
    };
  });
  return {
    project,
    from,
    to,
    steps,
    windowMs,
    unit: requireUnit(q.unit, "unit"),
    breakdown: normalizeBreakdown(q.breakdown),
  };
}

/** Validate and normalize a {@link RetentionQuery}. */
export function validateRetention(
  q: RetentionQuery,
  limits: ReportLimits = DEFAULT_CAPABILITIES,
): NormalizedRetention {
  const project = requireProject(q?.project);
  const { from, to } = requireRange(q, limits);
  const interval = requireInterval(q.interval);
  let periods = DEFAULT_RETENTION_PERIODS;
  if (q.periods !== undefined) {
    if (typeof q.periods !== "number" || !Number.isInteger(q.periods) || q.periods < 1) {
      throw invalid("periods", "must be a positive integer");
    }
    if (q.periods > MAX_RETENTION_PERIODS) {
      throw new ReportLimitError(`more than ${MAX_RETENTION_PERIODS} periods`);
    }
    periods = q.periods;
  }
  const timeZone = requireTimeZone(q.timeZone, limits);
  return {
    project,
    from,
    to,
    interval,
    startEvent: q.startEvent === undefined ? null : requireEventName(q.startEvent, "startEvent"),
    returnEvent:
      q.returnEvent === undefined ? ANY_EVENT : requireEventName(q.returnEvent, "returnEvent"),
    periods,
    where: compileWhere(q.where, "where"),
    timeZone,
    grid: bucketGrid(timeZone, interval, from, to, periods - 1),
  };
}
