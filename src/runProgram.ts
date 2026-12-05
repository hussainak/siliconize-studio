// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hussain Khan and contributors

// "Run on FPGA": runs the program with `python -m siliconize run` in a terminal. The first hardware call of the
// program builds, verifies and loads its hardware functions onto the selected board (RAM, never flash).
import * as vscode from "vscode";
import { BoardBar, ensureBoard } from "./boardBar";
import { BoardInfo } from "./protocol";
import { Ctx, cfg } from "./ctx";
import { UPGRADE_BUTTON } from "./enableForFpga";
import { EnvManager } from "./envManager";
import { lastPortKey } from "./hardwareView";
import { defaultExec } from "./pythonEnv";
import { resolveTarget } from "./compile";
import { commandLineSpec } from "./settingsModel";
import { RunSpec, SIM_PORT, displayRun, missingForRun, runSpec } from "./runModel";

const terminals = new Map<string, vscode.Terminal>();

/** A new terminal for the run; the previous one of the same name (the program may still run in it) is closed. */
export function openTerminal(spec: RunSpec): vscode.Terminal {
  terminals.get(spec.name)?.dispose();
  const t = vscode.window.createTerminal({ name: spec.name, shellPath: spec.shellPath, shellArgs: spec.shellArgs, cwd: spec.cwd });
  terminals.set(spec.name, t);
  return t;
}

export type RunMode = "build" | "bitstream" | "sim";

export const CHOOSE_BITSTREAM = "Choose a bitstream...";
export const RUN_ANYWAY = "Run anyway";

/** A bitstream file built elsewhere (undefined: cancelled). */
async function pickBitstream(board: BoardInfo, near: vscode.Uri): Promise<string | undefined> {
  const picked = await vscode.window.showOpenDialog({
    title: `Bitstream for ${board.title ?? board.name} (built for this program, anywhere)`,
    defaultUri: vscode.Uri.joinPath(near, ".."),
    canSelectMany: false,
    filters: { Bitstreams: ["bin", "bit", "fs", "sof", "svf"], "All files": ["*"] },
  });
  return picked?.[0]?.fsPath;
}

/**
 * The tools the run needs on this board (host link, loader, and for a build here the board's build flow): pip extras
 * are installed after one confirmation; a missing vendor tool offers a bitstream built elsewhere instead.
 * Returns the mode to run in, or undefined to stop.
 */
async function checkTools(ctx: Ctx, env: EnvManager, board: BoardInfo, mode: RunMode): Promise<RunMode | undefined> {
  const needs = (mode === "bitstream" ? board.loadNeeds : board.runNeeds) ?? [];
  if (!needs.length) {
    return mode;
  }
  const { extras, manual } = missingForRun(await ctx.client.request("doctor", undefined), needs);
  if (extras.length) {
    await env.install(extras);            // (shows the exact pip command and asks first)
  }
  if (manual.length && mode === "build") {
    const pick = await vscode.window.showWarningMessage(
      `Building for ${board.title ?? board.name} needs ${manual.map((m) => m.title).join(", ")}, which was not found.`,
      { modal: true, detail: manual.map((m) => `${m.title}: ${m.how}`).join("\n") + "\n\nYou can load a bitstream built on another computer instead, or run anyway: the hardware functions then run as plain Python." },
      CHOOSE_BITSTREAM,
      RUN_ANYWAY,
    );
    return pick === CHOOSE_BITSTREAM ? "bitstream" : pick === RUN_ANYWAY ? "build" : undefined;
  }
  return mode;
}

export async function runProgramCommand(ctx: Ctx, env: EnvManager, bar: BoardBar, arg: unknown, mode: RunMode): Promise<void> {
  const simulated = mode === "sim";
  const doc = arg instanceof vscode.Uri ? await vscode.workspace.openTextDocument(arg) : vscode.window.activeTextEditor?.document;
  if (!doc || doc.languageId !== "python" || doc.uri.scheme !== "file") {
    void vscode.window.showWarningMessage("Open the Python file to run first.");
    return;
  }
  if (!(await doc.save())) {
    return;
  }
  const board = await ensureBoard(ctx, bar);
  if (!board) {
    return;
  }
  const port = simulated ? SIM_PORT : cfg().get<string>("port", "") || ctx.extension.globalState.get<string>(lastPortKey(board.name));
  // Same rule as the hardware view: the first time for a board asks once; the simulated board needs no question.
  if (!simulated && ctx.confirmations.needsConfirmation(board.name, port ?? "", false)) {
    const pick = await vscode.window.showWarningMessage(
      `Run ${doc.fileName.split(/[\\/]/).pop()} on ${board.title ?? board.name}? Its hardware functions are built, verified and loaded into the board's RAM (never its flash). This is the first time for this board.`,
      { modal: true },
      "Run",
    );
    if (pick !== "Run") {
      return;
    }
    await ctx.confirmations.remember(board.name, port ?? "");
  }
  await env.ensureReady();
  // siliconize before 0.9 has no `run` command: offer the upgrade instead of a failing terminal.
  if ((await defaultExec(env.python, ["-c", "import siliconize.run"])).code !== 0) {
    const pick = await vscode.window.showWarningMessage(
      "The siliconize in your environment cannot run programs yet. Upgrade it to use Run on FPGA.",
      UPGRADE_BUTTON,
    );
    if (pick === UPGRADE_BUTTON) {
      await vscode.commands.executeCommand("siliconizeStudio.upgradePackage");
    }
    return;
  }
  if (!simulated) {
    const checked = await checkTools(ctx, env, board, mode);
    if (!checked) {
      return;
    }
    mode = checked;
  }
  const bitstream = mode === "bitstream" ? cfg().get<string>("bitstream", "") || await pickBitstream(board, doc.uri) : undefined;
  if (mode === "bitstream" && !bitstream) {
    return;
  }
  const spec = runSpec(env.python, doc.uri.fsPath, board.name, port, bitstream, cfg().get<boolean>("autoLanes", true));
  ctx.log.appendLine(`$ ${displayRun(spec)}`);
  openTerminal(spec).show();
}

/**
 * "Run command-line checks in a terminal": `siliconize FILE --top FN` with the switches of the settings (prove,
 * portability, synth, timing, build, ...), for the checks the editor's own commands do not cover.
 */
export async function commandLineCommand(ctx: Ctx, env: EnvManager, arg: unknown): Promise<void> {
  const t = await resolveTarget(arg as { uri?: string; name?: string } | undefined);
  if (!t || !(await t.doc.save())) {
    return;
  }
  await env.ensureReady();
  const spec = commandLineSpec(env.python, t.doc.uri.fsPath, t.fn.name, (k) => cfg().get(k));
  ctx.log.appendLine(`$ ${displayRun(spec)}`);
  openTerminal(spec).show();
}
