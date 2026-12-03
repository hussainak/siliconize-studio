// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hussain Khan and contributors
//
// A fake siliconize service: JSON-RPC 2.0 over stdio with Content-Length framing.
// It answers with the shapes of docs/SERVICE_PROTOCOL.md (the real service is driven by test/service).
// Behaviour switches (environment): FAKE_VERIFY_FAIL=1 makes the netlist step fail.
"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");

const CODES = { methodNotFound: -32601, invalidParams: -32602, toolMissing: -32002, stale: -32003, cancelled: -32800 };
const received = [];
let buf = Buffer.alloc(0);

function send(msg) {
  const body = Buffer.from(JSON.stringify(Object.assign({ jsonrpc: "2.0" }, msg)), "utf8");
  process.stdout.write(Buffer.concat([Buffer.from("Content-Length: " + body.length + "\r\n\r\n"), body]));
}
const ok = (id, result) => send({ id, result });
const err = (id, kind, message, data) => send({ id, error: { code: CODES[kind], message, data: Object.assign({ kind }, data) } });
const tool = { siliconize: "0.1.0", protocol: 1 };

// The generated files live in the service's own directory, as with the real service.
const cache = fs.mkdtempSync(path.join(os.tmpdir(), "fake-siliconize-"));
process.on("exit", () => fs.rmSync(cache, { recursive: true, force: true }));

function compile(id, p) {
  if (/BAD/.test(p.text)) {
    return ok(id, {
      ok: false, inputHash: "bad", top: p.top, cached: false, version: p.version, tool,
      diagnostics: [{ severity: "error", code: "compileError", message: "unsupported statement", ref: { file: p.file, line: 2, col: 4, endLine: 2, endCol: 9 } }],
    });
  }
  const name = path.basename(p.file);
  const design = path.join(cache, p.top + ".v");
  fs.writeFileSync(design, [
    "module " + p.top + " (input signed [7:0] a, input signed [7:0] b, output signed [15:0] y);",
    "  wire signed [15:0] t = a * b;  // " + name + ":2",
    "  assign y = t;  // " + name + ":2-3",
    "endmodule",
  ].join("\n"));
  ok(id, {
    ok: true, top: p.top, inputHash: "h" + p.version, kind: "dataflow", cached: false, version: p.version, tool,
    diagnostics: [{ severity: "warning", code: "unproven", message: "range is UNPROVEN", ref: { file: p.file, line: 1, col: 0, endLine: 1, endCol: 0 } }],
    summary: { luts: 42, dsp: 1, ffs: 20, latencyCycles: [3, 3], clockMHz: 50, fmaxMHz: 381, timingMet: true, family: "ice40", resourceSource: "yosys synth ice40" },
    signature: { inputs: [{ name: "a", type: "SInt[8]" }, { name: "b", type: "SInt[8]" }], outputs: [{ name: "result", type: "SInt[16]" }] },
    functions: [{ name: p.top, ref: { file: p.file, line: 1, col: 0, endLine: 2, endCol: 16 } }],
    verilog: { design, testbench: path.join(cache, "tb_" + p.top + ".v"), directory: cache },
  });
}

// Optional: "--log FILE" appends every received method name to FILE (used by the integration test).
const logIdx = process.argv.indexOf("--log");
const logFile = logIdx > 0 ? process.argv[logIdx + 1] : undefined;

function handle(m) {
  received.push(m.method);
  if (logFile) { fs.appendFileSync(logFile, m.method + "\n"); }
  const p = m.params || {};
  const answer = (r) => ok(m.id, Object.assign({ inputHash: p.inputHash, tool, cached: false }, r));
  const design = ["ir_graph", "schedule", "netlist_json", "placement", "fit", "simulate", "verify", "run_board", "try_call"];
  if (design.includes(m.method) && typeof p.inputHash !== "string") {
    return err(m.id, "invalidParams", "give inputHash (from compile) or file");
  }
  switch (m.method) {
    case "initialize":
      if (p.protocol !== 1) { return err(m.id, "invalidParams", "protocol " + p.protocol + " is not supported", { protocol: 1, version: "0.1.0" }); }
      return ok(m.id, { version: "0.1.0", protocol: 1, tools: { yosys: "0.40" }, cacheDir: cache, methods: [] });
    case "compile": return compile(m.id, p);
    case "ir_graph":
      return answer({
        kind: "comb", name: "mac", family: "ice40", inputs: [], outputs: [], critical: null,
        nodes: [{ id: 5, op: "mul", args: [2, 3], lo: -16256, hi: 16384, width: 16, signed: true, refs: [{ file: "sample.py", line: 2 }], delayNs: 4.2, unit: null }],
      });
    case "schedule": return answer({ kind: "comb", blocks: [], units: [], nodeCycle: {}, latency: { min: 1, max: 1 } });
    case "netlist_json": return answer({ family: "ice40", top: "mac", yosys: { modules: {} }, source: null, critical: null });
    case "placement": return answer({ kind: "estimate", family: "ice40", device: { name: "up5k", cols: 2, rows: 2 }, utilization: {} });
    case "fit": return answer({ device: "up5k", luts: 497, limit: 5280, enforced: false, fits: true, yosysLuts: 380, summary: "497 of 5280 LUTs" });
    case "simulate": return answer({ ok: true, summary: "PASS", vectors: 1000, exhaustive: false, mismatches: [], log: "" });
    case "verify": {
      const steps = (p.steps || ["ir", "rtl", "netlist"]).map((s) => ({
        step: s, state: process.env.FAKE_VERIFY_FAIL && s === "netlist" ? "fail" : "pass", detail: "1000 vectors", vectorsRun: 1000, durationMs: 1,
      }));
      steps.forEach((s) => send({ method: "verify/step", params: { id: m.id, step: s.step, state: s.state, detail: s.detail } }));
      return answer({ ok: steps.every((s) => s.state !== "fail"), allRan: true, steps });
    }
    case "boards":
      return ok(m.id, [{
        name: "icebreaker", title: "iCEBreaker", vendor: "lattice", family: "ice40", part: "iCE40UP5K-SG48", device: "up5k",
        clockHz: 12000000, baud: 1000000, flow: ["icestorm"], testedFlows: ["icestorm"], loader: "iceprog", hardwareTested: false,
      }]);
    case "run_board":
      if (typeof p.port !== "string") { return err(m.id, "invalidParams", "this method needs `port`"); }
      return answer({
        board: "icebreaker", port: p.port, matched: 4096, total: 4096, mismatches: [], callsPerSecond: 1980, inFlight: 64,
        link: { retries: 0, crcErrors: 0, timeouts: 0, outOfStep: 0, portErrors: 0, resyncs: 0, boardCrcErrors: 0 },
        identity: { top: "mac", designHash: "13e8c7bd0b78c3d0", matches: true },
      });
    case "infer_signature":
      // Refusals only: "ask" (a service with the rules), "old" (an older service without them); any other function: no such method.
      if (p.function !== "ask" && p.function !== "old") { return err(m.id, "methodNotFound", "unknown method " + m.method); }
      return answer(Object.assign({ ok: false, function: p.function, line: 1, reason: "input() reads from the keyboard, which hardware cannot do" },
        p.function === "ask" ? { rules: ["Rule A of the service.", "Rule B of the service."] } : {}));
    case "try_call": return answer({ python: 32, target: 32, match: true, ms: 0.5, link: null });
    case "import_model":
      return ok(m.id, { module: p.out, top: "net_fpga", tool, report: { layers: ["Dense(4 -> 3)"], inputs: 64, agreement: 0.99, floatAccuracy: 0.967, intAccuracy: 0.96 } });
    case "doctor":
      return ok(m.id, {
        siliconize: "0.1.0", python: "3.12.1",
        tools: [{ name: "yosys", title: "Yosys", found: false, version: null, path: null, how: null, extra: "synth", install: 'pip install "siliconize[synth]"' }],
        features: [{ id: "schematic", title: "Schematic view, resource counts, fit estimate", ok: false, needs: ["yosys"], missing: ["yosys"], install: ['pip install "siliconize[synth]"'] }],
      });
    // test helpers
    case "test/received": return ok(m.id, received.slice());
    case "test/slow": return; // never answers: used for cancellation
    case "test/crash": return process.exit(3);
    case "test/toolMissing": return err(m.id, "toolMissing", "yosys not found", { tool: "yosys", feature: "schematic", install: 'pip install "siliconize[synth]"' });
    case "$/cancelRequest": received.push("cancel:" + p.id); return;
    default:
      if (m.method === "test/unicode") { return ok(m.id, { text: "größe \u2603 \ud83d\ude00" }); }
      if (m.id !== undefined) { err(m.id, "methodNotFound", "unknown method " + m.method); }
  }
}

process.stdin.on("data", (d) => {
  buf = Buffer.concat([buf, d]);
  for (;;) {
    const end = buf.indexOf("\r\n\r\n");
    if (end < 0) { return; }
    const len = Number(/content-length:\s*(\d+)/i.exec(buf.subarray(0, end).toString("ascii"))[1]);
    if (buf.length < end + 4 + len) { return; }
    const body = buf.subarray(end + 4, end + 4 + len).toString("utf8");
    buf = buf.subarray(end + 4 + len);
    handle(JSON.parse(body));
  }
});
