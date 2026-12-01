// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hussain Khan and contributors
//
// A workspace with no board selected: the sidebar says so, clicking its board entry opens the board picker, and
// the picked board reaches the setting and the sidebar. No board is used.
import * as assert from "assert";
import * as vscode from "vscode";
import type { StudioApi } from "../../../src/extension";
import type { TreeNode } from "../../../src/sidebarModel";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function boardNode(api: StudioApi, until: (n: TreeNode | undefined) => boolean): Promise<TreeNode | undefined> {
  let node: TreeNode | undefined;
  for (let i = 0; i < 40; i++) {
    node = (await api.sidebarTree()).find((n) => n.id === "board");
    if (until(node)) break;
    await sleep(250);
  }
  return node;
}

describe("Siliconize Studio with no board selected", () => {
  let api: StudioApi;

  before(async () => {
    const ext = vscode.extensions.getExtension("hussainak.siliconize-studio")!;
    api = (await ext.activate()) as StudioApi;
  });

  it("the sidebar's board entry says none is selected and opens the board picker", async () => {
    assert.strictEqual(vscode.workspace.getConfiguration("siliconizeStudio").get("board", ""), "");
    const node = await boardNode(api, (n) => n !== undefined);
    assert.match(node?.description ?? "", /none selected/);
    assert.strictEqual(node?.command, "siliconizeStudio.selectBoard");
  });

  it("picking a board stores it and the sidebar shows it", async () => {
    const picked = vscode.commands.executeCommand("siliconizeStudio.selectBoard");
    await sleep(1500);                                     // (the picker asks the service for its boards first)
    await vscode.commands.executeCommand("workbench.action.acceptSelectedQuickOpenItem");
    await picked;
    const board = vscode.workspace.getConfiguration("siliconizeStudio").get<string>("board", "");
    assert.ok(board, "a board was stored");
    const node = await boardNode(api, (n) => n?.description === board);
    assert.strictEqual(node?.description, board);
  });
});
