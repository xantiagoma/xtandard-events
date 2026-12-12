/**
 * The Sankey layout of a paths result (ADR 0016), hand-written (no chart dependency): one column
 * per step, nodes stacked in the result's order with heights proportional to their counts on one
 * shared scale, and each link a band whose thickness is its count. A node's outgoing bands leave
 * from its top in their targets' order (incoming bands arrive in their sources' order), so bands
 * cross as little as the node order allows. The part of a node no band leaves is its drop-off.
 * Pure.
 *
 * @module
 */

import type { PathLink, PathNode, PathsResult } from "../types.ts";

/** A placed node. */
export interface SankeyNode extends PathNode {
  x: number;
  y: number;
  height: number;
}

/** A placed link: a band from `(x0, y0)` to `(x1, y1)`, `thickness` tall. */
export interface SankeyLink extends PathLink {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  thickness: number;
  /** The SVG path of the band (filled). */
  d: string;
}

/** The layout of {@link sankeyLayout}. */
export interface SankeyLayout {
  nodes: SankeyNode[];
  links: SankeyLink[];
  /** Node width. */
  nodeWidth: number;
  steps: number;
}

/** Layout options. */
export interface SankeyOptions {
  width: number;
  height: number;
  nodeWidth?: number;
  /** Vertical gap between the nodes of a step. */
  gap?: number;
  /** Space kept right of the last column (its labels). */
  labelSpace?: number;
}

const nodeKey = (step: number, event: string) => `${step}\u0000${event}`;

/** The band between two vertical segments, as a closed cubic path. */
export function bandPath(x0: number, y0: number, x1: number, y1: number, t: number): string {
  const mx = (x0 + x1) / 2;
  const f = (n: number) => Math.round(n * 100) / 100;
  return [
    `M${f(x0)},${f(y0)}`,
    `C${f(mx)},${f(y0)} ${f(mx)},${f(y1)} ${f(x1)},${f(y1)}`,
    `L${f(x1)},${f(y1 + t)}`,
    `C${f(mx)},${f(y1 + t)} ${f(mx)},${f(y0 + t)} ${f(x0)},${f(y0 + t)}`,
    "Z",
  ].join(" ");
}

/** Place a paths result in a `width` × `height` box. */
export function sankeyLayout(result: PathsResult, options: SankeyOptions): SankeyLayout {
  const nodeWidth = options.nodeWidth ?? 12;
  const gap = options.gap ?? 10;
  const labelSpace = options.labelSpace ?? 0;
  const steps = result.nodes.reduce((m, n) => Math.max(m, n.step + 1), 0);
  if (steps === 0) return { nodes: [], links: [], nodeWidth, steps: 0 };

  const columns: PathNode[][] = Array.from({ length: steps }, () => []);
  for (const n of result.nodes) columns[n.step]!.push(n);
  // One scale for every column: the tallest column (counts plus gaps) fills the height.
  const k = Math.min(
    ...columns.map((col) => {
      const total = col.reduce((a, n) => a + n.count, 0);
      const free = options.height - gap * Math.max(0, col.length - 1);
      return total > 0 ? Math.max(0, free) / total : Infinity;
    }),
  );
  const scale = Number.isFinite(k) ? k : 0;
  const usable = Math.max(nodeWidth, options.width - labelSpace - nodeWidth);
  const xOf = (step: number) => (steps === 1 ? 0 : (step / (steps - 1)) * usable);

  const placed = new Map<string, SankeyNode>();
  const nodes: SankeyNode[] = [];
  for (const col of columns) {
    let y = 0;
    for (const n of col) {
      const node: SankeyNode = { ...n, x: xOf(n.step), y, height: Math.max(1, n.count * scale) };
      placed.set(nodeKey(n.step, n.event), node);
      nodes.push(node);
      y += node.height + gap;
    }
  }

  // Outgoing bands stack in target order, incoming in source order.
  const out = new Map<string, number>();
  const inc = new Map<string, number>();
  const ordered = [...result.links].sort((a, b) => {
    const ta = placed.get(nodeKey(a.step + 1, a.to))?.y ?? 0;
    const tb = placed.get(nodeKey(b.step + 1, b.to))?.y ?? 0;
    const sa = placed.get(nodeKey(a.step, a.from))?.y ?? 0;
    const sb = placed.get(nodeKey(b.step, b.from))?.y ?? 0;
    return a.step - b.step || sa - sb || ta - tb;
  });
  const incomingOrder = [...ordered].sort((a, b) => {
    const sa = placed.get(nodeKey(a.step, a.from))?.y ?? 0;
    const sb = placed.get(nodeKey(b.step, b.from))?.y ?? 0;
    return sa - sb;
  });
  const incomingY = new Map<PathLink, number>();
  for (const l of incomingOrder) {
    const target = placed.get(nodeKey(l.step + 1, l.to));
    if (!target) continue;
    const key = nodeKey(l.step + 1, l.to);
    const used = inc.get(key) ?? 0;
    incomingY.set(l, target.y + used);
    inc.set(key, used + l.count * scale);
  }
  const links: SankeyLink[] = [];
  for (const l of ordered) {
    const source = placed.get(nodeKey(l.step, l.from));
    const target = placed.get(nodeKey(l.step + 1, l.to));
    if (!source || !target) continue;
    const key = nodeKey(l.step, l.from);
    const used = out.get(key) ?? 0;
    out.set(key, used + l.count * scale);
    const thickness = Math.max(0.5, l.count * scale);
    const x0 = source.x + nodeWidth;
    const y0 = source.y + used;
    const x1 = target.x;
    const y1 = incomingY.get(l)!;
    links.push({ ...l, x0, y0, x1, y1, thickness, d: bandPath(x0, y0, x1, y1, thickness) });
  }
  return { nodes, links, nodeWidth, steps };
}
