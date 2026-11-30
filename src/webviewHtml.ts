// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hussain Khan and contributors

import * as crypto from "crypto";

export function makeNonce(): string {
  return crypto.randomBytes(16).toString("base64");
}

/**
 * Strict CSP: nothing remote; scripts and styles only with the nonce; local resources from the extension.
 * `worker`: the page may start workers from blobs it makes itself (the hardware view lays out in one).
 */
export function csp(cspSource: string, nonce: string, worker = false): string {
  return [
    "default-src 'none'",
    `style-src 'nonce-${nonce}'`,
    `script-src 'nonce-${nonce}'`,
    `img-src ${cspSource} data:`,
    `font-src ${cspSource}`,
    ...(worker ? ["worker-src blob:"] : []),
  ].join("; ");
}

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

export const BASE_CSS = `
body{font-family:var(--vscode-font-family);color:var(--vscode-foreground);background:var(--vscode-editor-background);padding:8px 16px}
table{border-collapse:collapse;width:100%}
th,td{text-align:left;padding:4px 10px;border-bottom:1px solid var(--vscode-panel-border)}
button{background:var(--vscode-button-background);color:var(--vscode-button-foreground);border:0;padding:4px 12px;cursor:pointer}
button:disabled{opacity:.5;cursor:not-allowed}
input{background:var(--vscode-input-background);color:var(--vscode-input-foreground);border:1px solid var(--vscode-input-border,transparent);padding:3px 6px}
.ok{color:var(--vscode-testing-iconPassed)}.bad{color:var(--vscode-errorForeground)}.warn{color:var(--vscode-editorWarning-foreground)}.dim{opacity:.7}
`;

/** A page: inline CSS and script (nonce'd) or a script file by URI (nonce'd). */
export function page(opts: { title: string; cspSource: string; nonce: string; body: string; css?: string; script?: string; scriptUri?: string; worker?: boolean }): string {
  const s = opts.script
    ? `<script nonce="${opts.nonce}">${opts.script}</script>`
    : opts.scriptUri
      ? `<script nonce="${opts.nonce}" src="${opts.scriptUri}"></script>`
      : "";
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${csp(opts.cspSource, opts.nonce, opts.worker)}">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(opts.title)}</title>
<style nonce="${opts.nonce}">${BASE_CSS}${opts.css ?? ""}</style></head>
<body>${opts.body}${s}</body></html>`;
}
