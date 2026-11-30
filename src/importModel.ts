// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hussain Khan and contributors

import * as path from "path";
import * as vscode from "vscode";
import { handleServiceError } from "./compile";
import { Ctx, isCancel } from "./ctx";
import { ImportModelResult } from "./protocol";
import { buildImportParams, classifyModelFile, defaultOutName } from "./modelFiles";
import { renderReport } from "./modelReport";
import { makeNonce, page } from "./webviewHtml";

const SCRIPT = `const vscode = acquireVsCodeApi();
document.getElementById('prepare').addEventListener('click', () => vscode.postMessage({type:'prepare'}));`;

/**
 * Import a trained model: the service writes the int8 Python module and the report; the same flow
 * as any function follows (compile, hardware view, "Load onto FPGA" there).
 */
export async function importModelCommand(ctx: Ctx, uri?: vscode.Uri): Promise<void> {
  uri ??= (
    await vscode.window.showOpenDialog({
      canSelectMany: false,
      title: "Model file",
      filters: { Models: ["onnx", "tflite", "keras", "h5", "pt2"] },
    })
  )?.[0];
  if (!uri) {
    return;
  }
  const kind = classifyModelFile(uri.fsPath);
  if (!kind.ok) {
    void vscode.window.showErrorMessage(kind.reason);
    return;
  }
  const pickData = async (title: string): Promise<string | undefined> =>
    (await vscode.window.showOpenDialog({ canSelectMany: false, title, filters: { Samples: ["npy", "csv"] } }))?.[0].fsPath;
  const calib = await pickData("Calibration data: example inputs (.npy or .csv) that decide the integer scales");
  if (!calib) {
    return;
  }
  const wantLabels = await vscode.window.showQuickPick(["No labels: report the agreement of the float and the integer model", "Choose labels (.npy or .csv): also report both accuracies"], {
    placeHolder: "Labels of the calibration rows (optional)",
  });
  if (!wantLabels) {
    return;
  }
  let labels: string | undefined;
  if (wantLabels.startsWith("Choose")) {
    labels = await pickData("Labels of the calibration rows");
    if (!labels) {
      return;
    }
  }
  const outName = await vscode.window.showInputBox({
    title: "Name of the generated Python module",
    value: defaultOutName(uri.fsPath),
    validateInput: (v) => (/^[A-Za-z_]\w*\.py$/.test(v) ? undefined : "Use a name like model_fpga.py"),
  });
  if (!outName) {
    return;
  }
  const out = path.join(path.dirname(uri.fsPath), outName);
  const built = buildImportParams({ model: uri.fsPath, out, calib, labels });
  if (!built.ok) {
    void vscode.window.showErrorMessage(built.reason);
    return;
  }
  let result: ImportModelResult;
  try {
    result = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: "Siliconize: importing the model", cancellable: true },
      (_p, token) =>
        ctx.client.request("import_model", built.params, token),
    );
  } catch (e) {
    if (!isCancel(e)) {
      handleServiceError(ctx, e); // the importer's own error text is shown as is
    }
    return;
  }
  const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(result.module));
  await vscode.window.showTextDocument(doc, vscode.ViewColumn.One);
  const panel = vscode.window.createWebviewPanel("siliconizeImport", "Model import report", vscode.ViewColumn.Beside, { enableScripts: true });
  const nonce = makeNonce();
  panel.webview.html = page({ title: "Model import", cspSource: panel.webview.cspSource, nonce, body: renderReport(result), script: SCRIPT });
  panel.webview.onDidReceiveMessage((m: { type?: string }) => {
    if (m.type === "prepare") {
      void vscode.commands.executeCommand("siliconizeStudio.prepareForFpga", { uri: doc.uri.toString(), name: result.top });
    }
  });
}
