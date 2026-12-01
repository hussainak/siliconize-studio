// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hussain Khan and contributors

/** The hardware view webview: tab bar, the three views, the side panel and the status line. */

import { Grouping } from "./model/schematicView";
import { SrcRef } from "./model/yosys";
import { Controller, describeError, FromWebview, Host, LoadStateName, PanelContext, ViewName, ViewSink } from "./protocol";
import { DataflowViewer } from "./render/dataflow";
import { DeviceView } from "./render/device";
import { html } from "./render/dom";
import { renderPanel } from "./render/panel";
import { NetlistData, SchematicView, ViewCallbacks } from "./render/schematic";
import css from "./styles.css";
import type { DataflowData } from "./model/dataflow";
import type { PlacementData } from "./model/device";
import { tooNarrow } from "./model/viewport";
import { timingView, TimingView } from "./model/timing";

declare function acquireVsCodeApi(): { postMessage(m: unknown): void };

/** The nonce of this script (VS Code webviews load it with one). */
const NONCE = (document.currentScript as HTMLScriptElement | null)?.nonce;

const TABS: [ViewName, string][] = [["schematic", "Schematic"], ["dataflow", "Dataflow / FSM"], ["device", "Device"]];

class App implements ViewSink {
  private controller: Controller;
  private active: ViewName = "schematic";
  private hosts = {} as Record<ViewName, HTMLDivElement>;
  private tabs = {} as Record<ViewName, HTMLButtonElement>;
  private data: Partial<Record<ViewName, unknown>> = {};
  private status: Partial<Record<ViewName, { text: string; cls?: string }[]>> = {};
  private schematic?: SchematicView;
  private dataflow?: DataflowViewer;
  private device?: DeviceView;
  private statusEl: HTMLDivElement;
  private panelEl: HTMLElement;
  private titleEl: HTMLSpanElement;
  private search: HTMLInputElement;
  private grouping: HTMLSelectElement;
  private lines: HTMLInputElement;
  private ctx: PanelContext = {};
  private load: { state: LoadStateName; detail?: string } = { state: "idle" };
  private pending = 0;

  constructor(host: Host) {
    this.controller = new Controller(host, this);
    const style = document.createElement("style");
    if (NONCE) style.nonce = NONCE; // the page's Content-Security-Policy admits styles by nonce only
    style.textContent = css;
    document.head.appendChild(style);
    const root = html("div", { class: "hv" }, document.body);
    const bar = html("div", { class: "hv-toolbar", role: "toolbar" }, root);
    this.titleEl = html("span", { class: "hv-title" }, bar, "Hardware view");
    const tabs = html("div", { class: "hv-tabs", role: "tablist" }, bar);
    for (const [v, label] of TABS) {
      const b = html("button", { class: "hv-tab", role: "tab", "aria-selected": "false", type: "button" }, tabs, label);
      b.addEventListener("click", () => this.activate(v));
      this.tabs[v] = b;
    }
    html("span", { class: "hv-spacer" }, bar);
    const tools = html("div", { class: "hv-tools" }, bar);
    this.search = html("input", { class: "hv-input", type: "search", placeholder: "Search cells, nets…", "aria-label": "Search" }, tools);
    this.search.addEventListener("input", () => this.schematic?.search(this.search.value));
    this.search.addEventListener("keydown", (e) => {
      if (e.key === "Enter") this.schematic?.search(this.search.value, true);
    });
    this.grouping = html("select", { class: "hv-select", "aria-label": "Group by" }, tools);
    for (const [v, l] of [["source", "Group: Python source"], ["module", "Group: module"], ["flat", "Flat"]]) html("option", { value: v }, this.grouping, l);
    this.grouping.addEventListener("change", () => this.track(this.schematic?.setGrouping(this.grouping.value as Grouping), "schematic"));
    const ll = html("label", { class: "hv-tools", title: "Source line labels" }, tools);
    this.lines = html("input", { type: "checkbox" }, ll);
    this.lines.checked = true;
    html("span", {}, ll, "lines");
    this.lines.addEventListener("change", () => this.schematic?.setLineLabels(this.lines.checked));
    const btn = (label: string, title: string, f: () => void) => {
      const b = html("button", { class: "hv-btn", type: "button", title, "aria-label": title }, tools, label);
      b.addEventListener("click", f);
    };
    btn("Fit", "Fit to window", () => this.current()?.fit());
    btn("−", "Zoom out", () => this.current()?.zoom(1 / 1.25));
    btn("+", "Zoom in", () => this.current()?.zoom(1.25));
    btn("☰", "Toggle side panel", () => this.panelEl.classList.toggle("hidden"));
    const main = html("div", { class: "hv-main" }, root);
    for (const [v] of TABS) {
      const h = html("div", { class: "hv-view" }, main);
      h.style.cssText = "position:absolute;inset:0;display:none";
      html("div", { class: "hv-empty" }, h, "No data yet: compile the design to see this view.");
      this.hosts[v] = h;
    }
    this.narrowEl = html("div", { class: "hv-narrow", role: "status" }, main, "Widen this panel to see the hardware view");
    this.narrowEl.style.display = "none";
    new ResizeObserver(() => this.checkNarrow(main)).observe(main);
    this.panelEl = html("aside", { class: "hv-panel", "aria-label": "Design summary" }, root);
    this.statusEl = html("div", { class: "hv-status", role: "status" }, root);
    window.addEventListener("message", (e) => this.controller.handle(e.data));
    // the last resort: an error nothing else caught (a timer, an event handler) goes to the status line
    window.addEventListener("error", (e) => this.showError(describeError(e.error ?? e.message)));
    window.addEventListener("unhandledrejection", (e) => this.showError(describeError(e.reason)));
    window.addEventListener("keydown", (e) => {
      if (e.target instanceof HTMLInputElement) return;
      if (e.key === "+" || e.key === "=") this.current()?.zoom(1.25);
      else if (e.key === "-") this.current()?.zoom(1 / 1.25);
      else if (e.key === "0" || e.key === "f") this.current()?.fit();
      else if (e.key === "/") {
        e.preventDefault();
        this.search.focus();
      }
    });
    this.activate("schematic");
    this.renderPanel();
    // VS Code switches theme by changing the body class and the variables: the canvas re-reads them
    new MutationObserver(() => requestAnimationFrame(() => this.device?.refreshTheme())).observe(document.body, { attributes: true, attributeFilter: ["class", "style"] });
    this.controller.ready();
  }

  private callbacks(view: ViewName): ViewCallbacks {
    return {
      reveal: (r: SrcRef) => this.controller.reveal(r.file, r.line, r.col),
      status: (items) => {
        this.status[view] = items;
        if (view === this.active) this.renderStatus();
        this.renderPanel();
      },
    };
  }

  private narrowEl!: HTMLElement;
  private narrow = false;

  /** Too small to lay out or draw: show the message instead; redraw once the area grows. */
  private checkNarrow(main: HTMLElement): void {
    const r = main.getBoundingClientRect();
    const n = tooNarrow(r.width, r.height);
    if (n === this.narrow) return;
    this.narrow = n;
    main.classList.toggle("narrow", n);
    this.narrowEl.style.display = n ? "flex" : "none";
    if (!n) requestAnimationFrame(() => this.current()?.fit());
  }

  private current(): { fit(): void; zoom(f: number): void } | undefined {
    return this.active === "schematic" ? this.schematic : this.active === "dataflow" ? this.dataflow : this.device;
  }

  private activate(v: ViewName): void {
    this.active = v;
    for (const [n] of TABS) {
      this.hosts[n].style.display = n === v ? "block" : "none";
      this.tabs[n].setAttribute("aria-selected", String(n === v));
    }
    this.search.style.display = v === "schematic" ? "" : "none";
    this.grouping.style.display = v === "schematic" ? "" : "none";
    (this.lines.parentElement as HTMLElement).style.display = v === "schematic" ? "" : "none";
    this.renderStatus();
    if (v === "device") requestAnimationFrame(() => this.device?.fit());
  }

  private track(p: Promise<unknown> | undefined, view: ViewName): void {
    if (!p) return;
    this.pending++;
    document.body.dataset.busy = "1";
    p.catch((e) => this.failed(describeError(e), view)).finally(() => {
      if (--this.pending === 0) {
        delete document.body.dataset.busy;
        if (this.schematic) this.grouping.value = this.schematic.groupingMode;
      }
    });
  }

  private showError(msg: string): void {
    this.statusEl.replaceChildren(html("span", { class: "crit" }, undefined, msg));
  }

  /** A view could not be made: say why where the view would be (unless an earlier result is shown there). */
  error(message: string, view?: ViewName): void {
    const empty = view && this.hosts[view].querySelector(".hv-empty");
    if (empty) empty.textContent = message;
    if (!view || view === this.active) this.showError(message);
  }

  /** Drawing a view threw: a readable panel over that view (the other views are unaffected), and the status line. */
  failed(message: string, view?: ViewName): void {
    if (view) {
      const host = this.hosts[view];
      host.querySelector(".hv-error")?.remove();
      const box = html("div", { class: "hv-error", role: "alert" }, host);
      html("div", { class: "hv-error-title" }, box, `The ${TABS.find(([v]) => v === view)![1].toLowerCase()} view could not be drawn`);
      html("pre", { class: "hv-error-msg" }, box, message);
      html("div", { class: "hv-note" }, box, "The other views are not affected. Please report this message; compiling again redraws the view.");
    }
    if (!view || view === this.active) this.showError(message);
  }

  /** Demo and screenshot hook (see demo/view.html). */
  async demoOpen(open: string, focus?: string | null): Promise<void> {
    // the show messages are delivered asynchronously: wait for the schematic to be drawn
    for (let i = 0; i < 1200 && (!this.schematic || this.pending || !this.schematic.stats); i++) await new Promise((r) => setTimeout(r, 50));
    if (!this.schematic) return;
    this.activate("schematic");
    const p = this.schematic.demo(open, focus);
    this.track(p, "schematic");
    await p;
  }

  // ---- ViewSink ------------------------------------------------------------------------------
  show(view: ViewName, data: unknown, focus?: boolean): void {
    if (focus) this.activate(view);
    this.data[view] = data;
    const host = this.hosts[view];
    host.querySelector(".hv-empty")?.remove();
    host.querySelector(".hv-error")?.remove();
    const top = (data as { top?: string } | null)?.top;
    if (top) this.titleEl.textContent = `Hardware view: ${top}`;
    try {
      if (view === "schematic") {
        this.schematic ??= new SchematicView(host, this.callbacks("schematic"));
        this.track(this.schematic.setData(data as NetlistData), view);
      } else if (view === "dataflow") {
        this.dataflow ??= new DataflowViewer(host, this.callbacks("dataflow"));
        this.track(this.dataflow.setData(data as DataflowData), view);
      } else {
        // the canvas measures its host: show it while drawing, then hide it again (whatever happens)
        this.device ??= new DeviceView(host, this.callbacks("device"));
        if (this.active !== "device") host.style.display = "block";
        this.device.setData(data as PlacementData);
      }
    } finally {
      if (view === "device" && this.active !== "device") host.style.display = "none";
      this.renderStatus();
      this.renderPanel();
    }
  }

  theme(kind?: string): void {
    if (kind) {
      document.body.classList.remove("vscode-light", "vscode-dark", "vscode-high-contrast");
      document.body.classList.add(kind === "highContrast" ? "vscode-high-contrast" : `vscode-${kind}`);
    }
    // SVG follows the CSS variables by itself; the canvas re-reads them
    requestAnimationFrame(() => this.device?.refreshTheme());
  }

  context(ctx: PanelContext): void {
    this.ctx = ctx;
    if (ctx.top) this.titleEl.textContent = `Hardware view: ${ctx.top}`;
    this.renderStatus();
    this.renderPanel();
  }

  loadState(state: LoadStateName, detail?: string): void {
    this.load = { state, detail };
    this.renderPanel();
  }

  highlight(file: string, line: number): void {
    this.schematic?.highlightLine(file, line);
    this.dataflow?.highlightLine(file, line);
  }

  // ---- panel and status ----------------------------------------------------------------------
  /** The design's timing, from the best source there is: the same in the status line of every view and in the panel. */
  private timing(): TimingView | undefined {
    return timingView(this.data.schematic as NetlistData | undefined, this.data.device as PlacementData | undefined, this.ctx.timing);
  }

  private renderStatus(): void {
    const items = [...(this.status[this.active] ?? [])];
    const t = this.timing();
    if (t && items.length) items.push({ text: t.text, cls: t.state === "fail" ? "crit" : undefined });
    this.statusEl.replaceChildren(...items.map((i) => html("span", i.cls ? { class: i.cls } : {}, undefined, i.text)));
  }

  private renderPanel(): void {
    try {
      this.drawPanel();
    } catch (e) {
      // the summary must not take a view down with it
      this.panelEl.replaceChildren(html("div", { class: "hv-error-msg" }, undefined, `The summary could not be drawn: ${describeError(e)}`));
    }
  }

  private drawPanel(): void {
    const placement = this.data.device as PlacementData | undefined;
    const netlist = this.data.schematic as NetlistData | undefined;
    let utilization: [string, number, number][] = [];
    let utilSource: string | undefined;
    let utilScope: string | undefined;
    if (placement?.utilization) {
      utilization = this.device?.model?.utilization ?? [];
      utilScope = placement.scope === "design" ? "design" : "board";
      utilSource = placement.kind === "estimate" ? `estimate: ${placement.placer ?? "fit model"}` : `measured: ${placement.placer ?? "placer"}`;
    } else if (this.ctx.fit?.luts !== undefined && this.ctx.fit.limit) {
      utilization = [["LUT", this.ctx.fit.luts, this.ctx.fit.limit]];
      utilSource = `fit estimate for ${this.ctx.fit.device ?? "the device"}`;
    }
    const family = placement?.device?.family ?? netlist?.family;
    const design = { family, device: placement?.device?.name };
    renderPanel(this.panelEl, { ctx: this.ctx, utilization, utilSource, utilScope, timing: this.timing(), load: this.load, design }, () => this.controller.requestLoad(), () => this.controller.openVerilog());
  }
}

function hostApi(): Host {
  try {
    const api = acquireVsCodeApi();
    return { postMessage: (m: FromWebview) => api.postMessage(m) };
  } catch {
    // outside VS Code (the demo page): post to the parent window, if any, and log
    return {
      postMessage: (m: FromWebview) => {
        window.dispatchEvent(new CustomEvent("hv-post", { detail: m }));
        if (window.parent !== window) window.parent.postMessage(m, "*");
      },
    };
  }
}

const app = new App(hostApi());
(window as unknown as { __hv: App }).__hv = app;
