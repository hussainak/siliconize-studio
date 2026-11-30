// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hussain Khan and contributors

import { Summary } from "./protocol";

/** "42 LUT · 1 DSP · 3 cycles · 50 MHz met"; missing figures are left out, never invented. */
export function formatSummary(s: Summary | undefined, stale = false): string | undefined {
  if (!s) {
    return undefined;
  }
  const parts: string[] = [];
  if (s.luts != null) {
    parts.push(`${parts.length === 0 ? "design: " : ""}${s.luts} LUT`);
  }
  if (s.dsp != null) {
    parts.push(`${s.dsp} DSP`);
  }
  if (s.latencyCycles != null) {
    const [a, b] = Array.isArray(s.latencyCycles) ? s.latencyCycles : [s.latencyCycles, s.latencyCycles];
    parts.push(a === b ? `${a} cycles` : `${a}-${b} cycles`);
  }
  if (s.clockMHz != null) {
    const mhz = Number.isInteger(s.clockMHz) ? String(s.clockMHz) : s.clockMHz.toFixed(1);
    parts.push(`${mhz} MHz ${s.timingMet === true ? "met" : s.timingMet === false ? "NOT met" : "not checked"}`);
  }
  if (!parts.length) {
    return undefined;
  }
  return (stale ? "(stale) " : "") + parts.join(" · ");
}
