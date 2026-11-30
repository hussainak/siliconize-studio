// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hussain Khan and contributors

// Generated Verilog as a read-only virtual document, with source <-> Verilog highlighting
// from the "// file.py:N" comments.
import * as vscode from "vscode";
import { Ctx } from "./ctx";
import { compileTarget, resolveTarget } from "./compile";
import { SourceMap, parseSourceMap, sameFile } from "./sourceMap";

export const SCHEME = "siliconize-verilog";

export function verilogUri(file: string, top: string): vscode.Uri {
  return vscode.Uri.from({ scheme: SCHEME, path: `/${top}.v`, query: JSON.stringify({ file, top }) });
}

function decode(uri: vscode.Uri): { file: string; top: string } | undefined {
  try {
    const q = JSON.parse(uri.query) as { file?: unknown; top?: unknown };
    return typeof q.file === "string" && typeof q.top === "string" ? { file: q.file, top: q.top } : undefined;
  } catch {
    return undefined;
  }
}

export class VerilogView implements vscode.TextDocumentContentProvider, vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<vscode.Uri>();
  readonly onDidChange = this.emitter.event;
  private readonly deco = vscode.window.createTextEditorDecorationType({
    backgroundColor: new vscode.ThemeColor("editor.findMatchHighlightBackground"),
    isWholeLine: true,
  });
  private readonly disposables: vscode.Disposable[] = [];

  constructor(private readonly ctx: Ctx) {
    this.disposables.push(
      vscode.workspace.registerTextDocumentContentProvider(SCHEME, this),
      vscode.window.onDidChangeTextEditorSelection((e) => this.onSelection(e)),
      ctx.store.onDidChange(() => {
        for (const d of vscode.workspace.textDocuments) {
          if (d.uri.scheme === SCHEME) {
            this.emitter.fire(d.uri);
          }
        }
      }),
    );
  }

  provideTextDocumentContent(uri: vscode.Uri): string {
    const k = decode(uri);
    const e = k && this.ctx.store.get(k.file, k.top);
    return e?.verilogText ?? "// No generated Verilog yet: compile the function first.\n";
  }

  private mapFor(file: string, top: string): SourceMap | undefined {
    const text = this.ctx.store.get(file, top)?.verilogText;
    return text === undefined ? undefined : parseSourceMap(text, (f) => sameFile(f, file));
  }

  private onSelection(e: vscode.TextEditorSelectionChangeEvent): void {
    const doc = e.textEditor.document;
    if (doc.uri.scheme === SCHEME) {
      const k = decode(doc.uri);
      const m = k && this.mapFor(k.file, k.top);
      if (!k || !m) {
        return;
      }
      const refs = m.byVerilogLine.get(e.selections[0].active.line) ?? [];
      const lines = new Set<number>(refs.flatMap((r) => Array.from({ length: r.endLine - r.line + 1 }, (_, i) => r.line - 1 + i)));
      for (const ed of vscode.window.visibleTextEditors) {
        if (ed.document.uri.fsPath === k.file) {
          ed.setDecorations(this.deco, [...lines].map((l) => new vscode.Range(l, 0, l, 0)));
        }
      }
    } else if (doc.languageId === "python") {
      for (const ed of vscode.window.visibleTextEditors) {
        const k = ed.document.uri.scheme === SCHEME ? decode(ed.document.uri) : undefined;
        if (!k || k.file !== doc.uri.fsPath) {
          continue;
        }
        const m = this.mapFor(k.file, k.top);
        const vl = m?.byPythonLine.get(e.selections[0].active.line + 1) ?? [];
        ed.setDecorations(this.deco, vl.map((l) => new vscode.Range(l, 0, l, 0)));
        if (vl.length) {
          ed.revealRange(new vscode.Range(vl[0], 0, vl[0], 0), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
        }
      }
    }
  }

  async open(arg?: { uri?: string; name?: string }): Promise<void> {
    const t = await resolveTarget(arg);
    if (!t) {
      return;
    }
    let e = this.ctx.store.get(t.doc.uri.fsPath, t.fn.name);
    if (!e || e.stale || !e.result.ok) {
      e = await compileTarget(this.ctx, t);
      if (!e) {
        return;
      }
    }
    const uri = verilogUri(t.doc.uri.fsPath, t.fn.name);
    this.emitter.fire(uri);
    const doc = await vscode.workspace.openTextDocument(uri);
    try {
      await vscode.languages.setTextDocumentLanguage(doc, "verilog");
    } catch {
      /* no Verilog language support installed: plain text */
    }
    await vscode.window.showTextDocument(doc, { viewColumn: vscode.ViewColumn.Beside, preview: false, preserveFocus: true });
  }

  dispose(): void {
    this.deco.dispose();
    this.disposables.forEach((d) => d.dispose());
  }
}
