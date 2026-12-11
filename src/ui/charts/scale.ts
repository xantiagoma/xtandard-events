/**
 * Chart math for the hand-written SVG charts (ADR 0009: no chart dependency): nice axis scales,
 * x positions for line and bar layouts, paths, label thinning and the retention heat scale. Pure —
 * unit-tested in `test/ui-charts.test.ts`.
 *
 * @module
 */

/** A "nice" y-axis from 0: rounded max and evenly spaced ticks. */
export interface NiceScale {
  max: number;
  step: number;
  ticks: number[];
}

/**
 * Round `maxValue` up to a 1 / 2 / 2.5 / 5 × 10ⁿ step so labels read cleanly. An all-zero series
 * still gets an axis (0…`tickCount`). `integer` keeps steps ≥ 1 (counts).
 */
export function niceScale(maxValue: number, tickCount = 4, integer = true): NiceScale {
  const target = Math.max(1, Math.floor(tickCount));
  const top = Number.isFinite(maxValue) ? Math.max(0, maxValue) : 0;
  if (top === 0) {
    return { max: target, step: 1, ticks: Array.from({ length: target + 1 }, (_, i) => i) };
  }
  const raw = top / target;
  const magnitude = 10 ** Math.floor(Math.log10(raw));
  const residual = raw / magnitude;
  const factor =
    residual <= 1 ? 1 : residual <= 2 ? 2 : residual <= 2.5 ? 2.5 : residual <= 5 ? 5 : 10;
  let step = factor * magnitude;
  if (integer) step = Math.max(1, Math.ceil(step));
  const count = Math.max(1, Math.ceil(top / step - 1e-9));
  const ticks = Array.from({ length: count + 1 }, (_, i) => round(i * step));
  return { max: round(count * step), step, ticks };
}

const round = (n: number) => Math.round(n * 1e6) / 1e6;
const r2 = (n: number) => Math.round(n * 100) / 100;

/** The plot area inside the SVG (padding for the axes). */
export interface PlotBox {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** A point in SVG coordinates. */
export interface Point {
  x: number;
  y: number;
}

/** x of point `i` of `n` on a line chart (evenly spaced, edge to edge; centred when n = 1). */
export function lineX(i: number, n: number, box: PlotBox): number {
  return box.left + (n <= 1 ? box.width / 2 : (i / (n - 1)) * box.width);
}

/** y of `value` on a 0…`max` axis (0 at the bottom). Negative values clamp to the baseline. */
export function valueY(value: number, max: number, box: PlotBox): number {
  const safe = max > 0 ? max : 1;
  return box.top + box.height - (Math.min(Math.max(0, value), safe) / safe) * box.height;
}

/** Project a series onto the box as a line. */
export function linePoints(values: readonly number[], max: number, box: PlotBox): Point[] {
  return values.map((v, i) => ({ x: lineX(i, values.length, box), y: valueY(v, max, box) }));
}

/** An SVG path through the points with straight segments; `""` for none. */
export function linePath(points: readonly Point[]): string {
  return points.map((p, i) => `${i === 0 ? "M" : "L"}${r2(p.x)},${r2(p.y)}`).join("");
}

/** Close a line down to `baseline` for an area fill; `""` for no points. */
export function areaPath(points: readonly Point[], baseline: number): string {
  if (points.length === 0) return "";
  const first = points[0]!;
  const last = points[points.length - 1]!;
  return `${linePath(points)}L${r2(last.x)},${r2(baseline)}L${r2(first.x)},${r2(baseline)}Z`;
}

/** The bucket index nearest to pixel `x` on a line chart. */
export function nearestLineIndex(n: number, x: number, box: PlotBox): number {
  if (n <= 1) return 0;
  const t = (x - box.left) / box.width;
  return Math.min(n - 1, Math.max(0, Math.round(t * (n - 1))));
}

/** One bucket's slot on a bar chart: its left edge and width (`gap` is a fraction of the slot). */
export function barSlot(
  i: number,
  n: number,
  box: PlotBox,
  gap = 0.2,
): { x: number; width: number } {
  const slot = box.width / Math.max(1, n);
  const pad = (slot * Math.min(0.9, Math.max(0, gap))) / 2;
  return { x: box.left + i * slot + pad, width: Math.max(1, slot - pad * 2) };
}

/** The bucket index under pixel `x` on a bar chart. */
export function barIndexAt(n: number, x: number, box: PlotBox): number {
  if (n <= 1) return 0;
  const i = Math.floor(((x - box.left) / box.width) * n);
  return Math.min(n - 1, Math.max(0, i));
}

/**
 * Which x labels to draw so at most `maxLabels` fit: every k-th index, always the last one (and
 * the previous label dropped when it would crowd the last).
 */
export function labelIndices(count: number, maxLabels: number): number[] {
  if (count <= 0) return [];
  const cap = Math.max(1, Math.floor(maxLabels));
  if (count <= cap) return Array.from({ length: count }, (_, i) => i);
  const step = Math.ceil(count / cap);
  const out: number[] = [];
  for (let i = 0; i < count; i += step) out.push(i);
  const last = count - 1;
  if (out[out.length - 1] !== last) {
    if (last - out[out.length - 1]! < Math.ceil(step * 0.75)) out.pop();
    out.push(last);
  }
  return out;
}

/** Each value as a percent (0–100) of the largest; all zero when the max is 0. */
export function percentOfMax(values: readonly number[]): number[] {
  const max = Math.max(0, ...values);
  return values.map((v) => (max > 0 ? (Math.max(0, v) / max) * 100 : 0));
}

/**
 * The retention heat level of a ratio (0–1), as a 0–100 mix percentage for the cell background.
 * Square-root scaled so the long tail of small ratios stays distinguishable; 0 stays transparent.
 */
export function heatLevel(ratio: number): number {
  if (!Number.isFinite(ratio) || ratio <= 0) return 0;
  return Math.round(8 + Math.sqrt(Math.min(1, ratio)) * 82);
}

/** The color of series `i`: the five theme chart tokens, then their translucent variants. */
export function seriesColor(i: number): string {
  const base = `var(--chart-${(i % 5) + 1})`;
  const round = Math.floor(i / 5) % 3;
  if (round === 0) return base;
  return `color-mix(in oklch, ${base} ${round === 1 ? 55 : 30}%, var(--muted-foreground))`;
}
