// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hussain Khan and contributors

import assert from "node:assert/strict";
import { test } from "node:test";
import { classifyCell, detectFamily } from "../src/model/celltypes";
import { dataflowView, scheduleChart } from "../src/model/dataflow";
import { buildDevice, TILE_TYPES } from "../src/model/device";
import { schematicView } from "../src/model/schematicView";
import { buildView } from "../src/model/view";
import { buildSchematic, isFoldedBuffer, parseSrc } from "../src/model/yosys";
import { fixture, fixtureNames } from "./fixtures";

test("Yosys cell types map to typed blocks", () => {
  const cases: [string, string, string][] = [
    ["SB_LUT4", "lut", "ice40"], ["SB_DFFESR", "ff", "ice40"], ["SB_CARRY", "carry", "ice40"], ["SB_MAC16", "dsp", "ice40"],
    ["SB_RAM40_4K", "ram", "ice40"], ["SB_IO", "io", "ice40"],
    ["TRELLIS_FF", "ff", "ecp5"], ["CCU2C", "carry", "ecp5"], ["MULT18X18D", "dsp", "ecp5"], ["DP16KD", "ram", "ecp5"], ["PFUMX", "mux", "ecp5"],
    ["LUT6", "lut", "xilinx"], ["FDRE", "ff", "xilinx"], ["CARRY4", "carry", "xilinx"], ["DSP48E1", "dsp", "xilinx"], ["DSP48A1", "dsp", "xilinx"],
    ["RAMB18E1", "ram", "xilinx"], ["MUXF7", "mux", "xilinx"], ["IBUF", "io", "xilinx"], ["BUFG", "clock", "xilinx"],
    ["DFFRE", "ff", "gowin"], ["ALU", "carry", "gowin"], ["MULT9X9", "dsp", "gowin"], ["SDPB", "ram", "gowin"],
    ["$_AND_", "gate", "generic"], ["$_MUX_", "mux", "generic"], ["$_DFFE_PP_", "ff", "generic"], ["$_SDFFE_PP0P_", "ff", "generic"],
    ["$add", "arith", "generic"], ["$mul", "arith", "generic"], ["$dff", "ff", "generic"], ["$mem_v2", "ram", "generic"], ["$fsm", "fsm", "generic"],
    ["MISTRAL_ALUT4", "lut", "intel"], ["MISTRAL_FF", "ff", "intel"],
  ];
  for (const [t, kind, fam] of cases) {
    const c = classifyCell(t);
    assert.equal(c.kind, kind, t);
    assert.equal(c.family, fam, t);
  }
  assert.equal(classifyCell("LUT4", "gowin").family, "gowin");
  assert.equal(classifyCell("LUT3", "gowin").title, "LUT3");
  assert.equal(classifyCell("something_else").kind, "other");
});

test("family detection from the fixtures", () => {
  const want: Record<string, string> = { ice40: "ice40", ecp5: "ecp5", xilinx: "xilinx", gowin: "gowin", generic: "generic" };
  for (const f of fixtureNames("netlist_")) {
    const j = fixture(f);
    const types = Object.values(j.yosys.modules).flatMap((m: any) => Object.values(m.cells).map((c: any) => c.type as string));
    assert.equal(detectFamily(types), want[j.family], f);
    assert.equal(buildSchematic(j.yosys).family, want[j.family], f);
  }
});

test("schematic model: every cell, port and wire of the netlist", () => {
  for (const f of fixtureNames("netlist_").filter((n) => !n.includes("ocr8") && !n.includes("fft32"))) {
    const j = fixture(f);
    const s = buildSchematic(j.yosys);
    const top = j.yosys.modules[j.top];
    const leafCells = (mod: string): number => Object.values(j.yosys.modules[mod].cells).reduce((n: number, c: any) => n + (j.yosys.modules[c.type] ? leafCells(c.type) : c.type === "$scopeinfo" || isFoldedBuffer(classifyCell(c.type, s.family).kind, c.type) ? 0 : 1), 0);
    assert.equal(s.cells.filter((c) => c.kind !== "port").length, leafCells(j.top), f);
    assert.equal(s.cells.filter((c) => c.kind === "port").length, Object.keys(top.ports).length, f);
    for (const e of s.edges) {
      const a = s.cellById.get(e.from), b = s.cellById.get(e.to);
      assert.ok(a && b, `${f}: edge ${e.id}`);
      assert.ok(a!.ports.some((p) => p.name === e.fromPort && p.dir === "out"), `${f}: ${e.from}.${e.fromPort} is an output`);
      assert.ok(b!.ports.some((p) => p.name === e.toPort && p.dir === "in"), `${f}: ${e.to}.${e.toPort} is an input`);
      assert.ok(e.width >= 1);
    }
    for (const c of j.critical?.cells ?? []) assert.ok(s.cellById.has(c), `${f}: critical cell ${c}`);
    // the clock of the flip-flops is a label, not a wire
    for (const e of s.edges) {
      const p = s.cellById.get(e.to)!.ports.find((q) => q.name === e.toPort)!;
      assert.ok(!(p.clock && s.cellById.get(e.to)!.kind === "ff"), `${f}: clock drawn as a wire into ${e.to}`);
    }
  }
});

test("hierarchy: sub-module instances become groups", () => {
  const s = buildSchematic(fixture("netlist_fir_generic.json").yosys);
  assert.ok(s.instances.length >= 2);
  const vi = schematicView(s, "module", new Set());
  const v = buildView(vi);
  // everything collapsed: the top shows the instance boxes, with ports for the nets that cross them
  const groups = v.graph.nodes.filter((n) => n.id.startsWith("g:I:"));
  const withCells = s.instances.filter((i) => !i.parent && s.cells.some((c) => c.inst === i.path || c.inst.startsWith(i.path + "/")));
  assert.equal(groups.length, withCells.length);
  assert.ok(groups.every((g) => g.ports.length > 0));
  // expanding one keeps every leaf edge represented
  const all = schematicView(s, "module", new Set());
  const open = buildView(schematicView(s, "module", new Set(all.groups.keys())));
  const carried = new Set([...open.edgeLeaves.values()].flat());
  assert.equal(carried.size, s.edges.length);
});

test("source references", () => {
  assert.deepEqual(parseSrc("gcd.v:37.29-37.72|/share/ice40/arith_map.v:62.5-70.4"), [{ file: "gcd.v", line: 37, col: 28, endLine: 37, endCol: 71 }]);
  assert.deepEqual(parseSrc("a.v:5"), [{ file: "a.v", line: 5, col: undefined, endLine: undefined, endCol: undefined }]);
  assert.deepEqual(parseSrc(undefined), []);
  const s = buildSchematic(fixture("netlist_gcd_ice40.json").yosys);
  const withSrc = s.cells.filter((c) => c.kind !== "port" && c.src.length).length;
  assert.ok(withSrc / s.cells.filter((c) => c.kind !== "port").length > 0.9, "most cells get a source line");
});

test("dataflow: shared units, lanes, loops and the overlapped schedule", () => {
  const mac4 = dataflowView(fixture("dataflow_mac4.json"));
  assert.ok(mac4.leafNodes.get("u:mul0")!.length === 2 && mac4.leafNodes.get("u:mul1")!.length === 2, "shared units are one box each");
  const dot = fixture("dataflow_dot8.json");
  const ch = scheduleChart(dot);
  const iters = ch.rows.filter((r) => r.iteration !== undefined);
  assert.equal(iters.length, 8);
  assert.equal(iters[1].start - iters[0].start, 1, "II 1: a new iteration every cycle");
  assert.equal(iters[0].stages.length, 3);
  assert.ok(ch.notes.some((n) => n.includes("overlap")));
  const gcd = dataflowView(fixture("dataflow_gcd.json"));
  assert.equal(gcd.groups.size, 1, "the while loop is a boxed region");
  assert.equal(gcd.cycleOf.get("n9"), 0.5, "loop registers sit on the lane boundary");
  const gch = scheduleChart(fixture("dataflow_gcd.json"));
  assert.ok(gch.notes.some((n) => n.includes("65,536")));
});

test("dataflow: the service's graph (ports by name, loop registers in the schedule)", () => {
  // gcd as `ir_graph` and `schedule` give it: no output node, registers without operands
  const n = (id: number, op: string, args: number[], extra: object = {}) => ({ id, op, args, width: 8, signed: false, refs: [{ file: "gcd.py", line: 19 }], ...extra });
  const graph = {
    nodes: [n(0, "input", [], { name: "a" }), n(1, "input", [], { name: "b" }), n(9, "reg", [], { name: "a_q" }), n(10, "reg", [], { name: "b_q" }),
      n(11, "ne", [9, 10]), n(13, "sub", [9, 10]), n(14, "sub", [10, 9])],
    inputs: [{ name: "a", node: 0, type: "UInt[8]" }, { name: "b", node: 1, type: "UInt[8]" }],
    outputs: [{ name: "result", node: 9, type: "UInt[8]" }],
  };
  const schedule = {
    kind: "fsm",
    blocks: [{ id: 0, kind: "idle", cyclesPerIteration: 1, nodes: [] },
      { id: 1, kind: "loop", loopKind: "while", line: 19, maxTrips: 65536, cyclesPerIteration: 1, nodes: [9, 10, 11, 13, 14],
        registers: [{ node: 9, carried: true, init: 0, next: 13 }, { node: 10, carried: true, init: 1, next: 14 }] }],
    nodeCycle: { "9": 1, "10": 1, "11": 1, "13": 1, "14": 1 },
    latency: { min: 2, max: 65538 },
  };
  const v = dataflowView({ graph, schedule, top: "gcd", file: "gcd.py" });
  const out = v.leaves.find((l) => l.pin === "last")!;
  assert.equal(v.leafNodes.get(out.id)![0].name, "result");
  assert.ok(v.edges.some((e) => e.to === out.id && e.from === "n9"), "the output port hangs on the node that drives it");
  assert.deepEqual(v.edges.filter((e) => e.to === "n9").map((e) => e.from).sort(), ["n0", "n13"], "a register is fed by its entry and its next value");
  assert.equal(v.groupInfo.get("B1")!.title, "while loop at line 19");
  assert.equal(graph.nodes.length, 7, "the data itself is not changed");
});

test("device: placement tiles, heat map and the labelled estimate", () => {
  const placed = buildDevice(fixture("placement_gcd_up5k.json"));
  assert.equal(placed.kind, "placed");
  assert.equal(placed.cols * placed.rows, placed.type.length);
  const cells = [...placed.cells.values()].reduce((a, c) => a + c.length, 0);
  assert.ok(cells > 100);
  assert.ok(Math.max(...placed.heat) <= 1 && Math.max(...placed.heat) > 0);
  assert.ok(placed.critical.length > 2, "critical path tile locations");
  const est = buildDevice(fixture("placement_ocr8_cnn_spartan6_estimate.json"));
  assert.equal(est.kind, "estimate");
  assert.equal(est.cells.size, 0, "an estimate has no individually placed cells");
  const logic = [...est.type].filter((t) => t === 0).length;
  const heat = [...est.heat].filter((_, i) => est.type[i] === 0).reduce((a, b) => a + b, 0);
  const u = fixture("placement_ocr8_cnn_spartan6_estimate.json").utilization.luts;
  assert.ok(Math.abs(heat / logic - u[0] / u[1]) < 0.01, "packed estimate matches the LUT fraction");
});

test("device: the service's ECP5 placement (iris on ulx3s_12f), with the placer's `raw` breakdown", () => {
  const p = fixture("placement_iris_12k.json");
  assert.ok(p.utilization.raw && !Array.isArray(p.utilization.raw), "the fixture has the raw breakdown");
  const m = buildDevice(p);
  assert.deepEqual([m.kind, m.name, m.cols, m.rows], ["placed", "12k", 73, 51]);
  // only [used, available] pairs reach the summary: the raw map (cell type -> pair) is not one
  assert.deepEqual(m.utilization, [["LUT", 3788, 24288], ["FF", 619, 24288], ["DSP", 8, 28], ["Block RAM", 2, 56]]);
  for (const [, used, total] of m.utilization) assert.ok(Number.isFinite(used) && Number.isFinite(total));
  const placed = [...m.cells.values()].flat();
  assert.ok(placed.some((c) => c.kind === "dsp") && placed.some((c) => c.kind === "io"));
  // the DSP and block RAM cells sit on tiles of their kind (the service marks them on an ECP5 grid)
  for (const c of placed.filter((c) => c.kind === "dsp" || c.kind === "ram")) assert.equal(TILE_TYPES[m.type[c.y * m.cols + c.x]], c.kind, `${c.type} at ${c.x},${c.y}`);
  // anything else that is not a pair is skipped too
  const odd = buildDevice({ ...p, utilization: { luts: [1, 2], ffs: null, io: [3], dsp: ["a", "b"], bram: { x: [1, 2] } } });
  assert.deepEqual(odd.utilization, [["LUT", 1, 2]]);
});

test("schematic: the service's ECP5 netlist of iris (LUT4, CCU2C, PFUMX, L6MUX21, TRELLIS_FF, MULT18X18D)", () => {
  const j = fixture("netlist_iris_ecp5.json");
  const s = buildSchematic(j.yosys, { source: j.source });
  assert.equal(s.family, "ecp5");
  const kinds = new Map<string, number>();
  for (const c of s.cells) kinds.set(c.kind, (kinds.get(c.kind) ?? 0) + 1);
  for (const k of ["lut", "carry", "ff", "mux", "dsp"]) assert.ok((kinds.get(k) ?? 0) > 0, `${k} cells (have ${[...kinds]})`);
  const v = buildView(schematicView(s, "source", "default"));
  assert.ok(v.nodeInfo.size > 3);
});
