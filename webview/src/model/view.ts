// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hussain Khan and contributors

/**
 * Hierarchical view builder: turns leaves (cells), a tree of groups (module instances, source
 * lines, hardware loops) and leaf-level edges into a layout graph in which every group is either
 * collapsed (one box with a port per net that crosses its boundary) or expanded (a compound node
 * whose inside is laid out recursively, with boundary port nodes).
 */

import { LEdgeIn, LGraphIn, LNodeIn, LPortIn } from "../layout/types";

export interface LeafSpec {
  id: string;
  width: number;
  height?: number;
  ports: LPortIn[];
  pin?: "first" | "last";
  state?: boolean;
  partition?: number;
}

export interface LeafEdge {
  id: string;
  from: string;
  fromPort: string;
  to: string;
  toPort: string;
}

export interface GroupSpec {
  id: string;
  label: string;
  parent?: string;
  /** Lane (partition) of the group box in its parent graph. */
  partition?: number;
  /** Pin a collapsed group to the first or last layer (a bundle of module ports). */
  pin?: "first" | "last";
}

export interface ViewInput {
  leaves: LeafSpec[];
  /** Leaf id -> innermost group id (absent: the root). */
  leafGroup: Map<string, string>;
  groups: Map<string, GroupSpec>;
  edges: LeafEdge[];
  expanded: Set<string>;
  /** Size of a collapsed group box. */
  collapsedSize?: (g: GroupSpec, leafCount: number) => { width: number; height?: number };
}

export type ViewNodeInfo =
  | { kind: "leaf"; ref: string }
  | { kind: "group"; ref: string; expanded: boolean; leafCount: number }
  | { kind: "boundary"; ref: string; dir: "in" | "out"; key: string };

export interface ViewOutput {
  graph: LGraphIn;
  /** Layout edge id -> the leaf edges it carries. */
  edgeLeaves: Map<string, string[]>;
  /** Layout node id -> what it shows. */
  nodeInfo: Map<string, ViewNodeInfo>;
  /** Leaf id -> the layout node that shows it (itself or the collapsed group around it). */
  visibleNode: Map<string, string>;
}

export const groupNodeId = (g: string) => "g:" + g;
const boundaryId = (g: string, dir: "in" | "out", key: string) => `b:${g}:${dir}:${key}`;

interface GraphAcc {
  nodes: LNodeIn[];
  edges: LEdgeIn[];
  edgeIndex: Map<string, LEdgeIn>;
}

export function buildView(inp: ViewInput): ViewOutput {
  const ROOT = "";
  const graphs = new Map<string, GraphAcc>();
  const acc = (g: string): GraphAcc => {
    let a = graphs.get(g);
    if (!a) {
      a = { nodes: [], edges: [], edgeIndex: new Map() };
      graphs.set(g, a);
    }
    return a;
  };
  const nodeInfo = new Map<string, ViewNodeInfo>();
  const edgeLeaves = new Map<string, string[]>();
  const visibleNode = new Map<string, string>();

  // Ancestor chains (outermost first).
  const chainCache = new Map<string, string[]>();
  const chainOf = (g: string | undefined): string[] => {
    if (!g) return [];
    const c = chainCache.get(g);
    if (c) return c;
    const spec = inp.groups.get(g);
    const res = [...chainOf(spec?.parent), g];
    chainCache.set(g, res);
    return res;
  };
  // Visible representation of a leaf: the expanded chain, and the collapsed group (if any).
  const vis = (leaf: string): { exp: string[]; collapsed?: string } => {
    const ch = chainOf(inp.leafGroup.get(leaf));
    const exp: string[] = [];
    for (const g of ch) {
      if (!inp.expanded.has(g)) return { exp, collapsed: g };
      exp.push(g);
    }
    return { exp };
  };
  const parentGraph = (g: string) => inp.groups.get(g)?.parent ?? ROOT;
  // Count leaves per group (including nested).
  const leafCount = new Map<string, number>();
  for (const l of inp.leaves) for (const g of chainOf(inp.leafGroup.get(l.id))) leafCount.set(g, (leafCount.get(g) ?? 0) + 1);

  // Group ports, in first-use order.
  const groupPorts = new Map<string, LPortIn[]>();
  const groupPortSet = new Map<string, Set<string>>();
  const ensurePort = (g: string, id: string, side: "W" | "E") => {
    if (!groupPortSet.has(g)) {
      groupPortSet.set(g, new Set());
      groupPorts.set(g, []);
    }
    const s = groupPortSet.get(g)!;
    if (!s.has(id)) {
      s.add(id);
      groupPorts.get(g)!.push({ id, side });
    }
  };
  // Boundary nodes, per expanded group.
  const boundaries = new Map<string, Map<string, LNodeIn>>();
  const ensureBoundary = (g: string, dir: "in" | "out", key: string): string => {
    const id = boundaryId(g, dir, key);
    if (!boundaries.has(g)) boundaries.set(g, new Map());
    const m = boundaries.get(g)!;
    if (!m.has(id)) {
      m.set(id, {
        id,
        width: 16,
        height: 32,
        ports: [{ id: dir === "in" ? "o" : "i", side: dir === "in" ? "E" : "W" }],
        pin: dir === "in" ? "first" : "last",
      });
      nodeInfo.set(id, { kind: "boundary", ref: g, dir, key });
    }
    return id;
  };
  let edgeCounter = 0;
  const addEdge = (g: string, from: string, fromPort: string, to: string, toPort: string, leaf: string) => {
    const a = acc(g);
    const k = `${from}\u0000${fromPort}\u0000${to}\u0000${toPort}`;
    let e = a.edgeIndex.get(k);
    if (!e) {
      e = { id: `e${edgeCounter++}`, from, fromPort, to, toPort };
      a.edgeIndex.set(k, e);
      a.edges.push(e);
      edgeLeaves.set(e.id, []);
    }
    edgeLeaves.get(e.id)!.push(leaf);
  };

  for (const e of inp.edges) {
    const va = vis(e.from), vb = vis(e.to);
    let p = 0;
    while (p < va.exp.length && p < vb.exp.length && va.exp[p] === vb.exp[p]) p++;
    // Both ends inside the same collapsed group: hidden.
    if (va.collapsed && va.collapsed === vb.collapsed && p === va.exp.length && p === vb.exp.length) continue;
    // A collapsed group gets one port per neighbour it talks to (all bits bundled into one wire).
    // Expanded groups get one boundary port per net between cells, and one per pair of blocks when
    // an end is a collapsed group (the bus stays one wire across the boundary).
    const key = va.collapsed
      ? `${groupNodeId(va.collapsed)}>${vb.collapsed ? groupNodeId(vb.collapsed) : e.to}`
      : `${e.from}.${e.fromPort}${vb.collapsed ? ">" + groupNodeId(vb.collapsed) : ""}`;
    const other = (v: typeof va, leaf: string, port?: string) => (v.collapsed ? groupNodeId(v.collapsed) : port ? `${leaf}.${port}` : leaf);
    const outKey = "o:>" + other(vb, e.to);
    const inKey = "i:<" + other(va, e.from, e.fromPort);
    let src: [string, string] = va.collapsed ? [groupNodeId(va.collapsed), outKey] : [e.from, e.fromPort];
    if (va.collapsed) ensurePort(va.collapsed, outKey, "E");
    for (let lvl = va.exp.length - 1; lvl >= p; lvl--) {
      const G = va.exp[lvl];
      const b = ensureBoundary(G, "out", key);
      addEdge(G, src[0], src[1], b, "i", e.id);
      ensurePort(G, "o:" + key, "E");
      src = [groupNodeId(G), "o:" + key];
    }
    let dst: [string, string] = vb.collapsed ? [groupNodeId(vb.collapsed), inKey] : [e.to, e.toPort];
    if (vb.collapsed) ensurePort(vb.collapsed, inKey, "W");
    for (let lvl = vb.exp.length - 1; lvl >= p; lvl--) {
      const G = vb.exp[lvl];
      const b = ensureBoundary(G, "in", key);
      addEdge(G, b, "o", dst[0], dst[1], e.id);
      ensurePort(G, "i:" + key, "W");
      dst = [groupNodeId(G), "i:" + key];
    }
    addEdge(p > 0 ? va.exp[p - 1] : ROOT, src[0], src[1], dst[0], dst[1], e.id);
  }

  // Nodes: leaves in their visible graph; groups (collapsed or expanded) in their parent graph.
  const placedGroups = new Set<string>();
  const placeGroup = (g: string) => {
    if (placedGroups.has(g)) return;
    placedGroups.add(g);
    const parent = parentGraph(g);
    if (parent !== ROOT) placeGroup(parent);
    const spec = inp.groups.get(g)!;
    const ports = groupPorts.get(g) ?? [];
    const id = groupNodeId(g);
    const count = leafCount.get(g) ?? 0;
    if (inp.expanded.has(g)) {
      nodeInfo.set(id, { kind: "group", ref: g, expanded: true, leafCount: count });
      acc(parent).nodes.push({ id, width: 0, ports, partition: spec.partition, child: { nodes: [], edges: [] }, childPorts: {} });
    } else {
      nodeInfo.set(id, { kind: "group", ref: g, expanded: false, leafCount: count });
      const sz = inp.collapsedSize ? inp.collapsedSize(spec, count) : { width: 128 };
      acc(parent).nodes.push({ id, width: sz.width, height: sz.height, ports, freePorts: true, partition: spec.partition, pin: spec.pin });
    }
  };
  for (const l of inp.leaves) {
    const v = vis(l.id);
    if (v.collapsed) {
      for (const g of v.exp) placeGroup(g);
      placeGroup(v.collapsed);
      visibleNode.set(l.id, groupNodeId(v.collapsed));
      continue;
    }
    for (const g of v.exp) placeGroup(g);
    const g = v.exp.length ? v.exp[v.exp.length - 1] : ROOT;
    acc(g).nodes.push({ id: l.id, width: l.width, height: l.height, ports: l.ports, pin: l.pin, state: l.state, partition: l.partition });
    nodeInfo.set(l.id, { kind: "leaf", ref: l.id });
    visibleNode.set(l.id, l.id);
  }
  // Fill compound nodes (deepest first is not needed: children are referenced by object).
  for (const a of graphs.values()) {
    for (const nd of a.nodes) {
      const info = nodeInfo.get(nd.id);
      if (info?.kind !== "group" || !info.expanded) continue;
      const inner = acc(info.ref);
      const bnodes = [...(boundaries.get(info.ref)?.values() ?? [])];
      nd.child = { nodes: [...bnodes, ...inner.nodes], edges: inner.edges };
      nd.childPorts = {};
      for (const b of bnodes) {
        const bi = nodeInfo.get(b.id) as { kind: "boundary"; dir: "in" | "out"; key: string };
        nd.childPorts[(bi.dir === "in" ? "i:" : "o:") + bi.key] = b.id;
      }
      nd.width = 0;
    }
  }
  const root = acc(ROOT);
  return { graph: { nodes: root.nodes, edges: root.edges }, edgeLeaves, nodeInfo, visibleNode };
}
