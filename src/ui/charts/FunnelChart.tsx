/**
 * The funnel chart: one column per step, the bar's height its share of step 1, the rest of the
 * column a faint "dropped off" track. Under each column: the count, conversion from step 1 and the
 * mean time from the previous step. With several lines (a breakdown) each step groups one bar per
 * line. Hover or arrow keys show a step's numbers.
 *
 * @module
 */

import * as React from "react";
import { cn, formatCount } from "@xtandard/kit/ui";
import type { FunnelLine } from "../types.ts";
import { breakdownLabel, eventLabel, formatPercent, formatSeconds } from "../lib/format.ts";
import { ChartTooltip, TooltipRow, useBucketKeys, useWidth } from "./common.tsx";
import { barSlot, type PlotBox } from "./scale.ts";

/** Props for {@link FunnelChart}. */
export interface FunnelChartProps {
  /** The funnels to draw side by side (overall, or one per breakdown value). */
  lines: FunnelLine[];
  colors: string[];
  label: string;
  height?: number;
  loading?: boolean;
}

/** A funnel as step columns with conversion and time to convert. */
export function FunnelChart({
  lines,
  colors,
  label,
  height = 300,
  loading,
}: FunnelChartProps): React.ReactElement {
  const [ref, width] = useWidth<HTMLDivElement>(720);
  const [active, setActive] = React.useState<number | null>(null);
  const steps = lines[0]?.steps ?? [];
  const n = steps.length;
  const box: PlotBox = { left: 4, top: 8, width: Math.max(10, width - 8), height: height - 8 - 4 };
  const onKey = useBucketKeys(n, active, setActive);

  const summary =
    n === 0
      ? `${label}: no data`
      : `${label}. ${steps
          .map(
            (s) =>
              `${s.label || eventLabel(s.event)}: ${formatCount(s.count)} (${formatPercent(s.conversion)})`,
          )
          .join("; ")}`;

  const onMove = (e: React.PointerEvent<SVGSVGElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const i = Math.floor(((e.clientX - rect.left - box.left) / box.width) * n);
    setActive(Math.min(n - 1, Math.max(0, i)));
  };
  const activeSlot = active !== null ? barSlot(active, n, box, 0.3) : null;

  return (
    <div>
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
            loading && "opacity-50",
          )}
        >
          {steps.map((_, i) => {
            const slot = barSlot(i, n, box, 0.3);
            // Bars stay readable on wide screens: at most 132px each, centred in the step's slot.
            const groupWidth = Math.min(slot.width, lines.length * 132);
            const left = slot.x + (slot.width - groupWidth) / 2;
            const inner = groupWidth / Math.max(1, lines.length);
            return (
              <g key={i} pointerEvents="none" opacity={active === null || active === i ? 1 : 0.6}>
                {lines.map((line, j) => {
                  const first = line.steps[0]?.count ?? 0;
                  const step = line.steps[i];
                  const ratio = first > 0 && step ? step.count / first : 0;
                  const h = ratio * box.height;
                  const x = left + j * inner;
                  const w = Math.max(2, inner - (lines.length > 1 ? 3 : 0));
                  return (
                    <g key={j}>
                      <rect
                        x={x}
                        y={box.top}
                        width={w}
                        height={box.height}
                        rx={4}
                        fill="var(--chart-track)"
                      />
                      <rect
                        x={x}
                        y={box.top + box.height - h}
                        width={w}
                        height={h}
                        rx={4}
                        fill={colors[j] ?? "var(--chart-1)"}
                      />
                    </g>
                  );
                })}
              </g>
            );
          })}
        </svg>
        {active !== null && activeSlot && (
          <ChartTooltip x={activeSlot.x + activeSlot.width / 2} y={8} width={width}>
            <p className="mb-1 text-[11px] text-muted-foreground">
              Step {active + 1}: {steps[active]?.label || eventLabel(steps[active]?.event ?? "")}
            </p>
            {lines.map((line, j) => {
              const s = line.steps[active];
              if (!s) return null;
              return (
                <div key={j} className="mb-1 last:mb-0">
                  <TooltipRow
                    color={colors[j] ?? "var(--chart-1)"}
                    label={
                      line.breakdown !== undefined ? breakdownLabel(line.breakdown) : "Converted"
                    }
                    value={formatCount(s.count)}
                  />
                  <p className="pl-4 text-[11px] text-muted-foreground tabular-nums">
                    {formatPercent(s.conversion)} of step 1
                    {active > 0 ? ` · ${formatPercent(s.stepConversion)} of previous` : ""}
                    {s.avgSecondsFromPrevious !== null
                      ? ` · avg ${formatSeconds(s.avgSecondsFromPrevious)}`
                      : ""}
                  </p>
                </div>
              );
            })}
          </ChartTooltip>
        )}
      </div>
      <ol
        className="mt-3 grid gap-2"
        style={{ gridTemplateColumns: `repeat(${Math.max(1, n)}, minmax(0, 1fr))` }}
      >
        {steps.map((s, i) => (
          <li key={i} className="min-w-0 px-1" data-testid={`funnel-step-${i + 1}`}>
            <p className="truncate text-[12.5px] font-medium" title={s.label || s.event}>
              <span className="text-muted-foreground">{i + 1}.</span>{" "}
              {s.label || eventLabel(s.event)}
            </p>
            {lines.length === 1 && (
              <>
                <p className="text-[18px] font-semibold tabular-nums">
                  {formatPercent(s.conversion)}
                </p>
                <p className="text-[12px] text-muted-foreground tabular-nums">
                  {formatCount(s.count)} {i === 0 ? "entered" : "converted"}
                  {i > 0 && s.avgSecondsFromPrevious !== null
                    ? ` · ${formatSeconds(s.avgSecondsFromPrevious)}`
                    : ""}
                </p>
              </>
            )}
          </li>
        ))}
      </ol>
    </div>
  );
}
