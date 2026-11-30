// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hussain Khan and contributors

/**
 * Timing of the design, as the status line and the side panel state it. A place-and-route tool's report
 * (the board design's build, or its placement) is preferred to the compiler's delay-model estimate; an
 * estimate is always labelled one, and reads as a failure only when it misses the clock by more than
 * the model's margin and no tool has reported.
 */

/** The `timing` of a service result (netlist_json, placement, run_board): see docs/SERVICE_PROTOCOL.md. */
export interface TimingData {
  fmaxMHz?: number | null;
  periodNs?: number | null;
  clockMHz?: number | null;
  met?: boolean | null;
  /** true: the compiler's delay model; false: a place-and-route tool's report. */
  estimated?: boolean;
  source?: string;
}

/** A critical path with the tool's own figures (the demo fixtures carry nextpnr's this way). */
interface CriticalPath {
  delayNs?: number;
  fmaxMHz?: number | null;
  source?: string;
}

export type TimingState = "met" | "fail" | "marginal" | "unknown";

export interface TimingView {
  fmaxMHz: number;
  periodNs: number;
  clockMHz?: number;
  estimated: boolean;
  state: TimingState;
  source?: string;
  /** One line for the status bar. */
  text: string;
}

/** An estimate must miss the clock period by more than this share of it before it is shown as a failure. */
export const ESTIMATE_MARGIN = 0.1;

const mhz = (v: number): string => `${Number(v.toFixed(v < 100 ? 1 : 0))} MHz`;

function measured(t: TimingData | null | undefined): TimingData | undefined {
  return t && typeof t.fmaxMHz === "number" && t.fmaxMHz > 0 ? t : undefined;
}

function ofCritical(c: CriticalPath | null | undefined): TimingData | undefined {
  // a path without an Fmax is a path through the dataflow graph, not a clock period
  return c && typeof c.fmaxMHz === "number" && c.fmaxMHz > 0 ? { fmaxMHz: c.fmaxMHz, periodNs: c.delayNs, estimated: false, source: c.source } : undefined;
}

/**
 * The timing to show, from what is known: `build` (the routed board design), the placement and the
 * netlist, in that order of trust; the first tool report wins, else the first estimate.
 */
export function timingView(
  netlist?: { timing?: TimingData | null; critical?: CriticalPath | null } | null,
  placement?: { timing?: TimingData | null; critical?: CriticalPath | null } | null,
  build?: TimingData | null,
): TimingView | undefined {
  const all = [measured(build), measured(placement?.timing), ofCritical(placement?.critical), measured(netlist?.timing), ofCritical(netlist?.critical)].filter((t): t is TimingData => !!t);
  const t = all.find((x) => !x.estimated) ?? all[0];
  if (!t) return undefined;
  const fmaxMHz = t.fmaxMHz as number;
  const periodNs = t.periodNs ?? 1000 / fmaxMHz;
  const clockMHz = t.clockMHz ?? all.find((x) => x.clockMHz)?.clockMHz ?? undefined;
  const estimated = t.estimated === true;
  let state: TimingState = "unknown";
  if (clockMHz) {
    const budget = 1000 / clockMHz;
    if (estimated) state = periodNs <= budget ? "met" : periodNs > budget * (1 + ESTIMATE_MARGIN) ? "fail" : "marginal";
    else state = (t.met ?? fmaxMHz >= clockMHz) ? "met" : "fail";
  }
  const what = `${estimated ? "estimated " : ""}Fmax ${mhz(fmaxMHz)}`;
  const verdict = !clockMHz ? "" : state === "met" ? `, meets ${mhz(clockMHz)}` : state === "fail" ? `, below the ${mhz(clockMHz)} clock` : `, close to the ${mhz(clockMHz)} clock`;
  return { fmaxMHz, periodNs, clockMHz, estimated, state, source: t.source, text: what + verdict };
}

/** How the panel words the verdict. */
export function timingVerdict(t: TimingView): string {
  if (!t.clockMHz) return "no clock target";
  const clock = mhz(t.clockMHz);
  if (t.state === "met") return t.estimated ? `${clock}: met (estimate)` : `${clock}: met`;
  if (t.state === "fail") return t.estimated ? `${clock}: probably not met (estimate)` : `${clock}: NOT met`;
  return `${clock}: within the estimate's margin`;
}
