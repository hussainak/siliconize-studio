// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hussain Khan and contributors

import assert from "node:assert/strict";
import { test } from "node:test";
import { buildDevice } from "../src/model/device";
import { Controller, describeError, FromWebview, loadGate, parseToWebview, PanelContext, ViewSink } from "../src/protocol";
import { fixture } from "./fixtures";

function rig(show: ViewSink["show"] = () => {}) {
  const sent: FromWebview[] = [];
  const calls: [string, ...unknown[]][] = [];
  const sink: ViewSink = {
    show: (v, d, f) => (calls.push(["show", v, d, f]), show(v, d, f)),
    theme: (k) => calls.push(["theme", k]),
    context: (c) => calls.push(["context", c]),
    loadState: (s, d) => calls.push(["loadState", s, d]),
    highlight: (f, l) => calls.push(["highlight", f, l]),
    error: (m, v) => calls.push(["error", m, v]),
    failed: (m, v) => calls.push(["failed", m, v]),
  };
  const c = new Controller({ postMessage: (m) => sent.push(m) }, sink);
  return { c, sent, calls };
}

const VERIFIED: PanelContext = {
  board: { name: "icebreaker", port: "/dev/ttyUSB1" },
  build: { state: "ok" },
  verify: [{ step: "ir", state: "pass" }, { step: "rtl", state: "pass" }, { step: "netlist", state: "pass" }, { step: "board", state: "notRun" }],
};

test("parse: valid messages", () => {
  assert.deepEqual(parseToWebview({ type: "show", view: "schematic", data: { yosys: {} } }), { type: "show", view: "schematic", data: { yosys: {} } });
  assert.deepEqual(parseToWebview({ type: "theme" }), { type: "theme" });
  assert.deepEqual(parseToWebview({ type: "theme", kind: "dark" }), { type: "theme", kind: "dark" });
  assert.deepEqual(parseToWebview({ type: "loadState", state: "done", detail: "ok" }), { type: "loadState", state: "done", detail: "ok" });
  assert.deepEqual(parseToWebview({ type: "highlight", file: "a.py", line: 3 }), { type: "highlight", file: "a.py", line: 3 });
  assert.deepEqual(parseToWebview({ type: "show", view: "device", data: {}, focus: true }), { type: "show", view: "device", data: {}, focus: true });
  assert.deepEqual(parseToWebview({ type: "error", message: "yosys not found" }), { type: "error", message: "yosys not found" });
  assert.deepEqual(parseToWebview({ type: "error", view: "device", message: "m" }), { type: "error", view: "device", message: "m" });
});

test("parse: malformed messages are ignored", () => {
  for (const m of [null, 1, "show", [], {}, { type: "show", view: "nope", data: {} }, { type: "show", view: "device" },
    { type: "theme", kind: "neon" }, { type: "loadState", state: "flying" }, { type: "highlight", file: 1, line: 2 }, { type: "unknown" },
    { type: "error" }, { type: "error", view: "nope", message: "m" }]) {
    assert.equal(parseToWebview(m), null, JSON.stringify(m));
  }
});

test("controller: ready, dispatch and reveal", () => {
  const { c, sent, calls } = rig();
  c.ready();
  assert.deepEqual(sent, [{ type: "ready" }]);
  assert.equal(c.handle({ type: "show", view: "device", data: { kind: "placed" } }), true);
  assert.equal(c.handle({ type: "bogus" }), false);
  c.handle({ type: "theme", kind: "light" });
  c.handle({ type: "highlight", file: "gcd.py", line: 19 });
  c.handle({ type: "show", view: "dataflow", data: {}, focus: true });
  c.handle({ type: "error", view: "schematic", message: "yosys not found" });
  assert.deepEqual(calls.map((x) => x[0]), ["show", "theme", "highlight", "show", "error"]);
  assert.deepEqual(calls[4], ["error", "yosys not found", "schematic"]);
  c.reveal("gcd.v", 37, 28);
  c.reveal("gcd.v", 0); // ignored: lines are 1-based
  c.reveal("", 5); // ignored: no file
  assert.deepEqual(sent.slice(1), [{ type: "reveal", file: "gcd.v", line: 37, col: 28 }]);
});

test("controller: a view that throws gets its error message, never a blank page; later messages still arrive", () => {
  // the real case: the device view of iris on an ECP5 (ulx3s_12f) once threw while drawing the summary
  // (`utilization.raw` read as a [used, available] pair) and left a grey canvas over every view
  const { c, calls } = rig((view, data) => {
    if (view === "device") buildDevice(data as never).utilization.forEach(([, used, total]) => used.toLocaleString() + total.toLocaleString());
    if (view === "dataflow") throw new TypeError("Cannot read properties of undefined (reading 'nodes')");
  });
  assert.equal(c.handle({ type: "show", view: "device", data: fixture("placement_iris_12k.json") }), true);
  assert.equal(c.handle({ type: "show", view: "dataflow", data: {} }), true);
  assert.equal(c.handle({ type: "theme", kind: "dark" }), true);
  assert.deepEqual(calls.map((x) => x[0]), ["show", "show", "failed", "theme"]);
  assert.deepEqual(calls[2], ["failed", "TypeError: Cannot read properties of undefined (reading 'nodes')", "dataflow"]);
});

test("describeError: one readable line whatever was thrown", () => {
  assert.equal(describeError(new TypeError("x is undefined")), "TypeError: x is undefined");
  assert.equal(describeError(new Error("layout failed")), "layout failed");
  assert.equal(describeError("worker died"), "worker died");
  assert.equal(describeError({ code: 3 }), '{"code":3}');
  assert.equal(describeError(undefined), "undefined");
});

test("load button: disabled until build and verification passed, with the reason", () => {
  assert.equal(loadGate({}, "idle").reason, "no board selected");
  assert.equal(loadGate({ ...VERIFIED, build: { state: "notRun" } }, "idle").reason, "build not run");
  assert.equal(loadGate({ ...VERIFIED, build: { state: "fail" } }, "idle").reason, "build failed");
  const failed = { ...VERIFIED, verify: [{ step: "rtl", state: "pass" as const }, { step: "netlist", state: "fail" as const }] };
  assert.equal(loadGate(failed, "idle").reason, "verification failed: netlist");
  const open = { ...VERIFIED, verify: [{ step: "rtl", state: "pass" as const }, { step: "netlist", state: "notRun" as const }] };
  assert.equal(loadGate(open, "idle").enabled, false);
  assert.match(loadGate(open, "idle").reason!, /not verified yet: netlist/);
  assert.equal(loadGate({ ...VERIFIED, verify: [] }, "idle").reason, "verification not run");
  assert.equal(loadGate(VERIFIED, "idle").enabled, true, "the board step itself is not required");
  assert.equal(loadGate(VERIFIED, "building").enabled, false);
  assert.equal(loadGate(VERIFIED, "loading").label, "Loading…");
  assert.equal(loadGate(VERIFIED, "done").label, "Load again");
});

test("load request goes out only when allowed", () => {
  const { c, sent } = rig();
  assert.equal(c.requestLoad(), false);
  c.handle({ type: "context", data: VERIFIED });
  assert.equal(c.requestLoad(), true);
  assert.deepEqual(sent.at(-1), { type: "load", board: "icebreaker", port: "/dev/ttyUSB1" });
  c.handle({ type: "loadState", state: "loading" });
  assert.equal(c.requestLoad(), false, "not while loading");
  c.handle({ type: "loadState", state: "error", detail: "no answer" });
  assert.equal(c.requestLoad(), true, "retry after an error");
  c.handle({ type: "context", data: { ...VERIFIED, board: { name: "mojo_v3", port: null } } });
  c.requestLoad();
  assert.deepEqual(sent.at(-1), { type: "load", board: "mojo_v3" }, "the port is optional");
  c.openVerilog();
  assert.deepEqual(sent.at(-1), { type: "openVerilog" }, "View Verilog needs no board");
});
