// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hussain Khan and contributors
//
// The extension's client against the REAL service (`python -m siliconize serve` of this checkout):
// every method the extension calls, with the shapes of docs/SERVICE_PROTOCOL.md, and the results
// run through the code of the hardware view that consumes them (webview/src/model).
//
// Python: $SILICONIZE_PYTHON, else the checkout's .venv, else python3. Nothing here opens a serial
// port: the only board is the simulated one (port "sim").
import * as assert from "assert";
import { execFileSync } from "child_process";
import * as fs from "fs";
import * as path from "path";
import { renderDoctor } from "../../src/doctorPanel.render";
import { confirmation, floatParams, openQuestions, refusalModal } from "../../src/enableModel";
import { FpgaSession, LoadNotAllowedError } from "../../src/fpgaSession";
import { formatSummary } from "../../src/format";
import { buildImportParams } from "../../src/modelFiles";
import { renderReport } from "../../src/modelReport";
import { CompileResult, RpcError, VerifyStepNotification, NOTIFY_VERIFY_STEP } from "../../src/protocol";
import { ServiceClient } from "../../src/serviceClient";
import { parseSourceMap } from "../../src/sourceMap";
import { dataflowData, loadOutcome, panelContext, verifyStepsFor, viewErrorText } from "../../src/viewModel";
import { DataflowData, dataflowView, scheduleChart } from "../../webview/src/model/dataflow";
import { PlacementData, buildDevice } from "../../webview/src/model/device";
import { timingView } from "../../webview/src/model/timing";
import { SourceMapData } from "../../webview/src/model/source";
import { YosysJson, buildSchematic } from "../../webview/src/model/yosys";
import { loadGate, parseToWebview } from "../../webview/src/protocol";

const STUDIO = path.resolve(__dirname, "../../..");
const REPO = path.resolve(STUDIO, "..");
const venv = path.join(REPO, ".venv", "bin", "python");
const PYTHON = process.env.SILICONIZE_PYTHON || (fs.existsSync(venv) ? venv : "python3");
const ENV = { PYTHONPATH: REPO };
const WORK = path.join(STUDIO, "out", `service-test-${process.pid}`);
const example = (name: string) => path.join(REPO, "examples", name);

describe("the extension's client against the real siliconize service", function () {
  this.timeout(600000);
  let client: ServiceClient;
  const log: string[] = [];
  const compiled = new Map<string, CompileResult>();

  /** Compile an example as the extension does: the buffer text, the top function, the board option. */
  async function compile(file: string, top: string, board?: string): Promise<CompileResult & { inputHash: string }> {
    const key = `${file}|${top}|${board}`;
    if (!compiled.has(key)) {
      const r = await client.request("compile", { file, text: fs.readFileSync(file, "utf8"), version: 1, top, options: { board: board ?? null, clock: null, strict: false } });
      assert.ok(r.ok && r.inputHash, JSON.stringify(r.diagnostics));
      compiled.set(key, r);
    }
    return compiled.get(key) as CompileResult & { inputHash: string };
  }

  before(() => {
    fs.mkdirSync(WORK, { recursive: true });
    client = new ServiceClient(
      () => ({ command: PYTHON, args: ["-m", "siliconize", "serve", "--cache-dir", path.join(WORK, "cache")], cwd: REPO, env: ENV }),
      { info: (l) => log.push(l) },
      REPO,
    );
  });
  after(() => {
    client.stop();
    fs.rmSync(WORK, { recursive: true, force: true });
  });

  it("initialize: the protocol version and every method the extension calls", async () => {
    const info = await client.start();
    assert.strictEqual(info.protocol, 1);
    assert.match(info.version, /^\d+\.\d+/);
    for (const m of ["compile", "ir_graph", "schedule", "netlist_json", "placement", "fit", "simulate", "verify", "boards", "run_board", "try_call", "import_model", "infer_signature", "doctor", "shutdown"]) {
      assert.ok(info.methods.includes(m), `the service has no ${m}`);
    }
    assert.ok("yosys" in info.tools && "verilator" in info.tools);
  });

  it("compile: summary, signature, and the generated Verilog with its Python lines", async () => {
    const r = await compile(example("gcd.py"), "gcd", "icebreaker");
    assert.strictEqual(r.kind, "dataflow");
    assert.strictEqual(r.version, 1);
    assert.match(formatSummary(r.summary) ?? "", /design: \d+ LUT · \d+ DSP · \d+-\d+ cycles · 12 MHz met/);
    assert.deepStrictEqual(r.signature?.inputs, [{ name: "a", type: "UInt[8]" }, { name: "b", type: "UInt[8]" }]);
    assert.deepStrictEqual(r.functions?.map((f) => [f.name, f.ref?.line]), [["gcd", 14]]);
    const verilog = fs.readFileSync(r.verilog!.design, "utf8");
    assert.match(verilog, /module gcd/);
    const map = parseSourceMap(verilog, (f) => f === "gcd.py");
    assert.ok((map.byPythonLine.get(21) ?? []).length >= 1, "line 21 (a -= b) is in the Verilog");
    const again = await client.request("compile", { file: example("gcd.py"), text: fs.readFileSync(example("gcd.py"), "utf8"), version: 2, top: "gcd", options: { board: "icebreaker" } });
    assert.ok(again.cached && again.inputHash === r.inputHash && again.version === 2);
  });

  it("compile: a program that does not compile is a result with diagnostics, not an error", async () => {
    const text = "from siliconize import UInt\n\n\ndef f(a: UInt[4]) -> UInt[4]:\n    return a / 2\n";
    const r = await client.request("compile", { file: path.join(WORK, "bad.py"), text, version: 1, top: "f" });
    assert.strictEqual(r.ok, false);
    const d = r.diagnostics[0];
    assert.deepStrictEqual([d.severity, d.code, d.ref?.line, d.ref?.file], ["error", "compileError", 5, path.join(WORK, "bad.py")]);
  });

  it("errors: kinds by name", async () => {
    const kind = (p: Promise<unknown>) => p.then(() => "no error", (e) => (e instanceof RpcError ? e.kind : String(e)));
    assert.strictEqual(await kind(client.request("ir_graph", { inputHash: "0".repeat(32) })), "stale");
    assert.strictEqual(await kind(client.request("compile", { file: example("gcd.py"), options: { nonsense: 1 } as never })), "invalidParams");
    assert.strictEqual(await kind((client as unknown as { request(m: string, p: unknown): Promise<unknown> }).request("no_such_method", {})), "methodNotFound");
    const r = await compile(example("gcd.py"), "gcd");
    assert.strictEqual(await kind(client.request("fit", { inputHash: r.inputHash })), "invalidParams"); // fit needs options.board
    assert.strictEqual(await kind(client.request("run_board", { inputHash: r.inputHash, port: "sim" })), "invalidParams");
  });

  it("ir_graph + schedule: the dataflow view's {graph, schedule}, a loop with its registers", async () => {
    const r = await compile(example("gcd.py"), "gcd", "icebreaker");
    const graph = await client.request("ir_graph", { inputHash: r.inputHash, top: "gcd" });
    const schedule = await client.request("schedule", { inputHash: r.inputHash });
    assert.ok(graph.nodes.some((n) => n.op === "sub" && n.refs?.[0]?.line === 21 && n.refs[0].file === "gcd.py"));
    const data = dataflowData(graph, schedule, "gcd", example("gcd.py")) as DataflowData;
    assert.ok(parseToWebview({ type: "show", view: "dataflow", data, focus: true }));
    const loop = schedule.blocks.find((b) => b.kind === "loop")!;
    assert.deepStrictEqual([loop.loopKind, loop.line], ["while", 19]);
    const view = dataflowView(data);
    const group = view.groupInfo.get("B" + loop.id)!;
    assert.match(group.title, /while loop at line 19/);
    // the loop's registers, the operations of its body, and the output port are drawn; registers have feedback
    const inLoop = [...view.leafGroup].filter(([, g]) => g === "B" + loop.id).map(([leaf]) => leaf);
    assert.ok(inLoop.length >= 6, inLoop.join());
    const regs = view.leaves.filter((l) => l.state);
    assert.strictEqual(regs.length, 2);
    assert.ok(regs.every((reg) => view.edges.filter((e) => e.to === reg.id).length === 2), "a register is loaded on entry and after an iteration");
    assert.ok(view.leaves.some((l) => l.pin === "last"), "the output port");
    const chart = scheduleChart(data);
    assert.ok(chart.rows.some((row) => row.label === "iter 0") && chart.notes.some((n) => /latency \d+–[\d,]+ cycles/.test(n)));
  });

  it("schedule: the initiation interval of a pipelined loop (modulo scheduling)", async () => {
    const file = path.join(REPO, "tests", "modulo_programs.py");
    const r = await client.request("compile", { file, top: "dot", options: { clock: 100 } });
    assert.ok(r.ok && r.inputHash, JSON.stringify(r.diagnostics));
    const schedule = await client.request("schedule", { inputHash: r.inputHash });
    const loop = schedule.blocks.find((b) => b.kind === "loop")!;
    assert.deepStrictEqual([loop.ii, loop.cyclesPerIteration], [1, 2]);
    const data = dataflowData(await client.request("ir_graph", { inputHash: r.inputHash }), schedule, "dot", file) as DataflowData;
    assert.match(dataflowView(data).groupInfo.get("B" + loop.id)!.summary, /2 cycles\/iteration · II 1/);
    assert.ok(scheduleChart(data).notes.some((n) => /a new iteration starts every 1 cycle, 2 cycles each: iterations overlap/.test(n)));
  });

  it("netlist_json: the schematic's netlist with the source map that groups it by Python line", async () => {
    const r = await compile(example("gcd.py"), "gcd");
    const n = await client.request("netlist_json", { inputHash: r.inputHash, family: "ice40" });
    assert.deepStrictEqual([n.family, n.top], ["ice40", "gcd"]);
    assert.ok(parseToWebview({ type: "show", view: "schematic", data: n }));
    const source = n.source as SourceMapData;
    assert.ok(source.verilog["gcd.v"].length > 10 && source.python["gcd.py"].scopes.some((s) => s.kind === "while" && s.line === 19));
    assert.strictEqual(source.python["gcd.py"].lines["21"], "a -= b");
    // what the view does with it: every cell gets a place in the Python source
    const s = buildSchematic(n.yosys as YosysJson, { source });
    const cells = s.cells.filter((c) => c.kind !== "port");
    assert.ok(cells.length > 50 && cells.every((c) => c.path?.length), "every cell has a place in the source");
    for (const c of cells) for (const ref of c.src) assert.strictEqual(ref.file, "gcd.py", `${c.id}: Python, not Verilog`);
    const lines = [...new Set(cells.flatMap((c) => c.src.map((x) => x.line)))].sort((x, y) => x - y);
    for (const line of [19, 21, 23]) assert.ok(lines.includes(line), `cells on line ${line} (have ${lines})`);
    // `a -= b` (line 21) is `wire a_1 = a_q - b_q` in the Verilog: its carry chain maps to line 21
    const carry = cells.filter((c) => c.kind === "carry" && c.src[0]?.line === 21);
    assert.ok(carry.length >= 7 && carry.every((c) => c.vsrc?.[0]?.file === "gcd.v" && c.unit?.startsWith("a_1@")), `${carry.length} carry cells on line 21`);
    // the flip-flops of a_q go by the name they drive: inside the while loop
    const aq = cells.filter((c) => c.kind === "ff" && c.drives.includes("a_q"));
    assert.strictEqual(aq.length, 8);
    assert.ok(aq.every((c) => c.src[0].line === 19 && c.path![0].kind === "scope" && /^loop 19/.test(c.path![0].title)));
    assert.ok(cells.some((c) => c.path![0].kind === "control"), "the state machine is the compiler's own");
  });

  it("netlist_json: the board's family by default, and the design as scheduled for the board's clock", async () => {
    const r = await compile(example("gcd.py"), "gcd", "icebreaker");
    const n = await client.request("netlist_json", { inputHash: r.inputHash });
    assert.strictEqual(n.family, "ice40");
    const s = buildSchematic(n.yosys as YosysJson, { source: n.source as SourceMapData });
    const cells = s.cells.filter((c) => c.kind !== "port");
    assert.ok(cells.length > 50 && cells.every((c) => c.path?.length));
    const lines = new Set(cells.flatMap((c) => c.src.map((x) => x.line)));
    for (const line of [19, 21, 23]) assert.ok(lines.has(line), `cells on line ${line}`);
    // scheduled and estimated with the delay model of the board's family, and the estimate says it is one
    assert.deepStrictEqual([r.summary?.family, r.summary?.timingModel], ["ice40", "ice40 model"]);
    assert.match(fs.readFileSync(r.verilog!.design, "utf8"), /schedule: clock 12 MHz \(83\.33 ns, ice40\)/);
    assert.deepStrictEqual([n.timing?.estimated, n.timing?.source, n.timing?.clockMHz], [true, "ice40 model", 12]);
    const t = timingView(n as never)!;
    assert.match(t.text, /^estimated Fmax [\d.]+ MHz, meets 12 MHz$/);
  });

  it("placement: a placed design on an iCE40 board, as the device view takes it", async () => {
    const r = await compile(example("gcd.py"), "gcd", "icebreaker");
    const p = await client.request("placement", { inputHash: r.inputHash });
    assert.deepStrictEqual([p.kind, p.family, p.device.name], ["placed", "ice40", "up5k"]);
    assert.ok(parseToWebview({ type: "show", view: "device", data: p }));
    const data = p as unknown as PlacementData;
    const m = buildDevice(data);
    assert.deepStrictEqual([m.kind, m.name, m.cols, m.rows], ["placed", "up5k", 26, 32]);
    const placed = [...m.cells.values()].flat();
    assert.ok(placed.length > 50 && placed.some((c) => c.kind === "carry") && placed.some((c) => c.kind === "io"));
    assert.ok(placed.some((c) => c.refs?.[0]?.file === "gcd.py"), "cells lead back to Python lines");
    assert.ok(m.utilization.some(([name, used, of]) => name === "LUT" && used > 0 && of === 5280));
    // the placer's `raw` breakdown (cell type -> pair) is not a resource line of the summary
    assert.ok(data.utilization?.raw && m.utilization.every(([, used, of]) => Number.isFinite(used) && Number.isFinite(of)));
    assert.match(data.placer ?? "", /nextpnr-ice40/);
    // it is the board design that was placed (what is built and loaded), and the placer's timing is preferred
    assert.strictEqual(p.scope, "board");
    const n = await client.request("netlist_json", { inputHash: r.inputHash });
    const t = timingView(n as never, data)!;
    assert.deepStrictEqual([t.estimated, t.clockMHz, t.fmaxMHz], [false, 12, p.timing?.fmaxMHz]);
    assert.match(t.source ?? "", /nextpnr-ice40, placed, not routed/);
  });

  it("placement: a design with more ports than the package has pins is placed as the board design; alone, the placer's refusal is a toolFailed", async () => {
    const wide = path.join(WORK, "wide.py");
    fs.writeFileSync(wide, "from siliconize import UInt\n\n\ndef wide(a: UInt[32], b: UInt[32], c: UInt[32]) -> UInt[34]:\n    return a + b + c\n");
    const r = await compile(wide, "wide", "icebreaker");
    const p = await client.request("placement", { inputHash: r.inputHash });
    assert.deepStrictEqual([p.kind, p.scope, p.device.name], ["placed", "board", "up5k"]);
    const bare = await compile(wide, "wide");
    await assert.rejects(client.request("placement", { inputHash: bare.inputHash, device: "up5k" }), (e: unknown) => {
      assert.ok(e instanceof RpcError && e.kind === "toolFailed", String(e));
      assert.match(e.message, /nextpnr-ice40 could not place the design[^]*ERROR: Unable to find a placement location/);
      assert.match(viewErrorText(e.kind, e.message), /the tool's own result/);
      return true;
    });
  });

  it("placement + fit: an estimate, labelled as one, where no open placer exists", async () => {
    const r = await compile(example("gcd.py"), "gcd", "mojo_v3");
    const p = await client.request("placement", { inputHash: r.inputHash });
    assert.deepStrictEqual([p.kind, p.device.name], ["estimate", "xc6slx9"]);
    const m = buildDevice(p as unknown as PlacementData);
    assert.ok(m.cols > 10 && m.rows > 10 && m.heat.some((h) => h > 0) && m.cells.size === 0);
    const fit = await client.request("fit", { inputHash: r.inputHash });
    assert.deepStrictEqual([fit.device, fit.limit, fit.enforced, fit.fits], ["xc6slx9", 5720, true, true]);
    assert.ok(fit.yosysLuts > 0 && fit.luts > fit.yosysLuts);
    const ctx = panelContext({ top: "gcd", fit });
    assert.deepStrictEqual(ctx.fit, { device: "xc6slx9", luts: fit.luts, limit: 5720, yosysLuts: fit.yosysLuts });
  });

  it("simulate: the testbench against the Python golden vectors", async () => {
    const r = await compile(example("gcd.py"), "gcd", "icebreaker");
    const s = await client.request("simulate", { inputHash: r.inputHash, vectors: 200 });
    assert.ok(s.ok, s.log);
    assert.ok((s.vectors ?? 0) >= 200 && s.mismatches.length === 0 && /PASS/.test(s.summary));
  });

  it("verify, then the gate: Load onto FPGA only after every step passed; run_board on the simulated board", async () => {
    const r = await compile(example("gcd.py"), "gcd", "icebreaker");
    const session = new FpgaSession();
    let runs = 0;
    const load = () =>
      session.load(async () => {
        runs++;
        const run = await client.request("run_board", { inputHash: r.inputHash, port: "sim", build: true, limit: 200 });
        assert.ok(run.check !== "pins");
        assert.deepStrictEqual([run.board, run.port, run.matched, run.total], ["icebreaker", "sim", 200, 200]);
        assert.deepStrictEqual([run.link.retries, run.link.crcErrors, run.link.timeouts, run.link.outOfStep], [0, 0, 0, 0]);
        assert.ok(run.identity?.matches && run.callsPerSecond > 0);
        return `${run.matched}/${run.total}`;
      });
    await assert.rejects(load(), LoadNotAllowedError);
    session.beginBuild();
    await assert.rejects(load(), LoadNotAllowedError);
    const seen: VerifyStepNotification[] = [];
    const sub = client.onNotification(NOTIFY_VERIFY_STEP, (p) => seen.push(p as VerifyStepNotification));
    const v = await client.request("verify", { inputHash: r.inputHash, steps: ["ir", "rtl", "netlist"], vectors: 300, seed: 1 });
    sub.dispose();
    assert.deepStrictEqual(v.steps.map((s) => [s.step, s.state]), [["ir", "pass"], ["rtl", "pass"], ["netlist", "pass"]], JSON.stringify(v.steps));
    assert.ok(v.ok && v.allRan);
    assert.deepStrictEqual(seen.map((s) => [s.step, s.state]), v.steps.map((s) => [s.step, s.state]));
    assert.strictEqual(runs, 0, "nothing reached the board before the verification");
    // the view's own gate agrees with the extension's
    const ctx = panelContext({ top: "gcd", board: (await client.request("boards", undefined)).find((b) => b.name === "icebreaker"), build: { state: "ok" }, verify: v.steps });
    assert.ok(parseToWebview({ type: "context", data: ctx }));
    session.finishBuild(true, v.steps);
    assert.ok(session.canLoad() && loadGate(ctx, session.state).enabled);
    await load();
    assert.deepStrictEqual([session.state, session.detail, runs], ["done", "200/200", 1]);
  });

  it("a design on pins (blinky): verified as RTL and netlist, and run_board on the simulated board only answers the pins result", async () => {
    const r = await compile(example("blinky.py"), "blinky", "icebreaker");
    assert.strictEqual(r.kind, "cycle");
    const v = await client.request("verify", { inputHash: r.inputHash, steps: verifyStepsFor(r.kind), vectors: 50 });
    assert.deepStrictEqual(v.steps.map((s) => [s.step, s.state]), [["rtl", "pass"], ["netlist", "pass"]], JSON.stringify(v.steps));
    const run = await client.request("run_board", { inputHash: r.inputHash, port: "sim", build: true });
    assert.ok(run.check === "pins");
    assert.deepStrictEqual([run.board, run.port, run.loaded], ["icebreaker", "sim", false]);
    assert.match(run.message, /pins are the observable result/);
    const session = new FpgaSession();
    session.beginBuild();
    session.finishBuild(true, v.steps);
    await session.load(async () => loadOutcome(run).text);
    assert.deepStrictEqual([session.state, session.detail], ["done", run.message]);
  });

  it("verify: a step that cannot run is notRun, and keeps the gate closed", async () => {
    const r = await compile(example("gcd.py"), "gcd", "icebreaker");
    const v = await client.request("verify", { inputHash: r.inputHash, steps: ["ir", "board"], vectors: 50 });
    assert.deepStrictEqual(v.steps.map((s) => [s.step, s.state]), [["ir", "pass"], ["board", "notRun"]]);
    assert.ok(v.ok && !v.allRan);
    const session = new FpgaSession();
    session.beginBuild();
    session.finishBuild(true, v.steps);
    assert.ok(!session.canLoad());
    assert.match(session.detail, /board not run/);
  });

  it("try_call: one call and a batch on the simulation, and on the simulated board", async () => {
    const r = await compile(example("gcd.py"), "gcd", "icebreaker");
    const one = await client.request("try_call", { inputHash: r.inputHash, target: "sim", args: [84, 36] });
    assert.deepStrictEqual([one.python, one.target, one.match], [12, 12, true]);
    const batch = await client.request("try_call", { inputHash: r.inputHash, target: "sim", random: 500, seed: 1 });
    assert.deepStrictEqual([batch.matched, batch.total], [500, 500]);
    const board = await client.request("try_call", { inputHash: r.inputHash, target: "fpga", port: "sim", random: 50, seed: 1 });
    assert.deepStrictEqual([board.matched, board.total, board.link?.retries], [50, 50, 0]);
    await assert.rejects(client.request("try_call", { inputHash: r.inputHash, target: "sim", args: [84, 3000] }), (e: unknown) => e instanceof RpcError && e.kind === "invalidParams");
  });

  it("boards and doctor", async () => {
    const boards = await client.request("boards", undefined);
    const ice = boards.find((b) => b.name === "icebreaker")!;
    assert.deepStrictEqual([ice.family, ice.vendor, ice.clockHz, ice.flow.includes("icestorm")], ["ice40", "lattice", 12000000, true]);
    assert.strictEqual(boards.find((b) => b.name === "mojo_v3")?.device, "xc6slx9");
    const d = await client.request("doctor", undefined);
    assert.ok(d.tools.some((t) => t.name === "yosys" && t.found) && d.features.some((f) => f.id === "compile" && f.ok));
    const html = renderDoctor(d);
    assert.match(html, /<td>yosys<\/td><td class="ok">found/);
    assert.ok(d.features.every((f) => f.title && html.includes(f.title.replace(/&/g, "&#38;").split(/[<>"']/)[0])));
  });

  it("import_model: an ONNX file to an int8 Python module that compiles", async () => {
    // calibration rows in the ranges of the model's four inputs (iris measurements, cm)
    const calib = path.join(WORK, "calib.npy");
    execFileSync(PYTHON, ["-c", "import sys, numpy as np; r = np.random.default_rng(1); np.save(sys.argv[1], (r.random((120, 4)) * [3.6, 2.4, 5.9, 2.4] + [4.3, 2.0, 1.0, 0.1]).astype('float32'))", calib]);
    const built = buildImportParams({ model: path.join(REPO, "examples", "ml", "iris.onnx"), out: path.join(WORK, "iris_fpga.py"), calib });
    assert.ok(built.ok);
    const r = await client.request("import_model", built.params);
    assert.deepStrictEqual([r.module, r.top], [path.join(WORK, "iris_fpga.py"), "iris_fpga"]);
    assert.ok(r.report.inputs === 120 && r.report.agreement > 0.8 && r.report.layers.length >= 1, JSON.stringify(r.report));
    assert.match(fs.readFileSync(r.module, "utf8"), /def iris_fpga\(/);
    const html = renderReport(r);
    assert.match(html, /iris_fpga\.py/);
    assert.match(html, /not measured \(no labels given\)/);
    const c = await client.request("compile", { file: r.module, top: r.top });
    assert.ok(c.ok, JSON.stringify(c.diagnostics));
    // a weight-only file never reaches the service; the service refuses a missing calibration file
    assert.ok(!buildImportParams({ model: "w.safetensors", out: "o.py", calib }).ok);
    await assert.rejects(client.request("import_model", { ...built.params, calib: path.join(WORK, "missing.npy") }), (e: unknown) => e instanceof RpcError && e.kind === "invalidParams");
  });

  it("infer_signature: the interactive example, observed calls and floats, as the Enable for FPGA command asks", async () => {
    const interactive = [
      "def add(a, b):", "    return a + b", "", "", "def read_number(prompt):", "    while True:", "        try:", "            n = int(input(prompt))",
      "        except ValueError:", "            print('Not a whole number')", "            continue", "        if 0 <= n <= 255:", "            return n", "", "",
      "def main():", "    a = read_number('a: ')", "    b = read_number('b: ')", "    print('Sum:', add(a, b))", "", "", "if __name__ == '__main__':", "    main()", "",
    ].join("\n");
    const file = path.join(WORK, "interactive.py");
    const ask = (fn: string, given?: Record<string, unknown>, text = interactive, f = file) =>
      client.request("infer_signature", { file: f, function: fn, text, version: 3, ...(given ? { given: given as never } : {}) });
    const started = Date.now();
    const first = await ask("add");
    assert.ok(Date.now() - started < 15000, "input() reached the end of the input at once");
    assert.ok(first.ok && !first.complete && first.version === 3);
    assert.deepStrictEqual(openQuestions(first), ["a", "b"]);
    const done = await ask("add", { a: { range: [0, 255] }, b: { range: [0, 255] } });
    assert.strictEqual(done.signature, "def add(a: UInt[8], b: UInt[8]) -> UInt[9]:");
    assert.deepStrictEqual(done.imports, ["UInt"]);
    assert.match(confirmation(done).detail, /^def add\(a: UInt\[8\], b: UInt\[8\]\) -> UInt\[9\]:\n\na: UInt\[8\]  \(range 0\.\.255 given by you\)/);
    const refused = await ask("read_number");
    assert.ok(!refused.ok);
    assert.match(refusalModal(refused).detail, /^input\(\) reads the keyboard; hardware has no keyboard, screen or files, and cannot do that \(line 8\)\n\nA function can run on the FPGA when:\n- /);
    const scale = await ask("scale", undefined, "def scale(a, b):\n    return a * 3 - b\n\n\nif __name__ == '__main__':\n    scale(3, 7)\n    scale(200, -5)\n", path.join(WORK, "scale.py"));
    assert.strictEqual(scale.signature, "def scale(a: UInt[8], b: SInt[4]) -> SInt[11]:");
    const axpy = await ask("axpy", undefined, "def axpy(a, x, y):\n    return a * x + y\n\n\nif __name__ == '__main__':\n    axpy(2.0, 1.5, 0.25)\n", path.join(WORK, "axpy.py"));
    assert.strictEqual(axpy.signature, "def axpy(a: Float32, x: Float32, y: Float32) -> Float32:");
    assert.deepStrictEqual(floatParams(axpy).map((p) => p.name), ["a", "x", "y"]);
    const half = await ask("axpy", { a: { format: "Float16" }, x: { format: "Float16" }, y: { format: "Float16" } }, "def axpy(a, x, y):\n    return a * x + y\n\n\nif __name__ == '__main__':\n    axpy(2.0, 1.5, 0.25)\n", path.join(WORK, "axpy.py"));
    assert.strictEqual(half.signature, "def axpy(a: Float16, x: Float16, y: Float16) -> Float16:");
    await assert.rejects(ask("nope"), (e: unknown) => e instanceof RpcError && e.kind === "invalidParams");
  });

  it("cancellation: $/cancelRequest ends the request with `cancelled`; the service carries on", async () => {
    const text = fs.readFileSync(example("gcd.py"), "utf8").replace(/UInt\[8\]/g, "UInt[10]");
    const r = await client.request("compile", { file: path.join(WORK, "gcd10.py"), text, top: "gcd" });
    assert.ok(r.ok && r.inputHash, JSON.stringify(r.diagnostics));
    let fire = () => {};
    const token = { isCancellationRequested: false, onCancellationRequested: (l: () => void) => ((fire = l), { dispose() {} }) };
    const p = client.request("verify", { inputHash: r.inputHash, steps: ["rtl", "netlist"], vectors: 5000 }, token);
    setTimeout(() => ((token.isCancellationRequested = true), fire()), 300);
    await assert.rejects(p, (e: unknown) => e instanceof RpcError && e.kind === "cancelled");
    assert.ok((await client.request("boards", undefined)).length > 3);
  });
});
