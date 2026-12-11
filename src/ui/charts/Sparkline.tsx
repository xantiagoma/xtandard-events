/**
 * A tiny inline trend line (no axes) for tables and stat tiles. Decorative: give the surrounding
 * text the numbers.
 *
 * @module
 */

import * as React from "react";
import { cn } from "@xtandard/kit/ui";
import { areaPath, linePath, linePoints, type PlotBox } from "./scale.ts";

/** A sparkline of `values`, scaled to its own max. */
export function Sparkline({
  values,
  color = "var(--chart-1)",
  width = 96,
  height = 24,
  className,
}: {
  values: number[];
  color?: string;
  width?: number;
  height?: number;
  className?: string;
}): React.ReactElement {
  const box: PlotBox = { left: 1, top: 2, width: width - 2, height: height - 4 };
  const pts = linePoints(values, Math.max(1, ...values), box);
  return (
    <svg
      width={width}
      height={height}
      aria-hidden
      className={cn("block shrink-0 overflow-visible", className)}
    >
      {values.length > 1 && (
        <>
          <path d={areaPath(pts, box.top + box.height)} fill={color} fillOpacity={0.12} />
          <path
            d={linePath(pts)}
            fill="none"
            stroke={color}
            strokeWidth={1.5}
            strokeLinejoin="round"
          />
        </>
      )}
    </svg>
  );
}
