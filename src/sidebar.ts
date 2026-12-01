// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hussain Khan and contributors

// The Siliconize sidebar (activity bar): the workspace's Python designs and models, the board, the toolchain and
// the environment. Listing files never starts the service.
import * as vscode from "vscode";
import { Ctx, cfg } from "./ctx";
import { formatSummary } from "./format";
import { hardwareFunctions } from "./lensModel";
import { classifyModelFile } from "./modelFiles";
import { DoctorResult } from "./protocol";
import { ModelFileInfo, PythonFileInfo, TreeNode, buildTree, doctorSummary, isEmpty } from "./sidebarModel";

const EXCLUDE = "**/{node_modules,.venv,venv,.git,__pycache__,site-packages,.tox,build,dist,out}/**";
const MAX_FILES = 300;
const MAX_BYTES = 512 * 1024;
const MODEL_GLOB = "**/*.{onnx,tflite,keras,h5,pt2}";

export const VIEW_ID = "siliconizeStudio.hardware";

export class SiliconizeSidebar implements vscode.TreeDataProvider<TreeNode>, vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<TreeNode | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;
  private tree: TreeNode[] | undefined;
  private toolchain: string | undefined;
  private timer: NodeJS.Timeout | undefined;
  private readonly disposables: vscode.Disposable[] = [];

  constructor(private readonly ctx: Ctx) {
    const view = vscode.window.createTreeView(VIEW_ID, { treeDataProvider: this, showCollapseAll: true });
    this.disposables.push(view, this.emitter);
    for (const glob of ["**/*.py", MODEL_GLOB]) {
      const w = vscode.workspace.createFileSystemWatcher(glob);
      this.disposables.push(w, w.onDidCreate(() => this.refreshSoon()), w.onDidDelete(() => this.refreshSoon()), w.onDidChange(() => this.refreshSoon()));
    }
    this.disposables.push(
      vscode.workspace.onDidSaveTextDocument((d) => (d.languageId === "python" ? this.refreshSoon() : undefined)),
      vscode.workspace.onDidChangeWorkspaceFolders(() => this.refreshSoon()),
      vscode.workspace.onDidChangeConfiguration((e) => (e.affectsConfiguration("siliconizeStudio.board") ? this.refreshSoon() : undefined)),
      ctx.store.onDidChange(() => this.refreshSoon()),
    );
  }

  /** Re-read the workspace shortly after a burst of file events. */
  refreshSoon(): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.refresh(), 200);
  }

  async refresh(): Promise<void> {
    this.tree = undefined;
    this.emitter.fire(undefined);
  }

  /** The result of a toolchain check (shown on the Toolchain node). */
  setDoctor(r: DoctorResult): void {
    this.toolchain = doctorSummary(r);
    this.refreshSoon();
  }

  /** The tree as data (for tests and the extension's API). */
  async roots(): Promise<TreeNode[]> {
    this.tree ??= await this.scan();
    return this.tree;
  }

  async getChildren(node?: TreeNode): Promise<TreeNode[]> {
    return node ? node.children ?? [] : this.roots();
  }

  getTreeItem(n: TreeNode): vscode.TreeItem {
    const state = !n.children?.length
      ? vscode.TreeItemCollapsibleState.None
      : n.collapsed
        ? vscode.TreeItemCollapsibleState.Collapsed
        : vscode.TreeItemCollapsibleState.Expanded;
    const item = new vscode.TreeItem(n.label, state);
    item.id = n.id;
    item.description = n.description;
    item.tooltip = n.tooltip;
    item.contextValue = n.kind === "function" ? "siliconizeFunction" : n.kind === "model" ? "siliconizeModel" : n.kind;
    if (n.icon) {
      item.iconPath = new vscode.ThemeIcon(n.icon);
    }
    if (n.command) {
      item.command = { command: n.command, title: n.label, arguments: [n] };
    }
    return item;
  }

  private async scan(): Promise<TreeNode[]> {
    const python: PythonFileInfo[] = [];
    const models: ModelFileInfo[] = [];
    if (vscode.workspace.workspaceFolders?.length) {
      const [pys, mods] = await Promise.all([
        vscode.workspace.findFiles("**/*.py", EXCLUDE, MAX_FILES),
        vscode.workspace.findFiles(MODEL_GLOB, EXCLUDE, MAX_FILES),
      ]);
      for (const uri of pys) {
        const fns = await this.functionsOf(uri);
        if (fns.length) {
          python.push({
            uri: uri.toString(),
            rel: vscode.workspace.asRelativePath(uri, false),
            functions: fns.map((f) => {
              const e = this.ctx.store.get(uri.fsPath, f.name);
              return { ...f, summary: e?.result.ok ? formatSummary(e.summary, e.stale) : undefined };
            }),
          });
        }
      }
      for (const uri of mods) {
        if (classifyModelFile(uri.fsPath).ok) {
          models.push({ uri: uri.toString(), rel: vscode.workspace.asRelativePath(uri, false) });
        }
      }
    }
    const input = { python, models, board: cfg().get<string>("board", ""), toolchain: this.toolchain };
    await vscode.commands.executeCommand("setContext", "siliconizeStudio.scanned", true);
    await vscode.commands.executeCommand("setContext", "siliconizeStudio.empty", isEmpty(input));
    return buildTree(input);
  }

  private async functionsOf(uri: vscode.Uri): Promise<Array<{ name: string; line: number }>> {
    try {
      const open = vscode.workspace.textDocuments.find((d) => d.uri.toString() === uri.toString());
      if (open) {
        return hardwareFunctions(open.getText());
      }
      const stat = await vscode.workspace.fs.stat(uri);
      if (stat.size > MAX_BYTES) {
        return [];
      }
      return hardwareFunctions(Buffer.from(await vscode.workspace.fs.readFile(uri)).toString("utf8"));
    } catch {
      return [];
    }
  }

  dispose(): void {
    clearTimeout(this.timer);
    for (const d of this.disposables) {
      d.dispose();
    }
  }
}

/** A click on a function: the editor at its "def". */
export async function revealFunction(n?: { uri?: string; line?: number }): Promise<void> {
  if (!n?.uri) {
    return;
  }
  const line = n.line ?? 0;
  await vscode.window.showTextDocument(vscode.Uri.parse(n.uri), { selection: new vscode.Range(line, 0, line, 0) });
}
