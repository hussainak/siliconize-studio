// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hussain Khan and contributors

import * as vscode from "vscode";
import { Ctx, message } from "./ctx";
import { DoctorResult } from "./protocol";
import { EnvManager, reportError } from "./envManager";
import { renderDoctor } from "./doctorPanel.render";
import { escapeHtml, makeNonce, page } from "./webviewHtml";

const SCRIPT = `
const vscode = acquireVsCodeApi();
document.addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b) return;
  if (b.id === 'refresh') vscode.postMessage({type:'refresh'});
  else if (b.dataset.extras) vscode.postMessage({type:'install', extras: b.dataset.extras.split(',')});
});`;

let panel: vscode.WebviewPanel | undefined;
let onResult: ((r: DoctorResult) => void) | undefined;

export async function showDoctor(ctx: Ctx, env: EnvManager, report?: (r: DoctorResult) => void): Promise<void> {
  onResult = report ?? onResult;
  if (!panel) {
    panel = vscode.window.createWebviewPanel("siliconizeDoctor", "Siliconize: toolchain", vscode.ViewColumn.Active, { enableScripts: true });
    panel.onDidDispose(() => (panel = undefined));
    panel.webview.onDidReceiveMessage(async (m: { type: string; extras?: unknown }) => {
      if (m.type === "refresh") {
        await refresh(ctx);
      } else if (m.type === "install" && Array.isArray(m.extras) && m.extras.every((x) => typeof x === "string")) {
        try {
          await env.install(m.extras as string[]);
          await ctx.client.restart();
          await refresh(ctx);
        } catch (e) {
          reportError(e);
        }
      }
    });
  }
  panel.reveal();
  await refresh(ctx);
}

async function refresh(ctx: Ctx): Promise<void> {
  if (!panel) {
    return;
  }
  const nonce = makeNonce();
  let body: string;
  try {
    const r = await ctx.client.request("doctor", undefined);
    onResult?.(r);
    body = renderDoctor(r);
  } catch (e) {
    body = `<p class="bad">${escapeHtml(message(e))}</p><p><button id="refresh">Try again</button></p>`;
  }
  panel.webview.html = page({ title: "Toolchain", cspSource: panel.webview.cspSource, nonce, body, script: SCRIPT });
}
