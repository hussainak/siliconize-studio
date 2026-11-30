// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hussain Khan and contributors

/** Deterministic synthetic circuits for the performance and invariant tests. */

import { LGraphIn, LNodeIn, LEdgeIn } from "../src/layout/types";

/** Small seeded PRNG (mulberry32): the same graph every run. */
export function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * A circuit-like graph: `cells` LUT-like blocks with 1..4 inputs drawn mostly from recent cells
 * (locality, like synthesized logic) and a fraction `global` from anywhere before (long wires),
 * every 8th cell a flip-flop whose output feeds back into earlier logic, module inputs and outputs
 * pinned to the first and last layer.
 */
export function syntheticCircuit(cells: number, seed = 1, global = 0.03): LGraphIn {
  const rnd = prng(seed);
  const nodes: LNodeIn[] = [];
  const edges: LEdgeIn[] = [];
  const nIn = Math.max(4, Math.round(Math.sqrt(cells))), nOut = nIn;
  for (let i = 0; i < nIn; i++) nodes.push({ id: `in${i}`, width: 64, ports: [{ id: "o", side: "E" }], pin: "first" });
  const drivers: string[] = nodes.map((n) => n.id);
  const ffs: string[] = [];
  for (let c = 0; c < cells; c++) {
    const ff = c % 8 === 7;
    const k = ff ? 1 : 1 + Math.floor(rnd() * 4);
    const id = `c${c}`;
    nodes.push({ id, width: 64, ports: [...Array.from({ length: k }, (_, i) => ({ id: `i${i}`, side: "W" as const })), { id: "o", side: "E" }], state: ff });
    for (let i = 0; i < k; i++) {
      const window = Math.min(drivers.length, 48);
      const src = rnd() >= global ? drivers[drivers.length - 1 - Math.floor(rnd() * window)] : drivers[Math.floor(rnd() * drivers.length)];
      edges.push({ id: `e${edges.length}`, from: src, fromPort: "o", to: id, toPort: `i${i}` });
    }
    drivers.push(id);
    if (ff) ffs.push(id);
  }
  // feedback: each flip-flop output also drives a cell that comes before it (a loop through state)
  ffs.forEach((f, i) => {
    const target = `c${Math.max(0, +f.slice(1) - 1 - Math.floor(rnd() * 24))}`;
    const tn = nodes.find((n) => n.id === target)!;
    const pid = `fb${i}`;
    tn.ports.splice(tn.ports.length - 1, 0, { id: pid, side: "W" });
    edges.push({ id: `e${edges.length}`, from: f, fromPort: "o", to: target, toPort: pid });
  });
  for (let i = 0; i < nOut; i++) {
    nodes.push({ id: `out${i}`, width: 64, ports: [{ id: "i", side: "W" }], pin: "last" });
    edges.push({ id: `e${edges.length}`, from: drivers[drivers.length - 1 - i * 3], fromPort: "o", to: `out${i}`, toPort: "i" });
  }
  return { nodes, edges };
}
