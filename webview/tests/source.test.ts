// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hussain Khan and contributors

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { analyseLine } from "../src/model/pyexpr";
import { GroupLabel, leavesOf, MAX_BLOCKS, schematicView, SchematicViewInput, unitVariable } from "../src/model/schematicView";
import { buildView } from "../src/model/view";
import { buildSchematic } from "../src/model/yosys";
import { fixture, fixtureNames, FIXTURES } from "./fixtures";
import { biggestBlock, loadSchematic, openView, topView } from "./views";

/** The built fixtures; the 19k-cell one is optional (make_fixtures.py --large). */
const LARGE = "netlist_fft32_loop_ice40.json";
const BIG = ["netlist_ocr8_cnn_ice40.json", ...(existsSync(join(FIXTURES, LARGE)) ? [LARGE] : [])];

const titles = (vi: SchematicViewInput, view: ReturnType<typeof buildView>) =>
  [...view.nodeInfo.values()].flatMap((i) => (i.kind === "group" ? [vi.groupLabels.get(i.ref)!] : []));

test("source map: every cell gets the Python lines it implements", () => {
  const j = fixture("netlist_gcd_ice40.json");
  assert.ok(j.source.verilog["gcd.v"].length > 10, "the fixture carries the source map of the generated Verilog");
  const s = buildSchematic(j.yosys, { source: j.source });
  const cells = s.cells.filter((c) => c.kind !== "port");
  assert.ok(cells.every((c) => c.path?.length), "every cell has a place in the source");
  for (const c of cells) for (const r of c.src) assert.equal(r.file, "gcd.py", `${c.id}: Python, not Verilog`);
  // `a -= b` (line 21) is `wire a_1 = a_q - b_q` in the Verilog: its carry chain maps to line 21
  const carry = cells.filter((c) => c.kind === "carry" && c.src[0]?.line === 21);
  assert.ok(carry.length >= 7, `${carry.length} carry cells on line 21`);
  assert.ok(carry.every((c) => c.vsrc?.[0]?.file === "gcd.v" && c.unit?.startsWith("a_1@")), "the Verilog statement is kept");
  // the flip-flops of a_q (a block of several statements in the Verilog) go by the name they drive
  const aq = cells.filter((c) => c.kind === "ff" && c.drives.includes("a_q"));
  assert.equal(aq.length, 8);
  assert.ok(aq.every((c) => c.src[0].line === 19 && c.path![c.path!.length - 1].text === "while a != b:"));
  assert.ok(aq.every((c) => c.path![0].kind === "scope" && c.path![0].title === "loop 19\u201323"), "inside the while loop");
  // the state register is the compiler's own: control, with no source line
  const state = cells.filter((c) => c.kind === "ff" && c.drives.includes("state"));
  assert.ok(state.length >= 1 && state.every((c) => c.path![0].kind === "control" && !c.src.length));
});

test("source map: lines inside called functions sit under the calling statement", () => {
  const s = loadSchematic("netlist_ocr8_cnn_ice40.json");
  const deep = s.cells.find((c) => (c.path?.filter((l) => l.kind === "line").length ?? 0) >= 2)!;
  assert.ok(deep, "a cell of a line inside a called function");
  const lines = deep.path!.filter((l) => l.kind === "line");
  assert.ok(lines[0].line! >= 168 && lines[0].line! <= 172, `outermost: the statement of the top function (line ${lines[0].line})`);
  assert.ok(lines[1].line! < 168, "then the line inside the called function");
  assert.equal(deep.src[0].line, lines[lines.length - 1].line, "a click reveals the innermost line");
});

test("grouping by Python source: gcd opens as its statements", () => {
  const s = loadSchematic("netlist_gcd_ice40.json");
  const { vi, view } = topView(s);
  const blocks = titles(vi, view).filter((l) => !l.array);
  const byTitle = new Map(blocks.map((l) => [l.title, l]));
  assert.deepEqual([...byTitle.keys()].sort(), ["control", "line 19", "line 21", "line 23"]);
  assert.equal(byTitle.get("line 21")!.text, "a -= b");
  assert.equal(byTitle.get("line 19")!.text, "while a != b:");
  assert.deepEqual(byTitle.get("line 21")!.line, { file: "gcd.py", line: 21 });
  assert.match(byTitle.get("line 21")!.summary, /\d+ carry/);
  // nothing but these blocks and the module ports
  assert.ok(view.graph.nodes.every((n) => n.id.startsWith("g:") || n.id.startsWith("port:")));
  // the view can be rebuilt as it opened (after a toggle, a highlight, ...)
  const again = buildView(schematicView(s, "source", new Set(), undefined, vi.opened));
  assert.deepEqual(again.graph.nodes.map((n) => n.id).sort(), view.graph.nodes.map((n) => n.id).sort());
});

test("a drawing that is small without grouping opens as its cells and buses", () => {
  for (const f of ["netlist_mac_ice40.json", "netlist_mac_xilinx.json", "netlist_add_ice40.json"]) {
    const { vi, view } = topView(loadSchematic(f));
    assert.ok(titles(vi, view).every((l) => l.array), `${f}: only buses are grouped`);
    assert.ok(view.graph.nodes.filter((n) => !n.pin).length <= MAX_BLOCKS, f);
  }
});

test("without a source map the blocks are Verilog lines, inside the module hierarchy", () => {
  const j = fixture("netlist_fir_generic.json");
  const s = buildSchematic(j.yosys);
  assert.ok(s.cells.every((c) => !c.path));
  const vi = schematicView(s, "source", new Set());
  assert.ok([...vi.groups.keys()].some((g) => g.startsWith("I:")), "module instances");
  assert.ok([...vi.groupLabels.values()].some((l) => /^fir\.v:\d+$/.test(l.title)), "Verilog line blocks");
});

for (const f of fixtureNames("netlist_")) {
  test(`no level of ${f} shows more than ${MAX_BLOCKS} blocks`, () => {
    const s = loadSchematic(f);
    const vi = schematicView(s, "source", new Set());
    const shown = new Map<string, number>();
    const bump = (k: string) => shown.set(k, (shown.get(k) ?? 0) + 1);
    for (const g of vi.groups.values()) if (!g.id.startsWith("P:")) bump(g.parent ?? "");
    for (const c of s.cells) if (c.kind !== "port") bump(vi.leafGroup.get(c.id) ?? "");
    for (const [g, n] of shown) {
      if (g.startsWith("A:")) continue; // a bus is one block, however many bits
      assert.ok(n <= MAX_BLOCKS, `${n} blocks in ${vi.groupLabels.get(g)?.title ?? "the top level"}`);
    }
    // every cell is in the tree exactly once
    const all = [...vi.groups.values()].filter((g) => !g.parent).flatMap((g) => leavesOf(vi, g.id));
    assert.equal(new Set(all).size, all.length);
  });
}

for (const f of BIG) {
  test(`${f} opens as a handful of Python statements, and so does each block`, () => {
    const s = loadSchematic(f);
    let v = topView(s);
    for (let depth = 0; depth < 4; depth++) {
      const blocks = v.view.graph.nodes.filter((n) => !n.id.startsWith("port:") && !n.id.startsWith("g:P:"));
      assert.ok(blocks.length >= 4 && blocks.length <= MAX_BLOCKS, `${blocks.length} blocks at depth ${depth}`);
      const labels = titles(v.vi, v.view).filter((l) => !l.array);
      assert.ok(depth > 0 || labels.length >= 4, "the top level shows blocks, not cells");
      if (depth === 0) {
        const lines = labels.filter((l) => /^(line|loop) \d+/.test(l.title));
        assert.ok(lines.length >= labels.length - 1, "all but the control block are Python lines");
        assert.ok(lines.every((l) => l.text && l.line?.file.endsWith(".py")), "labelled with the Python text");
      }
      // collapsed blocks bundle their wires: one bus per pair of blocks
      const pairs = new Set(v.view.graph.edges.map((e) => `${e.from}>${e.to}`));
      assert.equal(pairs.size, v.view.graph.edges.filter((e) => e.from.startsWith("g:") && e.to.startsWith("g:")).length + v.view.graph.edges.filter((e) => !(e.from.startsWith("g:") && e.to.startsWith("g:"))).map((e) => `${e.from}>${e.to}`).filter((p, i, a) => a.indexOf(p) === i).length);
      const g = biggestBlock(v);
      if (!g) break;
      v = openView(s, v, g);
    }
  });
}

test("the operations of a Python line", () => {
  const fft = analyseLine("yr[2 * i + 1] = SInt[13]((dr * wr - di * wi + (1 << (Q))) >> (Q + 1))");
  assert.equal(fft.kind, "assign");
  assert.deepEqual(fft.targets.map((t) => [t.name, t.target]), [["yr", "yr[2 * i + 1]"]]);
  assert.deepEqual(fft.mul, ["dr * wr", "di * wi"]);
  assert.deepEqual(fft.add, ["dr * wr - di * wi + (1 << (Q))"]);
  assert.ok(fft.plus && fft.minus && !fft.accumulate);
  assert.deepEqual(fft.convert, [{ text: "SInt[13](…)", word: "wrap" }]);
  // a tuple assignment pairs each target with its value
  const sub = analyseLine("dr, di = ar - br, ai - bi");
  assert.deepEqual(sub.targets.map((t) => `${t.target} ${t.op} ${t.value}`), ["dr = ar - br", "di = ai - bi"]);
  assert.ok(sub.minus && !sub.plus);
  // sums that feed their own target
  assert.ok(analyseLine("acc += w[i] * x[i]").accumulate);
  assert.ok(analyseLine("acc = acc + COEF(c) * t  # exact").accumulate);
  assert.deepEqual(analyseLine("acc = acc + COEF(c) * t").mul, ["COEF(c) * t"]);
  // conditions, conversions that cost logic, choices
  assert.deepEqual(analyseLine("while a != b:").compare, ["a != b"]);
  assert.deepEqual(analyseLine("yield SFixed[2, 15](acc)").convert, [{ text: "SFixed[2, 15](…)", word: "round" }]);
  assert.equal(analyseLine("return saturate(acc if acc > 0 else 0, UFixed[4, 4])").convert[0].word, "saturate");
  const clamp = analyseLine("acc = min(max((acc * mults[ch] + (1 << (shift - 1))) >> shift, lo), hi)");
  assert.deepEqual(clamp.mul, ["acc * mults[ch]"]);
  assert.equal(clamp.select.length >= 1, true);
  // products with a number, index arithmetic and shift amounts are not datapath
  const idx = analyseLine("y[2 * i] = x[3 * i + 1] << (n - 1)");
  assert.deepEqual([idx.mul, idx.add], [[], []]);
  // what is not an expression does no harm
  for (const t of ["def f(a: UInt[8]) -> UInt[8]:", "for i in range(n // 2):", "", "x = [", "@decorator", "else:"]) assert.ok(analyseLine(t));
  assert.equal(unitVariable("dr_p0_8@120"), "dr");
  assert.equal(unitVariable("xr_0_q"), "xr");
  assert.equal(unitVariable("mul14_p"), "mul14");
  assert.equal(unitVariable("n449_p0"), "n449");
});

test("the parts of a Python line are named after what the line computes there", () => {
  const cache = new Map<string, GroupLabel[]>();
  const titlesBelow = (file: string, depth: number) => cache.get(file) ?? (cache.set(file, below(file, depth)), cache.get(file)!);
  const below = (file: string, depth: number) => {
    const s = loadSchematic(file);
    const out: GroupLabel[] = [];
    const seen = new Set<string>();
    const walk = (v: ReturnType<typeof topView>, d: number) => {
      for (const info of v.view.nodeInfo.values()) {
        if (info.kind !== "group" || seen.has(info.ref)) continue;
        seen.add(info.ref);
        const l = v.vi.groupLabels.get(info.ref)!;
        if (l.array) continue;
        if (d > 0) out.push(l);
        if (d < depth && info.leafCount > MAX_BLOCKS) walk(openView(s, v, info.ref), d + 1);
      }
    };
    walk(topView(s), 0);
    return out;
  };
  const named = (ls: GroupLabel[], title: RegExp, text: RegExp) =>
    assert.ok(ls.some((l) => title.test(l.title) && text.test(l.text ?? "")), `${title} ${text}: ${[...new Set(ls.map((l) => `${l.title} | ${l.text}`))].slice(0, 16).join("; ")}`);
  for (const f of BIG) {
    const ls = titlesBelow(f, 2);
    assert.ok(ls.length > 20, `${f}: ${ls.length} parts`);
    // no numbered stages or parts, no bare Verilog names
    const bad = ls.filter((l) => /^(stage|part) \d+ of \d+$/.test(l.title) || /^(n\d+|\w+_p\d+(_\d+)?|\w+_q(_\d+)?)( \(|$)/.test(l.title));
    assert.deepEqual(bad.map((l) => l.title), [], f);
    // parts with the same name are numbered; every part still leads to its line
    assert.ok(ls.some((l) => /\(\d+ of \d+\)$/.test(l.title)), f);
    assert.ok(ls.every((l) => !l.line || l.line.file.endsWith(".py")), f);
  }
  const ocr = titlesBelow("netlist_ocr8_cnn_ice40.json", 2);
  named(ocr, /^multiply/, /^acc \* mults\[ch\]$/);
  named(ocr, /^add/, /^acc \* mults\[ch\] \+ \(1 << \(shift - 1\)\)$/);
  named(ocr, /^compare/, /^xs\[i\] > best$/);
  named(ocr, /^(x|best|ch|r)\b.* register/, /^for t in range/);
  if (BIG.includes(LARGE)) {
    const fft = titlesBelow(LARGE, 2);
    named(fft, /^multiply/, /^dr \* w[ri], di \* w[ri]$/);
    named(fft, /^add, subtract/, /dr \* wr - di \* wi/);
    named(fft, /^d[ri]\b/, /d[ri] = a[ri] - b[ri]/);
    named(fft, /^register/, /y[ri]\[2 \* i \+ 1\]/);
  }
  const fir = titlesBelow("netlist_fir_ice40.json", 2);
  assert.ok(fir.some((l) => /^accumulate/.test(l.title) && /acc \+ COEF\(c\) \* t/.test(l.text ?? "")), fir.map((l) => l.title).join("; "));
  assert.ok(fir.some((l) => /^SFixed\[2, 15\]\(…\) round/.test(l.title)), fir.map((l) => l.title).join("; "));
  const gcd = titlesBelow("netlist_gcd_ecp5.json", 3);
  assert.ok(gcd.some((l) => /^[ab] register/.test(l.title)) && gcd.some((l) => /^compare/.test(l.title) && l.text === "a != b"), gcd.map((l) => l.title).join("; "));
});
