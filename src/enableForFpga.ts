// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hussain Khan and contributors

// "Enable for FPGA": the CodeLens of a function that is not hardware yet. The service proposes the types (asserts, the
// program's own calls, a range the user types) and the exact text edits; the user sees them and accepts or cancels; one
// WorkspaceEdit then writes them (one undo step).
import * as vscode from "vscode";
import { handleServiceError, resolveTarget } from "./compile";
import { Ctx, isCancel } from "./ctx";
import { confirmation, floatParams, formatChoices, openQuestions, parseAnswer, refusalText, validateAnswer } from "./enableModel";
import { InferAnswer, InferSignatureResult, RpcError } from "./protocol";

export const ADD_BUTTON = "Add annotations";
export const UPGRADE_BUTTON = "Upgrade siliconize";

export async function enableForFpgaCommand(ctx: Ctx, arg: { uri?: string; name?: string } | undefined, changed: () => void): Promise<void> {
  const t = await resolveTarget(arg);
  if (!t) {
    return;
  }
  const { doc, fn } = t;
  const version = doc.version;
  const ask = (given?: Record<string, InferAnswer>): Thenable<InferSignatureResult> =>
    vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `Siliconize: reading ${fn.name}() and the calls your program makes`, cancellable: true },
      (_p, token) =>
        ctx.client.request("infer_signature", { file: doc.uri.fsPath, function: fn.name, text: doc.getText(), version, ...(given ? { given } : {}) }, token),
    );

  let r: InferSignatureResult;
  try {
    r = await ask();
    const given: Record<string, InferAnswer> = {};
    // A float format: one pick for all float parameters (Float32 unless the user chooses another).
    const floats = floatParams(r);
    if (r.ok && floats.length) {
      const pick = await vscode.window.showQuickPick(formatChoices(floats[0].formats ?? []), {
        title: `Float format for ${floats.map((p) => p.name).join(", ")}`,
        placeHolder: "Python floats are 64-bit; the hardware rounds in the format you choose",
      });
      if (!pick) {
        return;
      }
      if (pick.label !== "Float32") {
        for (const p of floats) {
          given[p.name] = { format: pick.label };
        }
      }
    }
    // Parameters without any evidence: ask for a range (or a type).
    if (r.ok) {
      for (const name of openQuestions(r)) {
        const text = await vscode.window.showInputBox({
          title: `Enable ${fn.name}() for FPGA`,
          prompt:
            name === "return"
              ? "The compiler cannot work out the result type of this function. Range of the results (e.g. 0..255) or a type (e.g. UInt[8])"
              : `Nothing tells the range of '${name}': no assert at the top of the function and the program never calls it. Range of its values (e.g. 0..255, -100..100) or a type (e.g. Float32)`,
          placeHolder: "0..255",
          validateInput: validateAnswer,
          ignoreFocusOut: true,
        });
        const answer = text === undefined ? undefined : parseAnswer(text);
        if (!answer) {
          return;
        }
        given[name] = answer;
      }
    }
    if (r.ok && Object.keys(given).length) {
      r = await ask(given);
    }
  } catch (e) {
    if (isCancel(e)) {
      return;
    }
    if (e instanceof RpcError && e.kind === "methodNotFound") {
      const pick = await vscode.window.showWarningMessage(
        "This version of siliconize in your environment cannot suggest types yet. Upgrade it to use Enable for FPGA.",
        UPGRADE_BUTTON,
      );
      if (pick === UPGRADE_BUTTON) {
        await vscode.commands.executeCommand("siliconizeStudio.upgradePackage");
      }
      return;
    }
    handleServiceError(ctx, e);
    return;
  }

  if (!r.ok) {
    void vscode.window.showWarningMessage(refusalText(r));
    return;
  }
  if (!r.complete || !r.edits) {
    void vscode.window.showWarningMessage(`${r.function}(): the types are still open (${openQuestions(r).join(", ")}). Nothing was changed.`);
    return;
  }
  if (!r.edits.length) {
    void vscode.window.showInformationMessage(`${r.function}() already has hardware annotations.`);
    return;
  }
  const { message, detail } = confirmation(r);
  const pick = await vscode.window.showInformationMessage(message, { modal: true, detail }, ADD_BUTTON);
  if (pick !== ADD_BUTTON) {
    return;
  }
  if (doc.version !== version) {
    void vscode.window.showWarningMessage(`${doc.fileName} changed while you were deciding. Nothing was changed; run Enable for FPGA again.`);
    return;
  }
  const edit = new vscode.WorkspaceEdit();
  for (const e of r.edits) {
    edit.replace(doc.uri, new vscode.Range(e.range.start.line, e.range.start.character, e.range.end.line, e.range.end.character), e.newText);
  }
  if (await vscode.workspace.applyEdit(edit)) {
    changed();
    vscode.window.setStatusBarMessage(`Siliconize: ${fn.name}() is ready for Compile, Simulate and View hardware`, 5000);
  }
}
