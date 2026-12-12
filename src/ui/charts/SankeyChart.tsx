/**
 * The paths Sankey (ADR 0016): hand-written SVG over {@link sankeyLayout}. Each event keeps one
 * color across steps (`$other` is muted); hovering or focusing a node highlights its bands and
 * shows its count and drop-off, hovering a band shows the transition and its average time.
 *
 * @module
 */

import * as React from "react";
import { cn, formatCount } from "@xtandard/kit/ui";
import type { PathsResult } from "../types.ts";
import { eventLabel, formatPercent, formatSeconds } from "../lib/format.ts";
import { ChartTooltip, TooltipRow, useWidth } from "./common.tsx";
import { sankeyLayout, type SankeyLink, type SankeyNode } from "./sankey.ts";
import { seriesColor } from "./scale.ts";

/** Props for {@link SankeyChart}. */
export interface SankeyChartProps {
  result: PathsResult;
  label: string;
  height?: number;
  loading?: boolean;
}

const OTHER = "$other";
const LABEL_SPACE = 150;

type Hover =
  | { kind: "node"; node: SankeyNode; x: number; y: number }
  | { kind: "link"; link: SankeyLink; x: number; y: number };

const nodeName = (event: string) => (event === OTHER ? "Other events" : eventLabel(event));

/** A paths result as a Sankey diagram. */
export function SankeyChart({
  result,
  label,
  height = 360,
  loading,
}: SankeyChartProps): React.ReactElement {
  const [ref, width] = useWidth<HTMLDivElement>(820);
  const [hover, setHover] = React.useState<Hover | null>(null);
  const layout = React.useMemo(
    () => sankeyLayout(result, { width, height: height - 8, labelSpace: LABEL_SPACE }),
    [result, width, height],
  );

  // One color per event, in order of first appearance.
  const colorOf = React.useMemo(() => {
    const map = new Map<string, string>();
    for (const n of result.nodes) {
      if (n.event !== OTHER && !map.has(n.event)) map.set(n.event, seriesColor(map.size));
    }
    return (event: string) => map.get(event) ?? "var(--muted-foreground)";
  }, [result.nodes]);

  const focus = hover?.kind === "node" ? hover.node : hover?.kind === "link" ? hover.link : null;
  const touches = (l: SankeyLink) =>
    !focus
      ? true
      : "from" in focus
        ? l === focus
        : (l.step === focus.step && l.from === focus.event) ||
          (l.step + 1 === focus.step && l.to === focus.event);

  const first = result.nodes.filter((n) => n.step === 0);
  const summary = `${label}. ${formatCount(result.units)} ${result.units === 1 ? "unit" : "units"}; step 1: ${first
    .map((n) => `${nodeName(n.event)} ${formatCount(n.count)}`)
    .join(", ")}`;

  return (
    <div ref={ref} className="relative w-full select-none" style={{ height }}>
      <svg
        width={width}
        height={height}
        role="img"
        aria-label={summary}
        className={cn("block overflow-visible", loading && "opacity-50")}
        onPointerLeave={() => setHover(null)}
      >
        <g transform="translate(0,4)">
          {layout.links.map((l, i) => (
            <path
              key={i}
              d={l.d}
              fill={colorOf(l.from)}
              fillOpacity={touches(l) ? 0.35 : 0.08}
              data-testid="sankey-link"
              onPointerMove={(e) => {
                const r = e.currentTarget.ownerSVGElement!.getBoundingClientRect();
                setHover({ kind: "link", link: l, x: e.clientX - r.left, y: e.clientY - r.top });
              }}
            >
              <title>{`${nodeName(l.from)} → ${nodeName(l.to)}: ${formatCount(l.count)}`}</title>
            </path>
          ))}
          {layout.nodes.map((n) => {
            const right = n.step === layout.steps - 1;
            return (
              <g key={`${n.step}:${n.event}`}>
                <rect
                  x={n.x}
                  y={n.y}
                  width={layout.nodeWidth}
                  height={n.height}
                  rx={2}
                  fill={colorOf(n.event)}
                  tabIndex={0}
                  role="presentation"
                  data-testid="sankey-node"
                  className="outline-none focus-visible:stroke-ring focus-visible:stroke-2"
                  onFocus={() =>
                    setHover({ kind: "node", node: n, x: n.x + layout.nodeWidth, y: n.y })
                  }
                  onBlur={() => setHover(null)}
                  onPointerMove={() =>
                    setHover({ kind: "node", node: n, x: n.x + layout.nodeWidth, y: n.y })
                  }
                />
                {n.height >= 12 && (
                  <text
                    x={n.x + layout.nodeWidth + 6}
                    y={n.y + Math.min(n.height / 2, 14)}
                    dominantBaseline="middle"
                    className={cn(
                      "pointer-events-none fill-foreground text-[11.5px]",
                      n.event === OTHER && "fill-muted-foreground",
                    )}
                  >
                    {clip(nodeName(n.event), right ? 22 : 16)}
                    <tspan className="fill-muted-foreground"> {formatCount(n.count)}</tspan>
                  </text>
                )}
              </g>
            );
          })}
        </g>
      </svg>
      {hover && (
        <ChartTooltip x={hover.x} y={hover.y} width={width}>
          {hover.kind === "node" ? (
            <>
              <p className="mb-1 text-[12px] font-semibold">
                Step {hover.node.step + 1}: {nodeName(hover.node.event)}
              </p>
              <TooltipRow
                color={colorOf(hover.node.event)}
                label="Reached"
                value={formatCount(hover.node.count)}
              />
              {hover.node.step < layout.steps - 1 && (
                <TooltipRow
                  color="var(--muted-foreground)"
                  label="Dropped off"
                  value={`${formatCount(hover.node.dropOff)} (${formatPercent(
                    hover.node.count ? hover.node.dropOff / hover.node.count : 0,
                  )})`}
                  muted
                />
              )}
            </>
          ) : (
            <>
              <p className="mb-1 text-[12px] font-semibold">
                {nodeName(hover.link.from)} → {nodeName(hover.link.to)}
              </p>
              <TooltipRow
                color={colorOf(hover.link.from)}
                label="Units"
                value={formatCount(hover.link.count)}
              />
              <TooltipRow
                color="var(--muted-foreground)"
                label="Average time"
                value={formatSeconds(hover.link.avgSeconds)}
                muted
              />
            </>
          )}
        </ChartTooltip>
      )}
    </div>
  );
}

const clip = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);
