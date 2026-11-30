// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hussain Khan and contributors

/**
 * Layered (Sugiyama-style) layout for left-to-right circuit diagrams.
 *
 * Phases, per connected component:
 *  1. Cycle breaking: weighted greedy feedback arc set; edges out of state elements are light, so
 *     feedback is cut at registers. Partition (lane) order is a hard constraint.
 *  2. Layer assignment: longest path per partition, then a balancing pass that moves each node to
 *     the end of its slack interval that shortens its edges (ties: the least populated layer).
 *     Blocks with free ports (collapsed groups) have no flow direction of their own: they then move
 *     to the layer that shortens their wires (two connected blocks may share a layer), and each of
 *     their ports goes on the side that faces what it connects to. The blocks of a chain (wired
 *     chain output to chain input: a carry chain) share one layer: they are layered as one block
 *     (the graph is also laid out without chains, and that drawing is kept if its wires are shorter).
 *  3. Dummy nodes: one chain per source port and direction (fanout shares the chain), through the
 *     channels between the two ports. A wire between fixed ports that runs against the flow leaves
 *     on the east side and enters on the west side, so it is drawn as a loop; a free port faces its
 *     wire, so that wire runs straight back through the channels.
 *  4. Crossing minimization: barycenter sweeps on port positions, free port orders for collapsed
 *     groups, exact bilayer crossing counts (Fenwick tree), best ordering kept. A chain stays in
 *     order, top down, with only wires passing between its blocks.
 *  5. Coordinate assignment (priority method): weighted median targets on port positions, resolved
 *     per layer by weighted isotonic regression (pool adjacent violators) on the snap grid, so main
 *     paths come out straight and blocks never overlap.
 *  6. Orthogonal routing: one routing channel between adjacent layers; each net gets one vertical
 *     track; track order from hard overlap constraints and pairwise crossing preferences (resolved
 *     by the same feedback arc set); tracks assigned with a segment tree; channel widths, then x.
 *
 * Everything is deterministic: no randomness, ties broken by input order.
 */

import { greedyFas, Arc } from "./fas";
import {
  DEFAULT_OPTIONS,
  EdgeOut,
  LayoutOptions,
  LayoutResult,
  LayoutStats,
  LGraphIn,
  LNodeIn,
  NodeOut,
  Point,
} from "./types";

/** Cost, in layers of wire, of the loop a wire makes around a fixed pin it reaches against the flow. */
const TURN = 4;
/** Chains are drawn as columns while the wires stay within this factor of their length without columns. */
const CHAIN_WIRE = 1.1;
/** Weight of a crowded layer against longer wires, when blocks with free ports choose their layer. */
const CROWD = 0.1;

const roundUp = (v: number, g: number) => Math.ceil(v / g - 1e-9) * g;

interface Comp {
  nodes: number[];
  edges: number[];
}

/** Lay out a graph (recursively for expanded compound nodes). */
export function layoutGraph(g: LGraphIn, options: Partial<LayoutOptions> = {}): LayoutResult {
  const opts: LayoutOptions = { ...DEFAULT_OPTIONS, ...options };
  const t0 = now();
  let res = new Layered(g, opts, true).run();
  if (res.stats.stacked) {
    // chains are columns unless the wires then get longer than with every block placed on its own
    const plain = new Layered(g, opts, false).run();
    if (wireLength(res) > CHAIN_WIRE * wireLength(plain)) res = plain;
  }
  res.stats.ms = now() - t0;
  return res;
}

function wireLength(r: LayoutResult): number {
  let len = 0;
  for (const e of Object.values(r.edges)) {
    for (let i = 0; i + 1 < e.points.length; i++) len += Math.abs(e.points[i][0] - e.points[i + 1][0]) + Math.abs(e.points[i][1] - e.points[i + 1][1]);
  }
  return len;
}

function now(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}

class Layered {
  // node data
  private n: number;
  private nodeW: number[] = [];
  private nodeH: number[] = [];
  private nodeIn: LNodeIn[];
  private childRes: (LayoutResult | undefined)[] = [];
  // port data (global port index)
  private portNode: number[] = [];
  private portEast: boolean[] = [];
  private portOff: number[] = [];
  private portId: string[] = [];
  private portChain: (string | undefined)[] = [];
  // chains: the block below / above each node in its stack (-1: none), and the edges that stack them
  private stackNext: Int32Array = new Int32Array(0);
  private stackPrev: Int32Array = new Int32Array(0);
  private stackEdge: boolean[] = [];
  private nodePortsW: number[][] = [];
  private nodePortsE: number[][] = [];
  private portIndex = new Map<string, number>(); // nodeIdx + "\u0000" + portId
  // edges
  private eSrc: number[] = [];
  private eDst: number[] = [];
  private eSp: number[] = [];
  private eTp: number[] = [];
  private stats: LayoutStats = {
    nodes: 0, edges: 0, layers: 0, dummies: 0, reversed: 0, crossings: 0, tracks: 0, conflicts: 0, ms: 0,
    phases: { cycles: 0, layering: 0, dummies: 0, ordering: 0, placement: 0, routing: 0 },
  };

  constructor(private g: LGraphIn, private o: LayoutOptions, private chains: boolean) {
    this.nodeIn = g.nodes;
    this.n = g.nodes.length;
  }

  run(): LayoutResult {
    const { o, g } = this;
    const gr = o.grid;
    const idx = new Map<string, number>();
    g.nodes.forEach((nd, i) => {
      if (idx.has(nd.id)) throw new Error(`duplicate node id ${nd.id}`);
      idx.set(nd.id, i);
    });
    // Nodes and ports.
    g.nodes.forEach((nd, i) => {
      let w = nd.width, h = nd.height ?? 0;
      let child: LayoutResult | undefined;
      if (nd.child) {
        child = layoutGraph(nd.child, o);
        w = Math.max(w, child.width + 2 * o.compoundPad);
        h = Math.max(h, child.height + o.compoundHeader + o.compoundPad);
      }
      this.childRes.push(child);
      const ws: number[] = [], es: number[] = [];
      for (const p of nd.ports) {
        const pi = this.portNode.length;
        this.portNode.push(i);
        this.portEast.push(p.side === "E");
        this.portId.push(p.id);
        this.portChain.push(p.chain);
        this.portOff.push(0);
        this.portIndex.set(i + "\u0000" + p.id, pi);
        (p.side === "E" ? es : ws).push(pi);
      }
      this.nodePortsW.push(ws);
      this.nodePortsE.push(es);
      if (child && nd.childPorts) {
        for (const pi of [...ws, ...es]) {
          const cid = nd.childPorts[this.portId[pi]];
          const cn = cid !== undefined ? child.nodes[cid] : undefined;
          if (cn) {
            const cp = Object.values(cn.ports)[0];
            this.portOff[pi] = o.compoundHeader + (cp ? cp.y : cn.y + cn.height / 2);
          }
        }
        const bySide = (a: number, b: number) => this.portOff[a] - this.portOff[b];
        ws.sort(bySide);
        es.sort(bySide);
      } else if (nd.portY) {
        for (const pi of [...ws, ...es]) this.portOff[pi] = roundUp(nd.portY[this.portId[pi]] ?? gr, gr);
      } else {
        this.assignPortOffsets(i);
      }
      const maxOff = Math.max(0, ...[...ws, ...es].map((p) => this.portOff[p]));
      h = Math.max(h, maxOff + gr, gr);
      this.nodeW.push(roundUp(Math.max(w, gr), gr));
      this.nodeH.push(roundUp(h, gr));
    });
    // Edges.
    for (const e of g.edges) {
      const s = idx.get(e.from), t = idx.get(e.to);
      if (s === undefined || t === undefined) throw new Error(`edge ${e.id}: unknown node`);
      const sp = this.portIndex.get(s + "\u0000" + e.fromPort);
      const tp = this.portIndex.get(t + "\u0000" + e.toPort);
      if (sp === undefined || tp === undefined) throw new Error(`edge ${e.id}: unknown port`);
      this.eSrc.push(s);
      this.eDst.push(t);
      this.eSp.push(sp);
      this.eTp.push(tp);
    }
    this.findStacks();
    this.stats.nodes = this.n;
    this.stats.edges = g.edges.length;
    // Components.
    const comps = this.components();
    const out: LayoutResult = { width: 0, height: 0, nodes: {}, edges: {}, junctions: [], stats: this.stats };
    let yOff = 0;
    for (const c of comps) {
      const r = new ComponentLayout(this, c).run();
      for (const nd of Object.values(r.nodes)) {
        nd.y += yOff;
        for (const p of Object.values(nd.ports)) p.y += yOff;
      }
      for (const e of Object.values(r.edges)) for (const pt of e.points) pt[1] += yOff;
      for (const j of r.junctions) j[1] += yOff;
      Object.assign(out.nodes, r.nodes);
      Object.assign(out.edges, r.edges);
      out.junctions.push(...r.junctions);
      out.width = Math.max(out.width, r.width);
      yOff += r.height + o.componentGap * gr;
      out.height = yOff - o.componentGap * gr;
    }
    return out;
  }

  /** Chains: a wire from a chain output to a chain input stacks its two (plain, fixed-port) blocks. */
  private findStacks(): void {
    this.stackNext = new Int32Array(this.n).fill(-1);
    this.stackPrev = new Int32Array(this.n).fill(-1);
    const plain = (i: number) => {
      const nd = this.nodeIn[i];
      return !nd.freePorts && !nd.pin && !nd.child;
    };
    this.eSrc.forEach((s, e) => {
      const t = this.eDst[e];
      let ok = this.chains && this.portChain[this.eSp[e]] === "out" && this.portChain[this.eTp[e]] === "in" && s !== t && plain(s) && plain(t) &&
        this.stackNext[s] < 0 && this.stackPrev[t] < 0 && (this.nodeIn[s].partition ?? 0) === (this.nodeIn[t].partition ?? 0);
      for (let x = t; ok && x >= 0; x = this.stackNext[x]) if (x === s) ok = false; // a ring stays open
      this.stackEdge.push(ok);
      if (ok) {
        this.stats.stacked = (this.stats.stacked ?? 0) + 1;
        this.stackNext[s] = t;
        this.stackPrev[t] = s;
      }
    });
  }

  /** Move the free ports of a node to the given sides (true: east); its height follows the ports. */
  setSides(i: number, east: (port: number) => boolean): void {
    const all = [...this.nodePortsW[i], ...this.nodePortsE[i]].sort((a, b) => a - b);
    for (const p of all) this.portEast[p] = east(p);
    this.nodePortsW[i] = all.filter((p) => !this.portEast[p]);
    this.nodePortsE[i] = all.filter((p) => this.portEast[p]);
    this.assignPortOffsets(i);
    const gr = this.o.grid;
    const rows = Math.max(this.nodePortsW[i].length, this.nodePortsE[i].length);
    this.nodeH[i] = roundUp(Math.max(this.nodeIn[i].height ?? 0, (rows + 1) * gr, gr), gr);
  }

  /** Port offsets on a side: one grid row per port, starting one row below the top. */
  assignPortOffsets(i: number): void {
    const gr = this.o.grid;
    this.nodePortsW[i].forEach((p, k) => (this.portOff[p] = gr * (k + 1)));
    this.nodePortsE[i].forEach((p, k) => (this.portOff[p] = gr * (k + 1)));
  }

  private components(): Comp[] {
    const parent = Array.from({ length: this.n }, (_, i) => i);
    const find = (x: number): number => {
      while (parent[x] !== x) x = parent[x] = parent[parent[x]];
      return x;
    };
    for (let e = 0; e < this.eSrc.length; e++) {
      const a = find(this.eSrc[e]), b = find(this.eDst[e]);
      if (a !== b) parent[Math.max(a, b)] = Math.min(a, b);
    }
    const byRoot = new Map<number, Comp>();
    for (let i = 0; i < this.n; i++) {
      const r = find(i);
      if (!byRoot.has(r)) byRoot.set(r, { nodes: [], edges: [] });
      byRoot.get(r)!.nodes.push(i);
    }
    for (let e = 0; e < this.eSrc.length; e++) byRoot.get(find(this.eSrc[e]))!.edges.push(e);
    // Components in order of their first node; single nodes without edges are packed together.
    const comps = [...byRoot.values()];
    const singles = comps.filter((c) => c.edges.length === 0);
    const multi = comps.filter((c) => c.edges.length > 0);
    if (singles.length) multi.push({ nodes: singles.flatMap((c) => c.nodes), edges: [] });
    return multi;
  }

  // Accessors for ComponentLayout.
  get opts() { return this.o; }
  get nIn() { return this.nodeIn; }
  get W() { return this.nodeW; }
  get H() { return this.nodeH; }
  get pNode() { return this.portNode; }
  get pEast() { return this.portEast; }
  get pOff() { return this.portOff; }
  get pId() { return this.portId; }
  get portsW() { return this.nodePortsW; }
  get portsE() { return this.nodePortsE; }
  get src() { return this.eSrc; }
  get dst() { return this.eDst; }
  get sp() { return this.eSp; }
  get tp() { return this.eTp; }
  get st() { return this.stats; }
  get children() { return this.childRes; }
  get graph() { return this.g; }
  get sNext() { return this.stackNext; }
  get sPrev() { return this.stackPrev; }
  get sEdge() { return this.stackEdge; }
}

/** A connection between two endpoints (a real port or a dummy) in adjacent layers or the same layer. */
interface Conn {
  /** Endpoint ids: a port index, or numPorts + item index for a dummy. */
  a: number;
  b: number;
}

interface Net {
  key: number;
  ys: number[];
  sides: number[]; // 0 = left stub, 1 = right stub
  lo: number;
  hi: number;
  track: number; // -1 = straight (no vertical segment)
  /** Height and side (0 left, 1 right) of the stub of the driving endpoint. */
  driverY: number;
  driverSide: number;
  /** Dogleg: the stubs in partYs (y * 2 + side) hang off a second track, reached by a jog at height y. */
  jog?: { y: number; part: Net; partYs: Set<number> };
}

class ComponentLayout {
  private o: LayoutOptions;
  // items: real nodes of the component then dummies; item index -> node index (or -1)
  private itemNode: number[] = [];
  private itemLayer: number[] = [];
  private itemH: number[] = []; // grid units
  private nodeItem = new Map<number, number>();
  private layers: number[][] = [];
  private y: Float64Array = new Float64Array(0); // item top, grid units
  private np: number; // number of ports (endpoint ids of dummies start here)
  private edgePath: number[][] = []; // per component edge: endpoint ids
  private edgeChannels: number[][] = []; // channel of each transition
  private edgeFeedback: boolean[] = [];
  private edgeLabelled: boolean[] = [];
  private edgeStacked: boolean[] = [];
  /** Per item: the top item of its stack (itself when it is in none). */
  private head: number[] = [];
  /** Stacks with more than one block: top item -> items, top down. */
  private stacks = new Map<number, number[]>();
  private gaps: Conn[][] = []; // connections between layer k (a) and k + 1 (b)
  private sameLayer = new Map<number, number[]>(); // item -> partner items (turnarounds)
  private portPartner = new Map<number, number>(); // port -> the item in its own layer it connects to

  constructor(private L: Layered, private c: Comp) {
    this.o = L.opts;
    this.np = L.pNode.length;
  }

  run(): LayoutResult {
    const L = this.L;
    this.c.nodes.forEach((nd) => {
      this.nodeItem.set(nd, this.itemNode.length);
      this.itemNode.push(nd);
      this.itemH.push(L.H[nd] / this.o.grid);
    });
    this.c.nodes.forEach((nd, it) => {
      if (L.sPrev[nd] >= 0 || L.sNext[nd] < 0) return;
      const members: number[] = [];
      for (let x = nd; x >= 0; x = L.sNext[x]) members.push(this.nodeItem.get(x)!);
      this.stacks.set(it, members);
    });
    this.head = this.itemNode.map((_, it) => it);
    for (const [h, members] of this.stacks) for (const m of members) this.head[m] = h;
    const ph = this.L.st.phases;
    let t = now();
    const lap = (k: keyof NonNullable<LayoutStats["phases"]>) => {
      const t1 = now();
      if (ph) ph[k] += t1 - t;
      t = t1;
    };
    const reversed = this.breakCycles();
    lap("cycles");
    this.assignLayers(reversed);
    this.assignSides();
    lap("layering");
    this.buildChains(reversed);
    lap("dummies");
    this.orderLayers();
    lap("ordering");
    this.placeY();
    lap("placement");
    const r = this.route();
    lap("routing");
    return r;
  }

  // ---- 1. cycle breaking -------------------------------------------------------------------
  private rank(nd: number): number {
    const p = this.L.nIn[nd];
    if (p.pin === "first") return -1e9;
    if (p.pin === "last") return 1e9;
    return p.partition ?? 0;
  }

  private breakCycles(): boolean[] {
    const { L, c } = this;
    const reversed = new Array<boolean>(c.edges.length).fill(false);
    const arcs: Arc[] = [];
    const arcEdge: number[] = [];
    c.edges.forEach((e, k) => {
      const u = L.src[e], v = L.dst[e];
      if (u === v) {
        reversed[k] = true;
        return;
      }
      const ru = this.rank(u), rv = this.rank(v);
      if (ru !== rv) {
        reversed[k] = ru > rv;
        return;
      }
      // a stack is one vertex: the wires inside it have no direction
      const iu = this.head[this.nodeItem.get(u)!], iv = this.head[this.nodeItem.get(v)!];
      if (iu === iv) return;
      arcs.push({ u: iu, v: iv, w: L.nIn[u].state ? 0.25 : 1 });
      arcEdge.push(k);
    });
    if (arcs.length) {
      // Only edges inside strongly connected components lie on cycles: edges between components
      // always point forward. Inside a component the greedy arc set picks the feedback edges, with
      // the outputs of state elements light, so loops are cut at registers.
      const n = this.itemNode.length;
      const comp = scc(n, arcs);
      const rest: Arc[] = [];
      const restEdge: number[] = [];
      arcs.forEach((a, i) => {
        if (comp[a.u] !== comp[a.v]) return;
        rest.push(a);
        restEdge.push(arcEdge[i]);
      });
      if (rest.length) {
        const pos = greedyFas(n, rest);
        rest.forEach((a, i) => {
          if (pos[a.u] > pos[a.v]) reversed[restEdge[i]] = true;
        });
      }
    }
    this.L.st.reversed += reversed.filter((r) => r).length;
    return reversed;
  }

  // ---- 2. layering -------------------------------------------------------------------------
  private assignLayers(reversed: boolean[]): void {
    const { L, c } = this;
    const n = this.itemNode.length;
    const succ: number[][] = Array.from({ length: n }, () => []);
    const pred: number[][] = Array.from({ length: n }, () => []);
    c.edges.forEach((e, k) => {
      let u = this.head[this.nodeItem.get(L.src[e])!], v = this.head[this.nodeItem.get(L.dst[e])!];
      if (u === v) return;
      if (reversed[k]) [u, v] = [v, u];
      succ[u].push(v);
      pred[v].push(u);
    });
    // Topological order (Kahn, index order on ties via a sorted queue of ready vertices).
    const indeg = pred.map((p) => p.length);
    const topo: number[] = [];
    const ready: number[] = [];
    for (let i = 0; i < n; i++) if (indeg[i] === 0) ready.push(i);
    let head = 0;
    while (head < ready.length) {
      const u = ready[head++];
      topo.push(u);
      for (const v of succ[u]) if (--indeg[v] === 0) ready.push(v);
    }
    if (topo.length !== n) throw new Error("layering: graph still cyclic");
    // Ranks -> consecutive layer ranges.
    const ranks = [...new Set(this.itemNode.map((nd) => this.rank(nd)))].sort((a, b) => a - b);
    const rankOf = this.itemNode.map((nd) => ranks.indexOf(this.rank(nd)));
    const local = new Int32Array(n);
    for (const u of topo) {
      for (const v of succ[u]) if (rankOf[v] === rankOf[u]) local[v] = Math.max(local[v], local[u] + 1);
    }
    const rankMax = new Array<number>(ranks.length).fill(0);
    for (let i = 0; i < n; i++) rankMax[rankOf[i]] = Math.max(rankMax[rankOf[i]], local[i]);
    const rankStart: number[] = [];
    let acc = 0;
    for (let r = 0; r < ranks.length; r++) {
      rankStart.push(acc);
      acc += rankMax[r] + 1;
    }
    const layer = new Int32Array(n);
    for (let i = 0; i < n; i++) layer[i] = rankStart[rankOf[i]] + local[i];
    // Balancing: move nodes within their slack towards the side with more edges.
    const count = new Int32Array(acc);
    for (let i = 0; i < n; i++) count[layer[i]]++;
    for (let pass = 0; pass < 8; pass++) {
      let changed = false;
      const order = pass % 2 === 0 ? [...topo].reverse() : topo;
      for (const u of order) {
        const nd = this.itemNode[u];
        if (L.nIn[nd].pin || this.head[u] !== u) continue;
        const r = rankOf[u];
        let lo = rankStart[r], hi = rankStart[r] + rankMax[r];
        for (const p of pred[u]) lo = Math.max(lo, layer[p] + 1);
        for (const s of succ[u]) hi = Math.min(hi, layer[s] - 1);
        if (succ[u].length === 0 && pred[u].length > 0) hi = lo; // sinks stay next to their drivers
        let target = layer[u];
        const ins = pred[u].length, outs = succ[u].length;
        if (ins > outs) target = lo;
        else if (outs > ins) target = hi;
        else {
          let best = layer[u];
          for (let k = lo; k <= hi; k++) if (count[k] < count[best]) best = k;
          target = best;
        }
        target = Math.min(Math.max(target, lo), hi);
        if (target !== layer[u]) {
          count[layer[u]]--;
          count[target]++;
          layer[u] = target;
          changed = true;
        }
      }
      if (!changed) break;
    }
    this.compactFree(layer, (u) => [rankStart[rankOf[u]], rankStart[rankOf[u]] + rankMax[rankOf[u]]]);
    for (let i = 0; i < n; i++) layer[i] = layer[this.head[i]];
    // Pinned last-layer nodes go to the very last layer; drop empty layers.
    let maxL = 0;
    for (let i = 0; i < n; i++) if (!L.nIn[this.itemNode[i]].pin) maxL = Math.max(maxL, layer[i]);
    for (let i = 0; i < n; i++) if (L.nIn[this.itemNode[i]].pin === "last") layer[i] = maxL + 1;
    const used = [...new Set(Array.from(layer))].sort((a, b) => a - b);
    const remap = new Map(used.map((l, k) => [l, k]));
    this.itemLayer = Array.from(layer, (l) => remap.get(l)!);
    this.layers = used.map(() => []);
    this.itemLayer.forEach((l, i) => this.layers[l].push(i));
  }

  private isFree(it: number): boolean {
    return !!this.L.nIn[this.itemNode[it]].freePorts;
  }

  /**
   * Blocks with free ports can take wires on either side, so the flow direction does not bind them:
   * each moves to the layer (within its partition) where its wires are shortest. A wire costs its
   * span in layers; one inside a layer costs more than one to the next layer, so chains stay chains
   * and only densely connected blocks stack up; a layer also costs a little for the square of its
   * blocks, so they do not all stack up in one.
   */
  private compactFree(layer: Int32Array, range: (u: number) => number[]): void {
    const { L, c } = this;
    const n = this.itemNode.length;
    const movable: number[] = [];
    for (let i = 0; i < n; i++) if (this.isFree(i) && !L.nIn[this.itemNode[i]].pin) movable.push(i);
    if (!movable.length) return;
    const inc: number[][] = Array.from({ length: n }, () => []);
    const eu: number[] = [], ev: number[] = [], turn: number[] = [];
    for (const e of c.edges) {
      const u = this.nodeItem.get(L.src[e])!, v = this.nodeItem.get(L.dst[e])!;
      if (u === v) continue;
      inc[u].push(eu.length);
      inc[v].push(eu.length);
      eu.push(u);
      ev.push(v);
      // loops a wire against the flow makes: none between free ports, one per fixed end
      turn.push((this.isFree(u) ? 0 : 1) + (this.isFree(v) ? 0 : 1));
    }
    const cost = (k: number, lu: number, lv: number) => {
      const d = lv - lu;
      if (d >= 1) return d;
      return (d === 0 ? 1.5 : -d + 0.25) + TURN * turn[k];
    };
    const count = new Map<number, number>();
    for (let i = 0; i < n; i++) count.set(layer[i], (count.get(layer[i]) ?? 0) + 1);
    const at = (u: number, t: number) => {
      // a layer of m blocks costs CROWD * m^2 / 2: moving into it adds about CROWD * m
      let s = CROWD * (t === layer[u] ? count.get(t)! - 1 : count.get(t) ?? 0);
      for (const k of inc[u]) s += eu[k] === u ? cost(k, t, layer[ev[k]]) : cost(k, layer[eu[k]], t);
      return s;
    };
    for (let pass = 0; pass < 8; pass++) {
      let changed = false;
      for (const u of movable) {
        const [lo, hi] = range(u);
        let best = at(u, layer[u]), bestL = layer[u];
        for (let t = lo; t <= hi; t++) {
          if (t === layer[u]) continue;
          const s = at(u, t);
          if (s < best - 1e-9) {
            best = s;
            bestL = t;
          }
        }
        if (bestL !== layer[u]) {
          count.set(layer[u], count.get(layer[u])! - 1);
          count.set(bestL, (count.get(bestL) ?? 0) + 1);
          layer[u] = bestL;
          changed = true;
        }
      }
      if (!changed) break;
    }
  }

  /** Free ports go on the side that faces the other end of their wires. */
  private assignSides(): void {
    const { L, c } = this;
    const vote = new Map<number, number>(); // port -> east votes minus west votes
    const add = (p: number, v: number) => vote.set(p, (vote.get(p) ?? 0) + v);
    for (const e of c.edges) {
      const u = this.nodeItem.get(L.src[e])!, v = this.nodeItem.get(L.dst[e])!;
      if (u === v) continue;
      const fu = this.isFree(u), fv = this.isFree(v);
      if (!fu && !fv) continue;
      const d = this.itemLayer[v] - this.itemLayer[u];
      if (d !== 0) {
        if (fu) add(L.sp[e], d);
        if (fv) add(L.tp[e], -d);
      } else if (fv) add(L.tp[e], L.pEast[L.sp[e]] || fu ? 1 : -1); // same layer: both ends on one side
      else add(L.sp[e], L.pEast[L.tp[e]] ? 1 : -1);
    }
    if (!vote.size) return;
    for (let it = 0; it < this.itemNode.length; it++) {
      if (!this.isFree(it)) continue;
      const nd = this.itemNode[it];
      L.setSides(nd, (p) => {
        const v = vote.get(p) ?? 0;
        return v > 0 ? true : v < 0 ? false : L.pEast[p];
      });
      this.itemH[it] = L.H[nd] / this.o.grid;
    }
  }

  // ---- 3. dummy chains ---------------------------------------------------------------------
  private addDummy(layer: number): number {
    const it = this.itemNode.length;
    this.itemNode.push(-1);
    this.itemLayer.push(layer);
    this.itemH.push(0);
    this.layers[layer].push(it);
    this.L.st.dummies++;
    return it;
  }

  private buildChains(reversed: boolean[]): void {
    const { L, c, np } = this;
    this.gaps = this.layers.map(() => []);
    const fwd = new Map<number, Map<number, number>>(); // source port -> layer -> dummy item
    const bwd = new Map<number, Map<number, number>>();
    const seenConn = new Set<number>();
    const EP = this.np + 4 * this.c.edges.length + 2 * this.itemNode.length + 16; // bound on endpoint ids
    const gapConn = (k: number, a: number, b: number) => {
      const key = a * EP + b;
      if (seenConn.has(key)) return;
      seenConn.add(key);
      this.gaps[k].push({ a, b });
    };
    const partner = (x: number, y: number) => {
      if (!this.sameLayer.has(x)) this.sameLayer.set(x, []);
      this.sameLayer.get(x)!.push(y);
    };
    const itemOfEp = (ep: number) => (ep >= np ? ep - np : this.nodeItem.get(L.pNode[ep])!);
    c.edges.forEach((e, k) => {
      const sp = L.sp[e], tp = L.tp[e];
      const a = this.itemLayer[this.nodeItem.get(L.src[e])!];
      const b = this.itemLayer[this.nodeItem.get(L.dst[e])!];
      // the channels the two ports open into (channel c lies left of layer c)
      const cs = a + (L.pEast[sp] ? 1 : 0), ce = b + (L.pEast[tp] ? 1 : 0);
      this.edgeStacked.push(L.sEdge[e]);
      if (L.sEdge[e]) {
        // the wire of a chain: straight down between two stacked blocks
        this.edgeFeedback.push(false);
        this.edgePath.push([sp, tp]);
        this.edgeChannels.push([]);
        this.edgeLabelled.push(false);
        return;
      }
      this.edgeFeedback.push(a > b || (a === b && reversed[k]));
      if (this.o.maxSpan > 0 && Math.abs(ce - cs) + 1 > this.o.maxSpan) {
        // a very long wire: drawn as a named stub at each end instead of being routed
        this.edgePath.push([sp, tp]);
        this.edgeChannels.push([]);
        this.edgeLabelled.push(true);
        return;
      }
      this.edgeLabelled.push(false);
      const path: number[] = [sp];
      const chans: number[] = [];
      // one hop inside channel ch: between adjacent layers, or back to the same layer (a turn)
      const link = (ch: number, x: number, y: number) => {
        const ix = itemOfEp(x), iy = itemOfEp(y);
        const lx = this.itemLayer[ix], ly = this.itemLayer[iy];
        if (lx < ly) gapConn(lx, x, y);
        else if (ly < lx) gapConn(ly, y, x);
        else {
          if (x >= np || y < np) partner(ix, iy);
          if (y >= np || x < np) partner(iy, ix);
          if (x < np) this.portPartner.set(x, iy);
          if (y < np) this.portPartner.set(y, ix);
        }
        chans.push(ch);
      };
      const right = cs <= ce;
      const all = right ? fwd : bwd;
      if (!all.has(sp)) all.set(sp, new Map());
      const chain = all.get(sp)!;
      let prev = sp;
      for (let ch = cs; ch !== ce; ch += right ? 1 : -1) {
        const l = right ? ch : ch - 1; // the layer to cross
        if (!chain.has(l)) chain.set(l, this.addDummy(l));
        const d = np + chain.get(l)!;
        link(ch, prev, d);
        path.push(d);
        prev = d;
      }
      link(ce, prev, tp);
      path.push(tp);
      this.edgePath.push(path);
      this.edgeChannels.push(chans);
    });
    this.y = new Float64Array(this.itemNode.length);
  }

  // ---- 4. crossing minimization ------------------------------------------------------------
  private portItem: Int32Array = new Int32Array(0);
  /** Endpoint y offset (grid units) within its item. */
  private epOff(ep: number): number {
    return ep >= this.np ? 0 : this.L.pOff[ep] / this.o.grid;
  }
  private epItem(ep: number): number {
    return ep >= this.np ? ep - this.np : this.portItem[ep];
  }
  private epY(ep: number): number {
    return ep >= this.np ? this.y[ep - this.np] : this.y[this.portItem[ep]] + this.L.pOff[ep] / this.o.grid;
  }

  private stack(k: number): void {
    let acc = 0;
    for (const it of this.layers[k]) {
      this.y[it] = acc;
      acc += this.itemH[it] + this.o.nodeGap;
    }
  }

  // CSR adjacency: per item, (own endpoint, other endpoint) pairs towards the left / right layer.
  private adjStart: Int32Array[] = [];
  private adjOwn: Int32Array[] = [];
  private adjOther: Int32Array[] = [];
  private partnerOf: Int32Array = new Int32Array(0);
  private gapA: Int32Array[] = [];
  private gapB: Int32Array[] = [];

  private buildAdjacency(): void {
    const n = this.itemNode.length;
    this.portItem = new Int32Array(this.np).fill(-1);
    for (let it = 0; it < n; it++) {
      const nd = this.itemNode[it];
      if (nd < 0) continue;
      for (const p of this.L.portsW[nd]) this.portItem[p] = it;
      for (const p of this.L.portsE[nd]) this.portItem[p] = it;
    }
    this.gapA = this.gaps.map((g) => Int32Array.from(g, (c) => c.a));
    this.gapB = this.gaps.map((g) => Int32Array.from(g, (c) => c.b));
    for (const side of [0, 1]) {
      const cnt = new Int32Array(n + 1);
      for (let k = 0; k < this.gaps.length; k++) {
        const own = side === 0 ? this.gapB[k] : this.gapA[k];
        for (let i = 0; i < own.length; i++) cnt[this.epItem(own[i]) + 1]++;
      }
      for (let i = 0; i < n; i++) cnt[i + 1] += cnt[i];
      const fill = cnt.slice(0, n);
      const ownA = new Int32Array(cnt[n]), othA = new Int32Array(cnt[n]);
      for (let k = 0; k < this.gaps.length; k++) {
        const own = side === 0 ? this.gapB[k] : this.gapA[k];
        const oth = side === 0 ? this.gapA[k] : this.gapB[k];
        for (let i = 0; i < own.length; i++) {
          const it = this.epItem(own[i]);
          const at = fill[it]++;
          ownA[at] = own[i];
          othA[at] = oth[i];
        }
      }
      this.adjStart[side] = cnt;
      this.adjOwn[side] = ownA;
      this.adjOther[side] = othA;
    }
    this.partnerOf = new Int32Array(n).fill(-1);
    for (const [it, ps] of this.sameLayer) this.partnerOf[it] = ps[0];
  }

  private crossings(k: number): number {
    const A = this.gapA[k], B = this.gapB[k];
    const m = A.length;
    if (m < 2) return 0;
    const BIG = 4194304;
    if (this.cbuf[0].length < m) this.cbuf = [0, 1, 2].map(() => new Float64Array(2 * m));
    const keys = this.cbuf[0].subarray(0, m), ry = this.cbuf[1].subarray(0, m), sorted = this.cbuf[2].subarray(0, m);
    for (let i = 0; i < m; i++) keys[i] = this.epY(A[i]) * BIG + this.epY(B[i]);
    keys.sort();
    for (let i = 0; i < m; i++) ry[i] = sorted[i] = keys[i] % BIG;
    sorted.sort();
    let u = 0;
    for (let i = 0; i < m; i++) if (i === 0 || sorted[i] !== sorted[i - 1]) sorted[u++] = sorted[i];
    if (this.tbuf.length < u + 1) this.tbuf = new Int32Array(2 * (u + 1));
    const tree = this.tbuf.subarray(0, u + 1);
    tree.fill(0);
    let cross = 0;
    for (let i = 0; i < m; i++) {
      // rank of ry[i] (1-based)
      let lo = 0, hi = u;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (sorted[mid] < ry[i]) lo = mid + 1;
        else hi = mid;
      }
      const r = lo + 1;
      let le = 0;
      for (let j = r; j > 0; j -= j & -j) le += tree[j];
      cross += i - le; // earlier entries with a strictly larger right position
      for (let j = r; j <= u; j += j & -j) tree[j]++;
    }
    return cross;
  }

  private totalCrossings(): number {
    let s = 0;
    for (let k = 0; k + 1 < this.layers.length; k++) s += this.crossings(k);
    return s;
  }

  private sortKey = new Float64Array(64);
  private packed = new Float64Array(64);
  private cbuf: Float64Array[] = [new Float64Array(64), new Float64Array(64), new Float64Array(64)];
  private tbuf = new Int32Array(64);

  /** Sort layer k by the barycenter of its connections to the left (side 0) or right (side 1) layer. */
  private sortLayer(k: number, side: number): void {
    const items = this.layers[k];
    const m = items.length;
    if (m < 2) return;
    if (this.sortKey.length < m) this.sortKey = new Float64Array(2 * m);
    const key = this.sortKey;
    const st = this.adjStart[side], own = this.adjOwn[side], oth = this.adjOther[side];
    for (let idx = 0; idx < m; idx++) {
      const it = items[idx];
      const a = st[it], b = st[it + 1];
      if (b > a) {
        let s = 0;
        for (let j = a; j < b; j++) s += this.epY(oth[j]) - this.epOff(own[j]);
        key[idx] = s / (b - a);
      } else {
        const p = this.partnerOf[it];
        key[idx] = p >= 0 ? this.y[p] + 0.5 : this.y[it];
      }
    }
    // Sort (key, index) pairs packed into one float: native typed-array sort, stable by index.
    if (this.packed.length < m) this.packed = new Float64Array(2 * m);
    const pk = this.packed.subarray(0, m);
    let minK = Infinity;
    for (let i = 0; i < m; i++) minK = Math.min(minK, key[i]);
    for (let i = 0; i < m; i++) pk[i] = Math.round((key[i] - minK) * 1024) * 1048576 + i;
    pk.sort();
    const copy = items.slice();
    for (let i = 0; i < m; i++) items[i] = copy[pk[i] % 1048576];
    this.keepStacks(k);
    this.stack(k);
  }

  /**
   * Put the stacks of layer k back in order: the blocks of a stack take, top down, the places the
   * stack holds, and any other block between them moves to the nearer end of the stack (wires may
   * pass between two blocks of a stack; a block may not, the chain wire runs straight down there).
   */
  private keepStacks(k: number): void {
    if (!this.stacks.size) return;
    const items = this.layers[k];
    const at = new Map<number, number[]>(); // stack -> the places of its blocks
    items.forEach((it, i) => {
      const h = this.head[it];
      if (!this.stacks.has(h)) return;
      let l = at.get(h);
      if (!l) at.set(h, (l = []));
      l.push(i);
    });
    if (!at.size) return;
    const key = new Float64Array(items.length);
    items.forEach((_, i) => (key[i] = i));
    const mean = (l: number[]) => l.reduce((a, b) => a + b, 0) / l.length;
    const spans: [number, number][] = [];
    let floor = -1;
    for (const [h, places] of [...at].sort((a, b) => mean(a[1]) - mean(b[1]))) {
      // stacks do not interleave: the places of this one start after the stack above it
      const eps = 0.25 / (places.length + 1);
      const ks = places.map((p, i) => (p > floor ? p : floor + 0.5 + eps * i)).sort((a, b) => a - b);
      this.stacks.get(h)!.forEach((it, i) => (key[items.indexOf(it)] = ks[i]));
      spans.push([ks[0], ks[ks.length - 1]]);
      floor = ks[ks.length - 1];
    }
    items.forEach((it, i) => {
      if (this.itemNode[it] < 0 || this.stacks.has(this.head[it])) return;
      for (const [lo, hi] of spans) if (key[i] > lo && key[i] < hi) key[i] = key[i] - lo < hi - key[i] ? lo - 0.25 : hi + 0.25;
    });
    const order = items.map((_, i) => i).sort((a, b) => key[a] - key[b] || a - b);
    const copy = items.slice();
    order.forEach((i, to) => (items[to] = copy[i]));
  }

  /** Reorder the ports of free-port nodes in layer k by the positions of what they connect to. */
  private reorderPorts(k: number): void {
    const L = this.L;
    for (const it of this.layers[k]) {
      const nd = this.itemNode[it];
      if (nd < 0 || !L.nIn[nd].freePorts) continue;
      for (const side of [0, 1]) {
        const list = side === 0 ? L.portsW[nd] : L.portsE[nd];
        const st = this.adjStart[side], own = this.adjOwn[side], oth = this.adjOther[side];
        const acc = new Map<number, [number, number]>();
        for (let j = st[it]; j < st[it + 1]; j++) {
          const a = acc.get(own[j]) ?? [0, 0];
          acc.set(own[j], [a[0] + this.epY(oth[j]), a[1] + 1]);
        }
        const pk = new Map<number, number>();
        list.forEach((p, i) => {
          const a = acc.get(p);
          const q = this.portPartner.get(p);
          // wires inside the layer nest: the nearest block below gets the lowest port, above the top one
          if (a) pk.set(p, a[0] / a[1]);
          else if (q !== undefined) pk.set(p, this.y[q] > this.y[it] ? 1e9 - this.y[q] : -1e9 - this.y[q]);
          else pk.set(p, 2e9 + i);
        });
        const pos = new Map(list.map((p, i) => [p, i]));
        list.sort((a, b) => pk.get(a)! - pk.get(b)! || pos.get(a)! - pos.get(b)!);
      }
      L.assignPortOffsets(nd);
    }
  }

  private orderLayers(): void {
    const nL = this.layers.length;
    this.buildAdjacency();
    for (let k = 0; k < nL; k++) {
      this.keepStacks(k);
      this.stack(k);
    }
    if (this.o.keepOrder) {
      this.L.st.crossings += this.totalCrossings();
      return;
    }
    // initial order: a forward barycenter pass from the input order
    for (let k = 1; k < nL; k++) this.sortLayer(k, 0);
    let best = this.totalCrossings();
    let bestOrder = this.layers.map((l) => [...l]);
    const big = this.itemNode.length > 40000;
    const sweeps = this.layers.length > 1 ? (big ? Math.min(3, this.o.sweeps) : this.o.sweeps) : 0;
    let stale = 0;
    for (let s = 0; s < sweeps && best > 0; s++) {
      for (let k = 1; k < nL; k++) {
        this.sortLayer(k, 0);
        this.reorderPorts(k);
      }
      for (let k = nL - 2; k >= 0; k--) {
        this.sortLayer(k, 1);
        this.reorderPorts(k);
      }
      const c = this.totalCrossings();
      if (c < best) {
        best = c;
        bestOrder = this.layers.map((l) => [...l]);
        stale = 0;
      } else if (++stale >= 2) break;
    }
    this.layers = bestOrder;
    for (let k = 0; k < nL; k++) this.stack(k);
    for (let k = 0; k < nL; k++) this.reorderPorts(k);
    this.L.st.crossings += this.totalCrossings();
  }

  // ---- 5. coordinate assignment ------------------------------------------------------------
  private placeY(): void {
    const nL = this.layers.length;
    const modes = ["down", "up", "down", "up", "both", "both"].slice(0, Math.max(2, this.o.placementIterations));
    for (const mode of modes) {
      if (mode === "up") for (let k = nL - 1; k >= 0; k--) this.placeLayer(k, mode);
      else for (let k = 0; k < nL; k++) this.placeLayer(k, mode);
    }
    this.straighten();
    let minY = Infinity;
    for (let i = 0; i < this.y.length; i++) minY = Math.min(minY, this.y[i]);
    if (minY !== Infinity) for (let i = 0; i < this.y.length; i++) this.y[i] -= minY;
  }

  /**
   * Long wires run straight: where a wire passes a layer, it moves level with the end it comes from
   * (left to right, then from the right for those that could not) whenever that place is free.
   */
  private straighten(): void {
    const gap = this.o.nodeGap;
    const level = (it: number, side: number) => {
      const st = this.adjStart[side];
      return st[it + 1] - st[it] === 1 ? this.epY(this.adjOther[side][st[it]]) : NaN;
    };
    for (const side of [0, 1]) {
      const nL = this.layers.length;
      for (let s = 0; s < nL; s++) {
        const items = this.layers[side === 0 ? s : nL - 1 - s];
        items.forEach((it, i) => {
          if (this.itemNode[it] >= 0) return;
          const to = level(it, side);
          if (Number.isNaN(to) || to === this.y[it] || (side === 1 && level(it, 0) === this.y[it])) return;
          const above = i > 0 ? items[i - 1] : -1, below = i + 1 < items.length ? items[i + 1] : -1;
          if (above >= 0 && to < this.y[above] + this.itemH[above] + gap) return;
          if (below >= 0 && to > this.y[below] - gap) return;
          this.y[it] = to;
        });
      }
    }
  }

  // scratch buffers (sized to the largest layer / degree)
  private sv = new Float64Array(64);
  private sw = new Float64Array(64);
  private sb: Float64Array[] = [];
  private placeOf = new Int32Array(0);

  private placeLayer(k: number, mode: string): void {
    const items = this.layers[k];
    const m = items.length;
    if (!m) return;
    if (!this.sb.length || this.sb[0].length < m) this.sb = Array.from({ length: 6 }, () => new Float64Array(Math.max(m, 64)));
    const [targets, weights, c, bw, bs, bn] = this.sb;
    const np = this.np;
    // c: the offsets of the blocks when they sit as close together as they may
    let acc = 0;
    for (let i = 0; i < m; i++) {
      c[i] = acc;
      acc += this.itemH[items[i]] + this.o.nodeGap;
    }
    const L = this.L;
    if (this.placeOf.length < this.itemNode.length) this.placeOf = new Int32Array(this.itemNode.length);
    items.forEach((it, i) => (this.placeOf[it] = i));
    for (let idx = 0; idx < m; idx++) {
      const it = items[idx];
      const dummy = this.itemNode[it] < 0;
      let n = 0;
      for (let pass = 0; pass < 2 && n === 0; pass++) {
        if (pass === 1 && dummy && this.partnerOf[it] >= 0) {
          // where a wire turns back around its block, it stays next to that block
          const q = this.partnerOf[it];
          this.sv[0] = idx > this.placeOf[q] ? this.y[q] + c[idx] - c[this.placeOf[q]] : this.y[q] - (c[this.placeOf[q]] - c[idx]);
          this.sw[0] = 1;
          n = 1;
          break;
        }
        for (const side of [0, 1]) {
          const want = pass === 0 ? (mode === "both" || (side === 0) === (mode === "down")) : (side === 0) !== (mode === "down") && mode !== "both";
          if (!want) continue;
          const st = this.adjStart[side], own = this.adjOwn[side], oth = this.adjOther[side];
          const a = st[it], b = st[it + 1];
          if (n + b - a > this.sv.length) {
            const nv = new Float64Array(2 * (n + b - a)), nw = new Float64Array(2 * (n + b - a));
            nv.set(this.sv);
            nw.set(this.sw);
            this.sv = nv;
            this.sw = nw;
          }
          for (let j = a; j < b; j++) {
            this.sv[n] = this.epY(oth[j]) - this.epOff(own[j]);
            this.sw[n] = (oth[j] >= np ? 2 : 1) * (dummy ? 4 : 1);
            n++;
          }
        }
      }
      if (n === 0 && this.partnerOf[it] >= 0) {
        this.sv[0] = this.y[this.partnerOf[it]];
        this.sw[0] = 1;
        n = 1;
      }
      if (!dummy && this.stacks.has(this.head[it]) && n + 2 <= this.sv.length) {
        // a stack holds together: each block is drawn to its place under the one above and over the one below
        for (const nb of [L.sPrev[this.itemNode[it]], L.sNext[this.itemNode[it]]]) {
          if (nb < 0) continue;
          const q = this.nodeItem.get(nb)!;
          this.sv[n] = this.y[q] + c[idx] - c[this.placeOf[q]];
          this.sw[n] = 1;
          n++;
        }
      }
      targets[idx] = n ? weightedMedian(this.sv, this.sw, n) : this.y[it];
      weights[idx] = dummy ? 4 : 1;
    }
    // z_i = y_i - c_i must be non-decreasing; pool adjacent violators (weighted means).
    let nb = 0;
    for (let i = 0; i < m; i++) {
      bw[nb] = weights[i];
      bs[nb] = weights[i] * (targets[i] - c[i]);
      bn[nb] = 1;
      nb++;
      while (nb > 1 && bs[nb - 2] / bw[nb - 2] > bs[nb - 1] / bw[nb - 1]) {
        bw[nb - 2] += bw[nb - 1];
        bs[nb - 2] += bs[nb - 1];
        bn[nb - 2] += bn[nb - 1];
        nb--;
      }
    }
    let i = 0;
    for (let b = 0; b < nb; b++) {
      const z = Math.round(bs[b] / bw[b]);
      for (let j = 0; j < bn[b]; j++, i++) this.y[items[i]] = z + c[i];
    }
  }

  // ---- 6. routing --------------------------------------------------------------------------
  private route(): LayoutResult {
    const { L, o, np } = this;
    const gr = o.grid, tp = o.track;
    const nL = this.layers.length;
    const epY = (ep: number) => this.epY(ep) * gr;
    // Channel c lies left of layer c (c = 0..nL). Nets keyed by the first endpoint of a transition.
    const chans: Map<number, Net>[] = Array.from({ length: nL + 1 }, () => new Map());
    const isRightOf = (ep: number, ch: number) => this.itemLayer[this.epItem(ep)] === ch; // endpoint on the channel's right side
    const addStub = (net: Net, ep: number, ch: number) => {
      const yy = epY(ep), side = isRightOf(ep, ch) ? 1 : 0;
      for (let i = 0; i < net.ys.length; i++) if (net.ys[i] === yy && net.sides[i] === side) return;
      net.ys.push(yy);
      net.sides.push(side);
      net.lo = Math.min(net.lo, yy);
      net.hi = Math.max(net.hi, yy);
    };
    this.edgePath.forEach((path, e) => {
      if (this.edgeLabelled[e] || this.edgeStacked[e]) return;
      const chs = this.edgeChannels[e];
      for (let t = 0; t + 1 < path.length; t++) {
        const ch = chs[t], key = path[t];
        let net = chans[ch].get(key);
        if (!net) {
          const dy = epY(key);
          net = { key, ys: [], sides: [], lo: Infinity, hi: -Infinity, track: -1, driverY: dy, driverSide: isRightOf(key, ch) ? 1 : 0 };
          chans[ch].set(key, net);
        }
        addStub(net, path[t], ch);
        addStub(net, path[t + 1], ch);
      }
    });
    const tracks = chans.map((m) => this.assignTracks([...m.values()]));
    // x coordinates
    const colW = this.layers.map((items) => roundUp(Math.max(0, ...items.map((it) => (this.itemNode[it] >= 0 ? L.W[this.itemNode[it]] : 0))), gr));
    const chanW = tracks.map((t, ci) => {
      const inner = ci > 0 && ci < nL;
      if (t === 0) return inner ? 2 * gr : 0;
      return roundUp(Math.max((t + 1) * tp, inner ? 2 * gr : 0), gr);
    });
    const chanX: number[] = [], colX: number[] = [];
    let x = 0;
    for (let k = 0; k <= nL; k++) {
      chanX.push(x);
      x += chanW[k];
      if (k < nL) {
        colX.push(x);
        x += colW[k];
      }
    }
    const width = x;
    const trackX = (ch: number, t: number) => {
      const used = (tracks[ch] + 1) * tp;
      const pad = Math.floor((chanW[ch] - used) / 2 / tp) * tp;
      return chanX[ch] + pad + (t + 1) * tp;
    };
    // nodes
    const nodes: Record<string, NodeOut> = {};
    let height = 0;
    for (let it = 0; it < this.itemNode.length; it++) {
      const nd = this.itemNode[it];
      if (nd < 0) continue;
      const k = this.itemLayer[it];
      const nx = colX[k] + Math.floor((colW[k] - L.W[nd]) / 2 / gr) * gr;
      const ny = this.y[it] * gr;
      const ports: NodeOut["ports"] = {};
      for (const p of [...L.portsW[nd], ...L.portsE[nd]]) {
        ports[L.pId[p]] = { x: L.pEast[p] ? nx + L.W[nd] : nx, y: ny + L.pOff[p], side: L.pEast[p] ? "E" : "W" };
      }
      const nodeIn = L.nIn[nd];
      nodes[nodeIn.id] = { id: nodeIn.id, x: nx, y: ny, width: L.W[nd], height: L.H[nd], layer: k, ports, child: L.children[nd] };
      height = Math.max(height, ny + L.H[nd]);
    }
    for (let it = 0; it < this.itemNode.length; it++) if (this.itemNode[it] < 0) height = Math.max(height, this.y[it] * gr + gr);
    // edges
    const epX = (ep: number, ch: number): number => {
      if (ep >= np) return isRightOf(ep, ch) ? colX[ch] : colX[ch - 1] + colW[ch - 1];
      const nd = L.pNode[ep];
      return nodes[L.nIn[nd].id].ports[L.pId[ep]].x;
    };
    const edges: Record<string, EdgeOut> = {};
    const stub = gr * 1.5;
    this.edgePath.forEach((path, e) => {
      const chs = this.edgeChannels[e];
      if (this.edgeLabelled[e]) {
        const id = L.graph.edges[this.c.edges[e]].id;
        const s0 = nodes[L.nIn[L.pNode[path[0]]].id].ports[L.pId[path[0]]];
        const t0 = nodes[L.nIn[L.pNode[path[1]]].id].ports[L.pId[path[1]]];
        const ds = s0.side === "E" ? stub : -stub, dt = t0.side === "E" ? stub : -stub;
        edges[id] = { id, points: [[s0.x, s0.y], [s0.x + ds, s0.y]], targetStub: [[t0.x + dt, t0.y], [t0.x, t0.y]], feedback: this.edgeFeedback[e], labelled: true };
        return;
      }
      if (this.edgeStacked[e]) {
        const id = L.graph.edges[this.c.edges[e]].id;
        const a = nodes[L.nIn[L.pNode[path[0]]].id], b = nodes[L.nIn[L.pNode[path[1]]].id];
        // half a grid inside the right edge of the narrower block: clear of the line labels below the blocks
        const cx = Math.min(a.x + a.width, b.x + b.width) - gr / 2;
        edges[id] = { id, points: [[cx, a.y + a.height], [cx, b.y]], feedback: false, stacked: true };
        return;
      }
      const pts: Point[] = [[epX(path[0], chs[0]), epY(path[0])]];
      for (let t = 0; t + 1 < path.length; t++) {
        const ch = chs[t];
        const net = chans[ch].get(path[t])!;
        const y0 = epY(path[t]), y1 = epY(path[t + 1]);
        if (net.jog) {
          const tm = trackX(ch, net.track), ym = net.jog.y;
          const side1 = isRightOf(path[t + 1], ch) ? 1 : 0;
          if (net.jog.partYs.has(y1 * 2 + side1)) {
            const tq = trackX(ch, net.jog.part.track);
            pts.push([tm, y0], [tm, ym], [tq, ym], [tq, y1]);
          } else pts.push([tm, y0], [tm, y1]);
        } else if (net.track >= 0) {
          const tx = trackX(ch, net.track);
          pts.push([tx, y0], [tx, y1]);
        }
        if (path[t + 1] < np) pts.push([epX(path[t + 1], ch), y1]);
      }
      const id = L.graph.edges[this.c.edges[e]].id;
      edges[id] = { id, points: simplify(pts), feedback: this.edgeFeedback[e] };
    });
    // junctions
    const junctions: Point[] = [];
    chans.forEach((m, ch) => {
      for (const net of m.values()) {
        if (net.track < 0 || net.ys.length < 3) continue;
        const tx = trackX(ch, net.track);
        const cnt = new Map<number, number>();
        net.ys.forEach((yy) => cnt.set(yy, (cnt.get(yy) ?? 0) + 1));
        for (const [yy, k] of cnt) {
          const deg = (yy > net.lo ? 1 : 0) + (yy < net.hi ? 1 : 0) + k;
          if (deg >= 3) junctions.push([tx, yy]);
        }
      }
    });
    this.L.st.layers = Math.max(this.L.st.layers, nL);
    this.L.st.tracks += tracks.reduce((a, b) => a + b, 0);
    return { width, height, nodes, edges, junctions, stats: this.L.st };
  }

  /** Assign tracks to the nets of one channel; returns the number of tracks. */
  private assignTracks(nets: Net[]): number {
    let routed = nets.filter((nt) => nt.lo < nt.hi); // the others are straight wires
    if (!routed.length) return 0;
    for (const nt of routed) {
      // sort stubs by y for range counting
      if (nt.ys.length === 2) {
        if (nt.ys[0] > nt.ys[1]) {
          nt.ys.reverse();
          nt.sides.reverse();
        }
        continue;
      }
      const ord = nt.ys.map((_, i) => i).sort((a, b) => nt.ys[a] - nt.ys[b]);
      nt.ys = ord.map((i) => nt.ys[i]);
      nt.sides = ord.map((i) => nt.sides[i]);
    }
    const used = new Set<number>();
    // Round 0 doglegs nets in 2-cycles of hard constraints; later rounds dogleg the nets of the
    // constraints the previous track assignment still violated (longer cycles).
    let maxT = 0;
    let violated: [number, number][] = [];
    for (let round = 0; round < 3; round++) {
      let hard = hardArcs(routed);
      let cands: [number, number][];
      if (round === 0) {
        const n0 = routed.length;
        const arcSet = new Set(hard.map(([i, j]) => i * n0 + j));
        cands = hard.filter(([i, j]) => arcSet.has(j * n0 + i));
      } else cands = violated;
      const extra = this.dogleg(routed, cands, used);
      if (extra.length) {
        routed = [...routed, ...extra];
        hard = hardArcs(routed);
      } else if (round > 0) break;
      const r = this.orderTracks(routed, hard);
      maxT = r.maxT;
      violated = r.violated;
      if (!violated.length) break;
    }
    this.L.st.conflicts += violated.length;
    return maxT;
  }

  /**
   * Dogleg nets of conflicting pairs (i must be left of j and, elsewhere, j left of i): the stubs of
   * one net that conflict on the side away from its driver move to a second track, joined to the
   * first by a jog at an off-grid height (no other stub or wire runs there), so no stubs overlap.
   */
  private dogleg(routed: Net[], pairs: [number, number][], used: Set<number>): Net[] {
    const done = new Set<number>();
    const extra: Net[] = [];
    const gr = this.o.grid, half = gr / 2;
    for (const [i, j] of pairs) {
      if (done.has(i) || done.has(j)) continue;
      for (const [N, M] of [[j, i], [i, j]]) {
        const nt = routed[N], mt = routed[M];
        if (nt.jog || nt.key < 0) continue;
        const mLeft = new Set(mt.ys.filter((_, s) => mt.sides[s] === 0));
        const mRight = new Set(mt.ys.filter((_, s) => mt.sides[s] === 1));
        // stubs of N that force it right of M (its right stubs at M's left heights) and left of M
        const forceRight = nt.ys.map((yy, s) => nt.sides[s] === 1 && mLeft.has(yy));
        const forceLeft = nt.ys.map((yy, s) => nt.sides[s] === 0 && mRight.has(yy));
        const di = nt.ys.findIndex((yy, s) => yy === nt.driverY && nt.sides[s] === nt.driverSide);
        if (di < 0) continue;
        const move = forceRight[di] ? forceLeft : forceRight; // the group without the driver moves
        if (!move.some((m) => m) || move[di] || move.every((m) => m)) continue;
        const partYs = nt.ys.filter((_, s) => move[s]);
        const partSides = nt.sides.filter((_, s) => move[s]);
        const near = partYs.reduce((a, b) => (Math.abs(b - nt.driverY) < Math.abs(a - nt.driverY) ? b : a));
        const dir = Math.sign(nt.driverY - near) || 1;
        let ym = near + dir * half;
        for (let d = 1; used.has(ym) && d < 8; d++) ym = near + dir * (half + d * gr);
        used.add(ym);
        const part: Net = { key: -1, ys: partYs, sides: partSides, lo: Math.min(ym, ...partYs), hi: Math.max(ym, ...partYs), track: -1, driverY: ym, driverSide: -1 };
        const keepYs = nt.ys.filter((_, s) => !move[s]), keepSides = nt.sides.filter((_, s) => !move[s]);
        nt.ys = keepYs;
        nt.sides = keepSides;
        nt.lo = Math.min(ym, ...keepYs);
        nt.hi = Math.max(ym, ...keepYs);
        nt.jog = { y: ym, part, partYs: new Set(partYs.map((yy, s) => yy * 2 + partSides[s])) };
        extra.push(part);
        done.add(N);
        done.add(M);
        break;
      }
    }
    return extra;
  }

  /** Order the nets of a channel and give each a track; returns the violated hard constraints. */
  private orderTracks(routed: Net[], hard: [number, number][]): { maxT: number; violated: [number, number][] } {
    const HARD = 1000;
    // Heuristic order (the tie-break): nets going up (their left stub below the others) first,
    // by left-stub height ascending; then nets going down, by left-stub height descending.
    const n = routed.length;
    const lead = routed.map((nt) => {
      const l = nt.ys.filter((_, i) => nt.sides[i] === 0);
      const r = nt.ys.filter((_, i) => nt.sides[i] === 1);
      const yl = l.length ? l[0] : nt.lo, yr = r.length ? r.reduce((a, b) => a + b, 0) / r.length : nt.hi;
      return yr < yl ? [0, yl] : [1, -yl];
    });
    const heur = routed.map((_, i) => i).sort((a, b) => lead[a][0] - lead[b][0] || lead[a][1] - lead[b][1] || a - b);
    const rank = new Int32Array(n);
    heur.forEach((v, r) => (rank[v] = r));
    const arcs: Arc[] = hard.map(([i, j]) => ({ u: rank[i], v: rank[j], w: HARD }));
    // soft: pairwise crossing preference for overlapping nets (bounded work per channel)
    const leftYs = routed.map((nt) => nt.ys.filter((_, i) => nt.sides[i] === 0));
    const rightYs = routed.map((nt) => nt.ys.filter((_, i) => nt.sides[i] === 1));
    const countIn = (arr: number[], lo: number, hi: number) => lowerBound(arr, hi) - upperBound(arr, lo);
    if (n <= (this.itemNode.length < 20000 ? 96 : 40)) {
      const byLo = routed.map((_, i) => i).sort((a, b) => routed[a].lo - routed[b].lo || a - b);
      for (let a = 0; a < n; a++) {
        const i = byLo[a];
        for (let b = a + 1; b < n; b++) {
          const j = byLo[b];
          if (routed[j].lo > routed[i].hi) break;
          const cij = countIn(leftYs[j], routed[i].lo, routed[i].hi) + countIn(rightYs[i], routed[j].lo, routed[j].hi);
          const cji = countIn(leftYs[i], routed[j].lo, routed[j].hi) + countIn(rightYs[j], routed[i].lo, routed[i].hi);
          if (cij < cji) arcs.push({ u: rank[i], v: rank[j], w: cji - cij });
          else if (cji < cij) arcs.push({ u: rank[j], v: rank[i], w: cij - cji });
        }
      }
    }
    const pos = greedyFas(n, arcs);
    const order = heur.slice().sort((a, b) => pos[rank[a]] - pos[rank[b]]);
    // tracks: 1 + max track of earlier overlapping nets (segment tree over compressed y)
    const coords = [...new Set(routed.flatMap((nt) => [nt.lo, nt.hi]))].sort((a, b) => a - b);
    const ci = new Map(coords.map((v, i) => [v, i]));
    const st = new MaxSegTree(coords.length);
    let maxT = 0;
    for (const i of order) {
      const lo = ci.get(routed[i].lo)!, hi = ci.get(routed[i].hi)!;
      const t = st.query(lo, hi) + 1; // tracks start at 0 (query returns -1 when empty)
      routed[i].track = t;
      st.update(lo, hi, t);
      maxT = Math.max(maxT, t + 1);
    }
    return { maxT, violated: hard.filter(([i, j]) => routed[i].track >= routed[j].track) };
  }
}

/** Hard constraints: a net with a left stub at height y must be left of a net with a right stub at y. */
function hardArcs(list: Net[]): [number, number][] {
  const leftAt = new Map<number, number[]>();
  list.forEach((nt, i) => nt.ys.forEach((yy, s) => {
    if (nt.sides[s] !== 0) return;
    let l = leftAt.get(yy);
    if (!l) leftAt.set(yy, (l = []));
    l.push(i);
  }));
  const hard: [number, number][] = [];
  list.forEach((nt, j) => nt.ys.forEach((yy, s) => {
    if (nt.sides[s] !== 1) return;
    for (const i of leftAt.get(yy) ?? []) if (i !== j) hard.push([i, j]);
  }));
  return hard;
}

/** Strongly connected components (iterative Tarjan); returns a component id per vertex. */
export function scc(n: number, arcs: Arc[]): Int32Array {
  const start = new Int32Array(n + 1);
  for (const a of arcs) start[a.u + 1]++;
  for (let i = 0; i < n; i++) start[i + 1] += start[i];
  const adj = new Int32Array(arcs.length);
  const fill = start.slice(0, n);
  for (const a of arcs) adj[fill[a.u]++] = a.v;
  const index = new Int32Array(n).fill(-1), low = new Int32Array(n), comp = new Int32Array(n).fill(-1);
  const onStack = new Uint8Array(n), stack: number[] = [], call: number[] = [], edgePos = new Int32Array(n);
  let idx = 0, nc = 0;
  for (let r = 0; r < n; r++) {
    if (index[r] >= 0) continue;
    call.push(r);
    index[r] = low[r] = idx++;
    edgePos[r] = start[r];
    stack.push(r);
    onStack[r] = 1;
    while (call.length) {
      const v = call[call.length - 1];
      if (edgePos[v] < start[v + 1]) {
        const w = adj[edgePos[v]++];
        if (index[w] < 0) {
          index[w] = low[w] = idx++;
          edgePos[w] = start[w];
          stack.push(w);
          onStack[w] = 1;
          call.push(w);
        } else if (onStack[w]) low[v] = Math.min(low[v], index[w]);
      } else {
        call.pop();
        if (call.length) {
          const p = call[call.length - 1];
          low[p] = Math.min(low[p], low[v]);
        }
        if (low[v] === index[v]) {
          let w: number;
          do {
            w = stack.pop()!;
            onStack[w] = 0;
            comp[w] = nc;
          } while (w !== v);
          nc++;
        }
      }
    }
  }
  return comp;
}

/** Weighted median of the first n values (sorts them in place, insertion sort: n is small). */
function weightedMedian(v: Float64Array, w: Float64Array, n: number): number {
  if (n === 1) return v[0];
  for (let i = 1; i < n; i++) {
    const x = v[i], y = w[i];
    let j = i - 1;
    while (j >= 0 && v[j] > x) {
      v[j + 1] = v[j];
      w[j + 1] = w[j];
      j--;
    }
    v[j + 1] = x;
    w[j + 1] = y;
  }
  let total = 0;
  for (let i = 0; i < n; i++) total += w[i];
  let acc = 0;
  for (let k = 0; k < n; k++) {
    acc += w[k];
    if (acc * 2 > total) return v[k];
    if (acc * 2 === total) return (v[k] + v[k + 1]) / 2;
  }
  return v[n - 1];
}

function lowerBound(a: number[], v: number): number {
  let lo = 0, hi = a.length;
  while (lo < hi) {
    const m = (lo + hi) >> 1;
    if (a[m] < v) lo = m + 1;
    else hi = m;
  }
  return lo;
}
function upperBound(a: number[], v: number): number {
  let lo = 0, hi = a.length;
  while (lo < hi) {
    const m = (lo + hi) >> 1;
    if (a[m] <= v) lo = m + 1;
    else hi = m;
  }
  return lo;
}

/** Range "chmax" update, range max query. */
class MaxSegTree {
  private mx: Int32Array;
  private tag: Int32Array;
  constructor(private n: number) {
    this.mx = new Int32Array(4 * Math.max(1, n)).fill(-1);
    this.tag = new Int32Array(4 * Math.max(1, n)).fill(-1);
  }
  query(l: number, r: number): number {
    return this.q(1, 0, this.n - 1, l, r);
  }
  update(l: number, r: number, v: number): void {
    this.u(1, 0, this.n - 1, l, r, v);
  }
  private q(x: number, a: number, b: number, l: number, r: number): number {
    if (r < a || b < l) return -1;
    if (l <= a && b <= r) return this.mx[x];
    const m = (a + b) >> 1;
    return Math.max(this.tag[x], this.q(2 * x, a, m, l, r), this.q(2 * x + 1, m + 1, b, l, r));
  }
  private u(x: number, a: number, b: number, l: number, r: number, v: number): void {
    if (r < a || b < l) return;
    this.mx[x] = Math.max(this.mx[x], v);
    if (l <= a && b <= r) {
      this.tag[x] = Math.max(this.tag[x], v);
      return;
    }
    const m = (a + b) >> 1;
    this.u(2 * x, a, m, l, r, v);
    this.u(2 * x + 1, m + 1, b, l, r, v);
  }
}

/** Remove repeated and collinear points. */
export function simplify(pts: Point[]): Point[] {
  const out: Point[] = [];
  for (const p of pts) {
    const q = out[out.length - 1];
    if (q && q[0] === p[0] && q[1] === p[1]) continue;
    if (out.length >= 2) {
      const r = out[out.length - 2];
      if ((r[0] === q[0] && q[0] === p[0]) || (r[1] === q[1] && q[1] === p[1])) {
        // collinear: q is redundant unless the path doubles back
        const back = (r[0] === q[0] && Math.sign(q[1] - r[1]) !== Math.sign(p[1] - q[1])) ||
          (r[1] === q[1] && Math.sign(q[0] - r[0]) !== Math.sign(p[0] - q[0]));
        if (!back) {
          out[out.length - 1] = p;
          continue;
        }
      }
    }
    out.push(p);
  }
  return out;
}
