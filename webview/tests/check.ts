// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hussain Khan and contributors

/** Geometric invariants of a layout result (used by the tests). */

import { LayoutResult, LGraphIn, Point } from "../src/layout/types";

export interface Problems {
  overlaps: string[];
  nonOrthogonal: string[];
  badEnds: string[];
  throughBlock: string[];
  offGrid: string[];
  /** Pairs of different nets whose wires overlap (excluding bus joins at one input port). */
  wireOverlaps: number;
  crossings: number;
  segments: number;
}

interface Seg { a: Point; b: Point; net: string; sink: string }
interface Rect { id: string; x: number; y: number; w: number; h: number }

/** Check one graph level, then recurse into expanded compound nodes. */
export function checkLayout(g: LGraphIn, r: LayoutResult, grid = 16, track = 8): Problems {
  const p: Problems = { overlaps: [], nonOrthogonal: [], badEnds: [], throughBlock: [], offGrid: [], wireOverlaps: 0, crossings: 0, segments: 0 };
  checkLevel(g, r, grid, track, p);
  return p;
}

function checkLevel(g: LGraphIn, r: LayoutResult, grid: number, track: number, p: Problems): void {
  const rects: Rect[] = Object.values(r.nodes).map((n) => ({ id: n.id, x: n.x, y: n.y, w: n.width, h: n.height }));
  // 1. no block overlaps (sweep over x)
  const byX = [...rects].sort((a, b) => a.x - b.x);
  for (let i = 0; i < byX.length; i++) {
    for (let j = i + 1; j < byX.length && byX[j].x < byX[i].x + byX[i].w; j++) {
      const a = byX[i], b = byX[j];
      if (a.y < b.y + b.h && b.y < a.y + a.h) p.overlaps.push(`${a.id} / ${b.id}`);
    }
  }
  for (const n of Object.values(r.nodes)) {
    if (n.x % grid || n.y % grid) p.offGrid.push(`node ${n.id} at ${n.x},${n.y}`);
    for (const [pid, pt] of Object.entries(n.ports)) if (pt.y % grid) p.offGrid.push(`port ${n.id}.${pid} y=${pt.y}`);
  }
  // 2-4. edges: orthogonal, ending on the right ports, never through a block
  const segs: Seg[] = [];
  for (const e of g.edges) {
    const out = r.edges[e.id];
    if (!out) {
      p.badEnds.push(`${e.id}: missing`);
      continue;
    }
    const pts = out.points;
    const sp = r.nodes[e.from]?.ports[e.fromPort], tp = r.nodes[e.to]?.ports[e.toPort];
    const first = pts[0], last = out.labelled && out.targetStub ? out.targetStub[out.targetStub.length - 1] : pts[pts.length - 1];
    if (out.stacked) {
      // a chain wire: straight down from the bottom of its source block to the top of its target
      const a = r.nodes[e.from], b = r.nodes[e.to];
      const ok = a && b && pts.length === 2 && first[0] === last[0] && first[1] === a.y + a.height && last[1] === b.y && last[1] > first[1] &&
        [a, b].every((n) => first[0] > n.x && first[0] < n.x + n.width);
      if (!ok) p.badEnds.push(e.id);
    } else if (!sp || !tp || first[0] !== sp.x || first[1] !== sp.y || last[0] !== tp.x || last[1] !== tp.y) p.badEnds.push(e.id);
    for (let i = 0; i + 1 < pts.length; i++) {
      const a = pts[i], b = pts[i + 1];
      if (a[0] !== b[0] && a[1] !== b[1]) p.nonOrthogonal.push(e.id);
      if (a[0] === b[0] && a[0] % track) p.offGrid.push(`track x=${a[0]} (${e.id})`);
      segs.push({ a, b, net: e.from + "." + e.fromPort, sink: e.to + "." + e.toPort });
      for (const rc of rects) {
        if (segmentThroughRect(a, b, rc)) p.throughBlock.push(`${e.id} through ${rc.id}`);
      }
    }
  }
  p.segments += segs.length;
  // collinear overlaps between different nets, and proper crossings
  const H = segs.filter((s) => s.a[1] === s.b[1] && s.a[0] !== s.b[0]);
  const V = segs.filter((s) => s.a[0] === s.b[0] && s.a[1] !== s.b[1]);
  const pairs = new Set<string>();
  collinear(H, 1, 0, pairs);
  collinear(V, 0, 1, pairs);
  p.wireOverlaps += pairs.size;
  for (const h of H) {
    const y = h.a[1], x0 = Math.min(h.a[0], h.b[0]), x1 = Math.max(h.a[0], h.b[0]);
    for (const v of V) {
      if (v.net === h.net) continue;
      const x = v.a[0], y0 = Math.min(v.a[1], v.b[1]), y1 = Math.max(v.a[1], v.b[1]);
      if (x > x0 && x < x1 && y > y0 && y < y1) p.crossings++;
    }
  }
  for (const nd of g.nodes) if (nd.child && r.nodes[nd.id]?.child) checkLevel(nd.child, r.nodes[nd.id].child!, grid, track, p);
}

/** Collect the pairs of different nets that run on top of each other somewhere. */
function collinear(segs: Seg[], fixed: number, run: number, pairs: Set<string>): void {
  const by = new Map<number, { lo: number; hi: number; net: string; sink: string }[]>();
  for (const s of segs) {
    const k = s.a[fixed];
    const lo = Math.min(s.a[run], s.b[run]), hi = Math.max(s.a[run], s.b[run]);
    if (!by.has(k)) by.set(k, []);
    by.get(k)!.push({ lo, hi, net: s.net, sink: s.sink });
  }
  for (const list of by.values()) {
    list.sort((a, b) => a.lo - b.lo);
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length && list[j].lo < list[i].hi; j++) {
        // different nets joining into one (multi-bit) input port share its last stub: a bus join, allowed
        if (list[j].net !== list[i].net && list[j].sink !== list[i].sink && Math.min(list[i].hi, list[j].hi) - list[j].lo > 0) {
          pairs.add([list[i].net, list[j].net].sort().join(" | "));
        }
      }
    }
  }
}

/** True when the segment runs through the inside of the rectangle (touching its border is fine). */
function segmentThroughRect(a: Point, b: Point, r: Rect): boolean {
  const eps = 0.5;
  if (a[1] === b[1]) {
    const y = a[1];
    if (y <= r.y + eps || y >= r.y + r.h - eps) return false;
    const x0 = Math.min(a[0], b[0]), x1 = Math.max(a[0], b[0]);
    return x0 < r.x + r.w - eps && x1 > r.x + eps;
  }
  const x = a[0];
  if (x <= r.x + eps || x >= r.x + r.w - eps) return false;
  const y0 = Math.min(a[1], b[1]), y1 = Math.max(a[1], b[1]);
  return y0 < r.y + r.h - eps && y1 > r.y + eps;
}
