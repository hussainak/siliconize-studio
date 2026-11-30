// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hussain Khan and contributors

import * as vscode from "vscode";
import { ConfirmationState } from "./confirm";
import { BoardInfo, isCancelled } from "./protocol";

export const isCancel = isCancelled;
import { ServiceClient } from "./serviceClient";
import { ResultStore } from "./store";

/** Shared services, created once in activate(). */
export interface Ctx {
  extension: vscode.ExtensionContext;
  log: vscode.OutputChannel;
  client: ServiceClient;
  store: ResultStore;
  diagnostics: vscode.DiagnosticCollection;
  confirmations: ConfirmationState;
  /** Boards from the last `boards` call. */
  boards: { list: BoardInfo[]; load(): Promise<BoardInfo[]> };
}

export function cfg(): vscode.WorkspaceConfiguration {
  return vscode.workspace.getConfiguration("siliconizeStudio");
}

export function workspaceRoot(): string | undefined {
  return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
}

export function message(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
