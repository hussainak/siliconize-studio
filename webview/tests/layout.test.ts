// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hussain Khan and contributors

import assert from "node:assert/strict";
import { test } from "node:test";
import { layoutGraph, scc } from "../src/layout/layered";
import { LGraphIn } from "../src/layout/types";
import { schematicView } from "../src/model/schematicView";
import { buildView } from "../src/model/view";
import { buildSchematic } from "../src/model/yosys";
import { checkLayout } from "./check";
import { fixture, fixtureNames } from "./fixtures";
import { prng, syntheticCircuit } from "./synthetic";

const SMALL = fixtureNames("netlist_").filter((f) => !f.includes("ocr8") && !f.includes("fft32"));

function views(file: string): [string, LGraphIn][] {
  const s = buildSchematic(fixture(file).yosys);
  return (["flat", "module", "source"] as const).map((m) => [m, buildView(schematicView(s, m, "default")).graph]);
}

for (const f of SMALL) {
  test(`layout invariants: ${f}`, () => {
    for (const [mode, g] of views(f)) {
      const r = layoutGraph(g);
      const p = checkLayout(g, r);
      const where = `${f} (${mode})`;
      assert.deepEqual(p.overlaps, [], `block overlaps in ${where}`);
      assert.deepEqual(p.nonOrthogonal, [], `non-orthogonal wires in ${where}`);
      assert.deepEqual(p.badEnds, [], `wires not on their ports in ${where}`);
      assert.deepEqual(p.throughBlock, [], `wires through blocks in ${where}`);
      assert.deepEqual(p.offGrid, [], `off-grid coordinates in ${where}`);
      // overlapping wire runs of different nets: the router avoids them except in rare cycles
      assert.ok(p.wireOverlaps <= Math.max(2, Math.ceil(g.edges.length * 0.01)), `${p.wireOverlaps} overlapping net pairs in ${where}`);
    }
  });
}

test("layout is deterministic", () => {
  for (const f of ["netlist_gcd_ice40.json", "netlist_fir_generic.json"]) {
    for (const [, g] of views(f)) {
      const a = layoutGraph(g), b = layoutGraph(structuredClone(g));
      // timings differ between runs; everything else must be identical
      const strip = (r: typeof a) => JSON.stringify(r, (k, v) => (k === "ms" || k === "phases" ? undefined : v));
      assert.equal(strip(a), strip(b));
    }
  }
});

test("crossing minimization beats the input order", () => {
  let better = 0, total = 0;
  for (const f of SMALL) {
    const [, g] = views(f)[0];
    const opt = layoutGraph(g), naive = layoutGraph(g, { keepOrder: true });
    assert.ok(opt.stats.crossings <= naive.stats.crossings, `${f}: ${opt.stats.crossings} > ${naive.stats.crossings}`);
    if (naive.stats.crossings > 20) {
      total++;
      if (opt.stats.crossings <= 0.8 * naive.stats.crossings) better++;
    }
  }
  assert.ok(better >= Math.ceil(total * 0.75), `only ${better}/${total} fixtures improved by 20%`);
});

test("feedback through registers is drawn as loops", () => {
  // a counter: register -> adder -> register
  const g: LGraphIn = {
    nodes: [
      { id: "in", width: 32, ports: [{ id: "o", side: "E" }], pin: "first" },
      { id: "add", width: 64, ports: [{ id: "a", side: "W" }, { id: "b", side: "W" }, { id: "y", side: "E" }] },
      { id: "reg", width: 64, ports: [{ id: "d", side: "W" }, { id: "q", side: "E" }], state: true },
      { id: "out", width: 32, ports: [{ id: "i", side: "W" }], pin: "last" },
    ],
    edges: [
      { id: "e1", from: "in", fromPort: "o", to: "add", toPort: "a" },
      { id: "e2", from: "add", fromPort: "y", to: "reg", toPort: "d" },
      { id: "e3", from: "reg", fromPort: "q", to: "add", toPort: "b" },
      { id: "e4", from: "reg", fromPort: "q", to: "out", toPort: "i" },
    ],
  };
  const r = layoutGraph(g);
  assert.ok(r.nodes.add.x < r.nodes.reg.x, "flow left to right");
  assert.equal(r.edges.e3.feedback, true, "the register output back to the adder is the feedback edge");
  assert.equal(r.edges.e2.feedback, false);
  const pts = r.edges.e3.points;
  // leaves the register on its east side, enters the adder on its west side
  assert.equal(pts[0][0], r.nodes.reg.x + r.nodes.reg.width);
  assert.ok(pts[1][0] > pts[0][0], "goes right first");
  assert.equal(pts[pts.length - 1][0], r.nodes.add.x);
  assert.deepEqual(checkLayout(g, r).throughBlock, []);
});

test("partitions keep lanes in order", () => {
  const g: LGraphIn = {
    nodes: ["a", "b", "c"].map((id, i) => ({ id, width: 48, ports: [{ id: "i", side: "W" as const }, { id: "o", side: "E" as const }], partition: 2 - i })),
    edges: [{ id: "x", from: "a", fromPort: "o", to: "b", toPort: "i" }, { id: "y", from: "b", fromPort: "o", to: "c", toPort: "i" }],
  };
  const r = layoutGraph(g);
  assert.ok(r.nodes.c.x < r.nodes.b.x && r.nodes.b.x < r.nodes.a.x);
  assert.equal(r.edges.x.feedback, true);
});

test("expanded modules are laid out inside their box", () => {
  const s = buildSchematic(fixture("netlist_mac_xilinx.json").yosys);
  const all = schematicView(s, "module", new Set());
  const g = buildView(schematicView(s, "module", new Set([...all.groups.keys()].filter((k) => k.startsWith("I:"))))).graph;
  const r = layoutGraph(g);
  const comp = Object.values(r.nodes).find((n) => n.child);
  assert.ok(comp, "one expanded module");
  for (const c of Object.values(comp!.child!.nodes)) {
    assert.ok(c.x >= 0 && c.y >= 0 && c.x + c.width <= comp!.width && c.y + c.height + 32 <= comp!.height + 32);
  }
});

test("performance: 5,000-cell synthetic circuit", () => {
  const g = syntheticCircuit(5000);
  const t0 = performance.now();
  const r = layoutGraph(g);
  const ms = performance.now() - t0;
  console.log(`5000 cells, ${g.edges.length} edges: ${ms.toFixed(0)} ms (${JSON.stringify(r.stats.phases, (_, v) => (typeof v === "number" ? Math.round(v) : v))}), ${r.stats.dummies} dummies, ${r.stats.layers} layers`);
  assert.equal(Object.keys(r.nodes).length, g.nodes.length);
  assert.ok(ms < 5000, `took ${ms.toFixed(0)} ms`);
});

test("performance: 12k-cell real netlist (ocr8_cnn, ice40), grouped by source line", () => {
  const t0 = performance.now();
  const s = buildSchematic(fixture("netlist_ocr8_cnn_ice40.json").yosys);
  const g = buildView(schematicView(s, "source", "default")).graph;
  const t1 = performance.now();
  const r = layoutGraph(g);
  const t2 = performance.now();
  console.log(`ocr8_cnn: ${s.cells.length} cells, model ${(t1 - t0).toFixed(0)} ms, layout ${(t2 - t1).toFixed(0)} ms (${g.nodes.length} groups/blocks)`);
  assert.deepEqual(checkLayout(g, r).overlaps, []);
  assert.ok(t2 - t0 < 8000);
});

test("strongly connected components match reachability", () => {
  const rnd = prng(3);
  for (let t = 0; t < 200; t++) {
    const n = 2 + Math.floor(rnd() * 30), m = Math.floor(rnd() * n * 3);
    const arcs = Array.from({ length: m }, () => ({ u: Math.floor(rnd() * n), v: Math.floor(rnd() * n), w: 1 }));
    const c = scc(n, arcs);
    const reach = Array.from({ length: n }, (_, i) => {
      const seen = new Set([i]), st = [i];
      while (st.length) {
        const x = st.pop()!;
        for (const a of arcs) if (a.u === x && !seen.has(a.v)) { seen.add(a.v); st.push(a.v); }
      }
      return seen;
    });
    for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) assert.equal(reach[i].has(j) && reach[j].has(i), c[i] === c[j]);
  }
});

test("every synthetic circuit lays out without cycles left (many seeds)", () => {
  for (const n of [20, 100, 300]) for (let seed = 1; seed <= 20; seed++) {
    const g = syntheticCircuit(n, seed);
    const r = layoutGraph(g);
    const p = checkLayout(g, r);
    assert.deepEqual([p.overlaps, p.nonOrthogonal, p.badEnds, p.throughBlock], [[], [], [], []], `n=${n} seed=${seed}`);
  }
});

test("chains: blocks wired chain output to chain input are one column, with only wires between them", () => {
  // in -> add0..add3 (a carry chain) -> reg0..reg3, and every register back to its adder
  const n = 4;
  const g: LGraphIn = { nodes: [{ id: "in", width: 64, ports: [{ id: "o", side: "E" }], pin: "first" }, { id: "out", width: 64, ports: [{ id: "i", side: "W" }], pin: "last" }], edges: [] };
  for (let i = 0; i < n; i++) {
    g.nodes.push({ id: `add${i}`, width: 64, ports: [{ id: "ci", side: "W", chain: "in" }, { id: "a", side: "W" }, { id: "b", side: "W" }, { id: "co", side: "E", chain: "out" }, { id: "s", side: "E" }] });
    g.nodes.push({ id: `reg${i}`, width: 64, state: true, ports: [{ id: "d", side: "W" }, { id: "q", side: "E" }] });
    g.edges.push({ id: `in${i}`, from: "in", fromPort: "o", to: `add${i}`, toPort: "a" });
    g.edges.push({ id: `s${i}`, from: `add${i}`, fromPort: "s", to: `reg${i}`, toPort: "d" });
    g.edges.push({ id: `fb${i}`, from: `reg${i}`, fromPort: "q", to: `add${i}`, toPort: "b" });
    g.edges.push({ id: `q${i}`, from: `reg${i}`, fromPort: "q", to: "out", toPort: "i" });
    if (i) g.edges.push({ id: `c${i}`, from: `add${i - 1}`, fromPort: "co", to: `add${i}`, toPort: "ci" });
  }
  const r = layoutGraph(g);
  const p = checkLayout(g, r);
  assert.deepEqual([p.overlaps, p.nonOrthogonal, p.badEnds, p.throughBlock, p.offGrid], [[], [], [], [], []]);
  assert.equal(r.stats.stacked, n - 1);
  for (let i = 1; i < n; i++) {
    const a = r.nodes[`add${i - 1}`], b = r.nodes[`add${i}`], e = r.edges[`c${i}`];
    assert.equal(a.layer, b.layer, "one layer");
    assert.equal(a.x, b.x);
    assert.ok(b.y >= a.y + a.height, "in chain order, top down");
    assert.equal(e.stacked, true);
    assert.deepEqual(e.points, [[e.points[0][0], a.y + a.height], [e.points[0][0], b.y]], "the chain wire runs straight down");
  }
  assert.equal(r.stats.layers, 4, "inputs, the chain, the registers, outputs");
  // each wire back from a register passes the column next to its adder, not around the whole chain
  const top = r.nodes.add0.y, bottom = r.nodes[`add${n - 1}`].y + r.nodes[`add${n - 1}`].height;
  const inside = Array.from({ length: n }, (_, i) => r.edges[`fb${i}`].points).filter((pts) => pts.some((q, k) => k + 1 < pts.length && q[1] === pts[k + 1][1] && q[1] > top && q[1] < bottom && Math.min(q[0], pts[k + 1][0]) < r.nodes.add0.x));
  assert.ok(inside.length >= n - 2, `${inside.length} of ${n} feedback wires pass between the blocks of the chain`);
  // without chain pins the same graph is a staircase of layers
  const plain: LGraphIn = { edges: g.edges, nodes: g.nodes.map((nd) => ({ ...nd, ports: nd.ports.map((q) => ({ id: q.id, side: q.side })) })) };
  const r0 = layoutGraph(plain);
  assert.ok(r0.stats.layers > r.stats.layers);
  const bends = (x: typeof r) => Object.values(x.edges).reduce((s, e) => s + Math.max(0, e.points.length - 2), 0);
  assert.ok(bends(r) < bends(r0), `bends ${bends(r0)} -> ${bends(r)}`);
});

test("long wires run straight: a wire across several layers bends only at its ends", () => {
  // a chain of five blocks, and a wire from the first to the last that passes the three between
  const g: LGraphIn = {
    nodes: Array.from({ length: 5 }, (_, i) => ({ id: `c${i}`, width: 64, ports: [{ id: "i", side: "W" as const }, { id: "j", side: "W" as const }, { id: "o", side: "E" as const }, { id: "p", side: "E" as const }] })),
    edges: Array.from({ length: 4 }, (_, i) => ({ id: `e${i}`, from: `c${i}`, fromPort: "o", to: `c${i + 1}`, toPort: "i" })),
  };
  g.edges.push({ id: "long", from: "c0", fromPort: "p", to: "c4", toPort: "j" });
  const r = layoutGraph(g);
  assert.deepEqual(checkLayout(g, r).throughBlock, []);
  assert.ok(r.edges.long.points.length - 2 <= 4, `${r.edges.long.points.length - 2} bends`);
});
