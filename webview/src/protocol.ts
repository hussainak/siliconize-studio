// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hussain Khan and contributors

/**
 * Message protocol between the extension host and the hardware view webview.
 *
 * extension -> webview
 *   {type:"show", view:"schematic"|"dataflow"|"device", data, focus?}   data: the service result
 *       (docs/SERVICE_PROTOCOL.md); focus: also switch to this tab
 *       schematic: netlist_json result {yosys, critical?, source?}
 *                  source: the Python lines behind the generated Verilog (model/source.ts); with it
 *                  the blocks of the schematic are Python statements, without it Verilog lines
 *       dataflow:  {graph: <ir_graph result>, schedule: <schedule result>}
 *       device:    placement result {kind:"placed"|"estimate", device, cells, utilization, timing?}
 *       `timing` of a netlist or a placement (model/timing.ts): the delay model's estimate, or the
 *       place-and-route tool's report, which is preferred
 *   {type:"theme", kind?:"light"|"dark"|"highContrast"}           the VS Code colour theme changed
 *   {type:"context", data:{top, board, build, verify, model, fit, timing}} side panel: board, checks, ML model,
 *                                                                  the built design's timing report
 *   {type:"loadState", state, detail?}                             progress of "Load onto FPGA"
 *   {type:"highlight", file, line}                                 the editor cursor moved to a line
 *   {type:"error", view?, message}                                 a view could not be made (a missing tool, ...)
 * webview -> extension
 *   {type:"ready"}                    once loaded (the extension then sends show/context)
 *   {type:"reveal", file, line, col?} a block, node or tile was clicked
 *   {type:"load", board, port?}       the user pressed "Load onto FPGA"
 *   {type:"openVerilog"}              the user pressed "View Verilog" (the generated Verilog of this design)
 */

import type { TimingData } from "./model/timing";

export type ViewName = "schematic" | "dataflow" | "device";
export type LoadStateName = "idle" | "building" | "ready" | "loading" | "done" | "error";
export type CheckState = "pass" | "fail" | "notRun" | "running";

export interface VerifyStep {
  step: string;
  state: CheckState;
  detail?: string;
}

export interface BoardInfo {
  name: string;
  title?: string;
  device?: string;
  port?: string | null;
}

export interface ModelInfo {
  name: string;
  framework?: string;
  float_accuracy?: number;
  int8_accuracy?: number;
  agreement?: number;
  split?: string;
  n?: number;
}

export interface PanelContext {
  top?: string;
  board?: BoardInfo;
  build?: { state: "ok" | "fail" | "notRun" | "running"; detail?: string };
  verify?: VerifyStep[];
  model?: ModelInfo;
  fit?: { device?: string; luts?: number; limit?: number; yosysLuts?: number };
  /** The timing report of the board design's build (place and route), once it was built. */
  timing?: TimingData | null;
}

export type ToWebview =
  | { type: "show"; view: ViewName; data: unknown; focus?: boolean }
  | { type: "theme"; kind?: "light" | "dark" | "highContrast" }
  | { type: "context"; data: PanelContext }
  | { type: "loadState"; state: LoadStateName; detail?: string }
  | { type: "highlight"; file: string; line: number }
  | { type: "error"; view?: ViewName; message: string };

export type FromWebview =
  | { type: "ready" }
  | { type: "reveal"; file: string; line: number; col?: number }
  | { type: "load"; board: string; port?: string }
  | { type: "openVerilog" };

const VIEWS: ViewName[] = ["schematic", "dataflow", "device"];
const LOAD_STATES: LoadStateName[] = ["idle", "building", "ready", "loading", "done", "error"];

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Validate a message from the extension; anything malformed yields null (and is ignored). */
export function parseToWebview(msg: unknown): ToWebview | null {
  if (!isObj(msg) || typeof msg.type !== "string") return null;
  switch (msg.type) {
    case "show":
      if (!VIEWS.includes(msg.view as ViewName) || !isObj(msg.data)) return null;
      return { type: "show", view: msg.view as ViewName, data: msg.data, ...(msg.focus === true ? { focus: true } : {}) };
    case "theme": {
      const k = msg.kind;
      if (k !== undefined && k !== "light" && k !== "dark" && k !== "highContrast") return null;
      return k ? { type: "theme", kind: k } : { type: "theme" };
    }
    case "context":
      if (!isObj(msg.data)) return null;
      return { type: "context", data: msg.data as PanelContext };
    case "loadState":
      if (!LOAD_STATES.includes(msg.state as LoadStateName)) return null;
      return { type: "loadState", state: msg.state as LoadStateName, detail: typeof msg.detail === "string" ? msg.detail : undefined };
    case "highlight":
      if (typeof msg.file !== "string" || typeof msg.line !== "number") return null;
      return { type: "highlight", file: msg.file, line: msg.line };
    case "error":
      if (typeof msg.message !== "string" || (msg.view !== undefined && !VIEWS.includes(msg.view as ViewName))) return null;
      return { type: "error", message: msg.message, ...(msg.view !== undefined ? { view: msg.view as ViewName } : {}) };
    default:
      return null;
  }
}

/** What the controller drives (the real UI, or a recorder in tests). */
export interface ViewSink {
  show(view: ViewName, data: unknown, focus?: boolean): void;
  theme(kind?: string): void;
  context(ctx: PanelContext): void;
  loadState(state: LoadStateName, detail?: string): void;
  highlight(file: string, line: number): void;
  error(message: string, view?: ViewName): void;
  /** Drawing a view (or the page) threw: show the message there instead of a broken or blank view. */
  failed(message: string, view?: ViewName): void;
}

/** An exception as one readable line ("TypeError: ..."), whatever was thrown. */
export function describeError(e: unknown): string {
  if (e instanceof Error) return e.name && e.name !== "Error" ? `${e.name}: ${e.message}` : e.message || e.name;
  return typeof e === "string" ? e : JSON.stringify(e) ?? String(e);
}

export interface Host {
  postMessage(msg: FromWebview): void;
}

/** Routes extension messages to the UI and UI actions to the extension. */
export class Controller {
  private ctx: PanelContext = {};
  private load: { state: LoadStateName; detail?: string } = { state: "idle" };

  constructor(private host: Host, private sink: ViewSink) {}

  /** Call once the page has loaded. */
  ready(): void {
    this.host.postMessage({ type: "ready" });
  }

  /** Handle one raw message; returns false for a malformed or unknown one. A message whose view throws is
   * reported to that view (sink.failed), never left to blank the page or stop later messages. */
  handle(raw: unknown): boolean {
    const m = parseToWebview(raw);
    if (!m) return false;
    try {
      this.dispatch(m);
    } catch (e) {
      this.sink.failed(describeError(e), m.type === "show" ? m.view : undefined);
    }
    return true;
  }

  private dispatch(m: ToWebview): void {
    switch (m.type) {
      case "show":
        this.sink.show(m.view, m.data, m.focus);
        break;
      case "theme":
        this.sink.theme(m.kind);
        break;
      case "context":
        this.ctx = m.data;
        this.sink.context(m.data);
        break;
      case "loadState":
        this.load = { state: m.state, detail: m.detail };
        this.sink.loadState(m.state, m.detail);
        break;
      case "highlight":
        this.sink.highlight(m.file, m.line);
        break;
      case "error":
        this.sink.error(m.message, m.view);
        break;
    }
  }

  reveal(file: string, line: number, col?: number): void {
    if (!file || !(line >= 1)) return;
    this.host.postMessage(col !== undefined ? { type: "reveal", file, line, col } : { type: "reveal", file, line });
  }

  /** "View Verilog": always available (the extension compiles first when needed). */
  openVerilog(): void {
    this.host.postMessage({ type: "openVerilog" });
  }

  /** "Load onto FPGA": only sent when the button is enabled. */
  requestLoad(): boolean {
    const g = loadGate(this.ctx, this.load.state);
    if (!g.enabled || !this.ctx.board) return false;
    const port = this.ctx.board.port ?? undefined;
    this.host.postMessage(port ? { type: "load", board: this.ctx.board.name, port } : { type: "load", board: this.ctx.board.name });
    return true;
  }

  get context(): PanelContext {
    return this.ctx;
  }
}

/**
 * Whether "Load onto FPGA" may be pressed, and the button label. Nothing is loaded until the build
 * and every verification step before the board step have passed.
 */
export function loadGate(ctx: PanelContext, state: LoadStateName): { enabled: boolean; label: string; reason?: string } {
  if (state === "building") return { enabled: false, label: "Building…", reason: "build in progress" };
  if (state === "loading") return { enabled: false, label: "Loading…", reason: "loading in progress" };
  if (!ctx.board) return { enabled: false, label: "Load onto FPGA", reason: "no board selected" };
  if (!ctx.build || ctx.build.state !== "ok") {
    const why = !ctx.build || ctx.build.state === "notRun" ? "build not run" : ctx.build.state === "running" ? "build running" : "build failed";
    return { enabled: false, label: "Load onto FPGA", reason: why };
  }
  const steps = (ctx.verify ?? []).filter((s) => s.step !== "board");
  if (!steps.length) return { enabled: false, label: "Load onto FPGA", reason: "verification not run" };
  const failed = steps.filter((s) => s.state === "fail");
  if (failed.length) return { enabled: false, label: "Load onto FPGA", reason: `verification failed: ${failed.map((s) => s.step).join(", ")}` };
  const open = steps.filter((s) => s.state !== "pass");
  if (open.length) return { enabled: false, label: "Load onto FPGA", reason: `not verified yet: ${open.map((s) => s.step).join(", ")}` };
  return { enabled: true, label: state === "done" ? "Load again" : "Load onto FPGA" };
}
