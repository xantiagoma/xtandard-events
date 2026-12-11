/**
 * The retention cohort grid: one row per cohort (its start and size), one cell per period with the
 * share of the cohort that came back, shaded on the accent color. A real `<table>` (row and column
 * headers), so screen readers read it as data; each cell also carries a tooltip. Periods that have
 * not happened yet render empty. The top row is the size-weighted average.
 *
 * @module
 */

import * as React from "react";
import { cn, formatCount } from "@xtandard/kit/ui";
import type { RetentionResult } from "../types.ts";
import { bucketLabel, formatPercent } from "../lib/format.ts";
import { heatLevel } from "./scale.ts";

const PERIOD_MS = { day: 86_400_000, week: 7 * 86_400_000 } as const;

/** Whether period `k` of a cohort starting at `at` has started by `now`. */
export function periodStarted(
  at: string,
  k: number,
  interval: "day" | "week",
  now = Date.now(),
): boolean {
  return Date.parse(at) + k * PERIOD_MS[interval] <= now;
}

/** Size-weighted average retention per period over the cohorts that reached it. */
export function averageRetention(result: RetentionResult, now = Date.now()): (number | null)[] {
  return Array.from({ length: result.periods }, (_, k) => {
    let size = 0;
    let kept = 0;
    for (const c of result.cohorts) {
      if (!periodStarted(c.at, k, result.interval, now) || c.size === 0) continue;
      size += c.size;
      kept += c.counts[k] ?? 0;
    }
    return size > 0 ? kept / size : null;
  });
}

function Cell({
  ratio,
  count,
  title,
  strong,
}: {
  ratio: number | null;
  count?: number;
  title: string;
  strong?: boolean;
}) {
  if (ratio === null) {
    return (
      <td
        className="h-9 min-w-[56px] border border-card bg-transparent"
        aria-label={`${title}: no data`}
      />
    );
  }
  const level = heatLevel(ratio);
  return (
    <td
      title={
        count !== undefined
          ? `${title}: ${formatCount(count)} (${formatPercent(ratio)})`
          : `${title}: ${formatPercent(ratio)}`
      }
      className={cn(
        "h-9 min-w-[56px] border border-card px-2 text-center text-[12px] tabular-nums",
        strong && "font-semibold",
        level > 55 ? "text-accent-foreground" : "text-foreground",
      )}
      style={{
        background: level
          ? `color-mix(in oklch, var(--chart-1) ${level}%, transparent)`
          : "var(--chart-track)",
      }}
    >
      {formatPercent(ratio, 1)}
    </td>
  );
}

/** The cohort × period grid of a retention result. */
export function RetentionHeatmap({
  result,
  label,
  now,
  loading,
}: {
  result: RetentionResult;
  label: string;
  now?: number;
  loading?: boolean;
}): React.ReactElement {
  const periodName = result.interval === "week" ? "Week" : "Day";
  const avg = averageRetention(result, now);
  return (
    <div className={cn("overflow-x-auto", loading && "opacity-50")}>
      <table className="w-full border-collapse text-[12.5px]" aria-label={label}>
        <thead>
          <tr className="text-muted-foreground">
            <th scope="col" className="px-2 py-1.5 text-left font-medium">
              Cohort
            </th>
            <th scope="col" className="px-2 py-1.5 text-right font-medium">
              People
            </th>
            {Array.from({ length: result.periods }, (_, k) => (
              <th key={k} scope="col" className="px-2 py-1.5 text-center font-medium">
                {periodName} {k}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          <tr className="border-b border-border">
            <th scope="row" className="px-2 py-1.5 text-left font-semibold">
              Average
            </th>
            <td className="px-2 text-right tabular-nums text-muted-foreground">
              {formatCount(result.cohorts.reduce((a, c) => a + c.size, 0))}
            </td>
            {avg.map((ratio, k) => (
              <Cell
                key={k}
                ratio={ratio}
                title={`Average, ${periodName.toLowerCase()} ${k}`}
                strong
              />
            ))}
          </tr>
          {result.cohorts.map((c) => {
            const name = bucketLabel(c.at, result.interval, "tooltip");
            return (
              <tr key={c.at}>
                <th scope="row" className="whitespace-nowrap px-2 py-1 text-left font-medium">
                  {name}
                </th>
                <td className="px-2 text-right tabular-nums">{formatCount(c.size)}</td>
                {c.counts.map((count, k) => (
                  <Cell
                    key={k}
                    ratio={
                      periodStarted(c.at, k, result.interval, now) && c.size > 0
                        ? count / c.size
                        : null
                    }
                    count={count}
                    title={`${name}, ${periodName.toLowerCase()} ${k}`}
                  />
                ))}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
