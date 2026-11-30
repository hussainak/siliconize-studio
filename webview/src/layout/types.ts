// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hussain Khan and contributors

/** Input and output types of the layered layout engine (left-to-right circuit diagrams). */

export type Side = "W" | "E";

export interface LPortIn {
  id: string;
  /** W = left (inputs), E = right (outputs); the side asked for, when the node has free ports. */
  side: Side;
  /**
   * A chain pin (the carry input and output of an adder cell). A wire from a chain output to a chain
   * input stacks the two blocks: the target sits below the source in the same layer and that wire
   * runs straight down between them. Other wires of the pin are routed from its side as usual.
   */
  chain?: "in" | "out";
}

export interface LNodeIn {
  id: string;
  /** Width in pixels (rounded up to the grid). */
  width: number;
  /** Minimum height in pixels; grown to fit the ports (rounded up to the grid). */
  height?: number;
  ports: LPortIn[];
  /**
   * The ports may change order and side (collapsed groups): each goes on the side that faces what
   * it connects to, and the block is placed for short wires rather than by flow direction.
   * Default: fixed, inputs on the west side and outputs on the east side.
   */
  freePorts?: boolean;
  /** Fixed port offsets from the node top (pixels): used by expanded compound nodes. */
  portY?: Record<string, number>;
  /** Pin the node to the first (module inputs) or last (module outputs) layer. */
  pin?: "first" | "last";
  /** Partition (lane) index: layers of partition p come before those of partition p + 1. */
  partition?: number;
  /** A state element (register, RAM, FSM state): its output edges are the preferred feedback cut. */
  state?: boolean;
  /** Expanded compound node: laid out recursively; its size and port offsets come from the child. */
  child?: LGraphIn;
  /** For compound nodes: compound port id -> child node id (the child's boundary port node). */
  childPorts?: Record<string, string>;
}

export interface LEdgeIn {
  id: string;
  from: string;
  fromPort: string;
  to: string;
  toPort: string;
}

export interface LGraphIn {
  nodes: LNodeIn[];
  edges: LEdgeIn[];
}

export interface LayoutOptions {
  /** Snap grid for blocks and ports (pixels). */
  grid: number;
  /** Pitch of wire tracks inside a routing channel (pixels). */
  track: number;
  /** Vertical gap between blocks in a layer, in grid units. */
  nodeGap: number;
  /** Gap between stacked connected components, in grid units. */
  componentGap: number;
  /** Crossing minimization sweeps (each one down and one up). */
  sweeps: number;
  /** Coordinate assignment iterations. */
  placementIterations: number;
  /** Header height of compound nodes (pixels) and their inner padding. */
  compoundHeader: number;
  compoundPad: number;
  /** Skip crossing minimization and keep the input order (a baseline for tests). */
  keepOrder?: boolean;
  /** Edges spanning more layers than this are drawn as named stubs at both ends (0: never). */
  maxSpan: number;
}

export const DEFAULT_OPTIONS: LayoutOptions = {
  grid: 16,
  track: 8,
  nodeGap: 1,
  componentGap: 2,
  sweeps: 8,
  placementIterations: 6,
  compoundHeader: 32,
  compoundPad: 16,
  maxSpan: 0,
};

export type Point = [number, number];

export interface PortOut {
  x: number;
  y: number;
  side: Side;
}

export interface NodeOut {
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
  layer: number;
  ports: Record<string, PortOut>;
  /** Layout of an expanded compound node, in coordinates relative to this node's top-left corner. */
  child?: LayoutResult;
}

export interface EdgeOut {
  id: string;
  /** Orthogonal polyline from the source port to the target port. */
  points: Point[];
  /** The edge runs against the flow (a feedback loop through state). */
  feedback: boolean;
  /** Not routed: `points` is a short stub at the source, `targetStub` one at the target (net label). */
  labelled?: boolean;
  targetStub?: Point[];
  /** The wire of a chain: straight down from the bottom of its source block to the top of its target. */
  stacked?: boolean;
}

export interface LayoutStats {
  nodes: number;
  edges: number;
  layers: number;
  dummies: number;
  reversed: number;
  crossings: number;
  /** Chain wires drawn straight down between stacked blocks. */
  stacked?: number;
  tracks: number;
  /** Stub overlaps the channel router could not avoid (should be 0). */
  conflicts: number;
  ms: number;
  /** Milliseconds per phase (top level only). */
  phases?: { cycles: number; layering: number; dummies: number; ordering: number; placement: number; routing: number };
}

export interface LayoutResult {
  width: number;
  height: number;
  nodes: Record<string, NodeOut>;
  edges: Record<string, EdgeOut>;
  /** Wire junction dots (where a net branches). */
  junctions: Point[];
  stats: LayoutStats;
}
