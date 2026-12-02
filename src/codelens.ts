// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hussain Khan and contributors

import * as vscode from "vscode";
import { Ctx, cfg } from "./ctx";
import { formatSummary } from "./format";
import { enableableFunctions, enableLensFor, hardwareFunctions, lensesFor, LensSpec } from "./lensModel";

export class SiliconizeCodeLensProvider implements vscode.CodeLensProvider {
  private readonly emitter = new vscode.EventEmitter<void>();
  readonly onDidChangeCodeLenses = this.emitter.event;

  constructor(private readonly ctx: Ctx) {
    ctx.store.onDidChange(() => this.emitter.fire());
  }

  /** The lenses changed without the store changing (an edit that makes a function hardware). */
  refresh(): void {
    this.emitter.fire();
  }

  provideCodeLenses(doc: vscode.TextDocument): vscode.CodeLens[] {
    if (!cfg().get<boolean>("codeLens.enabled", true) || doc.uri.scheme !== "file") {
      return [];
    }
    const text = doc.getText();
    const specs: Array<LensSpec & { name: string }> = [];
    for (const fn of hardwareFunctions(text)) {
      const entry = this.ctx.store.get(doc.uri.fsPath, fn.name);
      const summary = entry?.result.ok ? formatSummary(entry.summary, entry.stale) : undefined;
      specs.push(...lensesFor(fn, summary).map((l) => ({ ...l, name: fn.name })));
    }
    for (const fn of enableableFunctions(text)) {
      specs.push({ ...enableLensFor(fn), name: fn.name });
    }
    return specs.map(
      (l) =>
        new vscode.CodeLens(new vscode.Range(l.line, 0, l.line, 0), {
          title: l.title,
          command: l.command,
          tooltip: l.tooltip,
          arguments: [{ uri: doc.uri.toString(), name: l.name }],
        }),
    );
  }
}
