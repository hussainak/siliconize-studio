// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hussain Khan and contributors

import * as vscode from "vscode";
import { Ctx, cfg, message } from "./ctx";
import { BoardInfo } from "./protocol";

export class BoardBar {
  private readonly item: vscode.StatusBarItem;

  constructor(_ctx: Ctx) {
    this.item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
    this.item.command = "siliconizeStudio.selectBoard";
    this.item.tooltip = "Siliconize: select the target board";
    this.refresh();
    this.item.show();
  }

  refresh(): void {
    const b = cfg().get<string>("board", "");
    this.item.text = `$(circuit-board) ${b || "no board"}`;
  }

  dispose(): void {
    this.item.dispose();
  }
}

export async function loadBoards(ctx: Ctx): Promise<BoardInfo[]> {
  try {
    ctx.boards.list = await ctx.client.request("boards", undefined);
  } catch (e) {
    ctx.log.appendLine(`boards: ${message(e)}`);
    void vscode.window.showErrorMessage(`Could not list boards: ${message(e)}`);
  }
  return ctx.boards.list;
}

export function selectedBoard(ctx: Ctx): BoardInfo | undefined {
  const name = cfg().get<string>("board", "");
  return ctx.boards.list.find((b) => b.name === name);
}

export async function selectBoard(ctx: Ctx, bar?: BoardBar): Promise<BoardInfo | undefined> {
  const boards = await loadBoards(ctx);
  if (!boards.length) {
    return undefined;
  }
  const pick = await vscode.window.showQuickPick(
    boards.map((b) => ({
      label: b.title ?? b.name,
      description: [b.vendor, b.family, b.device].filter(Boolean).join(" · "),
      detail: b.flow?.length ? `flow: ${b.flow.join(", ")}` : undefined,
      board: b,
    })),
    { placeHolder: "Target board" },
  );
  if (!pick) {
    return undefined;
  }
  const target = vscode.workspace.workspaceFolders ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global;
  await cfg().update("board", pick.board.name, target);
  bar?.refresh();
  return pick.board;
}

/** The selected board, asking once if none is selected. */
export async function ensureBoard(ctx: Ctx, bar?: BoardBar): Promise<BoardInfo | undefined> {
  if (!ctx.boards.list.length) {
    await loadBoards(ctx);
  }
  return selectedBoard(ctx) ?? selectBoard(ctx, bar);
}

/** The status bar entry that opens the Siliconize sidebar. */
export class SidebarEntry {
  private readonly item: vscode.StatusBarItem;

  constructor() {
    this.item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 49);
    this.item.text = "$(chip) Siliconize";
    this.item.command = "siliconizeStudio.showSidebar";
    this.item.tooltip = "Open the Siliconize sidebar: Python designs, models, board and toolchain";
    this.item.show();
  }

  dispose(): void {
    this.item.dispose();
  }
}
