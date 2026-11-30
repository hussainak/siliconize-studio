// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hussain Khan and contributors

import * as path from "path";
import * as vscode from "vscode";
import { Ctx } from "./ctx";
import { IrNode } from "./protocol";

export function describeNode(n: IrNode): string {
  const ty = n.width !== undefined ? `${n.signed ? "SInt" : "UInt"}[${n.width}]` : "";
  const range = n.lo !== undefined && n.hi !== undefined ? ` in [${n.lo}, ${n.hi}]` : "";
  const delay = n.delayNs != null ? `, ${n.delayNs} ns` : "";
  const unit = n.unit ? `, unit ${n.unit}` : "";
  return `\`${n.op}\`${ty ? ` : ${ty}` : ""}${range}${delay}${unit}`;
}

/** Hover: widths and ranges of the nodes the compiler made from the hovered line. */
export class SiliconizeHoverProvider implements vscode.HoverProvider {
  constructor(private readonly ctx: Ctx) {}

  provideHover(doc: vscode.TextDocument, pos: vscode.Position): vscode.Hover | undefined {
    const line = pos.line + 1;
    const file = path.basename(doc.uri.fsPath); // the compiler names files as the generated Verilog does
    const lines: string[] = [];
    for (const e of this.ctx.store.forFile(doc.uri.fsPath)) {
      if (e.stale || !e.graph) {
        continue;
      }
      for (const n of e.graph.nodes) {
        if (n.refs?.some((r) => r.line === line && (!r.file || r.file === file))) {
          lines.push(describeNode(n));
        }
      }
    }
    if (!lines.length) {
      return undefined;
    }
    const md = new vscode.MarkdownString(["**siliconize**", ...lines.slice(0, 12)].join("\n\n"));
    return new vscode.Hover(md, doc.lineAt(pos.line).range);
  }
}
