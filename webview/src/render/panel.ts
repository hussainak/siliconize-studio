// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hussain Khan and contributors

/**
 * Side panel: design, ML model summary, utilization, timing, verification ticks, and the board with
 * the explicit "Load onto FPGA" button (enabled only after the build and verification passed).
 */

import { TimingView, timingVerdict } from "../model/timing";
import { loadGate, LoadStateName, PanelContext } from "../protocol";
import { html } from "./dom";

export interface PanelData {
  ctx: PanelContext;
  utilization: [string, number, number][];
  /** "board": the placed design with its board wrapper; "design": the design alone. */
  utilScope?: string;
  utilSource?: string;
  timing?: TimingView;
  load: { state: LoadStateName; detail?: string };
  /** What the shown data says about the design (never taken from the board). */
  design?: { family?: string; device?: string };
}

const STEP_NAMES: Record<string, string> = {
  python: "Python model", ir: "IR = Python", rtl: "RTL simulation", netlist: "Vendor netlist simulation", board: "Board",
};
const ICON: Record<string, string> = { pass: "✓", fail: "✗", notRun: "–", running: "…" };
const STATE_TEXT: Record<LoadStateName, string> = {
  idle: "", building: "Building the bitstream", ready: "Bitstream ready", loading: "Loading onto the board",
  done: "Done", error: "Failed",
};

export function renderPanel(el: HTMLElement, d: PanelData, onLoad: () => void, onVerilog: () => void): void {
  el.replaceChildren();
  const { ctx } = d;
  html("h3", {}, el, "Design");
  const kv = html("dl", { class: "hv-kv" }, el);
  const row = (k: string, v: string) => {
    html("dt", {}, kv, k);
    html("dd", {}, kv, v);
  };
  row("top", ctx.top ?? "–");
  if (d.design?.family) row("family", d.design.family);
  row("device", d.design?.device ?? ctx.fit?.device ?? "\u2013");
  html("h3", {}, el, "Board");
  const bk = html("dl", { class: "hv-kv" }, el);
  html("dt", {}, bk, "board");
  html("dd", {}, bk, ctx.board ? ctx.board.title ?? ctx.board.name : "none selected");
  html("dt", {}, bk, "port");
  html("dd", {}, bk, ctx.board?.port ?? "no port selected");
  const gate = loadGate(ctx, d.load.state);
  const vb = html("button", { class: "hv-verilog", type: "button", title: "Open the generated Verilog beside the source" }, el, "View Verilog");
  vb.addEventListener("click", onVerilog);
  const btn = html("button", { class: "hv-load", type: "button" }, el, gate.label);
  btn.disabled = !gate.enabled;
  if (gate.reason) btn.title = gate.reason;
  btn.addEventListener("click", onLoad);
  if (!gate.enabled && gate.reason) html("div", { class: "hv-why" }, el, gate.reason);
  const pr = html("div", { class: "hv-progress" + (d.load.state !== "idle" ? " on" : "") + (d.load.state === "done" ? " done" : d.load.state === "error" ? " error" : ""), role: "status", "aria-live": "polite" }, el);
  if (d.load.state !== "idle") {
    const st = html("div", { class: "st" }, pr);
    if (d.load.state === "building" || d.load.state === "loading") html("span", { class: "hv-spin", "aria-hidden": "true" }, st);
    st.appendChild(document.createTextNode(STATE_TEXT[d.load.state]));
    if (d.load.detail) html("div", {}, pr, d.load.detail);
  }
  html("div", { class: "hv-note" }, el, "Nothing is loaded onto the FPGA until you press the button.");
  html("h3", {}, el, "Verification");
  const ul = html("ul", { class: "hv-checks" }, el);
  const steps = ctx.verify ?? [];
  if (!steps.length) html("li", { class: "notRun" }, ul, "not run");
  for (const s of steps) {
    const li = html("li", { class: s.state }, ul);
    html("span", { class: "ic", "aria-hidden": "true" }, li, ICON[s.state] ?? "?");
    const t = html("span", {}, li, `${STEP_NAMES[s.step] ?? s.step}: ${s.state === "notRun" ? "not run" : s.state}`);
    if (s.detail) html("span", { class: "d" }, t, s.detail);
  }
  if (ctx.model) {
    const m = ctx.model;
    html("h3", {}, el, "Model");
    const mk = html("dl", { class: "hv-kv" }, el);
    const r = (k: string, v: string) => {
      html("dt", {}, mk, k);
      html("dd", {}, mk, v);
    };
    r("name", m.name);
    if (m.framework) r("framework", m.framework);
    const pct = (v?: number) => (v === undefined ? "–" : `${(v * 100).toFixed(1)}%`);
    const on = m.split ? ` (${m.split}${m.n ? `, n=${m.n}` : ""})` : "";
    r("float accuracy", pct(m.float_accuracy) + on);
    r("int8 accuracy", pct(m.int8_accuracy));
    r("agreement", pct(m.agreement) + " float vs int8");
  }
  html("h3", { title: "The placed design as built for the board; the status bar and the editor report the design alone" }, el, d.utilScope === "design" ? "Utilization — design" : "Utilization — board design (with UART bridge)");
  if (!d.utilization.length) html("div", { class: "hv-note" }, el, "no resource data yet");
  for (const [name, used, total] of d.utilization) {
    const f = total > 0 ? used / total : 0;
    const b = html("div", { class: "hv-bar" + (f > 1 ? " over" : f > 0.8 ? " warn" : "") }, el);
    const l = html("div", { class: "lbl" }, b);
    html("span", {}, l, name);
    html("span", {}, l, `${used.toLocaleString("en-US")} / ${total.toLocaleString("en-US")} (${(f * 100).toFixed(f < 0.1 && f > 0 ? 1 : 0)}%)`);
    const t = html("div", { class: "track", role: "meter", "aria-valuemin": "0", "aria-valuemax": String(total), "aria-valuenow": String(used), "aria-label": name }, b);
    html("div", { class: "fill" }, t).style.width = `${Math.min(100, f * 100)}%`;
  }
  if (d.utilSource) html("div", { class: "hv-note" }, el, d.utilSource);
  if (d.timing) {
    const t = d.timing;
    html("h3", {}, el, "Timing");
    const tk = html("dl", { class: "hv-kv" }, el);
    html("dt", {}, tk, t.estimated ? "Fmax (estimated)" : "Fmax");
    html("dd", {}, tk, `${t.fmaxMHz.toFixed(1)} MHz`);
    html("dt", {}, tk, "slowest path");
    html("dd", {}, tk, `${t.periodNs.toFixed(2)} ns`);
    html("dt", {}, tk, "clock");
    html("dd", t.state === "fail" ? { class: "fail" } : {}, tk, timingVerdict(t));
    if (t.source) html("div", { class: "hv-note" }, el, t.estimated ? `estimate: ${t.source}` : `measured: ${t.source}`);
  }
}
