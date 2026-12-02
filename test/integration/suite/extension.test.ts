// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hussain Khan and contributors
import * as assert from "assert";
import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";
import type { StudioApi } from "../../../src/extension";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
// The fake service appends the name of every method it is sent to this file.
const sent = (): string[] => {
  try {
    return fs.readFileSync(path.join(vscode.workspace.workspaceFolders![0].uri.fsPath, "service.log"), "utf8").split("\n").filter(Boolean);
  } catch {
    return [];
  }
};

async function lenses(doc: vscode.TextDocument): Promise<vscode.CodeLens[]> {
  return (await vscode.commands.executeCommand<vscode.CodeLens[]>("vscode.executeCodeLensProvider", doc.uri)) ?? [];
}

describe("Siliconize Studio in VS Code", () => {
  let doc: vscode.TextDocument;

  before(async () => {
    const f = vscode.workspace.workspaceFolders![0].uri;
    doc = await vscode.workspace.openTextDocument(vscode.Uri.joinPath(f, "sample.py"));
    await vscode.window.showTextDocument(doc);
    await vscode.extensions.getExtension("hussainak.siliconize-studio")?.activate();
  });

  it("registers the commands, and none of them loads a board", async () => {
    const all = (await vscode.commands.getCommands(true)).filter((c) => c.startsWith("siliconizeStudio."));
    assert.ok(all.includes("siliconizeStudio.compile"));
    assert.ok(all.includes("siliconizeStudio.prepareForFpga"));
    assert.ok(!all.some((c) => /runOnFpga|writeFlash|loadOnto/i.test(c)), all.join());
  });

  it("contributes the sidebar: the Siliconize container, the Hardware tree and the title bar command", async () => {
    const pkg = vscode.extensions.getExtension("hussainak.siliconize-studio")!.packageJSON;
    assert.strictEqual(pkg.version, "0.2.0");
    assert.strictEqual(pkg.contributes.viewsContainers.activitybar[0].id, "siliconize");
    assert.strictEqual(pkg.contributes.views.siliconize[0].id, "siliconizeStudio.hardware");
    const titleCmds = pkg.contributes.menus["editor/title"].map((m: { command: string; when: string }) => [m.command, m.when]);
    assert.deepStrictEqual(titleCmds[0], ["siliconizeStudio.prepareForFpga", "resourceLangId == python"]);
    const all = await vscode.commands.getCommands(true);
    assert.ok(all.includes("siliconizeStudio.prepareForFpga") && all.includes("siliconizeStudio.showSidebar"));
  });

  it("the Hardware tree lists the workspace's Python file with its public function, the board and the toolchain", async () => {
    const api = vscode.extensions.getExtension("hussainak.siliconize-studio")!.exports as StudioApi;
    let tree = await api.sidebarTree();
    for (let i = 0; i < 40 && !tree.some((n) => n.id === "python"); i++) {
      await sleep(250);
      tree = await api.sidebarTree();
    }
    assert.deepStrictEqual(tree.map((n) => n.id), ["python", "board", "toolchain", "environment"]);
    const file = tree[0].children!.find((f) => f.label === "sample.py")!;
    assert.deepStrictEqual(file.children!.map((f) => [f.name, f.line]), [["mac", 0]]);
    assert.strictEqual(tree[1].description, "icebreaker");
    assert.ok(!sent().includes("compile"), "listing the workspace compiles nothing");
  });

  it("shows five CodeLens entries above the public function only", async () => {
    const l = await lenses(doc);
    assert.deepStrictEqual(l.map((x) => x.command?.title), ["Compile", "Simulate", "View hardware", "View Verilog", "Prepare for FPGA"]);
    assert.ok(l.every((x) => x.range.start.line === 0));
  });

  it("compiles on demand, shows the summary and the diagnostics", async () => {
    assert.ok(!sent().includes("compile"), "nothing compiles before the user asks");
    await vscode.commands.executeCommand("siliconizeStudio.compile", { uri: doc.uri.toString(), name: "mac" });
    const titles = (await lenses(doc)).map((x) => x.command?.title);
    assert.ok(titles.includes("design: 42 LUT · 1 DSP · 3 cycles · 50 MHz met"), titles.join("|"));
    const d = vscode.languages.getDiagnostics(doc.uri);
    assert.strictEqual(d.length, 1);
    assert.strictEqual(d[0].severity, vscode.DiagnosticSeverity.Warning);
    assert.strictEqual(d[0].range.start.line, 0);
  });

  it("editing marks the summary stale and does not recompile", async () => {
    const before = sent().filter((m) => m === "compile").length;
    const ed = await vscode.window.showTextDocument(doc);
    await ed.edit((b) => b.insert(new vscode.Position(1, 0), "    # edit\n"));
    await sleep(300);
    const titles = (await lenses(doc)).map((x) => x.command?.title ?? "");
    assert.ok(titles.some((t) => t.startsWith("(stale) design: 42 LUT")), titles.join("|"));
    assert.strictEqual(sent().filter((m) => m === "compile").length, before);
  });

  it("hover gives widths and ranges from the compiled graph", async () => {
    await vscode.commands.executeCommand("siliconizeStudio.compile", { uri: doc.uri.toString(), name: "mac" });
    await sleep(500); // the graph is fetched after the compile returns
    const h = await vscode.commands.executeCommand<vscode.Hover[]>("vscode.executeHoverProvider", doc.uri, new vscode.Position(1, 6));
    const text = h.flatMap((x) => x.contents).map((c) => (typeof c === "string" ? c : (c as vscode.MarkdownString).value)).join("\n");
    assert.match(text, /SInt\[16\] in \[-16256, 16384\]/);
  });

  it("opens the generated Verilog beside the source", async () => {
    await vscode.commands.executeCommand("siliconizeStudio.openVerilog", { uri: doc.uri.toString(), name: "mac" });
    const v = vscode.workspace.textDocuments.find((d) => d.uri.scheme === "siliconize-verilog");
    assert.ok(v);
    assert.match(v!.getText(), /module mac/);
    assert.match(v!.getText(), /sample\.py:2/);
  });

  it("Prepare for FPGA builds and verifies but never loads the board", async () => {
    await vscode.commands.executeCommand("siliconizeStudio.prepareForFpga", { uri: doc.uri.toString(), name: "mac" });
    await sleep(1500);
    const m = sent();
    assert.ok(m.includes("fit"), m.join());
    assert.ok(m.includes("verify"), m.join());
    for (const view of ["netlist_json", "ir_graph", "schedule", "placement"]) {
      assert.ok(m.includes(view), `${view}: ${m.join()}`);
    }
    assert.ok(!m.includes("run_board") && !m.includes("try_call"), "no board is used without the button in the hardware view");
    const api = vscode.extensions.getExtension("hussainak.siliconize-studio")!.exports as StudioApi;
    const snap = api.hardwareView(doc.uri.fsPath, "mac")!;
    assert.strictEqual(snap.loadState, "ready");
    assert.deepStrictEqual(snap.context.verify?.map((s) => s.state), ["pass", "pass", "pass"]);
    assert.deepStrictEqual(snap.shown.sort(), ["dataflow", "device", "schematic"]);
    assert.strictEqual(snap.loadedPort, undefined);
  });

  it("Enable for FPGA with a siliconize that cannot suggest types yet: offers the upgrade, edits nothing", async () => {
    const f = vscode.workspace.workspaceFolders![0].uri;
    const uri = vscode.Uri.joinPath(f, "plain.py");
    const text = "def add(a, b):\n    return a + b\n";
    await vscode.workspace.fs.writeFile(uri, Buffer.from(text));
    const plain = await vscode.workspace.openTextDocument(uri);
    assert.deepStrictEqual((await lenses(plain)).map((x) => x.command?.title), ["Enable for FPGA"]);
    const shown: string[][] = [];
    const real = vscode.window.showWarningMessage;
    (vscode.window as any).showWarningMessage = async (m: string, ...items: string[]) => (shown.push([m, ...items]), undefined);
    try {
      await vscode.commands.executeCommand("siliconizeStudio.enableForFpga", { uri: uri.toString(), name: "add" });
    } finally {
      (vscode.window as any).showWarningMessage = real;
    }
    assert.ok(sent().includes("infer_signature"));
    assert.strictEqual(shown.length, 1);
    assert.match(shown[0][0], /cannot suggest types yet/);
    assert.deepStrictEqual(shown[0].slice(1), ["Upgrade siliconize"]);
    assert.strictEqual(plain.getText(), text);
  });
});
