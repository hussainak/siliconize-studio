// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hussain Khan and contributors
import * as assert from "assert";
import { ConfirmationState, MementoLike } from "../../src/confirm";
import { formatSummary } from "../../src/format";
import { LENS_COMMANDS, findFunctions, functionAtLine, lensesFor, parseSignature } from "../../src/lensModel";
import { parseSourceMap, sameFile } from "../../src/sourceMap";
import { buildSnippet } from "../../src/snippetText";
import { renderDoctor } from "../../src/doctorPanel.render";
import { ResultStore } from "../../src/store";
import { dataflowData, panelContext, revealPath, viewErrorText } from "../../src/viewModel";
import { csp } from "../../src/webviewHtml";

class Mem implements MementoLike {
  data: Record<string, unknown> = {};
  get<T>(k: string) {
    return this.data[k] as T | undefined;
  }
  async update(k: string, v: unknown) {
    this.data[k] = v;
  }
}

describe("source map parser", () => {
  const v = [
    "module mac(...);",
    "  wire [15:0] t = a * b; // mac.py:13",
    "  assign y = t;  // SInt[16] in [0, 9]  // mac.py:14,15-16 util.py:7",
    "  wire q; // other.py:3",
    "  // plain comment",
  ].join("\n");

  it("maps Verilog lines to Python lines and back", () => {
    const m = parseSourceMap(v);
    assert.deepStrictEqual(m.byVerilogLine.get(1), [{ file: "mac.py", line: 13, endLine: 13 }]);
    assert.deepStrictEqual(m.byVerilogLine.get(2), [
      { file: "mac.py", line: 14, endLine: 14 },
      { file: "mac.py", line: 15, endLine: 16 },
      { file: "util.py", line: 7, endLine: 7 },
    ]);
    assert.deepStrictEqual(m.byPythonLine.get(13), [1]);
    assert.deepStrictEqual(m.byPythonLine.get(16), [2]);
    assert.strictEqual(m.byVerilogLine.has(4), false);
  });

  it("filters by file", () => {
    const m = parseSourceMap(v, (f) => sameFile(f, "/work/mac.py"));
    assert.strictEqual(m.byPythonLine.has(3), false);
    assert.ok(m.byPythonLine.has(14));
  });

  it("matches paths with the same base name", () => {
    assert.ok(sameFile("src/mac.py", "/w/src/mac.py"));
    assert.ok(!sameFile("a.py", "/w/b.py"));
    assert.ok(sameFile("C:\\w\\a.py", "C:/w/a.py"));
  });

  it("ignores code outside comments", () => {
    assert.strictEqual(parseSourceMap('wire x = "a.py:3";').byVerilogLine.size, 0);
  });
});

describe("confirmation state", () => {
  it("asks the first time per board and port, then not again", async () => {
    const c = new ConfirmationState(new Mem());
    assert.ok(c.needsConfirmation("b", "/dev/x", false));
    await c.remember("b", "/dev/x");
    assert.ok(!c.needsConfirmation("b", "/dev/x", false));
    assert.ok(c.needsConfirmation("b", "/dev/y", false), "another port asks again");
    assert.ok(c.needsConfirmation("other", "/dev/x", false), "another board asks again");
  });
  it("always asks before flash, even when confirmed", async () => {
    const c = new ConfirmationState(new Mem());
    await c.remember("b", "p");
    assert.ok(c.needsConfirmation("b", "p", true));
    assert.ok(c.isConfirmed("b", "p"), "flash does not change the RAM confirmation");
  });
  it("persists in the memento and can be cleared", async () => {
    const m = new Mem();
    await new ConfirmationState(m).remember("b", "p");
    const again = new ConfirmationState(m);
    assert.ok(again.isConfirmed("b", "p"));
    await again.clear();
    assert.ok(!again.isConfirmed("b", "p"));
  });
});

describe("CodeLens model", () => {
  const src = ['import x', '"""', "def inside_string(a):", '"""', "@deco", "def mac(a: int, b: int = 3):", "    return a", "", "def _private(a):", "    pass", "def  two(", "    a: SInt[8],", "    b: SInt[8]) -> SInt[16]:", "    return a * b", "class C:", "    def method(self): pass"].join("\n");

  it("finds top-level public defs only", () => {
    assert.deepStrictEqual(findFunctions(src).map((f) => f.name), ["mac", "two"]);
  });

  it("finds a def with extra spaces or a multi-line signature", () => {
    assert.deepStrictEqual(findFunctions("def  two(\n    a,\n    b):\n    pass\n"), [{ name: "two", line: 0 }]);
    const fns2 = findFunctions("def two(\n    a,\n    b):\n    pass\n");
    assert.deepStrictEqual(fns2, [{ name: "two", line: 0 }]);
  });

  it("gives four lenses per function in the agreed order, plus a summary when known", () => {
    const [fn] = findFunctions("def mac(a, b):\n    return a\n");
    assert.deepStrictEqual(lensesFor(fn).map((l) => l.title), ["Compile", "Simulate", "View hardware", "Prepare for FPGA"]);
    const withSummary = lensesFor(fn, "42 LUT · 1 DSP");
    assert.strictEqual(withSummary.length, 5);
    assert.ok(withSummary.every((l) => l.line === 0));
  });

  it("never offers a direct load from a lens", () => {
    const [fn] = findFunctions("def mac(a):\n    pass\n");
    const cmds = lensesFor(fn, "x").map((l) => l.command);
    assert.deepStrictEqual(Object.values(LENS_COMMANDS).sort(), [...new Set(cmds)].sort());
    for (const c of cmds) {
      assert.ok(!/load|flash|runOnFpga|runBoard/i.test(c), c);
    }
  });

  it("finds the function at a line", () => {
    const fns = findFunctions("def a(x):\n    pass\n\ndef b(y):\n    pass\n");
    assert.strictEqual(functionAtLine(fns, 1, 5)?.name, "a");
    assert.strictEqual(functionAtLine(fns, 4, 5)?.name, "b");
    assert.strictEqual(functionAtLine(fns, 0, 5)?.name, "a");
  });

  it("parses parameter names and annotations", () => {
    const text = "def f(a: SInt[8], b: tuple[int, int] = (1, 2), *args, c=3) -> int:\n    pass\n";
    assert.deepStrictEqual(parseSignature(text, 0), [
      { name: "a", annotation: "SInt[8]" },
      { name: "b", annotation: "tuple[int, int]" },
      { name: "c" },
    ]);
    assert.deepStrictEqual(parseSignature("def g(\n  x,\n  y: int,\n):\n  pass", 0).map((p) => p.name), ["x", "y"]);
  });
});

describe("summary text", () => {
  it("formats the figures", () => {
    assert.strictEqual(formatSummary({ luts: 42, dsp: 1, latencyCycles: [3, 3], clockMHz: 50, timingMet: true }), "design: 42 LUT · 1 DSP · 3 cycles · 50 MHz met");
    assert.strictEqual(formatSummary({ luts: 80, latencyCycles: [3, 19], clockMHz: 12.5, timingMet: false }, true), "(stale) design: 80 LUT · 3-19 cycles · 12.5 MHz NOT met");
    assert.strictEqual(formatSummary({ luts: 1, clockMHz: 50 }), "design: 1 LUT · 50 MHz not checked");
    assert.strictEqual(formatSummary(undefined), undefined);
    assert.strictEqual(formatSummary({}), undefined);
  });
});

describe("result store", () => {
  it("marks stale on edits and notifies", () => {
    const s = new ResultStore();
    const files: string[] = [];
    s.onDidChange((f) => files.push(f));
    s.set({ file: "/a.py", top: "f", docVersion: 1, result: { ok: true, diagnostics: [] }, stale: false });
    s.markStale("/a.py");
    assert.strictEqual(s.get("/a.py", "f")!.stale, true);
    s.markStale("/a.py");
    assert.deepStrictEqual(files, ["/a.py", "/a.py"]);
  });
});

describe("call snippet", () => {
  it("uses the device API and only inserts", () => {
    const t = buildSnippet({ file: "/w/dot.py", top: "dot", port: "COM3", params: ["a", "b"] });
    assert.match(t, /siliconize\.device\.open\("dot\.py", target="fpga", port="COM3"\)/);
    assert.match(t, /fpga\.dot\(a, b\)/);
    assert.doesNotMatch(t, /\/w\//);
  });
});

describe("hardware view data", () => {
  const board = {
    name: "icebreaker", title: "iCEBreaker", vendor: "lattice", family: "ice40", part: "iCE40UP5K-SG48", device: "up5k",
    clockHz: 12e6, baud: 1e6, flow: ["icestorm"], testedFlows: ["icestorm"], loader: "iceprog", hardwareTested: false,
  };

  it("builds the side panel context the view expects", () => {
    assert.deepStrictEqual(panelContext({ top: "mac" }), { top: "mac", build: { state: "notRun" } });
    const c = panelContext({
      top: "mac", board, port: "sim", build: { state: "ok", detail: "42 LUT" },
      verify: [{ step: "ir", state: "pass", detail: "1000 vectors" }, { step: "rtl", state: "running" }],
      fit: { device: "up5k", luts: 497, limit: 5280, enforced: false, fits: true, yosysLuts: 380, summary: "" },
    });
    assert.deepStrictEqual(c.board, { name: "icebreaker", title: "iCEBreaker", device: "up5k", port: "sim" });
    assert.deepStrictEqual(c.fit, { device: "up5k", luts: 497, limit: 5280, yosysLuts: 380 });
    assert.strictEqual(c.verify![1].state, "running");
    assert.strictEqual(c.timing, undefined);
    // the timing report of a build, once a load made one
    const timing = { fmaxMHz: 13.5, periodNs: 74.07, clockMHz: 12, met: true, estimated: false, source: "icestorm build, placed and routed" };
    assert.deepStrictEqual(panelContext({ top: "mac", board, timing }).timing, timing);
  });

  it("says why a view could not be made", () => {
    assert.strictEqual(viewErrorText("toolMissing", "nextpnr for ice40 not found"), "nextpnr for ice40 not found (see the toolchain check)");
    const failed = viewErrorText("toolFailed", "nextpnr-ice40 could not place the design on the device:\nERROR: Unable to find a placement location for cell 'x'");
    assert.ok(failed.startsWith("nextpnr-ice40 could not place the design on the device:\nERROR: Unable to find a placement location"));
    assert.match(failed, /the tool's own result/);
    assert.match(failed, /"Load onto FPGA" builds the design/);
    assert.doesNotMatch(failed, /toolchain check/);
    assert.strictEqual(viewErrorText(undefined, "synthesis failed"), "synthesis failed");
  });

  it("gives the dataflow view the graph and the schedule side by side", () => {
    const graph = { kind: "fsm", name: "gcd", nodes: [], inputs: [], outputs: [] };
    const schedule = { kind: "fsm", blocks: [], units: [], nodeCycle: {}, latency: { min: 2, max: 9 } };
    assert.deepStrictEqual(dataflowData(graph, schedule, "gcd", "/w/src/gcd.py"), { graph, schedule, top: "gcd", file: "gcd.py" });
  });

  it("resolves the file of a reveal next to the design", () => {
    assert.strictEqual(revealPath("gcd.py", "/w/src/gcd.py"), "/w/src/gcd.py");
    assert.strictEqual(revealPath("util.py", "/w/src/gcd.py"), "/w/src/util.py");
    assert.strictEqual(revealPath("/x/y.py", "/w/src/gcd.py"), "/x/y.py");
  });

  it("allows blob workers only where asked, and nothing remote", () => {
    assert.ok(!/worker-src/.test(csp("vscode-resource:", "n")));
    const c = csp("vscode-resource:", "n", true);
    assert.match(c, /worker-src blob:/);
    assert.match(c, /default-src 'none'/);
    assert.doesNotMatch(c, /unsafe|https?:/);
  });
});

describe("toolchain panel", () => {
  it("offers the extras of the missing tools once, and says either tool would do", () => {
    const html = renderDoctor({
      tools: [
        { name: "verilator", found: false, install: 'pip install "siliconize[sim]"' },
        { name: "iverilog", found: false, install: 'pip install "siliconize[sim]"' },
        { name: "ise", found: false, install: "install Xilinx ISE 14.7" },
        { name: "yosys", found: true, version: "0.40" },
      ],
      features: [
        { id: "simulate", title: "Simulation", ok: false, needs: ["verilator|iverilog"], missing: ["verilator|iverilog"] },
        { id: "vendor.ise", title: "ISE flow", ok: false, missing: ["ise"] },
        { id: "schematic", title: "Schematic view", ok: true, missing: [] },
      ],
    });
    assert.strictEqual(html.split('data-extras="sim"').length - 1, 1);
    assert.match(html, /verilator or iverilog/);
    assert.match(html, /install Xilinx ISE 14\.7/);
    assert.match(html, /Schematic view<\/td><td class="ok">ready/);
  });
});
