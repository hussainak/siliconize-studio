// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hussain Khan and contributors
//
// The extension in a real VS Code against the real service (`python -m siliconize serve`), on
// examples/gcd.py with the iCEBreaker board selected. No board is used: nothing here presses
// "Load onto FPGA", and the test checks that nothing else loads one.
import * as assert from "assert";
import * as vscode from "vscode";
import type { StudioApi } from "../../../src/extension";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until<T>(what: string, f: () => T | undefined | false, seconds: number): Promise<T> {
  for (let i = 0; i < seconds * 4; i++) {
    const v = f();
    if (v) {
      return v;
    }
    await sleep(250);
  }
  throw new Error(`timed out waiting for ${what}`);
}

async function lenses(doc: vscode.TextDocument): Promise<string[]> {
  const l = (await vscode.commands.executeCommand<vscode.CodeLens[]>("vscode.executeCodeLensProvider", doc.uri)) ?? [];
  return l.map((x) => x.command?.title ?? "").filter((t) => t !== "Run on FPGA");   // (the Run lens is tested in extension.test.ts)
}

describe("Siliconize Studio in VS Code with the real service", () => {
  let doc: vscode.TextDocument;
  let api: StudioApi;
  const arg = () => ({ uri: doc.uri.toString(), name: "gcd" });

  before(async () => {
    const f = vscode.workspace.workspaceFolders![0].uri;
    doc = await vscode.workspace.openTextDocument(vscode.Uri.joinPath(f, "gcd.py"));
    await vscode.window.showTextDocument(doc);
    api = (await vscode.extensions.getExtension("hussainak.siliconize-studio")!.activate()) as StudioApi;
  });

  it("compiles on demand: the summary lens, no diagnostics", async () => {
    assert.deepStrictEqual(await lenses(doc), ["Compile", "Simulate", "View hardware", "View Verilog", "Prepare for FPGA"]);
    await vscode.commands.executeCommand("siliconizeStudio.compile", arg());
    const titles = await lenses(doc);
    assert.ok(titles.some((t) => /^design: \d+ LUT · \d+ DSP · \d+-\d+ cycles · 12 MHz met$/.test(t)), titles.join("|"));
    assert.deepStrictEqual(vscode.languages.getDiagnostics(doc.uri), []);
    const entry = api.store.get(doc.uri.fsPath, "gcd")!;
    assert.ok(entry.result.ok && /^[0-9a-f]{32}$/.test(entry.result.inputHash ?? "") && entry.board === "icebreaker");
  });

  it("hover: the widths and ranges the compiler proved for a line", async () => {
    await until("the graph of the design", () => api.store.get(doc.uri.fsPath, "gcd")?.graph, 60);
    const line = doc.getText().split("\n").findIndex((l) => l.includes("a -= b"));
    const h = await vscode.commands.executeCommand<vscode.Hover[]>("vscode.executeHoverProvider", doc.uri, new vscode.Position(line, 14));
    const text = h.flatMap((x) => x.contents).map((c) => (typeof c === "string" ? c : (c as vscode.MarkdownString).value)).join("\n");
    assert.match(text, /`sub` : SInt\[9\] in \[-255, 255\]/);
  });

  it("opens the generated Verilog, with the Python line of every statement", async () => {
    await vscode.commands.executeCommand("siliconizeStudio.openVerilog", arg());
    const v = vscode.workspace.textDocuments.find((d) => d.uri.scheme === "siliconize-verilog");
    assert.ok(v);
    assert.match(v!.getText(), /module gcd \(/);
    assert.match(v!.getText(), /a_q\}\) - \$signed\(\{1'b0, b_q\}\);.*\/\/ gcd\.py:21/);
  });

  it("a compile error becomes a diagnostic on its line; fixing it clears it", async () => {
    const ed = await vscode.window.showTextDocument(doc, vscode.ViewColumn.One);
    const line = doc.getText().split("\n").findIndex((l) => l.includes("a -= b"));
    const range = doc.lineAt(line).range;
    const good = doc.getText(range);
    await ed.edit((b) => b.replace(range, good.replace("a -= b", "a = a / b")));
    assert.ok((await lenses(doc)).some((t) => t.startsWith("(stale) ")), "an edit only marks the result stale");
    await vscode.commands.executeCommand("siliconizeStudio.compile", arg());
    const d = vscode.languages.getDiagnostics(doc.uri);
    assert.strictEqual(d.length, 1, JSON.stringify(d));
    assert.deepStrictEqual([d[0].severity, d[0].range.start.line, d[0].source], [vscode.DiagnosticSeverity.Error, line, "siliconize"]);
    await ed.edit((b) => b.replace(doc.lineAt(line).range, good));
    await vscode.commands.executeCommand("siliconizeStudio.compile", arg());
    assert.deepStrictEqual(vscode.languages.getDiagnostics(doc.uri), []);
  });

  it("View hardware: the schematic, the dataflow graph and the device placement reach the view", async () => {
    await vscode.commands.executeCommand("siliconizeStudio.viewHardware", arg());
    const snap = await until("the three views", () => {
      const s = api.hardwareView(doc.uri.fsPath, "gcd");
      return s && s.shown.length + Object.keys(s.failed).length === 3 && s;
    }, 300);
    assert.deepStrictEqual(snap.failed, {});
    assert.deepStrictEqual(snap.shown.sort(), ["dataflow", "device", "schematic"]);
    await until("the page of the view", () => api.hardwareView(doc.uri.fsPath, "gcd")?.webviewReady, 60);
    assert.strictEqual(snap.loadState, "idle", "viewing does not arm the load button");
    assert.deepStrictEqual([snap.context.build?.state, snap.context.board?.name, snap.context.board?.device], ["ok", "icebreaker", "ice40up5k"]);
  });

  it("Prepare for FPGA: builds and verifies (Python = IR = RTL = netlist), arms the button, loads nothing", async () => {
    await vscode.commands.executeCommand("siliconizeStudio.prepareForFpga", arg());
    const snap = api.hardwareView(doc.uri.fsPath, "gcd")!;
    assert.deepStrictEqual(snap.context.verify?.map((s) => [s.step, s.state]), [["ir", "pass"], ["rtl", "pass"], ["netlist", "pass"]], JSON.stringify(snap.context.verify));
    assert.deepStrictEqual([snap.loadState, snap.detail], ["ready", "build and verification passed"]);
    assert.strictEqual(snap.loadedPort, undefined, "no board was used");
    assert.ok(!snap.context.verify?.some((s) => s.step === "board"));
  });

  it("an edit disarms the button", async () => {
    const ed = await vscode.window.showTextDocument(doc, vscode.ViewColumn.One);
    await ed.edit((b) => b.insert(new vscode.Position(doc.lineCount - 1, 0), "# edit\n"));
    await until("the stale mark", () => api.store.get(doc.uri.fsPath, "gcd")?.stale, 10);
    assert.strictEqual(api.hardwareView(doc.uri.fsPath, "gcd")!.loadState, "idle");
  });
});
