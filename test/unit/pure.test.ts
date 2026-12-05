// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hussain Khan and contributors
import * as assert from "assert";
import * as fs from "fs";
import * as path from "path";
import { FpgaSession } from "../../src/fpgaSession";
import { buildTree, doctorSummary } from "../../src/sidebarModel";
import { ConfirmationState, MementoLike } from "../../src/confirm";
import { formatSummary } from "../../src/format";
import { commandLineSpec, compileOptions, verifyParams } from "../../src/settingsModel";
import { displayRun, missingForRun, runSpec } from "../../src/runModel";
import { LENS_COMMANDS, enableLensFor, enableableFunctions, findFunctions, functionAtLine, hardwareFunctions, lensesFor, lensLine, runLens, parseSignature, returnAnnotation } from "../../src/lensModel";
import { FALLBACK_RULES, confirmation, floatParams, openQuestions, parseAnswer, refusalModal, validateAnswer } from "../../src/enableModel";
import { InferSignatureResult } from "../../src/protocol";
import { parseSourceMap, sameFile } from "../../src/sourceMap";
import { buildSnippet } from "../../src/snippetText";
import { renderDoctor } from "../../src/doctorPanel.render";
import { ResultStore } from "../../src/store";
import { dataflowData, loadOutcome, panelContext, revealPath, verifyStepsFor, viewErrorText } from "../../src/viewModel";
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

  it("gives five lenses per function in the agreed order, plus a summary when known", () => {
    const [fn] = findFunctions("def mac(a, b):\n    return a\n");
    assert.deepStrictEqual(lensesFor(fn).map((l) => l.title), ["Compile", "Simulate", "View hardware", "View Verilog", "Prepare for FPGA"]);
    const withSummary = lensesFor(fn, "42 LUT · 1 DSP");
    assert.strictEqual(withSummary.length, 6);
    assert.ok(withSummary.every((l) => l.line === 0));
  });

  it("puts lenses only on functions that can be compiled for an FPGA", () => {
    const names = (t: string) => hardwareFunctions(t).map((f) => f.name);
    const host = [
      "from siliconize import UInt",
      "def add(a: UInt[8], b: UInt[8]) -> UInt[9]:\n    return a + b",
      "def bitstream():\n    pass",
      "def number(prompt: str) -> int | None:\n    pass",
      "def main() -> None:\n    pass",
      "def relu(x):\n    return x",
      "def test_add():\n    pass",
    ].join("\n\n");
    assert.deepStrictEqual(names(host), ["add"]);
    assert.deepStrictEqual(names("def blinky(led: Out[UInt[1]]):\n    pass\n"), ["blinky"], "a design on pins has no return");
    assert.deepStrictEqual(names("X = SFixed[4, 8]\nOUT: type = SFixed[8, 8]\ndef layer(a: X, b: X) -> tuple[OUT, OUT]:\n    pass\n"), ["layer"], "type aliases");
    assert.deepStrictEqual(names("def mac(a: int, b: int) -> int:\n    pass\ndef f(a: int, b) -> int:\n    pass\ndef g(a: float) -> float:\n    pass\n"), ["mac"]);
    assert.deepStrictEqual(names("def dot(\n    a: NDArray[np.int8, 4],\n    b: NDArray[np.int8, 4],\n) -> np.int32:\n    pass\n"), ["dot"], "a def over several lines");
    assert.strictEqual(returnAnnotation("def f(a) -> tuple[UInt[8], UInt[8]]:  # two results\n", 0), "tuple[UInt[8], UInt[8]]");
  });

  it("offers Enable for FPGA on the functions with parameters that are not hardware yet", () => {
    const names = (t: string) => enableableFunctions(t).map((f) => f.name);
    const text = [
      "from siliconize import UInt",
      "def ready(a: UInt[8], b: UInt[8]) -> UInt[9]:\n    return a + b",
      "def add(a, b):\n    return a + b",
      "def half(a: int, b: float):\n    return a",
      "def plain(a: int, b: int) -> int:\n    return a",
      "def main():\n    pass",
      "def _private(x):\n    pass",
      "def many(\n    a,\n    b,\n):\n    pass",
    ].join("\n\n");
    assert.deepStrictEqual(names(text), ["add", "half", "main", "many"], "a lens on every function that is not hardware, with or without parameters; none on hardware functions or helpers");
    const fixed = text.replace("def add(a, b):", "def add(a: UInt[8], b: UInt[8]) -> UInt[9]:");
    assert.deepStrictEqual(hardwareFunctions(fixed).map((f) => f.name), ["ready", "add", "plain"]);
    assert.ok(!names(fixed).includes("add"), "once annotated it is a hardware function and loses this lens");
    assert.deepStrictEqual(enableLensFor({ name: "add", line: 3 }), {
      line: 3, title: "Enable for FPGA", command: "siliconizeStudio.enableForFpga", tooltip: enableLensFor({ name: "add", line: 3 }).tooltip,
    });
  });

  it("reads the answer to a question about a range or a type", () => {
    assert.deepStrictEqual(parseAnswer("0..255"), { range: [0, 255] });
    assert.deepStrictEqual(parseAnswer(" -100 .. 100 "), { range: [-100, 100] });
    assert.deepStrictEqual(parseAnswer("3, 9"), { range: [3, 9] });
    assert.deepStrictEqual(parseAnswer("-5 to 5"), { range: [-5, 5] });
    for (const t of ["Float32", "UInt[8]", "SInt[ 16 ]", "bool", "BFloat16", "Array[SInt[8], 4]"]) {
      assert.strictEqual(parseAnswer(t), t);
      assert.strictEqual(validateAnswer(t), undefined);
    }
    for (const bad of ["", "9..1", "abc", "UInt[x]", "os.system('x')", "1..", "1.5..3"]) {
      assert.strictEqual(parseAnswer(bad), undefined, bad);
      assert.match(validateAnswer(bad) ?? "", /range of values/);
    }
  });

  it("describes what will be written, with the evidence of every type", () => {
    const r: InferSignatureResult = {
      ok: true, function: "axpy", line: 1, complete: true, signature: "def axpy(a: Float32, n: UInt[8]) -> Float32:", imports: ["Float32", "UInt"], edits: [],
      params: [
        { name: "a", annotation: null, type: "Float32", evidence: "2 observed calls, values 0.5..2", source: "observed", formats: ["Float32", "Float16"], needsInput: false },
        { name: "n", annotation: null, type: "UInt[8]", evidence: "assert at line 2", source: "assert", formats: null, needsInput: false },
      ],
      return: { type: "Float32", evidence: "a float result", source: "inferred", needsInput: false },
    };
    const c = confirmation(r);
    assert.strictEqual(c.message, "Add hardware annotations to axpy()?");
    assert.ok(c.detail.startsWith("def axpy(a: Float32, n: UInt[8]) -> Float32:\n\na: Float32  (2 observed calls, values 0.5..2)\nn: UInt[8]  (assert at line 2)\nreturn: Float32  (a float result)"), c.detail);
    assert.match(c.detail, /a guess from this run of your program/);
    assert.match(c.detail, /Python rounds in a 64-bit double/);
    assert.match(c.detail, /Adds: from siliconize import Float32, UInt$/);
    assert.deepStrictEqual(floatParams(r).map((p) => p.name), ["a"]);
    assert.deepStrictEqual(openQuestions(r), []);
    const open = { ...r, params: [{ ...r.params![1], needsInput: true, type: null }], return: { ...r.return!, needsInput: true } };
    assert.deepStrictEqual(openQuestions(open), ["n", "return"]);
    const refused = { ok: false, function: "ask", line: 7, reason: "input() reads from the keyboard" };
    const old = refusalModal(refused);
    assert.strictEqual(old.message, "ask() can't run on the FPGA");
    assert.strictEqual(old.detail, ["input() reads from the keyboard (line 7)", "", "A function can run on the FPGA when:", ...FALLBACK_RULES.map((x) => `- ${x}`)].join("\n"), "older services send no rules: the built-in list");
    assert.strictEqual(refusalModal({ ...refused, rules: ["Rule one.", "Rule two."] }).detail, "input() reads from the keyboard (line 7)\n\nA function can run on the FPGA when:\n- Rule one.\n- Rule two.");
  });

  it("puts a Run on FPGA lens at the top of a program", () => {
    assert.strictEqual(runLens("def f(a):\n    return a\n"), undefined, "a module of functions is not a program");
    for (const t of ["def f():\n    pass\n\nif __name__ == '__main__':\n    f()\n", 'if __name__ == "__main__":\n    pass\n', "@siliconize.hardware\ndef f(a):\n    pass\n", "@hardware(board='x')\ndef f(a):\n    pass\n", "@siliconize.hardware(board='x')\ndef f(a):\n    pass\n"]) {
      const l = runLens(t);
      assert.deepStrictEqual([l?.line, l?.title, l?.command], [0, "Run on FPGA", "siliconizeStudio.runProgram"], t);
    }
    assert.strictEqual(runLens("    if __name__ == '__main__':\n        pass\n"), undefined, "only a top-level block");
    assert.strictEqual(runLens("# @siliconize.hardware\ndef f(a):\n    pass\n"), undefined);
  });

  it("never offers a direct load from a lens", () => {
    const [fn] = findFunctions("def mac(a):\n    pass\n");
    const cmds = lensesFor(fn, "x").map((l) => l.command);
    assert.deepStrictEqual(Object.values(LENS_COMMANDS).sort(), [...new Set([...cmds, enableLensFor(fn).command, runLens("if __name__ == '__main__':\n    pass\n")!.command])].sort());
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

describe("the sidebar tree", () => {
  const python = [
    { uri: "file:///w/b.py", rel: "b.py", functions: [{ name: "gcd", line: 3, summary: "design: 42 LUT" }] },
    { uri: "file:///w/a.py", rel: "a.py", functions: [{ name: "blinky", line: 0 }, { name: "add", line: 9 }] },
  ];

  it("is empty (the welcome view) when the workspace has no design and no model", () => {
    assert.deepStrictEqual(buildTree({ python: [], models: [] }), []);
  });

  it("lists the Python files in order with their functions, then models, board, toolchain and environment", () => {
    const t = buildTree({ python, models: [{ uri: "file:///w/iris.onnx", rel: "iris.onnx" }], board: "icebreaker", toolchain: "all tools found" });
    assert.deepStrictEqual(t.map((n) => n.id), ["python", "models", "board", "toolchain", "environment"]);
    const files = t[0].children!;
    assert.deepStrictEqual(files.map((f) => f.label), ["a.py", "b.py"]);
    const fn = files[0].children![0];
    assert.deepStrictEqual([fn.kind, fn.name, fn.uri, fn.line], ["function", "blinky", "file:///w/a.py", 0]);
    assert.strictEqual(files[1].children![0].description, "design: 42 LUT");
    assert.deepStrictEqual([t[1].children![0].command, t[1].children![0].uri], ["siliconizeStudio.importModel", "file:///w/iris.onnx"]);
    assert.deepStrictEqual([t[2].description, t[2].command], ["icebreaker", "siliconizeStudio.selectBoard"]);
    assert.deepStrictEqual([t[3].description, t[3].command], ["all tools found", "siliconizeStudio.doctor"]);
    assert.deepStrictEqual(t[4].children!.map((c) => c.command), ["siliconizeStudio.setupEnvironment", "siliconizeStudio.upgradePackage"]);
  });

  it("only models: no Python section; no board: says so", () => {
    const t = buildTree({ python: [], models: [{ uri: "file:///w/m.tflite", rel: "m.tflite" }] });
    assert.deepStrictEqual(t.map((n) => n.id), ["models", "board", "toolchain", "environment"]);
    assert.match(t[1].description ?? "", /none selected/);
  });

  it("summarizes a toolchain check", () => {
    assert.strictEqual(doctorSummary({ tools: [{ name: "yosys", found: true }], features: [] }), "all tools found");
    assert.strictEqual(doctorSummary({ tools: [{ name: "yosys", title: "Yosys", found: false }, { name: "x", found: false }], features: [] }), "Yosys, x missing");
  });
});

describe("designs on pins in the hardware view", () => {
  const pins = { check: "pins" as const, board: "icebreaker", port: "sim", loaded: true, message: "Loaded. The design's pins are the observable result (e.g. the LED)." };

  it("the done state shows the service's message, without a vector comparison", async () => {
    assert.deepStrictEqual(loadOutcome(pins), { text: pins.message, ok: true, pins: true });
    const s = new FpgaSession();
    s.beginBuild();
    s.finishBuild(true, [{ step: "rtl", state: "pass" }, { step: "netlist", state: "pass" }]);
    await s.load(async () => loadOutcome(pins).text);
    assert.deepStrictEqual([s.state, s.detail], ["done", pins.message]);
  });

  it("a vector result is described as before", () => {
    const link = { retries: 0, crcErrors: 0, timeouts: 0, outOfStep: 0 };
    const o = loadOutcome({ board: "b", port: "p", matched: 5, total: 5, mismatches: [], callsPerSecond: 9, inFlight: 1, link, identity: null } as never);
    assert.deepStrictEqual(o, { text: "5/5 matched, 9 calls/s, link retries 0", ok: true, pins: false });
  });

  it("a cycle-level design is verified as RTL and netlist only; every step must still pass", () => {
    assert.deepStrictEqual(verifyStepsFor("cycle"), ["rtl", "netlist"]);
    assert.deepStrictEqual(verifyStepsFor("dataflow"), ["ir", "rtl", "netlist"]);
    const s = new FpgaSession();
    s.beginBuild();
    s.finishBuild(true, [{ step: "rtl", state: "pass" }, { step: "netlist", state: "notRun" }]);
    assert.ok(!s.canLoad());
  });
});

describe("what the extension contributes", () => {
  const pkg = JSON.parse(fs.readFileSync(path.resolve(__dirname, "../../../package.json"), "utf8"));
  const c = pkg.contributes;

  it("is version 0.4.0 with an activity bar container, its icon and the Hardware tree view", () => {
    assert.strictEqual(pkg.version, "0.4.0");
    const container = c.viewsContainers.activitybar[0];
    assert.strictEqual(container.id, "siliconize");
    const icon = fs.readFileSync(path.resolve(__dirname, "../../..", container.icon), "utf8");
    assert.match(icon, /width="24" height="24"/);
    assert.match(icon, /currentColor/);
    assert.doesNotMatch(icon, /#[0-9a-fA-F]{3,6}|rgb\(|fill="(?!none)/);
    assert.deepStrictEqual(c.views.siliconize.map((v: { id: string }) => v.id), ["siliconizeStudio.hardware"]);
    assert.ok(c.viewsWelcome.some((w: { view: string }) => w.view === "siliconizeStudio.hardware"));
  });

  it("has Prepare for FPGA in the title bar of Python files, and an inline action for each function", () => {
    const title = c.menus["editor/title"].find((m: { command: string }) => m.command === "siliconizeStudio.prepareForFpga");
    assert.strictEqual(title.when, "resourceLangId == python");
    assert.ok(c.commands.find((m: { command: string; icon?: string }) => m.command === "siliconizeStudio.prepareForFpga").icon);
    const inline = c.menus["view/item/context"].filter((m: { when: string }) => m.when.includes("siliconizeFunction")).map((m: { command: string }) => m.command);
    assert.deepStrictEqual(inline, ["siliconizeStudio.compile", "siliconizeStudio.viewHardware", "siliconizeStudio.prepareForFpga"]);
  });

  it("passes the Automatic lanes setting to the run command: nothing when on, --no-auto-lanes when off", () => {
    assert.deepStrictEqual(runSpec("py", "/a/b.py", "x").shellArgs, ["-m", "siliconize", "run", "--board", "x", "/a/b.py"]);
    assert.deepStrictEqual(runSpec("py", "/a/b.py", "x", "sim", undefined, true).shellArgs,
      ["-m", "siliconize", "run", "--board", "x", "--port", "sim", "/a/b.py"]);
    assert.deepStrictEqual(runSpec("py", "/a/b.py", "x", "sim", undefined, false).shellArgs,
      ["-m", "siliconize", "run", "--board", "x", "--port", "sim", "--no-auto-lanes", "/a/b.py"]);
    const c = JSON.parse(fs.readFileSync(path.resolve(__dirname, "../../../package.json"), "utf8")).contributes.configuration[0].properties["siliconizeStudio.autoLanes"];
    assert.strictEqual(c.default, true);
    assert.strictEqual(c.type, "boolean");
    assert.strictEqual(c.title, "Automatic lanes");
  });

  describe("settings that mirror the command-line switches", () => {
    const props = Object.assign({}, ...JSON.parse(fs.readFileSync(path.resolve(__dirname, "../../../package.json"), "utf8"))
      .contributes.configuration.map((c: { properties: object }) => c.properties));
    const defaults = (k: string) => props[`siliconizeStudio.${k}`]?.default;

    it("with the defaults sends the compile service nothing the command line would not and runs no extra check", () => {
      assert.deepStrictEqual(compileOptions(defaults), { board: null, clock: null, strict: false, autoLanes: true, lanes: null,
        multipliers: null, dividers: null, exampleArgs: null, exampleMargin: 0, examples: [] });
      assert.deepStrictEqual(verifyParams(defaults), { vectors: 1000, seed: 1, simulator: "auto" });
      assert.deepStrictEqual(commandLineSpec("py", "/a/b.py", "f", defaults).shellArgs, ["-m", "siliconize", "/a/b.py", "--top", "f"]);
    });

    it("turns every setting into its switch", () => {
      const set: Record<string, unknown> = { board: "icebreaker", clockMHz: 25, strict: true, autoLanes: false, lanes: 3,
        maxMultipliers: 2, maxDividers: 1, vectors: 50, seed: 7, simulator: "verilator", exampleArgs: "[(1, 2)]", examples: ["/e.py"],
        exampleMargin: 2, sim: true, vcd: true, lint: true, netlist: "yosys-ice40", prove: true, portability: true, synth: "ice40",
        timing: "ise", build: true, bundle: true, toolchain: ["yosys-nextpnr"], quick: true, leds: true, dumpIr: true };
      const args = commandLineSpec("py", "/a/b.py", "f", (k) => set[k]).shellArgs;
      const switches = args.filter((x) => x.startsWith("--"));
      assert.deepStrictEqual(switches.sort(), ["--board", "--build", "--bundle", "--clock", "--dump-ir", "--example-args",
        "--example-margin", "--examples", "--lanes", "--leds", "--lint", "--max-dividers", "--max-multipliers", "--netlist",
        "--no-auto-lanes", "--portability", "--prove", "--quick", "--seed", "--sim", "--simulator", "--strict", "--synth",
        "--timing", "--toolchain", "--top", "--vcd", "--vectors"]);
      assert.deepStrictEqual(compileOptions((k) => set[k]), { board: "icebreaker", clock: 25, strict: true, autoLanes: false,
        lanes: 3, multipliers: 2, dividers: 1, exampleArgs: "[(1, 2)]", exampleMargin: 2, examples: ["/e.py"] });
      assert.deepStrictEqual(verifyParams((k) => set[k]), { vectors: 50, seed: 7, simulator: "verilator", family: "yosys-ice40" });
    });

    it("describes every new setting in plain words", () => {
      for (const k of ["vectors", "lanes", "port", "exampleArgs", "prove"]) {
        assert.ok(props[`siliconizeStudio.${k}`].description.length > 40, k);
      }
    });
  });

  it("builds the run command without any shell quoting: the program and its arguments go to the terminal as they are", () => {
    const spec = runSpec("/home/u/.siliconize studio/venv/bin/python", "/work/my dir/it's a \"prog\".py", "icebreaker");
    assert.deepStrictEqual(spec.shellArgs, ["-m", "siliconize", "run", "--board", "icebreaker", "/work/my dir/it's a \"prog\".py"]);
    assert.strictEqual(spec.shellPath, "/home/u/.siliconize studio/venv/bin/python");
    assert.strictEqual(spec.cwd, "/work/my dir");
    assert.strictEqual(spec.name, "Siliconize: it's a \"prog\".py");
    assert.deepStrictEqual(runSpec("py", "/a/b.py", "x", "sim").shellArgs, ["-m", "siliconize", "run", "--board", "x", "--port", "sim", "/a/b.py"]);
    assert.strictEqual(displayRun(runSpec("py", "/a b/c.py", "x", "sim")), 'py -m siliconize run --board x --port sim "/a b/c.py"');
    assert.deepStrictEqual(runSpec("py", "/a/b.py", "x", undefined, "/bits/top.bin").shellArgs,
      ["-m", "siliconize", "run", "--board", "x", "--bitstream", "/bits/top.bin", "/a/b.py"]);
  });

  it("contributes Run on FPGA to the editor title run menu and the palette", () => {
    const c = JSON.parse(fs.readFileSync(path.resolve(__dirname, "../../../package.json"), "utf8")).contributes;
    const run = c.commands.find((m: { command: string }) => m.command === "siliconizeStudio.runProgram");
    assert.ok(run.icon && run.title === "Run on FPGA");
    assert.ok(c.commands.some((m: { command: string }) => m.command === "siliconizeStudio.runProgramSimulated"));
    assert.deepStrictEqual(c.menus["editor/title/run"].map((m: { command: string }) => m.command), ["siliconizeStudio.runProgram", "siliconizeStudio.runProgramWithBitstream", "siliconizeStudio.runProgramSimulated"]);
  });
  it("puts a function's lenses above its decorators", () => {
    const text = "import siliconize\n\n@siliconize.hardware\n@other\ndef f(a):\n    return a\n\ndef g(a):\n    return a\n";
    assert.strictEqual(lensLine(text, 4), 2);
    assert.strictEqual(lensLine(text, 7), 7);
  });
  it("names what a run on a board lacks: pip extras to install, vendor tools to install by hand", () => {
    const doctor = {
      tools: [
        { name: "pyserial", title: "pyserial", found: false, extra: "boards", install: 'pip install "siliconize[boards]"' },
        { name: "openfpgaloader", title: "openFPGALoader", found: false, extra: "boards" },
        { name: "nextpnr-ice40", title: "nextpnr-ice40", found: false, extra: "place" },
        { name: "ise", title: "Xilinx ISE", found: false, extra: null, install: "install ISE 14.7 or set ISE_IMAGE" },
      ],
      features: [
        { id: "boardLink", ok: false, missing: ["pyserial"] },
        { id: "boardLoad", ok: false, missing: ["pyserial", "openfpgaloader"] },
        { id: "bitstream.ice40", ok: false, missing: ["nextpnr-ice40"] },
        { id: "vendor.ise", ok: false, missing: ["ise"] },
        { id: "simulate", ok: false, missing: ["verilator|iverilog"] },
      ],
    };
    assert.deepStrictEqual(missingForRun(doctor, ["boardLink", "boardLoad", "bitstream.ice40"]), { extras: ["boards", "place"], manual: [] });
    assert.deepStrictEqual(missingForRun(doctor, ["boardLink", "vendor.ise"]),
      { extras: ["boards"], manual: [{ title: "Xilinx ISE", how: "install ISE 14.7 or set ISE_IMAGE" }] });
    assert.deepStrictEqual(missingForRun({ tools: [], features: [{ id: "boardLink", ok: true }] }, ["boardLink"]), { extras: [], manual: [] });
  });
});
