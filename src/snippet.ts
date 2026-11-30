// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hussain Khan and contributors

import * as vscode from "vscode";
import { resolveTarget } from "./compile";
import { Ctx, cfg } from "./ctx";
import { parseSignature } from "./lensModel";
import { buildSnippet } from "./snippetText";

/** Insert a calling snippet at the end of the file or into a new file. The function is never edited. */
export async function insertSnippetCommand(ctx: Ctx, arg?: { uri?: string; name?: string }): Promise<void> {
  const t = await resolveTarget(arg);
  if (!t) {
    return;
  }
  const board = cfg().get<string>("board", "");
  const last = ctx.extension.globalState.get<string>(`siliconizeStudio.lastPort.${board}`) ?? "";
  const port = await vscode.window.showInputBox({
    title: "Serial port for the snippet",
    prompt: "The port is never guessed: confirm or type it.",
    value: last,
    ignoreFocusOut: true,
  });
  if (port === undefined) {
    return;
  }
  const params = parseSignature(t.doc.getText(), t.fn.line).map((p) => p.name);
  const text = buildSnippet({ file: t.doc.uri.fsPath, top: t.fn.name, port: port || "<serial port>", params });
  const where = await vscode.window.showQuickPick(["At the end of this file", "In a new file"], { placeHolder: "Where to insert the snippet" });
  if (!where) {
    return;
  }
  if (where === "In a new file") {
    const doc = await vscode.workspace.openTextDocument({ language: "python", content: text.trimStart() });
    await vscode.window.showTextDocument(doc, vscode.ViewColumn.Beside);
    return;
  }
  const editor = await vscode.window.showTextDocument(t.doc);
  await editor.edit((b) => b.insert(t.doc.lineAt(t.doc.lineCount - 1).range.end, "\n" + text));
}
