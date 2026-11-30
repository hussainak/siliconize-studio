// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hussain Khan and contributors

/**
 * Routing quality on the real fixtures: wire length, bends, crossings, detours and wires around the
 * outside, for the view each design opens with and for its biggest block opened. BEFORE holds the
 * same measurements of the previous version (blocks by Verilog line ranges, all inputs on the west
 * side and outputs on the east side of every block), taken on its fixtures.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { layoutGraph } from "../src/layout/layered";
import { LGraphIn } from "../src/layout/types";
import { chainPort } from "../src/model/celltypes";
import { cellWidth, visiblePorts } from "../src/model/schematicView";
import { buildView } from "../src/model/view";
import { Schematic } from "../src/model/yosys";
import { checkLayout } from "./check";
import { fixtureNames } from "./fixtures";
import { Quality, quality } from "./metrics";
import { biggestBlock, loadSchematic, openView, Shown, topView } from "./views";

/** [blocks, nets, wire length, bends per net, crossings, max detour, perimeter nets] */
type Before = [number, number, number, number, number, number, number];
const BEFORE: Record<string, Before> = {
  "add_generic top": [51, 105, 2791, 3.52, 278, 3.18, 6],
  "add_ice40 top": [29, 64, 1554, 5.31, 192, 1.71, 12],
  "fft32_loop_ice40 top": [20, 26, 782, 3.31, 37, 2.25, 4],
  "fft32_loop_ice40 open": [6, 13, 404, 3.85, 23, 2.08, 6],
  "fir_generic top": [22, 30, 884, 2.67, 34, 1.72, 4],
  "fir_generic open": [3, 3, 60, 2.67, 0, 2, 1],
  "fir_ice40 top": [20, 23, 416, 2.52, 11, 1.53, 1],
  "fir_ice40 open": [137, 253, 4473, 2.66, 369, 2.11, 4],
  "gcd_ecp5 top": [55, 172, 7257, 3.93, 1124, 3.13, 9],
  "gcd_generic top": [16, 28, 1038, 3.21, 89, 2.44, 7],
  "gcd_generic open": [74, 91, 1161, 2.04, 89, 1.67, 0],
  "gcd_gowin top": [108, 328, 30841, 5.45, 4111, 1.71, 39],
  "gcd_ice40 top": [77, 186, 10587, 4.44, 1018, 7.64, 6],
  "gcd_xilinx top": [47, 137, 5543, 3.49, 864, 3.82, 16],
  "mac_ecp5 top": [31, 108, 3697, 4.74, 451, 1.68, 14],
  "mac_gowin top": [39, 94, 4791, 8.55, 1192, 5.58, 25],
  "mac_ice40 top": [15, 17, 245, 2.12, 17, 1.79, 2],
  "mac_xilinx top": [15, 17, 179, 1.41, 6, 2.56, 1],
  "ocr8_cnn_ice40 top": [19, 43, 2545, 3.91, 190, 2.41, 14],
  "ocr8_cnn_ice40 open": [7, 28, 1381, 3.93, 88, 2.17, 15],
};

interface Row { name: string; q: Quality; ms: number; grouped: boolean; graph: LGraphIn }

function measure(): Row[] {
  const rows: Row[] = [];
  for (const f of fixtureNames("netlist_")) {
    const s = loadSchematic(f);
    const name = f.replace(/^netlist_|\.json$/g, "");
    const add = (v: Shown, what: string) => {
      const t0 = performance.now();
      const r = layoutGraph(v.view.graph, { maxSpan: 16 });
      const ms = performance.now() - t0;
      const p = checkLayout(v.view.graph, r);
      const where = `${name} ${what}`;
      assert.deepEqual([p.overlaps, p.nonOrthogonal, p.badEnds, p.throughBlock, p.offGrid], [[], [], [], [], []], `layout invariants of ${where}`);
      assert.ok(p.wireOverlaps <= Math.max(2, Math.ceil(v.view.graph.edges.length * 0.01)), `${p.wireOverlaps} overlapping net pairs in ${where}`);
      rows.push({ name: where, q: quality(v.view.graph, r), ms, grouped: v.view.graph.nodes.some((n) => n.freePorts && !n.pin && !v.vi.groupLabels.get(n.id.slice(2))?.array), graph: v.view.graph });
    };
    const top = topView(s);
    add(top, "top");
    const g = biggestBlock(top);
    if (g) add(openView(s, top, g), "open");
  }
  return rows;
}

const rows = measure();

test("routing quality: before and after, per fixture", () => {
  const fmt = (b: number | undefined, a: number) => `${b ?? "-"} > ${a}`.padEnd(16);
  console.log("view".padEnd(24) + ["blocks", "nets", "wire length", "bends/net", "crossings", "max detour", "perimeter nets"].map((h) => h.padEnd(16)).join("") + "layout ms");
  for (const r of rows) {
    const b = BEFORE[r.name];
    const a = [r.q.blocks, r.q.nets, r.q.wireLength, r.q.bendsPerNet, r.q.crossings, r.q.maxDetour, r.q.perimeterNets];
    console.log(r.name.padEnd(24) + a.map((v, i) => fmt(b?.[i], v)).join("") + r.ms.toFixed(0));
  }
});

test("routing quality: no opening view is worse than before, and together they are far better", () => {
  const sum = [0, 0, 0], was = [0, 0, 0];
  for (const r of rows.filter((x) => x.name.endsWith(" top") && BEFORE[x.name])) {
    const b = BEFORE[r.name];
    const now = [r.q.wireLength, r.q.crossings, r.q.perimeterNets], then = [b[2], b[4], b[6]];
    ["wire length", "crossings", "perimeter nets"].forEach((what, i) => {
      // cells are wider than they were (room for the tags at their pins), so a small drawing may have longer wires
      assert.ok(now[i] <= then[i] * (i === 0 ? 1.2 : 1.05) + 1, `${r.name}: ${what} ${then[i]} -> ${now[i]}`);
      sum[i] += now[i];
      was[i] += then[i];
    });
    assert.ok(r.q.maxDetour <= Math.max(b[5], 2), `${r.name}: max detour ${b[5]} -> ${r.q.maxDetour}`);
  }
  console.log(`opening views together: wire length ${was[0]} > ${sum[0]}, crossings ${was[1]} > ${sum[1]}, perimeter nets ${was[2]} > ${sum[2]}`);
  assert.ok(sum[0] <= 0.5 * was[0], `wire length ${was[0]} -> ${sum[0]}`);
  assert.ok(sum[1] <= 0.5 * was[1], `crossings ${was[1]} -> ${sum[1]}`);
  assert.ok(sum[2] <= 0.6 * was[2], `perimeter nets ${was[2]} -> ${sum[2]}`);
});

test("routing quality: block diagrams have short, direct wires", () => {
  const grouped = rows.filter((r) => r.grouped);
  assert.ok(grouped.length >= 12, `${grouped.length} block-level views`);
  for (const r of grouped) {
    assert.ok(r.q.blocks <= 30 + r.graph.nodes.filter((n) => n.pin).length, `${r.name}: ${r.q.blocks} blocks`);
    assert.ok(r.q.maxDetour <= 4, `${r.name}: a wire ${r.q.maxDetour} times its direct length`);
    assert.ok(r.q.meanDetour <= 1.2, `${r.name}: mean detour ${r.q.meanDetour}`);
    assert.ok(r.q.bendsPerNet <= 3, `${r.name}: ${r.q.bendsPerNet} bends per net`);
    assert.ok(r.ms < 500, `${r.name}: layout took ${r.ms.toFixed(0)} ms`);
  }
});

test("routing quality: small designs drawn as cells and buses, against the cell-by-cell drawing before", () => {
  // bends per wire, crossings and wire length of the previous version are in BEFORE
  for (const name of ["add_ice40 top", "mac_ecp5 top", "mac_gowin top"]) {
    const r = rows.find((x) => x.name === name)!, b = BEFORE[name];
    assert.ok(r.q.bendsPerNet <= 0.5 * b[3], `${name}: bends per net ${b[3]} -> ${r.q.bendsPerNet}`);
    assert.ok(r.q.crossings <= 0.1 * b[4], `${name}: crossings ${b[4]} -> ${r.q.crossings}`);
    assert.ok(r.q.wireLength <= 0.25 * b[2], `${name}: wire length ${b[2]} -> ${r.q.wireLength}`);
    assert.ok(r.q.perimeterNets <= 2, `${name}: ${r.q.perimeterNets} wires around the outside`);
  }
});

/** Every cell of a design as a block of its own (no buses, no groups), with or without chain pins. */
function cellGraph(s: Schematic, chains: boolean): LGraphIn {
  const used = new Set(s.edges.flatMap((e) => [e.from + "." + e.fromPort, e.to + "." + e.toPort]));
  const pins = new Map<string, Set<string>>();
  const nodes: LGraphIn["nodes"] = s.cells.map((c) => {
    const ports = visiblePorts(c, used).map((p) => ({
      id: p.name,
      side: p.dir === "out" ? ("E" as const) : ("W" as const),
      chain: chains && c.kind !== "port" ? chainPort(c.kind, c.type, p.name) : undefined,
    }));
    pins.set(c.id, new Set(ports.map((p) => p.id)));
    return { id: c.id, width: cellWidth(c), ports, pin: c.kind === "port" ? (c.portDir === "in" ? ("first" as const) : ("last" as const)) : undefined, state: c.kind === "ff" || c.kind === "dsp" };
  });
  const edges = s.edges.filter((e) => pins.get(e.from)!.has(e.fromPort) && pins.get(e.to)!.has(e.toPort)).map((e) => ({ id: e.id, from: e.from, fromPort: e.fromPort, to: e.to, toPort: e.toPort }));
  return { nodes, edges };
}

test("carry chains: the cells of a chain are one column; cell by cell, the wires are shorter, straighter and cross less", () => {
  console.log("cell by cell".padEnd(24) + ["nets", "wire length", "bends/net", "crossings", "max detour", "perimeter nets"].map((h) => h.padEnd(16)).join(""));
  for (const f of ["netlist_add_ice40.json", "netlist_mac_ecp5.json", "netlist_mac_gowin.json"]) {
    const s = loadSchematic(f);
    const g = cellGraph(s, true), g0 = cellGraph(s, false);
    const r = layoutGraph(g, { maxSpan: 16 });
    const p = checkLayout(g, r);
    assert.deepEqual([p.overlaps, p.nonOrthogonal, p.badEnds, p.throughBlock, p.offGrid], [[], [], [], [], []], f);
    // every chain is one column, in order, its wires straight down
    let chained = 0;
    for (const e of g.edges) {
      const out = r.edges[e.id];
      if (!out.stacked) continue;
      chained++;
      const a = r.nodes[e.from], b = r.nodes[e.to];
      assert.equal(a.layer, b.layer, `${f}: ${e.from} and ${e.to} share a layer`);
      assert.ok(b.y >= a.y + a.height, `${f}: ${e.to} below ${e.from}`);
      assert.equal(out.points.length, 2);
      // nothing but wires between the two
      for (const n of Object.values(r.nodes)) assert.ok(!(n.layer === a.layer && n.y > a.y && n.y < b.y), `${f}: ${n.id} inside a chain`);
    }
    assert.ok(chained >= 5, `${f}: ${chained} chain wires`);
    const q = quality(g, r), q0 = quality(g0, layoutGraph(g0, { maxSpan: 16 }));
    const fmt = (b: number, a: number) => `${b} > ${a}`.padEnd(16);
    console.log(f.replace(/^netlist_|\.json$/g, "").padEnd(24) + fmt(q0.nets, q.nets) + fmt(q0.wireLength, q.wireLength) + fmt(q0.bendsPerNet, q.bendsPerNet) + fmt(q0.crossings, q.crossings) + fmt(q0.maxDetour, q.maxDetour) + fmt(q0.perimeterNets, q.perimeterNets));
    assert.ok(q.bendsPerNet <= 0.75 * q0.bendsPerNet, `${f}: bends per net ${q0.bendsPerNet} -> ${q.bendsPerNet}`);
    assert.ok(q.crossings <= 1.15 * q0.crossings, `${f}: crossings ${q0.crossings} -> ${q.crossings}`);
    assert.ok(q.wireLength <= 0.75 * q0.wireLength, `${f}: wire length ${q0.wireLength} -> ${q.wireLength}`);
    assert.ok(q.perimeterNets <= q0.perimeterNets, `${f}: perimeter nets ${q0.perimeterNets} -> ${q.perimeterNets}`);
  }
});

test("carry chains: not drawn as columns where that would make the wires longer", () => {
  // gcd cell by cell (a drawing the application never opens with): columns would add a quarter to the wires
  const s = loadSchematic("netlist_gcd_ice40.json");
  const g = cellGraph(s, true), g0 = cellGraph(s, false);
  const q = quality(g, layoutGraph(g, { maxSpan: 16 })), q0 = quality(g0, layoutGraph(g0, { maxSpan: 16 }));
  assert.ok(q.wireLength <= 1.1 * q0.wireLength && q.crossings <= 1.1 * q0.crossings, JSON.stringify([q0, q]));
});

const block = (id: string, ports: number): LGraphIn["nodes"][number] => ({
  id, width: 128, height: 64, freePorts: true,
  ports: Array.from({ length: ports }, (_, i) => [{ id: `o${i}`, side: "E" as const }, { id: `i${i}`, side: "W" as const }]).flat(),
});
const wire = (id: string, from: string, fp: number, to: string, tp: number) => ({ id, from, fromPort: `o${fp}`, to, toPort: `i${tp}` });

test("ports face their wires: a wire back to an earlier block runs straight through the channel", () => {
  // in -> a -> b -> out, and b back to a
  const pin = (id: string, first: boolean): LGraphIn["nodes"][number] => ({ id, width: 64, ports: [{ id: first ? "o0" : "i0", side: first ? "E" : "W" }], pin: first ? "first" : "last" });
  const g: LGraphIn = {
    nodes: [pin("in", true), block("a", 2), block("b", 2), pin("out", false)],
    edges: [wire("ia", "in", 0, "a", 0), wire("ab", "a", 0, "b", 0), wire("bo", "b", 0, "out", 0), wire("ba", "b", 1, "a", 1)],
  };
  const r = layoutGraph(g);
  assert.ok(r.nodes.a.x < r.nodes.b.x, "the chain keeps its direction");
  assert.equal(r.nodes.b.ports.o1.side, "W", "the output that goes back is on the west side of b");
  assert.equal(r.nodes.a.ports.i1.side, "E", "and enters a on its east side");
  assert.equal(r.nodes.b.ports.o0.side, "E");
  assert.equal(r.edges.ba.feedback, true);
  const pts = r.edges.ba.points;
  assert.ok(pts.every((p) => p[0] >= r.nodes.a.x + r.nodes.a.width && p[0] <= r.nodes.b.x), "it stays between the two blocks");
  const q = quality(g, r);
  assert.ok(q.maxDetour <= 1.5, `detour ${q.maxDetour}`);
  assert.equal(q.perimeterNets, 0);
  assert.deepEqual(checkLayout(g, r).throughBlock, []);
  // with fixed ports the same wire has to loop around both blocks
  const fixed: LGraphIn = { nodes: g.nodes.map((n) => ({ ...n, freePorts: false })), edges: g.edges };
  const rf = layoutGraph(fixed);
  assert.equal(rf.nodes.b.ports.o1.side, "E");
  const qf = quality(fixed, rf);
  assert.ok(qf.wireLength > q.wireLength && qf.bendsPerNet > q.bendsPerNet && qf.perimeterNets > 0, JSON.stringify([q, qf]));
});

test("ports face their wires: densely connected blocks stack up and connect inside the channel", () => {
  // four blocks, every one wired to every other in both directions
  const ids = ["a", "b", "c", "d"];
  const g: LGraphIn = { nodes: ids.map((id) => block(id, 3)), edges: [] };
  for (const u of ids) for (const v of ids) if (u !== v) g.edges.push(wire(`${u}${v}`, u, ids.filter((x) => x !== u).indexOf(v), v, ids.filter((x) => x !== v).indexOf(u)));
  const r = layoutGraph(g);
  const p = checkLayout(g, r);
  assert.deepEqual([p.overlaps, p.nonOrthogonal, p.badEnds, p.throughBlock], [[], [], [], []]);
  assert.ok(new Set(Object.values(r.nodes).map((n) => n.layer)).size < 4, "not one long row");
  const fixed: LGraphIn = { nodes: g.nodes.map((n) => ({ ...n, freePorts: false })), edges: g.edges };
  const q = quality(g, r), qf = quality(fixed, layoutGraph(fixed));
  assert.ok(q.wireLength < 0.7 * qf.wireLength, `wire length ${qf.wireLength} -> ${q.wireLength}`);
  assert.ok(q.perimeterNets < qf.perimeterNets, `perimeter nets ${qf.perimeterNets} -> ${q.perimeterNets}`);
  assert.ok(q.bendsPerNet < qf.bendsPerNet, `bends per net ${qf.bendsPerNet} -> ${q.bendsPerNet}`);
});

test("a bus between two blocks stays one wire across the border of an expanded group", () => {
  const s = loadSchematic("netlist_gcd_ice40.json");
  const top = topView(s);
  // expand the biggest block in place: its inside is drawn in a box, with boundary ports
  const g = biggestBlock(top)!;
  const vi = { ...top.vi, expanded: new Set([g]) };
  const v = buildView(vi);
  const box = v.graph.nodes.find((n) => n.id === "g:" + g)!;
  assert.ok(box.child, "drawn as a box");
  const outside = v.graph.nodes.filter((n) => n.id !== box.id && n.id.startsWith("g:") && !n.id.startsWith("g:P:"));
  const inside = box.child!.nodes.filter((n) => !n.id.startsWith("b:"));
  // at most one boundary port per pair (block or cell pin inside, block outside) and direction
  assert.ok(box.ports.length <= 2 * inside.length * outside.length + 2 * v.graph.nodes.length, `${box.ports.length} boundary ports`);
  const wide = [...v.edgeLeaves.values()].filter((l) => l.length >= 8);
  assert.ok(wide.length > 0, "bus wires carry many bits");
  const r = layoutGraph(v.graph);
  const p = checkLayout(v.graph, r);
  assert.deepEqual([p.overlaps, p.badEnds, p.throughBlock], [[], [], []]);
});
