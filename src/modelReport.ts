// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hussain Khan and contributors

import * as path from "path";
import { ImportModelResult } from "./protocol";
import { escapeHtml } from "./webviewHtml";

export function renderReport(r: ImportModelResult): string {
  const rep: Partial<ImportModelResult["report"]> = r.report ?? {};
  const pct = (v: number | undefined) => (v === undefined ? "not reported" : `${(v * 100).toFixed(1)} %`);
  const acc = (v: number | undefined) => (v === undefined ? "not measured (no labels given)" : pct(v));
  // a layer is a line of text (the importer's own description) or a record of named figures
  const layers = (rep.layers ?? []).map((l) => (l !== null && typeof l === "object" ? (l as Record<string, unknown>) : { layer: l }));
  const cols = [...new Set(layers.flatMap((l) => Object.keys(l)))];
  const table = layers.length
    ? `<table><tr>${cols.map((c) => `<th>${escapeHtml(c)}</th>`).join("")}</tr>${layers
        .map((l) => `<tr>${cols.map((c) => `<td>${escapeHtml(String(l[c] ?? ""))}</td>`).join("")}</tr>`)
        .join("")}</table>`
    : '<p class="dim">No per-layer table reported.</p>';
  return `<h2>Model import</h2>
<p>Generated module: <code>${escapeHtml(path.basename(r.module))}</code></p>
<table style="width:auto"><tr><th>Float model accuracy</th><td>${acc(rep.floatAccuracy)}</td></tr>
<tr><th>Integer (int8) model accuracy</th><td>${acc(rep.intAccuracy)}</td></tr>
<tr><th>Agreement float vs integer${rep.inputs ? ` (${rep.inputs} calibration rows)` : ""}</th><td>${pct(rep.agreement)}</td></tr></table>
<h3>Layers</h3>${table}
<p><button id="prepare">Prepare for FPGA</button> <span class="dim">Builds, verifies and opens the hardware view. Loading onto a board is a separate button there.</span></p>`;
}
