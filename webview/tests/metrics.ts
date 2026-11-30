// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hussain Khan and contributors

/** Routing quality of a layout result: how long, bent, crossed and roundabout its wires are. */

import { LayoutResult, LGraphIn } from "../src/layout/types";

export interface Quality {
  /** Blocks drawn (all levels; boundary port nodes of expanded groups are not counted). */
  blocks: number;
  /** Routed wires (edges of the layout graph; a bus between two blocks is one wire). */
  nets: number;
  /** Total wire length, in grid units (16 px). */
  wireLength: number;
  /** Mean number of bends per routed wire. */
  bendsPerNet: number;
  /** Proper crossings between wires of different source ports. */
  crossings: number;
  /** Routed length over the Manhattan distance between the two ports: the mean and the worst wire. */
  meanDetour: number;
  maxDetour: number;
  /**
   * Wires that go around the outside: a long run beyond both blocks the wire connects (above or
   * below both, left or right of both) with every block it passes on one side of it.
   */
  perimeterNets: number;
}

interface Seg { x0: number; y0: number; x1: number; y1: number; net: string }

const GRID = 16;

export function quality(g: LGraphIn, r: LayoutResult): Quality {
  const q: Quality = { blocks: 0, nets: 0, wireLength: 0, bendsPerNet: 0, crossings: 0, meanDetour: 0, maxDetour: 0, perimeterNets: 0 };
  const acc = { bends: 0, detour: 0 };
  level(g, r, q, acc);
  q.wireLength = Math.round(q.wireLength / GRID);
  q.bendsPerNet = q.nets ? round2(acc.bends / q.nets) : 0;
  q.meanDetour = q.nets ? round2(acc.detour / q.nets) : 1;
  q.maxDetour = round2(Math.max(1, q.maxDetour));
  return q;
}

const round2 = (v: number) => Math.round(v * 100) / 100;

function level(g: LGraphIn, r: LayoutResult, q: Quality, acc: { bends: number; detour: number }): void {
  const rects = Object.values(r.nodes).filter((n) => !n.id.startsWith("b:"));
  q.blocks += rects.length;
  const segs: Seg[] = [];
  for (const e of g.edges) {
    const out = r.edges[e.id];
    if (!out || out.labelled) continue;
    const pts = out.points;
    q.nets++;
    let len = 0, outside = false;
    const ends = [r.nodes[e.from], r.nodes[e.to]];
    for (let i = 0; i + 1 < pts.length; i++) {
      const a = pts[i], b = pts[i + 1];
      const l = Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]);
      len += l;
      const sg = { x0: Math.min(a[0], b[0]), y0: Math.min(a[1], b[1]), x1: Math.max(a[0], b[0]), y1: Math.max(a[1], b[1]), net: e.from + "." + e.fromPort };
      segs.push(sg);
      if (!outside && l >= OUTER_RUN * GRID && beyond(sg, ends) && isOuter(sg, rects)) outside = true;
    }
    const first = pts[0], last = pts[pts.length - 1];
    const direct = Math.max(GRID, Math.abs(first[0] - last[0]) + Math.abs(first[1] - last[1]));
    const detour = Math.max(1, len / direct);
    q.wireLength += len;
    acc.bends += Math.max(0, pts.length - 2);
    acc.detour += detour;
    q.maxDetour = Math.max(q.maxDetour, detour);
    if (outside) q.perimeterNets++;
  }
  q.crossings += countCrossings(segs);
  for (const nd of g.nodes) if (nd.child && r.nodes[nd.id]?.child) level(nd.child, r.nodes[nd.id].child!, q, acc);
}

/** A run counts as going around the outside when it is at least this long (grid units). */
const OUTER_RUN = 4;

type Box = { x: number; y: number; width: number; height: number };

/** The run lies beyond both blocks of its wire: it has left the span between them. */
function beyond(s: Seg, ends: Box[]): boolean {
  if (s.y0 === s.y1) return ends.every((b) => s.y0 < b.y) || ends.every((b) => s.y0 > b.y + b.height);
  return ends.every((b) => s.x0 < b.x) || ends.every((b) => s.x0 > b.x + b.width);
}

/**
 * The run passes blocks, and all of them lie on one side of it: nothing but empty paper on the
 * other side, so the wire goes around the outside of the drawing there.
 */
function isOuter(s: Seg, rects: Box[]): boolean {
  const horizontal = s.y0 === s.y1;
  let before = 0, after = 0;
  for (const r of rects) {
    if (horizontal) {
      if (r.x >= s.x1 || r.x + r.width <= s.x0) continue;
      if (r.y + r.height <= s.y0) before++;
      else if (r.y >= s.y0) after++;
    } else {
      if (r.y >= s.y1 || r.y + r.height <= s.y0) continue;
      if (r.x + r.width <= s.x0) before++;
      else if (r.x >= s.x0) after++;
    }
    if (before && after) return false;
  }
  return before + after > 0;
}

/** Horizontal against vertical segments of different nets (sorted by x, so big drawings stay fast). */
function countCrossings(segs: Seg[]): number {
  const H = segs.filter((s) => s.y0 === s.y1 && s.x0 !== s.x1);
  const V = segs.filter((s) => s.x0 === s.x1 && s.y0 !== s.y1).sort((a, b) => a.x0 - b.x0);
  const xs = V.map((v) => v.x0);
  let n = 0;
  for (const h of H) {
    let lo = 0, hi = xs.length;
    while (lo < hi) {
      const m = (lo + hi) >> 1;
      if (xs[m] <= h.x0) lo = m + 1;
      else hi = m;
    }
    for (let i = lo; i < V.length && V[i].x0 < h.x1; i++) {
      const v = V[i];
      if (v.net !== h.net && h.y0 > v.y0 && h.y0 < v.y1) n++;
    }
  }
  return n;
}
