// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hussain Khan and contributors

// The toolchain table (the `doctor` result as HTML). No vscode import: unit-testable.
import { DoctorResult } from "./protocol";
import { extrasFromHint } from "./pythonEnv";
import { escapeHtml } from "./webviewHtml";

export function renderDoctor(r: DoctorResult): string {
  const toolByName = new Map(r.tools.map((t) => [t.name, t]));
  const rows = r.features.map((f) => {
    // "a|b" in `missing`: either tool would do
    const missing = (f.missing ?? []).flatMap((m) => m.split("|"));
    const needs = (f.missing ?? []).map((m) => escapeHtml(m.replace(/\|/g, " or "))).join(", ") || "-";
    const extras = new Set<string>();
    const hints = new Set<string>();
    for (const m of f.ok ? [] : missing) {
      const t = toolByName.get(m);
      const ex = extrasFromHint(t?.install ?? undefined);
      ex.forEach((e) => extras.add(e));
      if (!ex.length && t?.install) {
        hints.add(t.install);
      }
    }
    const action =
      [...extras].map((e) => `<button data-extras="${escapeHtml(e)}">Install ${escapeHtml(e)}</button>`).join(" ") +
      [...hints].map((h) => ` <span class="dim">${escapeHtml(h)}</span>`).join("");
    return `<tr><td>${escapeHtml(f.title ?? f.id)}</td><td class="${f.ok ? "ok" : "warn"}">${f.ok ? "ready" : "missing"}</td><td>${needs}</td><td>${action}</td></tr>`;
  });
  const tools = r.tools.map(
    (t) =>
      `<tr><td>${escapeHtml(t.name)}</td><td class="${t.found ? "ok" : "warn"}">${t.found ? "found" : "missing"}</td><td>${escapeHtml(t.version ?? "")}</td><td class="dim">${escapeHtml(t.path ?? "")}</td></tr>`,
  );
  return `<h2>Toolchain</h2>
<table><tr><th>Feature</th><th>Status</th><th>Needs</th><th></th></tr>${rows.join("")}</table>
<h3>Tools</h3>
<table><tr><th>Tool</th><th>Status</th><th>Version</th><th>Where</th></tr>${tools.join("")}</table>
<p class="dim">Installs go into the private environment only, never with administrator rights. Vendor tools (Vivado, Quartus, ISE) are used when found and cannot be installed from here.</p>
<p><button id="refresh">Check again</button></p>`;
}
