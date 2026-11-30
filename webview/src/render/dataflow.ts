// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hussain Khan and contributors

/** Dataflow / FSM view: the loop schedule chart and the body graph (cycles as lanes, bit widths). */

import { layoutAsync } from "../layout/async";
import { DEFAULT_OPTIONS, LayoutResult } from "../layout/types";
import { DataflowData, dataflowView, DataflowView, IrNode, OP_SYMBOL, scheduleChart, typeLabel } from "../model/dataflow";
import { buildView, ViewOutput } from "../model/view";
import { SrcRef } from "../model/yosys";
import { clip, html, PanZoom, Paper, svg, text, tooltip } from "./dom";
import { ViewCallbacks } from "./schematic";

const O = DEFAULT_OPTIONS;

const OP_KIND: Record<string, string> = {
  mul: "dsp", div: "dsp", mod: "dsp", add: "carry", sub: "carry", neg: "carry", eq: "lut", ne: "lut", lt: "lut",
  le: "lut", gt: "lut", ge: "lut", and: "lut", or: "lut", xor: "lut", not: "lut", shl: "lut", shr: "lut",
  mux: "mux", memrd: "ram", memwr: "ram", reg: "ff", input: "port", output: "port", const: "const",
};

export class DataflowViewer {
  private chartHost: HTMLDivElement;
  private body: HTMLDivElement;
  private root: SVGSVGElement;
  private content: SVGGElement;
  private pz: PanZoom;
  private d: DataflowData | null = null;
  private dv: DataflowView | null = null;
  private view: ViewOutput | null = null;
  private layout: LayoutResult | null = null;
  private gen = 0;
  private nodeEls = new Map<string, SVGGElement>();

  constructor(host: HTMLElement, private cb: ViewCallbacks) {
    const wrap = html("div", { class: "hv-df" }, host);
    this.chartHost = html("div", { class: "hv-sched", "aria-label": "Loop schedule" }, wrap);
    this.body = html("div", { class: "hv-body" }, wrap);
    this.root = svg("svg", { class: "hv-svg", role: "img", "aria-label": "Dataflow graph" }, this.body);
    const paper = new Paper(this.root, O.grid, 5);
    this.content = svg("g", {}, this.root);
    this.pz = new PanZoom(this.root, this.content, (v) => {
      this.root.classList.toggle("lod-low", v.k < 0.4);
      paper.update(v);
    });
  }

  async setData(d: DataflowData): Promise<void> {
    this.d = d;
    this.drawChart();
    this.dv = dataflowView(d);
    this.view = buildView(this.dv);
    const gen = ++this.gen;
    const lay = await layoutAsync(this.view.graph);
    if (gen !== this.gen) return;
    this.layout = lay;
    this.drawBody();
    this.fit();
    const ops = d.graph.nodes.filter((n) => !["input", "output", "const"].includes(n.op)).length;
    const sched = d.schedule;
    const items = [{ text: `${d.top ?? "design"} · ${sched?.kind ?? "dataflow"}` }, { text: `${ops} operations` }];
    if (sched?.latency) items.push({ text: sched.latency.min === sched.latency.max ? `latency ${sched.latency.min} cycles` : `latency ${sched.latency.min}–${sched.latency.max} cycles` });
    const units = (sched?.units ?? []).filter((u) => u.nodes.length > 1);
    if (units.length) items.push({ text: `${units.length} shared unit${units.length > 1 ? "s" : ""}` });
    this.cb.status(items);
  }

  fit(): void {
    if (this.layout) this.pz.fit(-24, -40, this.layout.width + 48, this.layout.height + 64);
  }

  zoom(f: number): void {
    this.pz.zoom(f);
  }

  // ---- schedule chart ------------------------------------------------------------------------
  private drawChart(): void {
    const ch = scheduleChart(this.d!);
    this.chartHost.replaceChildren();
    const cw = 44, rh = 20, lw = 72, top = 34;
    const W = lw + Math.max(1, ch.cycles) * cw + 16;
    const H = top + ch.rows.length * rh + 10 + ch.notes.length * 14;
    const s = svg("svg", { width: W, height: H, role: "img", "aria-label": "Schedule: cycles by iteration" }, this.chartHost);
    text(s, 0, 12, "Schedule (cycles × iterations)", "sc-title");
    for (let c = 0; c <= ch.cycles; c++) {
      svg("line", { x1: lw + c * cw, y1: top - 4, x2: lw + c * cw, y2: top + ch.rows.length * rh, class: "sc-grid" }, s);
      if (c < ch.cycles) text(s, lw + c * cw + cw / 2, top - 8, String(c), "sc-axis", "middle");
    }
    text(s, lw - 6, top - 8, "cycle", "sc-axis", "end");
    const palette = ["var(--blue)", "var(--orange)", "var(--green)", "var(--purple)", "var(--yellow)"];
    ch.rows.forEach((r, i) => {
      const y = top + i * rh;
      text(s, lw - 6, y + 14, r.label, "sc-row", "end");
      r.stages.forEach((ops, st) => {
        const g = svg("g", {}, s);
        g.style.setProperty("--k", palette[st % palette.length]);
        svg("rect", { x: lw + (r.start + st) * cw + 1, y: y + 2, width: cw - 2, height: rh - 4, class: "sc-cell", rx: 2 }, g);
        const label = ops.length ? ops.join(" ") : "·";
        text(g, lw + (r.start + st) * cw + cw / 2, y + 14, clip(label, 7), "sc-txt", "middle");
        g.addEventListener("mousemove", (ev) => tooltip(`${r.label}, stage ${st}, cycle ${r.start + st}\n${ops.join(", ") || "(no operations)"}`, ev));
        g.addEventListener("mouseleave", () => tooltip(null));
      });
    });
    ch.notes.forEach((n, i) => text(s, 0, top + ch.rows.length * rh + 18 + i * 14, n, "sc-note"));
  }

  // ---- body graph ----------------------------------------------------------------------------
  private drawBody(): void {
    const lay = this.layout!, view = this.view!;
    this.content.replaceChildren();
    this.nodeEls.clear();
    const lanes = svg("g", {}, this.content);
    const wires = svg("g", {}, this.content);
    const blocks = svg("g", {}, this.content);
    this.drawGraph(lay, 0, 0, lanes, wires, blocks, view);
  }

  private drawGraph(lay: LayoutResult, ox: number, oy: number, lanes: SVGGElement, wires: SVGGElement, blocks: SVGGElement, view: ViewOutput): void {
    const dv = this.dv!;
    // lanes: one band per cycle (registers sit on the lane boundaries)
    const span = new Map<number, [number, number]>();
    for (const nd of Object.values(lay.nodes)) {
      const info = view.nodeInfo.get(nd.id);
      const c = info?.kind === "leaf" ? dv.cycleOf.get(nd.id) : undefined;
      if (c === undefined || !Number.isInteger(c)) continue;
      const s = span.get(c) ?? [Infinity, -Infinity];
      span.set(c, [Math.min(s[0], nd.x), Math.max(s[1], nd.x + nd.width)]);
    }
    const nested = ox !== 0 || oy !== 0;
    [...span.entries()].sort((a, b) => a[0] - b[0]).forEach(([c, [x0, x1]], i) => {
      const top = nested ? oy - 4 : oy - 22, h = nested ? lay.height + 8 : lay.height + 30;
      svg("rect", { x: ox + x0 - 12, y: top, width: x1 - x0 + 24, height: h, class: "lane" + (i % 2 ? " odd" : "") }, lanes);
      text(lanes, ox + x0 - 8, nested ? top + h - 4 : oy - 9, `cycle ${c}`, "lane-t");
    });
    for (const e of Object.values(lay.edges)) {
      const leaves = view.edgeLeaves.get(e.id) ?? [];
      const w = Math.max(1, ...leaves.map((l) => dv.edgeWidth.get(l) ?? 1));
      const d = "M" + e.points.map((p) => `${p[0] + ox},${p[1] + oy}`).join("L");
      svg("path", { d, class: "wire" + (w > 1 ? " bus" : "") + (e.feedback ? " fb" : "") }, wires);
      const [p0, p1] = e.points;
      if (p1) text(wires, Math.min(p0[0], p1[0]) + ox + 5, p0[1] + oy - 3, String(w), "wlabel");
    }
    for (const nd of Object.values(lay.nodes)) {
      const info = view.nodeInfo.get(nd.id);
      const x = nd.x + ox, y = nd.y + oy;
      if (!info) continue;
      if (info.kind === "group") {
        const gi = dv.groupInfo.get(info.ref);
        const g = svg("g", {}, blocks);
        svg("rect", { x, y, width: nd.width, height: nd.height, class: "grp", rx: 4 }, g);
        const hdr = svg("rect", { x, y, width: nd.width, height: O.compoundHeader - 8, class: "grp-h", rx: 4 }, g);
        text(g, x + 10, y + 16, gi?.title ?? info.ref, "grp-t");
        text(g, x + 10 + (gi?.title.length ?? 4) * 7 + 10, y + 16, gi?.summary ?? "", "grp-s");
        if (gi?.line) hdr.addEventListener("click", () => this.reveal({ file: this.d?.file ?? "", line: gi.line! }));
        if (nd.child) this.drawGraph(nd.child, x + O.compoundPad, y + O.compoundHeader, lanes, wires, blocks, view);
      } else if (info.kind === "boundary") {
        svg("rect", { x: x + 4, y: y + 12, width: 8, height: 8, class: "bnd" }, blocks);
      } else {
        this.drawNode(nd.id, dv.leafNodes.get(nd.id) ?? [], x, y, nd.width, nd.height, blocks);
      }
    }
  }

  private drawNode(id: string, ns: IrNode[], x: number, y: number, w: number, h: number, parent: SVGGElement): void {
    const n0 = ns[0];
    if (!n0) return;
    const g = svg("g", { class: "blk-g", tabindex: 0, role: "button" }, parent);
    g.style.setProperty("--k", `var(--k-${OP_KIND[n0.op] ?? "other"})`);
    this.nodeEls.set(id, g);
    const shared = ns.length > 1;
    if (n0.op === "reg") {
      svg("rect", { x, y, width: w, height: h, class: "blk", rx: 1 }, g);
      text(g, x + w / 2, y - 4, n0.name ?? `r${n0.id}`, "blk-title", "middle");
    } else if (n0.op === "input" || n0.op === "output") {
      const tip = 12;
      const pts = n0.op === "input"
        ? `${x},${y + 4} ${x + w - tip},${y + 4} ${x + w},${y + h / 2} ${x + w - tip},${y + h - 4} ${x},${y + h - 4}`
        : `${x + tip},${y + 4} ${x + w},${y + 4} ${x + w},${y + h - 4} ${x + tip},${y + h - 4} ${x},${y + h / 2}`;
      svg("polygon", { points: pts, class: "blk" }, g);
      text(g, x + w / 2, y + h / 2 - 1, n0.name ?? n0.op, "blk-title", "middle");
      text(g, x + w / 2, y + h / 2 + 10, typeLabel(n0), "blk-sub", "middle");
    } else {
      svg("rect", { x, y, width: w, height: h, class: "blk", rx: n0.op === "const" ? 8 : 3 }, g);
      const sym = OP_SYMBOL[n0.op] ?? n0.op;
      if (shared) {
        const unit = n0.unit ?? "unit";
        text(g, x + w / 2, y + 12, `${unit} ${sym}`, "blk-title", "middle");
        text(g, x + w / 2, y + 24, `shared ×${ns.length}`, "blk-sub", "middle");
        ns.forEach((n, i) => text(g, x + w / 2, y + 36 + i * 11, `n${n.id} ${typeLabel(n)}`, "blk-sub", "middle"));
      } else if (n0.op === "const") {
        text(g, x + w / 2, y + h / 2 + 4, String(n0.value ?? "k"), "blk-title", "middle");
      } else {
        text(g, x + w / 2, y + 13, `${sym}  ${n0.op}`, "blk-title", "middle");
        text(g, x + w / 2, y + h - 6, typeLabel(n0), "blk-sub", "middle");
      }
    }
    const ref = n0.refs?.[0];
    if (ref && n0.op !== "reg") text(g, x, y + h + 10, `line ${ref.line}`, "srcl");
    g.addEventListener("click", () => {
      if (this.pz.dragged) return;
      if (ref) this.reveal({ file: ref.file ?? this.d?.file ?? "", line: ref.line, col: ref.col });
    });
    g.addEventListener("mousemove", (ev) => tooltip(ns.map(nodeTip).join("\n\n"), ev));
    g.addEventListener("mouseleave", () => tooltip(null));
  }

  private reveal(r: SrcRef): void {
    if (r.file) this.cb.reveal(r);
  }

  highlightLine(_file: string, line: number): void {
    for (const el of this.root.querySelectorAll(".blk-g.hl")) el.classList.remove("hl");
    for (const [id, ns] of this.dv?.leafNodes ?? []) {
      if (ns.some((n) => n.refs?.some((r) => r.line === line))) this.nodeEls.get(id)?.classList.add("hl");
    }
  }
}

function nodeTip(n: IrNode): string {
  const lines = [`n${n.id} = ${n.op}(${n.args.map((a) => "n" + a).join(", ")})${n.name ? `  ${n.name}` : ""}`];
  if (n.width !== undefined) lines.push(`${typeLabel(n)} in [${n.lo}, ${n.hi}]`);
  if (n.delayNs !== undefined) lines.push(`delay ${n.delayNs} ns`);
  if (n.unit) lines.push(`unit ${n.unit}`);
  if (n.refs?.length) lines.push("line " + n.refs.map((r) => r.line).join(", "));
  return lines.join("\n");
}
