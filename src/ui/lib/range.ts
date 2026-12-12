/**
 * Date ranges for reports: presets ("last 30 days") and custom day ranges of local calendar days,
 * resolved to the half-open `[from, to)` instants the API takes: the local midnights of the
 * report's time zone (ADR 0014; `to` exclusive). Pure.
 *
 * @module
 */

import { localWall, zonedInstant } from "../../reports/zone.ts";

/** A preset length in days, or a custom inclusive day range. */
export type RangePreset = "7d" | "14d" | "30d" | "90d" | "180d" | "365d" | "custom";

/** A report's date range as the UI keeps it (and puts in the URL). */
export interface DateRange {
  preset: RangePreset;
  /** Custom: first day, `YYYY-MM-DD` (local to the report's time zone). */
  from?: string;
  /** Custom: last day, inclusive, `YYYY-MM-DD` (local to the report's time zone). */
  to?: string;
}

/** The presets, in menu order. */
export const RANGE_PRESETS: {
  value: Exclude<RangePreset, "custom">;
  label: string;
  days: number;
}[] = [
  { value: "7d", label: "Last 7 days", days: 7 },
  { value: "14d", label: "Last 14 days", days: 14 },
  { value: "30d", label: "Last 30 days", days: 30 },
  { value: "90d", label: "Last 90 days", days: 90 },
  { value: "180d", label: "Last 6 months", days: 180 },
  { value: "365d", label: "Last 12 months", days: 365 },
];

export const DAY_MS = 86_400_000;

/** Midnight UTC of the day containing `t`. */
export function startOfUtcDay(t: number): number {
  return Math.floor(t / DAY_MS) * DAY_MS;
}

/** `YYYY-MM-DD` (UTC) of an epoch ms. */
export function isoDay(t: number): string {
  return new Date(t).toISOString().slice(0, 10);
}

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Parse `YYYY-MM-DD` as midnight UTC; `null` when malformed. */
export function parseIsoDay(day: string | undefined): number | null {
  if (!day || !DAY_RE.test(day)) return null;
  const t = Date.parse(`${day}T00:00:00Z`);
  return Number.isFinite(t) ? t : null;
}

/**
 * The local days of a range in `timeZone`: `from` the first day, `to` the last (inclusive), both
 * as midnight-as-if-UTC epoch ms (format them with {@link isoDay}). Presets end today (local).
 */
export function rangeDays(
  range: DateRange,
  now = Date.now(),
  timeZone = "UTC",
): { from: number; to: number } {
  if (range.preset === "custom") {
    const from = parseIsoDay(range.from);
    const to = parseIsoDay(range.to);
    if (from !== null && to !== null && to >= from) return { from, to };
  }
  const days = RANGE_PRESETS.find((p) => p.value === range.preset)?.days ?? 30;
  const today = startOfUtcDay(localWall(timeZone, now));
  return { from: today - (days - 1) * DAY_MS, to: today };
}

/**
 * The API bounds of a range: `from` inclusive, `to` exclusive, both ISO-8601 instants of local
 * midnights in `timeZone` (default UTC).
 */
export function rangeBounds(
  range: DateRange,
  now = Date.now(),
  timeZone = "UTC",
): { from: string; to: string } {
  const days = rangeDays(range, now, timeZone);
  const at = (day: number) => new Date(zonedInstant(timeZone, day)).toISOString();
  return { from: at(days.from), to: at(days.to + DAY_MS) };
}

/** A short label for the range picker button. */
export function rangeLabel(range: DateRange): string {
  if (range.preset === "custom" && range.from && range.to) return `${range.from} → ${range.to}`;
  return RANGE_PRESETS.find((p) => p.value === range.preset)?.label ?? "Last 30 days";
}

/** Normalize an untrusted range (from the URL). */
export function normalizeRange(input: unknown, fallback: DateRange = { preset: "30d" }): DateRange {
  if (!input || typeof input !== "object") return fallback;
  const r = input as Partial<DateRange>;
  if (r.preset === "custom") {
    if (parseIsoDay(r.from) !== null && parseIsoDay(r.to) !== null) {
      return { preset: "custom", from: r.from, to: r.to };
    }
    return fallback;
  }
  return RANGE_PRESETS.some((p) => p.value === r.preset) ? { preset: r.preset! } : fallback;
}
