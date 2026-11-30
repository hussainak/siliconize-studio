// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hussain Khan and contributors

import assert from "node:assert/strict";
import { test } from "node:test";
import { layoutGraph } from "../src/layout/layered";
import { LGraphIn } from "../src/layout/types";
import { findArrays, neighbourhood, schematicView } from "../src/model/schematicView";
import { buildView } from "../src/model/view";
import { buildSchematic } from "../src/model/yosys";
import { checkLayout } from "./check";
import { fixture } from "./fixtures";

test("bus bundling: the per-bit cells of a signal form one array", () => {
  const s = buildSchematic(fixture("netlist_gcd_ice40.json").yosys);
  const arrays = findArrays(s);
  const aq = arrays.find((a) => a.name === "a_q");
  assert.ok(aq, "the 8 flip-flops of a_q");
  assert.equal(aq!.members.length, 8);
  assert.equal(aq!.kind, "ff");
  // backwards through the D pins: the LUT per bit that feeds them
  assert.ok(arrays.some((a) => a.name.startsWith("a_q.") && a.kind === "lut"), "the LUTs feeding a_q");
  // no cell in two arrays
  const all = arrays.flatMap((a) => a.members);
  assert.equal(new Set(all).size, all.length);
  // collapsed arrays bundle their wires: one bus edge between two arrays carries all bits
  const vi = schematicView(s, "flat", "default");
  const v = buildView(vi);
  assert.ok(v.graph.nodes.some((n) => n.id === "g:" + aq!.id), "a_q drawn as one block");
  const widest = Math.max(...[...v.edgeLeaves.values()].map((l) => l.length));
  assert.ok(widest >= 8, `a bus wire carries ${widest} bit wires`);
  assert.ok(v.graph.nodes.length < s.cells.length * 0.7, `${v.graph.nodes.length} blocks for ${s.cells.length} cells`);
});

test("I/O and clock buffers are folded into the ports", () => {
  for (const f of ["netlist_mac_xilinx.json", "netlist_gcd_xilinx.json", "netlist_gcd_gowin.json", "netlist_mac_gowin.json"]) {
    const j = fixture(f);
    const types = Object.values(j.yosys.modules).flatMap((m: any) => Object.values(m.cells).map((c: any) => c.type as string));
    assert.ok(types.some((t) => /IBUF|OBUF/.test(t)), `${f} has buffers`);
    const s = buildSchematic(j.yosys);
    assert.ok(s.folded > 0);
    assert.ok(!s.cells.some((c) => c.kind === "io" || /^(IBUF|OBUF|BUFG)/.test(c.type)), `${f}: no buffer drawn`);
    // the module inputs now drive the fabric directly
    assert.ok(s.edges.some((e) => e.from.startsWith("port:") && !s.cellById.get(e.to)!.id.startsWith("port:")), f);
    assert.ok(s.edges.some((e) => e.to.startsWith("port:")), f);
  }
});

test("focus: the neighbourhood of a block, with tags towards the hidden part", () => {
  const s = buildSchematic(fixture("netlist_fir_ice40.json").yosys);
  const seed = s.cells.find((c) => c.kind === "ff")!.id;
  assert.deepEqual([...neighbourhood(s, [seed], 0)], [seed]);
  const n1 = neighbourhood(s, [seed], 1), n2 = neighbourhood(s, [seed], 2);
  const direct = new Set(s.edges.flatMap((e) => (e.from === seed ? [e.to] : e.to === seed ? [e.from] : [])));
  assert.equal(n1.size, direct.size + 1);
  assert.ok(n2.size > n1.size && [...n1].every((x) => n2.has(x)));
  const vi = schematicView(s, "flat", "default", { leaves: n2, groups: false });
  assert.equal(vi.leaves.length, n2.size);
  assert.ok(vi.portTags.size > 0, "pins whose wires lead outside carry a tag");
  const r = layoutGraph(buildView(vi).graph);
  assert.deepEqual(checkLayout(buildView(vi).graph, r).overlaps, []);
});

test("net labels: clocks, resets and very long wires become named stubs", () => {
  const s = buildSchematic(fixture("netlist_gcd_ice40.json").yosys);
  assert.ok(s.globals.some((g) => /clk/.test(g.net)), "clock");
  assert.ok(s.globals.some((g) => /rst/.test(g.net)), "reset");
  assert.ok(!s.edges.some((e) => e.from === "port:rst" || e.from === "port:clk"));
  // a chain with one wire across 30 layers
  const n = 30;
  const g: LGraphIn = {
    nodes: Array.from({ length: n }, (_, i) => ({ id: `c${i}`, width: 32, ports: [{ id: "i", side: "W" as const }, { id: "j", side: "W" as const }, { id: "o", side: "E" as const }] })),
    edges: Array.from({ length: n - 1 }, (_, i) => ({ id: `e${i}`, from: `c${i}`, fromPort: "o", to: `c${i + 1}`, toPort: "i" })),
  };
  g.edges.push({ id: "long", from: "c0", fromPort: "o", to: `c${n - 1}`, toPort: "j" });
  const routed = layoutGraph(g);
  assert.ok(!routed.edges.long.labelled);
  const r = layoutGraph(g, { maxSpan: 16 });
  assert.equal(r.edges.long.labelled, true);
  assert.equal(r.edges.long.points.length, 2);
  assert.deepEqual(r.edges.long.points[0], [r.nodes.c0.ports.o.x, r.nodes.c0.ports.o.y]);
  assert.deepEqual(r.edges.long.targetStub![1], [r.nodes[`c${n - 1}`].ports.j.x, r.nodes[`c${n - 1}`].ports.j.y]);
  assert.ok(r.stats.dummies < routed.stats.dummies);
  assert.equal(r.edges.e3.labelled, undefined);
  assert.deepEqual(checkLayout(g, r).badEnds, []);
});
