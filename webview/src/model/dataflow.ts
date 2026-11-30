// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hussain Khan and contributors

/**
 * The compiler's own graph and schedule (ir_graph + schedule results) to a view: operations as
 * boxes, registers as bars, cycles as lanes, hardware loops as boxed regions with their trip bounds,
 * and shared units as one box listing the operations they serve.
 */

import { GroupSpec, LeafEdge, LeafSpec, ViewInput } from "./view";

export interface IrNode {
  id: number;
  op: string;
  args: number[];
  lo?: number;
  hi?: number;
  width?: number;
  signed?: boolean;
  refs?: { file?: string; line: number; col?: number }[];
  delayNs?: number;
  unit?: string;
  name?: string;
  value?: number;
}

/** A port of the design: its name and the node that is (input) or drives (output) it. */
export interface IrPort {
  name: string;
  node: number;
  type?: string;
}

export interface IrGraph {
  nodes: IrNode[];
  /** Node ids, or ports as the service gives them. */
  inputs?: (number | IrPort)[];
  outputs?: (number | IrPort)[];
}

export interface ScheduleBlock {
  id: number;
  kind: string;
  loopKind?: string;
  line?: number;
  maxTrips?: number;
  cyclesPerIteration?: number;
  /** Initiation interval of a pipelined loop (iterations start every ii cycles). */
  ii?: number;
  nodes: number[];
  /** A loop's registers: the nodes whose values they take on entry and after an iteration. */
  registers?: { node: number; carried?: boolean; init?: number | null; next?: number | null }[];
}

export interface Schedule {
  kind: string;
  blocks: ScheduleBlock[];
  units?: { name: string; class: string; nodes: number[] }[];
  nodeCycle?: Record<string, number>;
  latency?: { min: number; max: number };
}

export interface DataflowData {
  graph: IrGraph;
  schedule?: Schedule;
  top?: string;
  file?: string;
  title?: string;
}

export const OP_SYMBOL: Record<string, string> = {
  add: "+", sub: "−", mul: "×", div: "÷", mod: "%", neg: "−", and: "&", or: "|", xor: "^",
  not: "~", shl: "<<", shr: ">>", eq: "==", ne: "!=", lt: "<", le: "≤", gt: ">", ge: "≥", mux: "?:",
  memrd: "rd", memwr: "wr", const: "k", min: "min", max: "max", abs: "abs",
};

export function typeLabel(n: IrNode): string {
  if (n.width === undefined) return "";
  return `${n.signed ? "SInt" : "UInt"}[${n.width}]`;
}

export interface DataflowView extends ViewInput {
  /** Leaf id -> the IR nodes it shows (several for a shared unit). */
  leafNodes: Map<string, IrNode[]>;
  /** Leaf edge id -> bit width of the value it carries. */
  edgeWidth: Map<string, number>;
  /** Partition (cycle) per leaf. */
  cycleOf: Map<string, number>;
  groupInfo: Map<string, { title: string; summary: string; line?: number }>;
}

export const leafOf = (n: IrNode, unitOf: Map<number, string>) => (unitOf.has(n.id) ? "u:" + unitOf.get(n.id) : "n" + n.id);

/**
 * The graph as the views draw it. The compiler's graph has no node for an output port and gives a
 * loop register no operands (its values are part of the schedule): an "output" node is added per
 * named output (in the last cycle), and a register gets the values it is loaded with as operands.
 */
export function drawnGraph(d: DataflowData): { nodes: IrNode[]; cycle: Record<string, number> } {
  const cycle = { ...(d.schedule?.nodeCycle ?? {}) };
  const last = Math.max(0, ...Object.values(cycle));
  const scheduled = Object.keys(cycle).length > 0;
  const nodes = d.graph.nodes.map((n) => ({ ...n }));
  const byId = new Map(nodes.map((n) => [n.id, n]));
  for (const b of d.schedule?.blocks ?? []) {
    for (const r of b.registers ?? []) {
      const reg = byId.get(r.node);
      if (reg && !reg.args.length) reg.args = [r.init, r.next].filter((a): a is number => typeof a === "number" && byId.has(a));
    }
  }
  let id = Math.min(0, ...nodes.map((n) => n.id));
  for (const o of d.graph.outputs ?? []) {
    const src = typeof o === "object" ? byId.get(o.node) : undefined;
    if (typeof o !== "object" || !src) continue;
    nodes.push({ id: --id, op: "output", name: o.name, args: [src.id], lo: src.lo, hi: src.hi, width: src.width, signed: src.signed, refs: [] });
    if (scheduled) cycle[String(id)] = last;
  }
  return { nodes, cycle };
}

export function dataflowView(d: DataflowData): DataflowView {
  const { nodes, cycle } = drawnGraph(d);
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const sched = d.schedule;
  const cyc = (id: number): number | undefined => cycle[String(id)];
  const unitOf = new Map<number, string>();
  for (const u of sched?.units ?? []) if (u.nodes.length > 1) for (const n of u.nodes) unitOf.set(n, u.name);
  const useIndex = new Map<number, number>();
  for (const u of sched?.units ?? []) u.nodes.forEach((n, i) => useIndex.set(n, i));
  const leafNodes = new Map<string, IrNode[]>();
  for (const n of nodes) {
    const id = leafOf(n, unitOf);
    if (!leafNodes.has(id)) leafNodes.set(id, []);
    leafNodes.get(id)!.push(n);
  }
  const outPort = (n: IrNode) => (unitOf.has(n.id) ? `o${useIndex.get(n.id)}` : "o");
  const inPort = (n: IrNode, k: number) => (unitOf.has(n.id) ? `a${useIndex.get(n.id)}_${k}` : `a${k}`);
  const leaves: LeafSpec[] = [];
  const cycleOf = new Map<string, number>();
  for (const [id, ns] of leafNodes) {
    const n0 = ns[0];
    const ports: LeafSpec["ports"] = [];
    for (const n of ns) n.args.forEach((_, k) => ports.push({ id: inPort(n, k), side: "W" }));
    if (n0.op !== "output") for (const n of ns) ports.push({ id: outPort(n), side: "E" });
    const cycles = ns.map((n) => cyc(n.id)).filter((c): c is number => c !== undefined);
    let part = cycles.length ? Math.min(...cycles) : undefined;
    // a register holds the value available at the start of its cycle: it sits on the lane boundary
    if (n0.op === "reg" && part !== undefined) part -= 0.5;
    if (part !== undefined) cycleOf.set(id, part);
    const width = n0.op === "reg" ? 16 : n0.op === "input" || n0.op === "output" ? 96 : n0.op === "const" ? 48 : ns.length > 1 ? 112 : 80;
    leaves.push({
      id,
      width,
      ports,
      pin: n0.op === "input" ? "first" : n0.op === "output" ? "last" : undefined,
      state: n0.op === "reg",
      partition: n0.op === "input" || n0.op === "output" ? undefined : part,
    });
  }
  const edges: LeafEdge[] = [];
  const edgeWidth = new Map<string, number>();
  for (const n of nodes) {
    n.args.forEach((a, k) => {
      const src = byId.get(a);
      if (!src) return;
      const id = `d${n.id}_${k}`;
      edges.push({ id, from: leafOf(src, unitOf), fromPort: outPort(src), to: leafOf(n, unitOf), toPort: inPort(n, k) });
      edgeWidth.set(id, src.width ?? 1);
    });
  }
  // hardware loops as groups
  const groups = new Map<string, GroupSpec>();
  const leafGroup = new Map<string, string>();
  const groupInfo: DataflowView["groupInfo"] = new Map();
  for (const b of sched?.blocks ?? []) {
    if (b.kind !== "loop") continue;
    const gid = "B" + b.id;
    const cs = b.nodes.map(cyc).filter((c): c is number => c !== undefined);
    groups.set(gid, { id: gid, label: gid, partition: cs.length ? Math.min(...cs) - 0.5 : undefined });
    const trips = b.maxTrips !== undefined ? `≤ ${b.maxTrips.toLocaleString("en-US")} trips` : "";
    const cpi = b.cyclesPerIteration ? `${b.cyclesPerIteration} cycle${b.cyclesPerIteration > 1 ? "s" : ""}/iteration` : "";
    const ii = b.ii ? `II ${b.ii}` : "";
    groupInfo.set(gid, {
      title: `${b.loopKind ?? "hardware"} loop${b.line ? ` at line ${b.line}` : ""}`,
      summary: [trips, cpi, ii].filter(Boolean).join(" · "),
      line: b.line,
    });
    for (const nid of b.nodes) {
      const n = byId.get(nid);
      if (n) leafGroup.set(leafOf(n, unitOf), gid);
    }
  }
  return { leaves, edges, groups, leafGroup, expanded: new Set(groups.keys()), leafNodes, edgeWidth, cycleOf, groupInfo };
}

export interface ChartRow {
  label: string;
  block: number;
  iteration?: number;
  start: number;
  /** One entry per cycle of the row: the operation symbols that run in it. */
  stages: string[][];
}

export interface Chart {
  rows: ChartRow[];
  cycles: number;
  notes: string[];
}

/** The schedule as rows of cycles: one row per straight-line block, one per shown loop iteration. */
export function scheduleChart(d: DataflowData, maxIterations = 8): Chart {
  const sched = d.schedule;
  const rows: ChartRow[] = [];
  const notes: string[] = [];
  if (!sched) return { rows, cycles: 0, notes: ["no schedule data"] };
  const byId = new Map(d.graph.nodes.map((n) => [n.id, n]));
  const cyc = (id: number) => sched.nodeCycle?.[String(id)];
  let t = 0;
  for (const b of sched.blocks) {
    const cs = b.nodes.map(cyc).filter((c): c is number => c !== undefined);
    const first = cs.length ? Math.min(...cs) : 0;
    const cpi = Math.max(1, b.cyclesPerIteration ?? (cs.length ? Math.max(...cs) - first + 1 : 1));
    const stages: string[][] = Array.from({ length: cpi }, () => []);
    for (const nid of b.nodes) {
      const n = byId.get(nid);
      const c = cyc(nid);
      if (!n || c === undefined || n.op === "input" || n.op === "const") continue;
      const s = Math.min(cpi - 1, Math.max(0, c - first));
      stages[s].push(n.op === "reg" ? n.name ?? "reg" : n.op === "output" ? "out" : OP_SYMBOL[n.op] ?? n.op);
    }
    if (b.kind === "loop") {
      const trips = b.maxTrips ?? 1;
      const ii = b.ii ?? cpi;
      const shown = Math.min(trips, maxIterations);
      for (let i = 0; i < shown; i++) rows.push({ label: `iter ${i}`, block: b.id, iteration: i, start: t + i * ii, stages });
      const tag = `${b.loopKind ?? "loop"}${b.line ? ` (line ${b.line})` : ""}`;
      if (trips > shown) notes.push(`${tag}: first ${shown} of up to ${trips.toLocaleString("en-US")} iterations shown`);
      if (ii < cpi) notes.push(`${tag}: a new iteration starts every ${ii} cycle${ii > 1 ? "s" : ""}, ${cpi} cycles each: iterations overlap`);
      t += (shown - 1) * ii + cpi;
    } else {
      rows.push({ label: b.kind, block: b.id, start: t, stages });
      t += cpi;
    }
  }
  for (const u of sched.units ?? []) {
    if (u.nodes.length > 1) notes.push(`shared ${u.class} unit ${u.name}: ${u.nodes.map((n) => "n" + n).join(", ")}`);
  }
  if (sched.latency) {
    const { min, max } = sched.latency;
    notes.unshift(min === max ? `latency ${min} cycles` : `latency ${min}–${max.toLocaleString("en-US")} cycles`);
  }
  return { rows, cycles: t, notes };
}
