// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hussain Khan and contributors

import assert from "node:assert/strict";
import { test } from "node:test";
import { buildDevice } from "../src/model/device";
import { ESTIMATE_MARGIN, timingView, timingVerdict } from "../src/model/timing";
import { fixture } from "./fixtures";

// What `siliconize serve` answered for a design compiled for an ECP5 board (scripts/make_service_fixtures.py).
const NETLIST = "netlist_iris_ecp5.json";
const PLACEMENT = "placement_iris_12k.json";

const estimate = (fmaxMHz: number, clockMHz: number | null = 12) => ({ timing: { fmaxMHz, periodNs: 1000 / fmaxMHz, clockMHz, met: clockMHz ? fmaxMHz >= clockMHz : null, estimated: true, source: "ice40 model, not calibrated" } });
const placed = (fmaxMHz: number, clockMHz = 12) => ({ timing: { fmaxMHz, periodNs: 1000 / fmaxMHz, clockMHz, met: fmaxMHz >= clockMHz, estimated: false, source: "nextpnr-ice40, placed, not routed" } });

test("the service's placement for a board is the board design, with the placer's timing", () => {
  const p = fixture(PLACEMENT);
  assert.equal(p.scope, "board");
  assert.deepEqual([p.timing.estimated, p.timing.clockMHz], [false, 25]);
  const d = buildDevice(p);
  assert.equal([...d.cells.values()].reduce((a, c) => a + c.length, 0), p.cells.length, "every placed cell is on the grid");
});

test("timing: the placer's report is preferred to the delay model's estimate", () => {
  const t = timingView(fixture(NETLIST), fixture(PLACEMENT))!;
  assert.equal(t.estimated, false);
  assert.equal(t.fmaxMHz, fixture(PLACEMENT).timing.fmaxMHz);
  assert.equal(t.state, "met");
  assert.match(t.source!, /nextpnr-ecp5, placed, not routed/);
  assert.match(t.text, /^Fmax [\d.]+ MHz, meets 25 MHz$/);
  // the build's report (routed) is preferred to both
  const b = timingView(fixture(NETLIST), fixture(PLACEMENT), { fmaxMHz: 80, clockMHz: 25, met: true, estimated: false, source: "trellis build, placed and routed" })!;
  assert.deepEqual([b.fmaxMHz, b.source], [80, "trellis build, placed and routed"]);
});

test("timing: an estimate is labelled, and is a failure only beyond its margin and without a tool's report", () => {
  const only = timingView(fixture(NETLIST))!;
  assert.equal(only.estimated, true);
  assert.match(only.text, /^estimated Fmax [\d.]+ MHz, meets 25 MHz$/);
  assert.equal(timingVerdict(only), "25 MHz: met (estimate)");

  // the case that started this: an estimate slower than the clock, and the placer's report that meets it
  const slow = estimate(1000 / 111.4);
  assert.equal(timingView(slow)!.state, "fail");
  assert.match(timingView(slow)!.text, /^estimated Fmax 9 MHz, below the 12 MHz clock$/);
  assert.equal(timingVerdict(timingView(slow)!), "12 MHz: probably not met (estimate)");
  const real = timingView(slow, placed(13.5))!;
  assert.deepEqual([real.state, real.estimated, real.text], ["met", false, "Fmax 13.5 MHz, meets 12 MHz"]);

  // within the margin: not a failure
  const near = timingView(estimate(12 / (1 + ESTIMATE_MARGIN / 2)))!;
  assert.equal(near.state, "marginal");
  assert.equal(timingVerdict(near), "12 MHz: within the estimate's margin");
  // a tool's report below the clock is a failure, whatever the estimate says
  const bad = timingView(estimate(20), placed(10))!;
  assert.deepEqual([bad.state, bad.text, timingVerdict(bad)], ["fail", "Fmax 10 MHz, below the 12 MHz clock", "12 MHz: NOT met"]);
  // no clock: a figure, no verdict
  assert.deepEqual([timingView(estimate(50, null))!.state, timingView(estimate(50, null))!.text], ["unknown", "estimated Fmax 50 MHz"]);
});

test("timing: a path through the dataflow graph is not a clock period", () => {
  // the service's `critical` (the longest input-to-output path) has no Fmax: it is never shown as the timing
  assert.equal(timingView({ critical: { delayNs: 111.4, source: "delay model; netlist cells are not mapped" } }), undefined);
  assert.equal(timingView({}, { timing: null }), undefined);
  // a critical path with the tool's own Fmax (the demo fixtures) is a report
  const t = timingView(fixture("netlist_gcd_ice40.json"), fixture("placement_gcd_up5k.json"))!;
  assert.deepEqual([t.estimated, t.fmaxMHz, t.state], [false, 60.16, "unknown"]);
});
