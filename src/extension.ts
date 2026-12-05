// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hussain Khan and contributors

import * as vscode from "vscode";
import { BoardBar, SidebarEntry, selectBoard, loadBoards } from "./boardBar";
import { SiliconizeCodeLensProvider } from "./codelens";
import { compileCommand, resolveTarget, simulateCommand, verifyCommand } from "./compile";
import { ConfirmationState } from "./confirm";
import { Ctx, cfg, workspaceRoot } from "./ctx";
import { showDoctor } from "./doctorPanel";
import { enableForFpgaCommand } from "./enableForFpga";
import { EnvManager, reportError } from "./envManager";
import { HardwareViews, PanelSnapshot, prepareCommand } from "./hardwareView";
import { importModelCommand } from "./importModel";
import { SiliconizeHoverProvider } from "./hover";
import { SiliconizeSidebar, revealFunction } from "./sidebar";
import { TreeNode } from "./sidebarModel";
import { insertSnippetCommand } from "./snippet";
import { ServiceClient } from "./serviceClient";
import { ResultStore } from "./store";
import { commandLineCommand, runProgramCommand } from "./runProgram";
import { tryItCommand } from "./tryIt";
import { VerilogView } from "./verilogView";

type Arg = { uri?: string; name?: string } | undefined;

/** What activate() returns: read-only state for tests and other extensions. Nothing here reaches a board. */
export interface StudioApi {
  store: ResultStore;
  hardwareView(file: string, top: string): PanelSnapshot | undefined;
  /** The tree of the Siliconize sidebar. */
  sidebarTree(): Promise<TreeNode[]>;
  /** The private environment's Python: what Run on FPGA starts. */
  envPython: string;
}

export function activate(context: vscode.ExtensionContext): StudioApi {
  const log = vscode.window.createOutputChannel("Siliconize");
  const env = new EnvManager(context, log);
  const client = new ServiceClient(
    () => env.launchSpec(),
    { info: (l) => log.appendLine(l) },
    workspaceRoot(),
    () => cfg().get<boolean>("logProtocol", false),
  );
  const store = new ResultStore();
  const ctx: Ctx = {
    extension: context,
    log,
    client,
    store,
    diagnostics: vscode.languages.createDiagnosticCollection("siliconize"),
    confirmations: new ConfirmationState(context.globalState),
    boards: { list: [], load: () => loadBoards(ctx) },
  };
  const bar = new BoardBar(ctx);
  const views = new HardwareViews(ctx, bar);
  const verilog = new VerilogView(ctx);
  const sidebar = new SiliconizeSidebar(ctx);
  const entry = new SidebarEntry();
  const lenses = new SiliconizeCodeLensProvider(ctx);

  client.onCrash((detail) => {
    void vscode.window
      .showWarningMessage(`The siliconize service stopped (${detail}). It restarts on the next request.`, "Show log")
      .then((p) => (p ? log.show(true) : undefined));
  });

  const reg = (id: string, fn: (...a: never[]) => unknown) => context.subscriptions.push(vscode.commands.registerCommand(id, fn as never));
  const guarded = <T extends unknown[]>(fn: (...a: T) => Promise<void>) => async (...a: T) => {
    try {
      await fn(...a);
    } catch (e) {
      reportError(e);
    }
  };

  reg("siliconizeStudio.compile", guarded((a: Arg) => compileCommand(ctx, a)));
  reg("siliconizeStudio.simulate", guarded((a: Arg) => simulateCommand(ctx, a)));
  reg("siliconizeStudio.verify", guarded((a: Arg) => verifyCommand(ctx, a)));
  reg("siliconizeStudio.viewHardware", guarded(async (a: Arg) => {
    const t = await resolveTarget(a);
    if (t) {
      await views.show(t);
    }
  }));
  reg("siliconizeStudio.switchHardwareView", guarded(async (a: Arg) => {
    const t = await resolveTarget(a);
    if (t) {
      await views.switchView(t);
    }
  }));
  // "Prepare for FPGA" builds, verifies and opens the hardware view. It never loads a board:
  // the only load path is the "Load onto FPGA" button inside the hardware view.
  reg("siliconizeStudio.prepareForFpga", guarded((a: Arg) => prepareCommand(views, a)));
  // "Enable for FPGA" writes the types into the source; the lenses and the sidebar then list the function as hardware.
  reg("siliconizeStudio.enableForFpga", guarded((a: Arg) => enableForFpgaCommand(ctx, a, () => {
    lenses.refresh();
    void sidebar.refresh();
  })));
  // "Run on FPGA": the program runs in a terminal, and its hardware functions are loaded onto the selected board (RAM).
  reg("siliconizeStudio.runProgram", guarded((a?: vscode.Uri) => runProgramCommand(ctx, env, bar, a, "build")));
  reg("siliconizeStudio.runProgramWithBitstream", guarded((a?: vscode.Uri) => runProgramCommand(ctx, env, bar, a, "bitstream")));
  reg("siliconizeStudio.runProgramSimulated", guarded((a?: vscode.Uri) => runProgramCommand(ctx, env, bar, a, "sim")));
  reg("siliconizeStudio.commandLine", guarded((a: Arg) => commandLineCommand(ctx, env, a)));
  reg("siliconizeStudio.openVerilog", guarded((a: Arg) => verilog.open(a)));
  reg("siliconizeStudio.insertSnippet", guarded((a: Arg) => insertSnippetCommand(ctx, a)));
  reg("siliconizeStudio.tryIt", guarded((a: Arg) => tryItCommand(ctx, (f, t) => views.loadedPort(f, t), a)));
  reg("siliconizeStudio.selectBoard", guarded(async () => void (await selectBoard(ctx, bar))));
  reg("siliconizeStudio.forgetBoardConfirmations", guarded(async () => {
    await ctx.confirmations.clear();
    void vscode.window.showInformationMessage("Board confirmations forgotten.");
  }));
  reg("siliconizeStudio.doctor", guarded(() => showDoctor(ctx, env, (r) => sidebar.setDoctor(r))));
  reg("siliconizeStudio.showSidebar", () => vscode.commands.executeCommand("workbench.view.extension.siliconize"));
  reg("siliconizeStudio.refreshSidebar", () => sidebar.refresh());
  reg("siliconizeStudio.revealFunction", guarded((n: { uri?: string; line?: number } | undefined) => revealFunction(n)));
  reg("siliconizeStudio.setupEnvironment", guarded(async () => {
    await env.setup(false);
    await client.restart();
  }));
  reg("siliconizeStudio.upgradePackage", guarded(async () => {
    await env.install([]);
    await client.restart();
  }));
  reg("siliconizeStudio.restartService", guarded(async () => {
    await client.restart();
    await client.start();
    void vscode.window.showInformationMessage("The siliconize service restarted.");
  }));
  // (from the sidebar the argument is the tree node, from the Explorer a Uri)
  reg("siliconizeStudio.importModel", guarded((a?: vscode.Uri | { uri?: string }) =>
    importModelCommand(ctx, a instanceof vscode.Uri ? a : a?.uri ? vscode.Uri.parse(a.uri) : undefined)));
  reg("siliconizeStudio.showLog", () => log.show(true));
  reg("siliconizeStudio.clearDiagnostics", () => ctx.diagnostics.clear());

  context.subscriptions.push(
    log,
    ctx.diagnostics,
    bar,
    entry,
    sidebar,
    verilog,
    { dispose: () => client.stop() },
    vscode.languages.registerCodeLensProvider({ language: "python", scheme: "file" }, lenses),
    vscode.languages.registerHoverProvider({ language: "python", scheme: "file" }, new SiliconizeHoverProvider(ctx)),
    // Compile is on demand only: an edit just marks results stale.
    vscode.workspace.onDidChangeTextDocument((e) => {
      if (e.contentChanges.length && e.document.languageId === "python") {
        store.markStale(e.document.uri.fsPath);
      }
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration("siliconizeStudio.board")) {
        bar.refresh();
      }
    }),
  );
  log.appendLine(`Siliconize Studio ${context.extension.packageJSON.version} ready`);
  return { store, hardwareView: (file, top) => views.snapshot(file, top), sidebarTree: () => sidebar.roots(), envPython: env.python };
}

export function deactivate(): void {
  /* subscriptions dispose the service */
}
