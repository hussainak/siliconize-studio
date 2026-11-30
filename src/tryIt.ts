// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hussain Khan and contributors

import * as vscode from "vscode";
import { compileTarget, handleServiceError, hashOf, resolveTarget } from "./compile";
import { Ctx, isCancel } from "./ctx";
import { parseSignature, ParamDef } from "./lensModel";
import { RpcError, TryCallResult, TryTarget } from "./protocol";
import { escapeHtml, makeNonce, page } from "./webviewHtml";

const SCRIPT = `
const vscode = acquireVsCodeApi();
const params = JSON.parse(document.getElementById('params').textContent);
const out = document.getElementById('out');
function args() {
  return params.map((p) => {
    const raw = document.getElementById('arg-' + p.name).value;
    try { return JSON.parse(raw); } catch (e) { return raw; }
  });
}
document.getElementById('call').addEventListener('click', () => {
  vscode.postMessage({type: 'call', target: document.getElementById('target').value, args: args()});
});
document.getElementById('batch').addEventListener('click', () => {
  vscode.postMessage({type: 'batch', target: document.getElementById('target').value, n: Number(document.getElementById('n').value) || 1000});
});
window.addEventListener('message', (ev) => {
  const m = ev.data;
  if (m.type !== 'result') return;
  out.textContent = '';
  for (const line of m.lines) { const d = document.createElement('div'); d.textContent = line.text; if (line.cls) d.className = line.cls; out.appendChild(d); }
});`;

export function formatResult(r: TryCallResult, target: string): Array<{ text: string; cls?: string }> {
  const lines: Array<{ text: string; cls?: string }> = [];
  if (r.python !== undefined || r.target !== undefined) {
    lines.push({ text: `Python: ${JSON.stringify(r.python)}` }, { text: `${target}: ${JSON.stringify(r.target)}` });
    lines.push(r.match ? { text: "match", cls: "ok" } : { text: "MISMATCH", cls: "bad" });
    if (r.ms !== undefined) {
      lines.push({ text: `${r.ms} ms for one call (a single call is dominated by the USB round trip)`, cls: "dim" });
    }
  }
  if (r.total !== undefined) {
    lines.push({ text: `${r.matched ?? 0}/${r.total} calls matched the Python model`, cls: r.matched === r.total ? "ok" : "bad" });
  }
  if (r.callsPerSecond !== undefined) {
    lines.push({ text: `${r.callsPerSecond} calls/s` });
  }
  for (const x of r.mismatches ?? []) {
    lines.push({ text: `(${x.inputs.join(", ")}): ${target} ${JSON.stringify(x.got)}, Python ${JSON.stringify(x.expected)}`, cls: "bad" });
  }
  if (r.link) {
    lines.push({ text: `link retries ${r.link.retries} (CRC ${r.link.crcErrors}, timeouts ${r.link.timeouts}, out of step ${r.link.outOfStep})`, cls: r.link.retries ? "warn" : "dim" });
  }
  return lines;
}

/**
 * The Try it panel: calls on the simulation of the generated design, next to the Python result. The FPGA
 * target is offered only for a design that was loaded from the hardware view (`loadedPort`: its port).
 */
export async function tryItCommand(
  ctx: Ctx,
  loadedPort: (file: string, top: string) => string | undefined,
  arg?: { uri?: string; name?: string },
): Promise<void> {
  const t = await resolveTarget(arg);
  if (!t) {
    return;
  }
  const top = t.fn.name;
  const file = t.doc.uri.fsPath;
  const compiled = ctx.store.get(file, top);
  const params =
    compiled?.result.ok && !compiled.stale && compiled.result.signature
      ? compiled.result.signature.inputs.map<ParamDef>((p) => ({ name: p.name, annotation: p.type }))
      : parseSignature(t.doc.getText(), t.fn.line);
  const loaded = loadedPort(file, top) !== undefined;
  const panel = vscode.window.createWebviewPanel("siliconizeTryIt", `Try it: ${top}`, vscode.ViewColumn.Beside, { enableScripts: true });
  const nonce = makeNonce();
  const fields = params
    .map((p) => `<tr><td><label for="arg-${escapeHtml(p.name)}">${escapeHtml(p.name)}</label></td><td><input id="arg-${escapeHtml(p.name)}" placeholder="${escapeHtml(p.annotation ?? "")}"></td></tr>`)
    .join("");
  const body = `<h2>Try it: ${escapeHtml(top)}</h2>
<p class="dim">Values are JSON: 3 or [1, 2, 3].</p>
<table style="width:auto">${fields}</table>
<p>Target <select id="target"><option value="sim">simulation</option>${loaded ? '<option value="fpga" selected>FPGA</option>' : ""}</select>
<button id="call">Call</button> <input id="n" value="1000" size="5"> <button id="batch">Random batch</button></p>
${loaded ? "" : '<p class="dim">The FPGA target appears after the design was loaded with "Load onto FPGA" in the hardware view.</p>'}
<div id="out"></div>
<p class="dim">The board is reached over USB serial: expect about 2,000 small calls per second whatever the circuit speed. The FPGA wins on batches and streams, not on single calls.</p>
<script id="params" type="application/json" nonce="${nonce}">${JSON.stringify(params).replace(/</g, "\\u003c")}</script>`;
  panel.webview.html = page({ title: "Try it", cspSource: panel.webview.cspSource, nonce, body, script: SCRIPT });
  panel.webview.onDidReceiveMessage(async (m: { type: string; target?: string; args?: unknown; n?: unknown }) => {
    try {
      // The design as it is now: compiled on demand, like every other action.
      let entry = ctx.store.get(file, top);
      if (!entry || entry.stale || !entry.result.ok) {
        entry = await compileTarget(ctx, t);
        if (!entry) {
          return;
        }
      }
      // The board only through the port the hardware view loaded this very design on.
      const port = loadedPort(file, top);
      const target: TryTarget = m.target === "fpga" && port !== undefined ? "fpga" : "sim";
      const where = { inputHash: hashOf(entry), target, ...(target === "fpga" ? { port } : {}) };
      let r: TryCallResult;
      if (m.type === "call" && Array.isArray(m.args)) {
        r = await ctx.client.request("try_call", { ...where, args: m.args });
      } else if (m.type === "batch" && typeof m.n === "number") {
        r = await ctx.client.request("try_call", { ...where, random: Math.min(Math.max(1, Math.floor(m.n)), 100000), seed: 1 });
      } else {
        return;
      }
      void panel.webview.postMessage({ type: "result", lines: formatResult(r, target === "fpga" ? "FPGA" : "simulation") });
    } catch (e) {
      if (isCancel(e)) {
        return;
      }
      if (e instanceof RpcError && e.kind === "invalidParams") {
        void panel.webview.postMessage({ type: "result", lines: [{ text: e.message, cls: "bad" }] });
      } else {
        handleServiceError(ctx, e);
      }
    }
  });
}
