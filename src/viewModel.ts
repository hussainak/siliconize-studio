// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hussain Khan and contributors

// What the hardware view webview is sent (webview/src/protocol.ts is the other end) and how
// service results become it. No vscode import: unit-testable.
import * as path from "path";
import { BoardInfo, FitResult, IrGraphResult, RunBoardResult, ScheduleResult, StepState, Timing, VerifyStepName } from "./protocol";

export type HardwareViewKind = "schematic" | "dataflow" | "device";
export const VIEW_KINDS: HardwareViewKind[] = ["schematic", "dataflow", "device"];
export type ThemeKind = "light" | "dark" | "highContrast";
export type CheckState = StepState | "running";

export interface PanelContext {
  top?: string;
  board?: { name: string; title?: string; device?: string; port?: string | null };
  build?: { state: "ok" | "fail" | "notRun" | "running"; detail?: string };
  verify?: Array<{ step: string; state: CheckState; detail?: string }>;
  fit?: { device?: string; luts?: number; limit?: number; yosysLuts?: number };
  /** The timing report of the build of the board design (after a load that built it). */
  timing?: Timing;
}

/** extension -> webview */
export type ToWebview =
  | { type: "show"; view: HardwareViewKind; data: unknown; focus?: boolean }
  | { type: "theme"; kind?: ThemeKind }
  | { type: "context"; data: PanelContext }
  | { type: "loadState"; state: string; detail?: string }
  | { type: "highlight"; file: string; line: number }
  | { type: "error"; view?: HardwareViewKind; message: string };

/** webview -> extension */
export type FromWebview =
  | { type: "ready" }
  | { type: "reveal"; file: string; line: number; col?: number }
  | { type: "load"; board?: string; port?: string; flash?: boolean }
  | { type: "openVerilog" };

/** The side panel: what is known about the design, its board and its checks. */
export function panelContext(o: {
  top: string;
  board?: BoardInfo;
  port?: string;
  build?: PanelContext["build"];
  verify?: PanelContext["verify"];
  fit?: FitResult;
  timing?: Timing;
}): PanelContext {
  const ctx: PanelContext = { top: o.top, build: o.build ?? { state: "notRun" } };
  if (o.board) {
    ctx.board = { name: o.board.name, title: o.board.title, device: o.board.device ?? undefined, port: o.port ?? null };
  }
  if (o.verify) {
    ctx.verify = o.verify.map((s) => ({ step: s.step, state: s.state, detail: s.detail }));
  }
  if (o.fit) {
    ctx.fit = { device: o.fit.device, luts: o.fit.luts, limit: o.fit.limit, yosysLuts: o.fit.yosysLuts };
  }
  if (o.timing) {
    ctx.timing = o.timing;
  }
  return ctx;
}

/** The dataflow view's data: the compiler's graph and its schedule. */
export function dataflowData(graph: IrGraphResult, schedule: ScheduleResult | undefined, top: string, file: string): unknown {
  return { graph, schedule, top, file: path.basename(file) };
}

/**
 * Why a view could not be made, for the place where the view would be. A missing tool points at the
 * toolchain check; a tool that ran and refused the design (the placer: the design does not fit the
 * device) is that tool's verdict on the design, which loading, with its own build, will meet too.
 */
export function viewErrorText(kind: string | undefined, text: string): string {
  if (kind === "toolMissing") {
    return `${text} (see the toolchain check)`;
  }
  if (kind === "toolFailed") {
    return `${text}\n\nThis is the tool's own result for this design and device, not a fault of the view. "Load onto FPGA" builds the design with the same tool and reports what it finds.`;
  }
  return text;
}

/**
 * The file a view asked to reveal. The views name Python files as the generated Verilog does: by
 * base name, the design's own file or a module next to it.
 */
export function revealPath(file: string, designFile: string): string {
  if (path.isAbsolute(file)) {
    return file;
  }
  return path.basename(file) === path.basename(designFile) ? designFile : path.join(path.dirname(designFile), file);
}

/**
 * The verification steps that apply to a design. A cycle-level design (pins) has no IR to compare, so it is
 * checked as RTL and as the vendor netlist; every step asked for must still pass before loading.
 */
export function verifyStepsFor(kind: string | undefined): VerifyStepName[] {
  return kind === "cycle" ? ["rtl", "netlist"] : ["ir", "rtl", "netlist"];
}

/** What the view shows once the service answered "Load onto FPGA". */
export interface LoadOutcome {
  /** The text of the done state. */
  text: string;
  ok: boolean;
  /** A design on pins: the pins are the result; there is no vector exchange to report. */
  pins: boolean;
}

export function loadOutcome(r: RunBoardResult): LoadOutcome {
  if (r.check === "pins") {
    return { text: r.message, ok: true, pins: true };
  }
  return { text: `${r.matched}/${r.total} matched, ${r.callsPerSecond} calls/s, link retries ${r.link.retries}`, ok: r.matched === r.total, pins: false };
}
