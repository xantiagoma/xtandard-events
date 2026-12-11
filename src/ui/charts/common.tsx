/**
 * Shared chart plumbing: container width tracking, the hover tooltip box and the legend.
 *
 * @module
 */

import * as React from "react";
import { cn } from "@xtandard/kit/ui";

/** Track an element's content width (ResizeObserver), with a fallback for the first paint and SSR. */
export function useWidth<T extends HTMLElement>(
  fallback: number,
): [React.RefObject<T | null>, number] {
  const ref = React.useRef<T>(null);
  const [width, setWidth] = React.useState(fallback);
  React.useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (el.clientWidth) setWidth(el.clientWidth);
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width;
      if (w) setWidth(Math.round(w));
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, width];
}

/** One series of a time chart. */
export interface ChartSeries {
  key: string;
  label: string;
  color: string;
  values: number[];
}

/** A floating tooltip positioned near `x` inside a chart of width `width`. */
export function ChartTooltip({
  x,
  y,
  width,
  children,
}: {
  x: number;
  y: number;
  width: number;
  children: React.ReactNode;
}): React.ReactElement {
  const boxWidth = 220;
  const left = x + 14 + boxWidth > width ? Math.max(0, x - 14 - boxWidth) : x + 14;
  return (
    <div
      role="presentation"
      className="pointer-events-none absolute z-10 rounded-lg border border-border bg-popover px-3 py-2 text-popover-foreground shadow-lg"
      style={{ left, top: Math.max(0, y), width: boxWidth }}
    >
      {children}
    </div>
  );
}

/** A tooltip row: color chip, label, value. */
export function TooltipRow({
  color,
  label,
  value,
  muted,
}: {
  color: string;
  label: string;
  value: string;
  muted?: boolean;
}): React.ReactElement {
  return (
    <div className={cn("flex items-center gap-2 text-[12.5px]", muted && "opacity-60")}>
      <span className="size-2 shrink-0 rounded-full" style={{ background: color }} />
      <span className="min-w-0 flex-1 truncate">{label}</span>
      <span className="font-semibold tabular-nums">{value}</span>
    </div>
  );
}

/**
 * The legend under a chart. With `onToggle`, each entry is a toggle button that hides or shows its
 * series (`hidden` holds the hidden keys).
 */
export function Legend({
  items,
  hidden,
  onToggle,
}: {
  items: { key: string; label: string; color: string }[];
  hidden?: ReadonlySet<string>;
  onToggle?: (key: string) => void;
}): React.ReactElement | null {
  if (items.length <= 1 && !onToggle) return null;
  return (
    <ul className="mt-3 flex flex-wrap gap-x-4 gap-y-1.5" aria-label="Legend">
      {items.map((item) => {
        const off = hidden?.has(item.key) ?? false;
        const chip = (
          <>
            <span
              className="size-2.5 shrink-0 rounded-sm"
              style={{
                background: off ? "transparent" : item.color,
                outline: `1.5px solid ${item.color}`,
              }}
            />
            <span className={cn("truncate", off && "text-muted-foreground line-through")}>
              {item.label}
            </span>
          </>
        );
        return (
          <li key={item.key} className="max-w-[280px] text-[12.5px]">
            {onToggle ? (
              <button
                type="button"
                aria-pressed={!off}
                onClick={() => onToggle(item.key)}
                className="flex items-center gap-1.5 rounded px-1 py-0.5 outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
              >
                {chip}
              </button>
            ) : (
              <span className="flex items-center gap-1.5">{chip}</span>
            )}
          </li>
        );
      })}
    </ul>
  );
}

/** Keyboard navigation over buckets: ←/→ move, Home/End jump, Escape clears. */
export function useBucketKeys(
  count: number,
  active: number | null,
  setActive: (i: number | null) => void,
): (e: React.KeyboardEvent) => void {
  return (e) => {
    if (count === 0) return;
    const cur = active ?? -1;
    let next: number | null | undefined;
    if (e.key === "ArrowRight") next = Math.min(count - 1, cur + 1);
    else if (e.key === "ArrowLeft") next = cur < 0 ? count - 1 : Math.max(0, cur - 1);
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = count - 1;
    else if (e.key === "Escape") next = null;
    if (next === undefined) return;
    e.preventDefault();
    setActive(next);
  };
}
