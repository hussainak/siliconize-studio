// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hussain Khan and contributors

import * as vscode from "vscode";
import { Ctx, cfg } from "./ctx";
import { formatSummary } from "./format";
import { hardwareFunctions, lensesFor } from "./lensModel";

export class SiliconizeCodeLensProvider implements vscode.CodeLensProvider {
  private readonly emitter = new vscode.EventEmitter<void>();
  readonly onDidChangeCodeLenses = this.emitter.event;

  constructor(private readonly ctx: Ctx) {
    ctx.store.onDidChange(() => this.emitter.fire());
  }

  provideCodeLenses(doc: vscode.TextDocument): vscode.CodeLens[] {
    if (!cfg().get<boolean>("codeLens.enabled", true) || doc.uri.scheme !== "file") {
      return [];
    }
    const out: vscode.CodeLens[] = [];
    for (const fn of hardwareFunctions(doc.getText())) {
      const entry = this.ctx.store.get(doc.uri.fsPath, fn.name);
      const summary = entry?.result.ok ? formatSummary(entry.summary, entry.stale) : undefined;
      for (const l of lensesFor(fn, summary)) {
        out.push(
          new vscode.CodeLens(new vscode.Range(l.line, 0, l.line, 0), {
            title: l.title,
            command: l.command,
            tooltip: l.tooltip,
            arguments: [{ uri: doc.uri.toString(), name: fn.name }],
          }),
        );
      }
    }
    return out;
  }
}
