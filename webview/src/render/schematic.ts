// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hussain Khan and contributors

/** Schematic view: the Yosys netlist as typed blocks on a snap grid with orthogonal wires. */

import { layoutAsync } from "../layout/async";
import { DEFAULT_OPTIONS, LayoutResult, NodeOut } from "../layout/types";
import { KIND_NAMES } from "../model/celltypes";
import { Grouping, leavesOf, neighbourhood, schematicView, SchematicViewInput } from "../model/schematicView";
import { buildView, ViewOutput } from "../model/view";
import { SourceMapData } from "../model/source";
import { TimingData } from "../model/timing";
import { buildSchematic, SchCell, Schematic, SrcRef, YosysJson } from "../model/yosys";
import { html, PanZoom, Paper, svg, text, tooltip } from "./dom";
import { cellBody, EdgeInfo, schematicLabels, SchematicLabels } from "./labels";

export interface NetlistData {
  yosys: YosysJson;
  /** A path to draw as the critical one (`cells`), when the tool that timed the design named its cells. */
  critical?: { cells?: string[] | null; delayNs?: number; fmaxMHz?: number | null; source?: string } | null;
  /** The delay model's estimate of the design's clock period (the status line and the panel: model/timing.ts). */
  timing?: TimingData | null;
  top?: string;
  family?: string;
  /** Python source of the generated Verilog (blocks are then Python statements). */
  source?: SourceMapData;
}

export interface ViewCallbacks {
  reveal(ref: SrcRef): void;
  status(items: { text: string; cls?: string }[]): void;
}

const O = DEFAULT_OPTIONS;
/** Wires spanning more layers than this become named stubs at both ends. */
export const MAX_SPAN = 16;

type Scope = { kind: "all" } | { kind: "drill"; path: string[] } | { kind: "focus"; seeds: string[]; depth: number; label: string };

export class SchematicView {
  private s: Schematic | null = null;
  private grouping: Grouping = "module";
  private expanded: Set<string> | null = null;
  private opened: Set<string> | undefined;
  private vi: SchematicViewInput | null = null;
  private view: ViewOutput | null = null;
  private layout: LayoutResult | null = null;
  private root: SVGSVGElement;
  private content: SVGGElement;
  private pz: PanZoom;
  private legend: HTMLDivElement;
  private nodeEls = new Map<string, SVGGElement>();
  private nodePos = new Map<string, { x: number; y: number; w: number; h: number }>();
  private critCells = new Set<string>();
  private critEdges = new Set<string>();
  private matches: string[] = [];
  private matchIdx = -1;
  private showLines = true;
  private gen = 0;
  private busy: HTMLDivElement;
  private crumbs: HTMLDivElement;
  private scope: Scope = { kind: "all" };
  private selected: string | null = null;
  private labels = new Map<string, string>(); // group id -> title (for the breadcrumb)
  private placed: SchematicLabels | null = null; // the texts of the drawing, each where it fits
  private edgeInfos = new Map<string, EdgeInfo>();

  constructor(host: HTMLElement, private cb: ViewCallbacks) {
    this.root = svg("svg", { class: "hv-svg", role: "img", "aria-label": "Schematic" }, host);
    // graph paper aligned with the layout's snap grid (16 px), major line every 5 cells
    const paper = new Paper(this.root, O.grid, 5);
    this.content = svg("g", {}, this.root);
    this.pz = new PanZoom(this.root, this.content, (v) => {
      this.root.classList.toggle("lod-low", v.k < 0.45);
      this.root.classList.toggle("lod-min", v.k < 0.12);
      paper.update(v);
    });
    this.legend = html("div", { class: "hv-legend", "aria-label": "Legend" }, host);
    this.busy = html("div", { class: "hv-empty" }, host);
    this.busy.style.display = "none";
    this.crumbs = html("div", { class: "hv-crumbs", role: "navigation", "aria-label": "Hierarchy" }, host);
    this.root.addEventListener("click", () => {
      if (!this.pz.dragged) this.select(null);
    });
  }

  get groupingMode(): Grouping {
    return this.grouping;
  }

  async setData(d: NetlistData): Promise<void> {
    this.s = buildSchematic(d.yosys, { source: d.source });
    this.grouping = "source";
    this.expanded = null;
    this.scope = { kind: "all" };
    this.selected = null;
    this.critCells = new Set(d.critical?.cells ?? []);
    this.critEdges = new Set();
    const order = new Map((d.critical?.cells ?? []).map((c, i) => [c, i]));
    for (const e of this.s.edges) {
      const a = order.get(e.from), b = order.get(e.to);
      if (a !== undefined && b !== undefined && Math.abs(a - b) === 1) this.critEdges.add(e.id);
    }
    await this.relayout(true);
  }

  /** Groups that contain a cell of the critical path (drawn with the critical outline when collapsed). */
  private get critGroups(): Set<string> {
    const out = new Set<string>();
    if (!this.vi) return out;
    for (const c of this.critCells) {
      let g = this.vi.leafGroup.get(c);
      while (g) {
        out.add(g);
        g = this.vi.groups.get(g)?.parent;
      }
    }
    return out;
  }

  async setGrouping(g: Grouping): Promise<void> {
    if (g === this.grouping) return;
    this.grouping = g;
    this.expanded = null;
    this.scope = { kind: "all" };
    await this.relayout(true);
  }

  async toggleGroup(id: string): Promise<void> {
    if (!this.expanded) return;
    if (this.expanded.has(id)) this.expanded.delete(id);
    else this.expanded.add(id);
    await this.relayout(false, id);
  }

  setLineLabels(on: boolean): void {
    this.showLines = on;
    this.root.classList.toggle("no-lines", !on);
    for (const t of this.root.querySelectorAll<SVGTextElement>(".srcl")) t.style.display = on ? "" : "none";
  }

  private async relayout(fit: boolean, focusGroup?: string): Promise<void> {
    if (!this.s) return;
    const gen = ++this.gen;
    const sc = this.scope;
    if (sc.kind === "drill") {
      const full = schematicView(this.s, this.grouping, new Set());
      const root = sc.path[sc.path.length - 1];
      this.vi = schematicView(this.s, this.grouping, this.expanded ?? "default", { leaves: new Set(leavesOf(full, root)), root }, this.opened);
    } else if (sc.kind === "focus") {
      const leaves = neighbourhood(this.s, sc.seeds, sc.depth);
      this.vi = schematicView(this.s, "flat", this.expanded ?? "default", { leaves, groups: false }, this.opened);
    } else this.vi = schematicView(this.s, this.grouping, this.expanded ?? "default", undefined, this.opened);
    this.expanded = this.vi.expanded;
    this.opened = this.vi.opened;
    for (const [g, l] of this.vi.groupLabels) this.labels.set(g, l.title);
    this.drawCrumbs();
    this.view = buildView(this.vi);
    this.busy.textContent = `laying out ${this.s.cells.length} cells…`;
    this.busy.style.display = "";
    const lay = await layoutAsync(this.view.graph, { maxSpan: MAX_SPAN });
    if (gen !== this.gen) return;
    this.busy.style.display = "none";
    this.layout = lay;
    this.draw();
    if (fit) this.fit();
    else if (focusGroup) {
      const p = this.nodePos.get("g:" + focusGroup);
      if (p) this.pz.focus(p.x + p.w / 2, p.y + Math.min(p.h / 2, 200), this.pz.v.k);
    }
    this.updateStatus();
  }

  fit(): void {
    if (!this.layout) return;
    this.pz.fit(-16, -16, this.layout.width + 32, this.layout.height + 32);
  }

  zoom(f: number): void {
    this.pz.zoom(f);
  }

  private updateStatus(): void {
    if (!this.s || !this.layout) return;
    const counts = new Map<string, number>();
    for (const c of this.s.cells) if (c.kind !== "port") counts.set(c.kind, (counts.get(c.kind) ?? 0) + 1);
    const items: { text: string; cls?: string }[] = [
      { text: `${this.s.top} · ${this.s.family}` },
      { text: `${this.s.cells.filter((c) => c.kind !== "port").length} cells` },
    ];
    for (const k of ["lut", "ff", "carry", "dsp", "ram"]) if (counts.get(k)) items.push({ text: `${k.toUpperCase()} ${counts.get(k)}` });
    const st = this.layout.stats;
    items.push({ text: `layout ${st.ms.toFixed(0)} ms` });
    this.cb.status(items);
  }

  // ---- drawing -------------------------------------------------------------------------------
  private draw(): void {
    const lay = this.layout!, view = this.view!;
    this.content.replaceChildren();
    this.nodeEls.clear();
    this.nodePos.clear();
    const wires = svg("g", { class: "wires" }, this.content);
    const blocks = svg("g", { class: "blocks" }, this.content);
    const juncs = svg("g", { class: "juncs" }, this.content);
    this.edgeInfos.clear();
    this.placed = schematicLabels(this.s!, this.vi!, view, lay, (id) => this.edgeInfo(id));
    this.drawGraph(lay, 0, 0, wires, blocks, juncs, view);
    this.drawLegend();
    this.setLineLabels(this.showLines);
  }

  /** The net, the bits carried and the critical flag of a wire of the drawing. */
  private edgeInfo(id: string): EdgeInfo {
    let info = this.edgeInfos.get(id);
    if (info) return info;
    // bits carried: per driver port, the widest leaf edge (fanout is not counted twice)
    const perDriver = new Map<string, number>();
    let crit = false, net = "";
    for (const l of this.view?.edgeLeaves.get(id) ?? []) {
      const se = this.edgeById(l);
      if (se) {
        const k = se.from + "." + se.fromPort;
        perDriver.set(k, Math.max(perDriver.get(k) ?? 0, se.width));
        net = net || se.net;
      }
      if (this.critEdges.has(l)) crit = true;
    }
    let width = 0;
    for (const w of perDriver.values()) width += w;
    info = { net, width: Math.max(1, width), crit };
    this.edgeInfos.set(id, info);
    return info;
  }

  /** Draw the placed labels of a block or wire; returns those with a role (the toggle of a group). */
  private emit(owner: string, parent: SVGGElement): Map<string, SVGTextElement> {
    const roles = new Map<string, SVGTextElement>();
    for (const l of this.placed?.byOwner.get(owner) ?? []) {
      const t = text(parent, l.x, l.y, l.text, l.cls, l.anchor);
      if (l.full !== l.text) svg("title", {}, t).textContent = l.full;
      if (l.role) roles.set(l.role, t);
    }
    return roles;
  }

  private drawGraph(lay: LayoutResult, ox: number, oy: number, wires: SVGGElement, blocks: SVGGElement, juncs: SVGGElement, view: ViewOutput): void {
    for (const e of Object.values(lay.edges)) {
      const { net, width, crit } = this.edgeInfo(e.id);
      const d = "M" + e.points.map((p) => `${p[0] + ox},${p[1] + oy}`).join("L");
      const cls = "wire" + (width > 1 ? " bus" : "") + (e.feedback ? " fb" : "") + (crit ? " crit" : "");
      const tip = net + (width > 1 ? ` [${width}]` : "");
      const path = svg("path", { d, class: cls }, wires);
      path.dataset.net = net;
      if (tip) svg("title", {}, path).textContent = tip;
      if (e.labelled && e.targetStub) {
        // net label: a named stub at each end instead of a long wire
        const t = e.targetStub;
        const tp = svg("path", { d: `M${t[0][0] + ox},${t[0][1] + oy}L${t[1][0] + ox},${t[1][1] + oy}`, class: cls }, wires);
        tp.dataset.net = net;
        if (tip) svg("title", {}, tp).textContent = tip;
      }
      this.emit("e:" + e.id, wires);
    }
    for (const j of lay.junctions) svg("circle", { cx: j[0] + ox, cy: j[1] + oy, r: 2.6, class: "junc" }, juncs);
    for (const nd of Object.values(lay.nodes)) {
      const info = view.nodeInfo.get(nd.id);
      const x = nd.x + ox, y = nd.y + oy;
      this.nodePos.set(nd.id, { x, y, w: nd.width, h: nd.height });
      if (!info) continue;
      if (info.kind === "leaf") this.drawCell(this.s!.cellById.get(nd.id)!, nd, x, y, blocks);
      else if (info.kind === "boundary") {
        svg("rect", { x: x + 4, y: y + 12, width: 8, height: 8, class: "bnd" }, blocks);
      } else {
        const g = svg("g", { class: "grp-g" }, blocks);
        const lbl = this.vi!.groupLabels.get(info.ref);
        const title = lbl?.title ?? info.ref;
        const summary = `${info.leafCount} cells` + (lbl?.summary ? `: ${lbl.summary}` : "");
        if (info.expanded) {
          svg("rect", { x, y, width: nd.width, height: nd.height, class: "grp", rx: 3 }, g);
          const hdr = svg("rect", { x, y, width: nd.width, height: O.compoundHeader - 8, class: "grp-h", rx: 3 }, g);
          this.emit(nd.id, g);
          hdr.addEventListener("click", (ev) => this.onGroupClick(ev, info.ref));
          if (nd.child) this.drawGraph(nd.child, x + O.compoundPad, y + O.compoundHeader, wires, blocks, juncs, view);
        } else if (lbl?.array) {
          // a cell array: one block standing for the per-bit cells of a signal
          g.classList.add("blk-g", "arr");
          g.style.setProperty("--k", `var(--k-${lbl.kind ?? "other"})`);
          if (this.critGroups.has(info.ref)) g.classList.add("crit");
          svg("rect", { x: x + 4, y: y - 4, width: nd.width - 4, height: nd.height, class: "blk", rx: 2 }, g);
          svg("rect", { x, y, width: nd.width - 4, height: nd.height, class: "blk", rx: 2 }, g);
          this.emit(nd.id, g);
          this.nodeEls.set(nd.id, g);
          g.addEventListener("click", (ev) => this.onGroupClick(ev, info.ref));
          g.addEventListener("dblclick", (ev) => this.onGroupDouble(ev, info.ref, true));
          g.addEventListener("mousemove", (ev) => tooltip(`${title}  (bus of ${info.leafCount} cells)\n${lbl.summary}\ndouble-click to expand the bus`, ev));
          g.addEventListener("mouseleave", () => tooltip(null));
        } else {
          g.classList.add("blk-g");
          g.style.setProperty("--k", "var(--k-module)");
          if (this.critGroups.has(info.ref)) g.classList.add("crit");
          svg("rect", { x, y, width: nd.width, height: nd.height, class: "blk", rx: 4 }, g);
          svg("rect", { x: x + 3, y: y + 3, width: nd.width - 6, height: nd.height - 6, class: "blk", rx: 3, "fill-opacity": 0 }, g);
          const tog = this.emit(nd.id, g).get("toggle");
          this.nodeEls.set(nd.id, g);
          tog?.addEventListener("click", (ev) => {
            ev.stopPropagation();
            void this.toggleGroup(info.ref);
          });
          g.addEventListener("click", (ev) => this.onGroupClick(ev, info.ref));
          g.addEventListener("dblclick", (ev) => this.onGroupDouble(ev, info.ref, false));
          g.addEventListener("mousemove", (ev) => tooltip(`${title}${lbl?.text ? "  " + lbl.text : ""}\n${summary}\nclick: select (then Focus) \u00b7 double-click: open \u00b7 +: expand in place`, ev));
          g.addEventListener("mouseleave", () => tooltip(null));
        }
      }
    }
  }

  private edgeIndex: Map<string, Schematic["edges"][number]> | null = null;
  private edgeById(id: string) {
    if (!this.edgeIndex || this.edgeIndex.size !== this.s!.edges.length) this.edgeIndex = new Map(this.s!.edges.map((e) => [e.id, e]));
    return this.edgeIndex.get(id);
  }

  /** Click on a collapsed block: select it (the bar then offers Open and Focus); reveal its line. */
  private onGroupClick(ev: MouseEvent, gid: string): void {
    if (this.pz.dragged) return;
    ev.stopPropagation();
    const lbl = this.vi?.groupLabels.get(gid);
    this.select("g:" + gid);
    if (lbl?.line) this.cb.reveal({ file: lbl.line.file, line: lbl.line.line });
  }

  /** Double-click: open a block (drill in, with a breadcrumb back up); a bus expands in place. */
  private onGroupDouble(ev: MouseEvent, gid: string, inPlace: boolean): void {
    ev.stopPropagation();
    if (inPlace) {
      void this.toggleGroup(gid);
      return;
    }
    void this.open(gid);
  }

  /** Drill into a group: it fills the canvas, the breadcrumb leads back up. */
  async open(gid: string): Promise<void> {
    const path = this.scope.kind === "drill" ? [...this.scope.path, gid] : [gid];
    this.scope = { kind: "drill", path };
    this.expanded = null;
    this.selected = null;
    await this.relayout(true);
  }

  /** Back to an outer level of the breadcrumb (depth 0: the top). */
  async up(depth: number): Promise<void> {
    if (this.scope.kind === "drill" && depth > 0) this.scope = { kind: "drill", path: this.scope.path.slice(0, depth) };
    else this.scope = { kind: "all" };
    this.expanded = null;
    this.selected = null;
    await this.relayout(true);
  }

  /** Show only the neighbourhood (fan-in and fan-out, `depth` levels) of a block. */
  async focus(id: string, depth = 2): Promise<void> {
    const gid = id.startsWith("g:") ? id.slice(2) : null;
    const seeds = gid && this.vi ? leavesOf(this.vi, gid) : [id];
    const label = gid ? this.labels.get(gid) ?? gid : this.s?.cellById.get(id)?.name ?? id;
    this.scope = { kind: "focus", seeds, depth, label };
    this.expanded = null;
    await this.relayout(true);
    for (const sd of seeds) this.nodeEls.get(this.view?.visibleNode.get(sd) ?? sd)?.classList.add("seed");
  }

  /**
   * Scripted steps for the demo and screenshots: open the biggest collapsed block, then focus on
   * the biggest bus (cell array) inside it, or on the cell with the most connections.
   */
  async demo(open: string, focus?: string | null): Promise<void> {
    const biggest = (pred: (id: string) => boolean) => {
      let best: string | null = null, n = -1;
      for (const info of this.view?.nodeInfo.values() ?? []) {
        if (info.kind === "group" && !info.expanded && pred(info.ref) && info.leafCount > n) {
          best = info.ref;
          n = info.leafCount;
        }
      }
      return best;
    };
    if (open) {
      const g = biggest((r) => !r.startsWith("A:"));
      if (g) await this.open(g);
    }
    if (focus && this.vi?.arrays.length) {
      // the widest bus in the current scope (visible or inside a collapsed block)
      const a = this.vi.arrays.reduce((x, y) => (y.members.length > x.members.length ? y : x));
      await this.focus("g:" + a.id, 2);
    }
  }

  get scopeKind(): Scope["kind"] {
    return this.scope.kind;
  }

  private drawCrumbs(): void {
    const c = this.crumbs;
    c.replaceChildren();
    const btn = (label: string, f: () => void, title = label) => {
      const b = html("button", { class: "hv-crumb", type: "button", title }, c, label);
      b.addEventListener("click", (ev) => {
        ev.stopPropagation();
        f();
      });
      return b;
    };
    const sep = () => html("span", { class: "hv-sep", "aria-hidden": "true" }, c, "\u203a");
    const sc = this.scope;
    btn(this.s?.top ?? "top", () => void this.up(0), "Back to the top level");
    if (sc.kind === "drill") {
      sc.path.forEach((g, i) => {
        sep();
        const b = btn(this.labels.get(g) ?? g, () => void this.up(i + 1));
        if (i === sc.path.length - 1) b.setAttribute("aria-current", "page");
      });
    } else if (sc.kind === "focus") {
      sep();
      html("span", { class: "hv-focus" }, c, `focus: ${sc.label}, ${sc.depth} level${sc.depth > 1 ? "s" : ""}`);
      btn("\u2212", () => void this.focusDepth(-1), "Fewer levels");
      btn("+", () => void this.focusDepth(1), "More levels");
      btn("Exit focus", () => void this.up(0));
    }
    if (this.selected && sc.kind !== "focus") {
      const sel = this.selected;
      html("span", { class: "hv-gap" }, c);
      if (sel.startsWith("g:") && !this.vi?.groupLabels.get(sel.slice(2))?.array) btn("Open", () => void this.open(sel.slice(2)), "Open the block (double-click)");
      btn("Focus", () => void this.focus(sel, 2), "Show only this block and its neighbours (2 levels)");
    }
  }

  private async focusDepth(d: number): Promise<void> {
    if (this.scope.kind !== "focus") return;
    const depth = Math.max(1, Math.min(6, this.scope.depth + d));
    if (depth === this.scope.depth) return;
    this.scope = { ...this.scope, depth };
    await this.relayout(true);
    for (const sd of this.scope.seeds) this.nodeEls.get(this.view?.visibleNode.get(sd) ?? sd)?.classList.add("seed");
  }

  private drawCell(c: SchCell, nd: NodeOut, x0: number, y: number, parent: SVGGElement): void {
    // the block is the node without the room for its tags
    const { x, w, h } = cellBody(this.vi!, nd, x0, y);
    const g = svg("g", { class: "blk-g", tabindex: 0, role: "button", "aria-label": `${c.title} ${c.name}` }, parent);
    g.style.setProperty("--k", `var(--k-${c.kind})`);
    if (this.critCells.has(c.id)) g.classList.add("crit");
    if (!c.src.length && c.kind !== "port") g.classList.add("gen");
    this.nodeEls.set(c.id, g);
    if (c.kind === "port") {
      // pentagon pointing in the flow direction
      const tip = 12;
      const pts = c.portDir === "in"
        ? `${x},${y + 4} ${x + w - tip},${y + 4} ${x + w},${y + h / 2} ${x + w - tip},${y + h - 4} ${x},${y + h - 4}`
        : `${x + tip},${y + 4} ${x + w},${y + 4} ${x + w},${y + h - 4} ${x + tip},${y + h - 4} ${x},${y + h / 2}`;
      svg("polygon", { points: pts, class: "blk" }, g);
    } else if (c.kind === "mux") {
      svg("path", { d: `M${x},${y} L${x + w},${y + 10} L${x + w},${y + h - 10} L${x},${y + h} Z`, class: "blk" }, g);
    } else {
      svg("rect", { x, y, width: w, height: h, class: "blk", rx: c.kind === "gate" ? 6 : 2 }, g);
    }
    // pins: a lead across the room for the tags, the clock mark
    for (const [pid, p] of Object.entries(nd.ports)) {
      const sp = c.ports.find((q) => q.name === pid);
      if (!sp || c.kind === "port") continue;
      const px = p.x + x0 - nd.x, py = p.y + y - nd.y;
      const edge = p.side === "W" ? x : x + w;
      if (px !== edge) svg("path", { d: `M${px},${py}L${edge},${py}`, class: "lead" }, g);
      if (p.side === "W" && sp.clock) svg("path", { d: `M${x},${py - 4} L${x + 6},${py} L${x},${py + 4}`, class: "clk" }, g);
    }
    this.emit(nd.id, g);
    const s0 = c.src[0];
    g.addEventListener("click", (ev) => {
      if (this.pz.dragged) return;
      ev.stopPropagation();
      this.select(c.id);
      if (s0) this.cb.reveal(s0);
    });
    g.addEventListener("keydown", (ev) => {
      if ((ev.key === "Enter" || ev.key === " ") && s0) this.cb.reveal(s0);
    });
    g.addEventListener("mousemove", (ev) => tooltip(cellTip(c, this.critCells.has(c.id), this.vi), ev));
    g.addEventListener("mouseleave", () => tooltip(null));
  }

  private select(id: string | null): void {
    for (const el of this.root.querySelectorAll(".blk-g.sel")) el.classList.remove("sel");
    this.selected = id;
    if (id) this.nodeEls.get(id)?.classList.add("sel");
    this.drawCrumbs();
  }

  private drawLegend(): void {
    const kinds = new Map<string, number>();
    for (const c of this.s!.cells) if (c.kind !== "port") kinds.set(c.kind, (kinds.get(c.kind) ?? 0) + 1);
    this.legend.replaceChildren();
    for (const [k, n] of [...kinds.entries()].sort((a, b) => b[1] - a[1])) {
      const it = html("span", { class: "it" }, this.legend);
      const sw = html("span", { class: "sw" }, it);
      sw.style.setProperty("--k", `var(--k-${k})`);
      html("span", {}, it, `${KIND_NAMES[k as keyof typeof KIND_NAMES] ?? k} ${n}`);
    }
    if (this.critCells.size) {
      const it = html("span", { class: "it" }, this.legend);
      html("span", { class: "sw crit" }, it);
      html("span", {}, it, "critical path");
    }
    const it = html("span", { class: "it" }, this.legend);
    html("span", {}, it, "dashed: no source line (generated)");
  }

  /** Search cell names, types and net names; Enter steps through the matches. */
  search(q: string, next = false): number {
    for (const el of this.root.querySelectorAll(".blk-g.match")) el.classList.remove("match");
    for (const el of this.root.querySelectorAll(".wire.hl")) el.classList.remove("hl");
    if (!this.s || !q.trim()) {
      this.matches = [];
      return 0;
    }
    const ql = q.trim().toLowerCase();
    if (!next || !this.matches.length) {
      const ids = new Set<string>();
      for (const c of this.s.cells) {
        if (c.name.toLowerCase().includes(ql) || c.type.toLowerCase().includes(ql) || c.title.toLowerCase() === ql) ids.add(this.view!.visibleNode.get(c.id) ?? c.id);
      }
      this.matches = [...ids].filter((id) => this.nodePos.has(id));
      this.matchIdx = -1;
      for (const p of this.root.querySelectorAll<SVGPathElement>(".wire")) if (p.dataset.net?.toLowerCase().includes(ql)) p.classList.add("hl");
    }
    for (const id of this.matches) this.nodeEls.get(id)?.classList.add("match");
    if (this.matches.length) {
      this.matchIdx = (this.matchIdx + 1) % this.matches.length;
      const p = this.nodePos.get(this.matches[this.matchIdx])!;
      this.pz.focus(p.x + p.w / 2, p.y + p.h / 2, Math.max(this.pz.v.k, 0.9));
    }
    return this.matches.length;
  }

  /** The editor cursor is on file:line: highlight what came from it. */
  highlightLine(file: string, line: number): void {
    for (const el of this.root.querySelectorAll(".blk-g.hl")) el.classList.remove("hl");
    if (!this.s) return;
    const base = file.replace(/^.*[\\/]/, "");
    for (const c of this.s.cells) {
      if (c.src.some((r) => r.line === line && r.file.replace(/^.*[\\/]/, "") === base)) {
        const vid = this.view?.visibleNode.get(c.id) ?? c.id;
        this.nodeEls.get(vid)?.classList.add("hl");
      }
    }
  }

  /** For tests and the demo: layout statistics of the current drawing. */
  get stats() {
    return this.layout?.stats;
  }
}

function cellTip(c: SchCell, crit: boolean, vi: SchematicViewInput | null): string {
  const lines = [`${c.title}  ${c.type}`, c.name];
  if (c.src.length) lines.push(c.src.map((s) => `${s.file}:${s.line}`).join(", ") + (c.srcInferred ? " (inferred from neighbours)" : ""));
  else if (c.kind !== "port") lines.push("generated (no source line)");
  const init = c.params.LUT_INIT ?? c.params.INIT;
  if (init) lines.push(`INIT ${init}`);
  const tags = c.ports.filter((p) => p.tag !== undefined).map((p) => `${p.name}=${p.tag}`);
  if (tags.length) lines.push(`tied: ${tags.join(" ")}`);
  // wires that lead outside the view
  for (const p of c.ports) {
    const t = vi?.portTags.get(c.id + "." + p.name);
    if (t) lines.push(`${p.name}: ${t}`);
  }
  if (crit) lines.push("on the critical path");
  return lines.join("\n");
}
