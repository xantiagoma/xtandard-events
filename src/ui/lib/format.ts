/**
 * Formatting for the analytics views: bucket labels, percentages, durations, event names. Pure;
 * the generic helpers (counts, dates, relative time) are the kit's.
 *
 * @module
 */

import type { Interval } from "../types.ts";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/**
 * A bucket start as an axis label (`"Dec 3"`) or a tooltip title (`"Wed, Dec 3, 2026"`). Reads
 * the local date `at` carries (its first ten characters: bucket labels are local ISO-8601 with
 * an offset, ADR 0014), so the label is the bucket's day in the report's time zone.
 */
export function bucketLabel(
  at: string,
  interval: Interval,
  style: "axis" | "tooltip" = "axis",
): string {
  const d = new Date(/^\d{4}-\d{2}-\d{2}/.test(at) ? `${at.slice(0, 10)}T00:00:00Z` : at);
  if (Number.isNaN(d.getTime())) return at;
  const md = `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}`;
  if (style === "axis") return md;
  const full = `${md}, ${d.getUTCFullYear()}`;
  if (interval === "week") return `Week of ${full}`;
  const weekday = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][d.getUTCDay()];
  return `${weekday}, ${full}`;
}

/** A ratio (0–1) as a percentage: `"42.5%"`, `"5%"`, `"100%"`. */
export function formatPercent(ratio: number | null | undefined, digits = 1): string {
  if (ratio === null || ratio === undefined || !Number.isFinite(ratio)) return "—";
  const pct = ratio * 100;
  return `${pct.toFixed(digits).replace(/\.0+$/, "")}%`;
}

/** Seconds as a compact duration: `"45s"`, `"3m 20s"`, `"2h 5m"`, `"1d 4h"`. */
export function formatSeconds(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds)) return "—";
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return s % 60 ? `${m}m ${s % 60}s` : `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return m % 60 ? `${h}h ${m % 60}m` : `${h}h`;
  const d = Math.floor(h / 24);
  return h % 24 ? `${d}d ${h % 24}h` : `${d}d`;
}

/** Display name of an event (`$page` → "Page view", `$any` → "Any event"). */
export function eventLabel(event: string): string {
  switch (event) {
    case "$any":
      return "Any event";
    case "$page":
      return "Page view";
    case "$screen":
      return "Screen view";
    case "$identify":
      return "Identify";
    case "$group":
      return "Group";
    case "$alias":
      return "Alias";
    default:
      return event;
  }
}

/** Display a breakdown value (`"$other"` → "Other", `"(none)"` stays). */
export function breakdownLabel(value: string | undefined): string {
  if (value === undefined) return "";
  if (value === "$other") return "Other";
  return value === "" ? '""' : value;
}

/** The person's display name: `name`, then `email` trait, then the first distinct id. */
export function personName(person: {
  traits: Record<string, unknown>;
  distinctIds: string[];
  id: string;
}): string {
  const t = person.traits;
  if (typeof t.name === "string" && t.name) return t.name;
  if (typeof t.email === "string" && t.email) return t.email;
  return person.distinctIds[0] ?? person.id;
}

/** The account's display name: the `name` trait, else its id. */
export function groupName(group: { traits: Record<string, unknown>; id: string }): string {
  return typeof group.traits.name === "string" && group.traits.name ? group.traits.name : group.id;
}

/** A trait / property value as a short string for tables. */
export function displayValue(value: unknown): string {
  if (value === null) return "null";
  if (value === undefined) return "—";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}
