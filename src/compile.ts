// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hussain Khan and contributors

// Compile, simulate, verify: the service calls behind the lenses, plus diagnostics.
import * as fs from "fs";
import * as vscode from "vscode";
import { compileOptions, verifyParams } from "./settingsModel";
import { Ctx, cfg, isCancel, message } from "./ctx";
import { EnvDeclined, reportError } from "./envManager";
import { FunctionDef, findFunctions, functionAtLine } from "./lensModel";
import { CompileResult, Diagnostic, RpcError, VerifyStepName, SimulateResult, VerifyResult, VerifyStep, VerifyStepNotification, NOTIFY_VERIFY_STEP } from "./protocol";
import { CompileEntry } from "./store";

export interface Target {
  doc: vscode.TextDocument;
  fn: FunctionDef;
}

/** Resolve the command argument ({uri, name}) or the function at the cursor. */
export async function resolveTarget(arg?: { uri?: string; name?: string }): Promise<Target | undefined> {
  let doc: vscode.TextDocument | undefined;
  let editor: vscode.TextEditor | undefined;
  if (arg?.uri) {
    doc = await vscode.workspace.openTextDocument(vscode.Uri.parse(arg.uri));
  } else {
    editor = vscode.window.activeTextEditor;
    doc = editor?.document;
  }
  if (!doc || doc.languageId !== "python" || doc.uri.scheme !== "file") {
    void vscode.window.showInformationMessage("Open a Python file and put the cursor in a top-level function.");
    return undefined;
  }
  const fns = findFunctions(doc.getText());
  let fn = arg?.name ? fns.find((f) => f.name === arg.name) : undefined;
  if (!fn && editor) {
    fn = functionAtLine(fns, editor.selection.active.line, doc.lineCount);
  }
  if (!fn && fns.length === 1) {
    fn = fns[0];
  }
  if (!fn && fns.length > 1) {
    const pick = await vscode.window.showQuickPick(fns.map((f) => f.name), { placeHolder: "Which function?" });
    fn = fns.find((f) => f.name === pick);
  }
  if (!fn) {
    void vscode.window.showInformationMessage("No top-level function found.");
    return undefined;
  }
  return { doc, fn };
}

const running = new Map<string, vscode.CancellationTokenSource>();

export function toVscodeDiagnostic(d: Diagnostic, doc: vscode.TextDocument, fallbackLine: number): vscode.Diagnostic {
  const lastLine = Math.max(0, doc.lineCount - 1);
  const line = Math.min(Math.max((d.ref?.line ?? fallbackLine + 1) - 1, 0), lastLine);
  let range: vscode.Range;
  if (d.ref?.col !== undefined) {
    const endLine = Math.min(Math.max((d.ref.endLine ?? d.ref.line) - 1, line), lastLine);
    const endCol = d.ref.endCol ?? doc.lineAt(endLine).range.end.character;
    range = new vscode.Range(line, d.ref.col, endLine, Math.max(endCol, endLine === line ? d.ref.col : 0));
  } else {
    range = doc.lineAt(line).range;
  }
  const sev =
    d.severity === "error"
      ? vscode.DiagnosticSeverity.Error
      : d.severity === "warning"
        ? vscode.DiagnosticSeverity.Warning
        : vscode.DiagnosticSeverity.Information;
  const diag = new vscode.Diagnostic(range, d.message, sev);
  diag.source = "siliconize";
  if (d.code) {
    diag.code = d.code;
  }
  return diag;
}

export function applyDiagnostics(ctx: Ctx, doc: vscode.TextDocument, fn: FunctionDef, list: Diagnostic[]): void {
  ctx.diagnostics.set(
    doc.uri,
    list.map((d) => toVscodeDiagnostic(d, doc, fn.line)),
  );
}

/** The generated design file (the service keeps it in its cache directory). */
function readVerilog(result: CompileResult): string | undefined {
  const p = result.verilog?.design;
  if (!p) {
    return undefined;
  }
  try {
    return fs.readFileSync(p, "utf8");
  } catch {
    return undefined;
  }
}

/** Compile on demand. Returns the stored entry, or undefined on failure (diagnostics are shown). */
export async function compileTarget(ctx: Ctx, t: Target, opts: { quiet?: boolean } = {}): Promise<CompileEntry | undefined> {
  const file = t.doc.uri.fsPath;
  const key = `${file}::${t.fn.name}`;
  running.get(key)?.cancel(); // a newer compile for the same function cancels an older one
  const src = new vscode.CancellationTokenSource();
  running.set(key, src);
  try {
    const board = cfg().get<string>("board", "") || null;
    const result = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Window, title: `Siliconize: compiling ${t.fn.name}` },
      async () => {
        // A program that does not compile is a normal result: {ok: false, diagnostics}.
        return ctx.client.request(
          "compile",
          {
            file,
            text: t.doc.getText(),
            version: t.doc.version,
            top: t.fn.name,
            options: compileOptions((k) => cfg().get(k)),
          },
          src.token,
        );
      },
    );
    applyDiagnostics(ctx, t.doc, t.fn, result.diagnostics ?? []);
    const entry: CompileEntry = {
      file,
      top: t.fn.name,
      docVersion: t.doc.version,
      board: board ?? undefined,
      result,
      summary: result.summary,
      verilogText: result.ok ? readVerilog(result) : undefined,
      stale: false,
    };
    ctx.store.set(entry);
    if (!result.ok || !result.inputHash) {
      if (!opts.quiet) {
        const n = (result.diagnostics ?? []).filter((d) => d.severity === "error").length;
        void vscode.window.showErrorMessage(`Compile of ${t.fn.name} failed (${n} error${n === 1 ? "" : "s"}); see the Problems panel.`);
      }
      return undefined;
    }
    // Widths and ranges for hovers: best effort, the compile itself already succeeded.
    ctx.client
      .request("ir_graph", { inputHash: result.inputHash })
      .then((g) => {
        entry.graph = g;
      })
      .catch((e) => ctx.log.appendLine(`ir_graph: ${message(e)}`));
    return entry;
  } catch (e) {
    if (!isCancel(e)) {
      handleServiceError(ctx, e);
    }
    return undefined;
  } finally {
    if (running.get(key) === src) {
      running.delete(key);
    }
    src.dispose();
  }
}

export function handleServiceError(ctx: Ctx, e: unknown): void {
  if (e instanceof EnvDeclined) {
    return;
  }
  if (e instanceof RpcError && e.kind === "toolMissing") {
    void vscode.window
      .showWarningMessage(`${e.message}${e.install ? ` (${e.install})` : ""}`, "Toolchain check")
      .then((p) => (p ? vscode.commands.executeCommand("siliconizeStudio.doctor") : undefined));
    return;
  }
  ctx.log.appendLine(`error: ${message(e)}`);
  reportError(e);
}

export async function compileCommand(ctx: Ctx, arg?: { uri?: string; name?: string }): Promise<void> {
  const t = await resolveTarget(arg);
  if (!t) {
    return;
  }
  const e = await compileTarget(ctx, t);
  if (e) {
    vscode.window.setStatusBarMessage(`Siliconize: ${t.fn.name} compiled`, 4000);
  }
}

export async function simulateCommand(ctx: Ctx, arg?: { uri?: string; name?: string }): Promise<void> {
  const t = await resolveTarget(arg);
  if (!t) {
    return;
  }
  const e = await compileTarget(ctx, t);
  if (!e) {
    return;
  }
  const src = new vscode.CancellationTokenSource();
  try {
    const r: SimulateResult = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `Siliconize: simulating ${t.fn.name}`, cancellable: true },
      (_p, token) => {
        token.onCancellationRequested(() => src.cancel());
        return ctx.client.request("simulate", { inputHash: hashOf(e), ...verifyParams((k) => cfg().get(k)) }, src.token);
      },
    );
    if (r.ok) {
      void vscode.window.showInformationMessage(
        `${t.fn.name}: simulation matches the Python model${r.vectors ? ` (${r.vectors} vectors${r.exhaustive ? ", exhaustive" : ""})` : ""}.`,
      );
    } else {
      ctx.log.appendLine(r.log);
      const first = r.mismatches[0]?.detail ?? r.summary.split("\n")[0];
      void vscode.window
        .showErrorMessage(`${t.fn.name}: simulation did not pass${first ? `: ${first}` : ""}`, "Show log")
        .then((pick) => (pick ? ctx.log.show(true) : undefined));
    }
  } catch (err) {
    if (!isCancel(err)) {
      handleServiceError(ctx, err);
    }
  } finally {
    src.dispose();
  }
}

/** The inputHash of a successful compile (compileTarget returns no entry without one). */
export function hashOf(e: CompileEntry): string {
  return e.result.inputHash ?? "";
}

export function describeStep(s: Pick<VerifyStep, "step" | "state" | "detail">): string {
  const state = s.state === "notRun" ? "not run" : s.state;
  return `${s.step}: ${state}${s.detail ? ` (${s.detail})` : ""}`;
}

/**
 * Verify (Python = IR = RTL simulation = netlist simulation); steps are logged as they arrive.
 * Returns the steps, or undefined when it could not run. A step whose tool is missing is "notRun".
 */
export async function runVerify(
  ctx: Ctx,
  inputHash: string,
  token?: vscode.CancellationToken,
  onStep?: (s: VerifyStepNotification) => void,
  steps: VerifyStepName[] = ["ir", "rtl", "netlist"],
): Promise<VerifyStep[] | undefined> {
  const sub = ctx.client.onNotification(NOTIFY_VERIFY_STEP, (p) => {
    const s = p as VerifyStepNotification;
    ctx.log.appendLine(`verify ${describeStep(s)}`);
    onStep?.(s);
  });
  try {
    const r: VerifyResult = await ctx.client.request("verify", { inputHash, steps, ...verifyParams((k) => cfg().get(k)) }, token);
    return r.steps;
  } catch (e) {
    if (!isCancel(e)) {
      handleServiceError(ctx, e);
    }
    return undefined;
  } finally {
    sub.dispose();
  }
}

export async function verifyCommand(ctx: Ctx, arg?: { uri?: string; name?: string }): Promise<void> {
  const t = await resolveTarget(arg);
  if (!t) {
    return;
  }
  const e = await compileTarget(ctx, t);
  if (!e) {
    return;
  }
  const steps = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: `Siliconize: verifying ${t.fn.name}`, cancellable: true },
    (_p, token) => runVerify(ctx, hashOf(e), token),
  );
  if (!steps) {
    return;
  }
  const text = steps.map(describeStep).join("; ");
  if (steps.every((s) => s.state === "pass")) {
    void vscode.window.showInformationMessage(`${t.fn.name}: ${text}`);
  } else {
    void vscode.window.showWarningMessage(`${t.fn.name}: ${text}`);
  }
}
