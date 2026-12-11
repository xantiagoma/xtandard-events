/**
 * Time-series charts over report buckets: {@link LineChart} (one line per series, area under a
 * single series) and {@link BarChart} (grouped bars per bucket). Hover or arrow keys pick a bucket;
 * the tooltip lists every visible series at it. Colors are theme tokens, so both themes work.
 *
 * @module
 */

import * as React from "react";
import { cn, formatCompact } from "@xtandard/kit/ui";
import type { Interval } from "../types.ts";
import { bucketLabel } from "../lib/format.ts";
import { ChartTooltip, TooltipRow, useBucketKeys, useWidth, type ChartSeries } from "./common.tsx";
import {
  areaPath,
  barIndexAt,
  barSlot,
  labelIndices,
  lineX,
  linePath,
  linePoints,
  nearestLineIndex,
  niceScale,
  valueY,
  type PlotBox,
} from "./scale.ts";

/** Props shared by {@link LineChart} and {@link BarChart}. */
export interface TimeChartProps {
  /** Bucket starts (ISO-8601), ascending. */
  buckets: string[];
  series: ChartSeries[];
  interval: Interval;
  /** Accessible name of the chart (`"Trends: Signed Up, total"`). */
  label: string;
  height?: number;
  formatValue?: (v: number) => string;
  /** Dim the chart (a refetch is running). */
  loading?: boolean;
}

const fmtDefault = (v: number) => formatCompact(v);

function TimeChart({
  kind,
  buckets,
  series,
  interval,
  label,
  height = 280,
  formatValue = fmtDefault,
  loading,
}: TimeChartProps & { kind: "line" | "bar" }): React.ReactElement {
  const [ref, width] = useWidth<HTMLDivElement>(720);
  const [active, setActive] = React.useState<number | null>(null);
  const gradientId = `evt-area-${React.useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const n = buckets.length;

  let max = 0;
  for (const s of series) for (const v of s.values) if (v > max) max = v;
  const scale = niceScale(max, 4, max >= 4);
  const yLabelWidth = Math.max(30, formatValue(scale.max).length * 7 + 12);
  const box: PlotBox = {
    left: yLabelWidth,
    top: 10,
    width: Math.max(10, width - yLabelWidth - 10),
    height: height - 10 - 28,
  };
  const baseline = box.top + box.height;
  const xLabels = labelIndices(n, Math.max(2, Math.floor(box.width / 72)));
  const onKey = useBucketKeys(n, active, setActive);

  const xOf = (i: number) => {
    if (kind === "line") return lineX(i, n, box);
    const slot = barSlot(i, n, box);
    return slot.x + slot.width / 2;
  };

  const onMove = (e: React.PointerEvent<SVGSVGElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const x = e.clientX - rect.left;
    setActive(kind === "line" ? nearestLineIndex(n, x, box) : barIndexAt(n, x, box));
  };

  const activeX = active !== null ? xOf(active) : 0;
  const summary =
    series.length === 0 || n === 0
      ? `${label}: no data`
      : `${label}. ${series
          .slice(0, 5)
          .map((s) => `${s.label}: ${formatValue(s.values.reduce((a, b) => a + b, 0))} total`)
          .join("; ")}`;

  return (
    <div ref={ref} className="relative w-full select-none" style={{ height }}>
      <svg
        width={width}
        height={height}
        role="img"
        aria-label={summary}
        tabIndex={n ? 0 : -1}
        onKeyDown={onKey}
        onBlur={() => setActive(null)}
        onPointerMove={n ? onMove : undefined}
        onPointerLeave={() => setActive(null)}
        className={cn(
          "block overflow-visible rounded-md outline-none focus-visible:ring-2 focus-visible:ring-ring",
          loading && "opacity-50 transition-opacity",
        )}
      >
        {kind === "line" && series.length === 1 && (
          <defs>
            <linearGradient id={gradientId} x1="0" x2="0" y1="0" y2="1">
              <stop offset="0%" stopColor={series[0]!.color} stopOpacity={0.24} />
              <stop offset="100%" stopColor={series[0]!.color} stopOpacity={0.02} />
            </linearGradient>
          </defs>
        )}
        {scale.ticks.map((t) => {
          const y = valueY(t, scale.max, box);
          return (
            <g key={t} aria-hidden>
              <line
                x1={box.left}
                x2={box.left + box.width}
                y1={y}
                y2={y}
                stroke="var(--border)"
                strokeDasharray={t === 0 ? undefined : "3 4"}
              />
              <text
                x={box.left - 8}
                y={y}
                dy="0.32em"
                textAnchor="end"
                className="fill-muted-foreground text-[10.5px] tabular-nums"
              >
                {formatValue(t)}
              </text>
            </g>
          );
        })}
        {xLabels.map((i) => {
          const at = buckets[i];
          if (at === undefined) return null;
          const anchor =
            kind === "line" && n > 1
              ? i === 0
                ? "start"
                : i === n - 1
                  ? "end"
                  : "middle"
              : "middle";
          return (
            <text
              key={i}
              x={xOf(i)}
              y={baseline + 18}
              textAnchor={anchor}
              className="fill-muted-foreground text-[10.5px]"
              aria-hidden
            >
              {bucketLabel(at, interval)}
            </text>
          );
        })}
        {active !== null && (
          <line
            x1={activeX}
            x2={activeX}
            y1={box.top}
            y2={baseline}
            stroke="var(--muted-foreground)"
            strokeOpacity={0.35}
            pointerEvents="none"
          />
        )}
        {kind === "line"
          ? series.map((s) => {
              const pts = linePoints(s.values, scale.max, box);
              return (
                <g key={s.key} pointerEvents="none">
                  {series.length === 1 && (
                    <path d={areaPath(pts, baseline)} fill={`url(#${gradientId})`} />
                  )}
                  <path
                    d={linePath(pts)}
                    fill="none"
                    stroke={s.color}
                    strokeWidth={2}
                    strokeLinejoin="round"
                    strokeLinecap="round"
                  />
                  {n <= 2 &&
                    pts.map((p, i) => <circle key={i} cx={p.x} cy={p.y} r={3} fill={s.color} />)}
                  {active !== null && pts[active] && (
                    <circle
                      cx={pts[active]!.x}
                      cy={pts[active]!.y}
                      r={4.5}
                      fill="var(--card)"
                      stroke={s.color}
                      strokeWidth={2}
                    />
                  )}
                </g>
              );
            })
          : buckets.map((_, i) => {
              const slot = barSlot(i, n, box, n > 40 ? 0.1 : 0.25);
              const inner = slot.width / Math.max(1, series.length);
              return (
                <g
                  key={i}
                  pointerEvents="none"
                  opacity={active === null || active === i ? 1 : 0.55}
                >
                  {series.map((s, j) => {
                    const v = s.values[i] ?? 0;
                    const y = valueY(v, scale.max, box);
                    return (
                      <rect
                        key={s.key}
                        x={slot.x + j * inner}
                        y={y}
                        width={Math.max(1, inner - (series.length > 1 ? 1 : 0))}
                        height={Math.max(0, baseline - y)}
                        rx={Math.min(3, inner / 4)}
                        fill={s.color}
                      />
                    );
                  })}
                </g>
              );
            })}
      </svg>
      {active !== null && buckets[active] !== undefined && (
        <ChartTooltip x={activeX} y={8} width={width}>
          <p className="mb-1 text-[11px] text-muted-foreground">
            {bucketLabel(buckets[active]!, interval, "tooltip")}
          </p>
          <div className="flex flex-col gap-0.5">
            {[...series]
              .sort((a, b) => (b.values[active] ?? 0) - (a.values[active] ?? 0))
              .slice(0, 8)
              .map((s) => (
                <TooltipRow
                  key={s.key}
                  color={s.color}
                  label={s.label}
                  value={formatValue(s.values[active] ?? 0)}
                />
              ))}
            {series.length > 8 && (
              <p className="text-[11px] text-muted-foreground">+{series.length - 8} more</p>
            )}
          </div>
        </ChartTooltip>
      )}
    </div>
  );
}

/** A line chart over report buckets (one line per series). */
export function LineChart(props: TimeChartProps): React.ReactElement {
  return <TimeChart kind="line" {...props} />;
}

/** A grouped bar chart over report buckets (one bar per series in each bucket). */
export function BarChart(props: TimeChartProps): React.ReactElement {
  return <TimeChart kind="bar" {...props} />;
}
