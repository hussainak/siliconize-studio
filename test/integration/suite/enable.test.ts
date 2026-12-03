// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hussain Khan and contributors
//
// "Enable for FPGA" in a real VS Code against the real service: the lens on a function without types, the questions
// (input boxes, the float format pick), the confirmation, the single edit, and the normal lenses afterwards.
// The dialogs are replaced by recorded answers. No board is involved.
import * as assert from "assert";
import * as vscode from "vscode";

const INTERACTIVE = [
  "def add(a, b):",
  "    return a + b",
  "",
  "",
  "def read_number(prompt):",
  "    while True:",
  "        try:",
  "            n = int(input(prompt))",
  "        except ValueError:",
  "            print('Not a whole number')",
  "            continue",
  "        if 0 <= n <= 255:",
  "            return n",
  "",
  "",
  "def main():",
  "    a = read_number('a: ')",
  "    b = read_number('b: ')",
  "    print('Sum:', add(a, b))",
  "",
  "",
  "if __name__ == '__main__':",
  "    main()",
  "",
].join("\n");
const SCALE = "def scale(a, b):\n    return a * 3 - b\n\n\nif __name__ == '__main__':\n    scale(3, 7)\n    scale(200, -5)\n";
const AXPY = "def axpy(a, x, y):\n    return a * x + y\n\n\nif __name__ == '__main__':\n    print(axpy(2.0, 1.5, 0.25))\n";

type Win = Record<string, unknown>;
const win = vscode.window as unknown as Win;

/** Replace the dialogs with recorded answers for the duration of `run`. */
async function answering<T>(
  answers: { input?: Array<string | undefined>; pick?: string; confirm?: string | undefined },
  run: () => Thenable<T>,
): Promise<{ result: T; prompts: string[]; confirms: Array<{ message: string; detail?: string }>; warnings: string[]; picks: string[] }> {
  const saved = { i: win.showInputBox, q: win.showQuickPick, m: win.showInformationMessage, w: win.showWarningMessage };
  const log = { prompts: [] as string[], confirms: [] as Array<{ message: string; detail?: string }>, warnings: [] as string[], picks: [] as string[] };
  const inputs = [...(answers.input ?? [])];
  win.showInputBox = async (o: { prompt?: string; validateInput?: (v: string) => string | undefined }) => {
    log.prompts.push(o.prompt ?? "");
    const v = inputs.shift();
    assert.strictEqual(v === undefined ? undefined : o.validateInput?.(v), undefined, `the box rejects ${v}`);
    return v;
  };
  win.showQuickPick = async (items: Array<{ label: string }>, o: { title?: string }) => {
    log.picks.push(`${o.title}: ${items.map((x) => x.label).join(",")}`);
    return items.find((x) => x.label === answers.pick);
  };
  win.showInformationMessage = async (message: string, ...rest: unknown[]) => {
    const opts = rest[0] as { modal?: boolean; detail?: string } | undefined;
    if (opts?.modal) {
      log.confirms.push({ message, detail: opts.detail });
      return answers.confirm;
    }
    return undefined;
  };
  win.showWarningMessage = async (message: string, o?: { detail?: string }) => (log.warnings.push(o?.detail ? `${message}\n${o.detail}` : message), undefined);
  try {
    const result = await run();
    return { result, ...log };
  } finally {
    win.showInputBox = saved.i;
    win.showQuickPick = saved.q;
    win.showInformationMessage = saved.m;
    win.showWarningMessage = saved.w;
  }
}

async function lenses(doc: vscode.TextDocument): Promise<Array<[number, string]>> {
  const l = (await vscode.commands.executeCommand<vscode.CodeLens[]>("vscode.executeCodeLensProvider", doc.uri)) ?? [];
  return l.map((x): [number, string] => [x.range.start.line, x.command?.title ?? ""]).filter(([, t]) => t !== "Run on FPGA");   // (the Run lens is tested in extension.test.ts)
}

async function open(name: string, text: string): Promise<vscode.TextDocument> {
  const uri = vscode.Uri.joinPath(vscode.workspace.workspaceFolders![0].uri, name);
  await vscode.workspace.fs.writeFile(uri, Buffer.from(text));
  const doc = await vscode.workspace.openTextDocument(uri);
  await vscode.window.showTextDocument(doc);
  return doc;
}

const FIVE = ["Compile", "Simulate", "View hardware", "View Verilog", "Prepare for FPGA"];
const enable = (doc: vscode.TextDocument, name: string) => vscode.commands.executeCommand("siliconizeStudio.enableForFpga", { uri: doc.uri.toString(), name });

describe("Enable for FPGA with the real service", function () {
  this.timeout(120000);

  before(async () => {
    await vscode.extensions.getExtension("hussainak.siliconize-studio")!.activate();
  });

  it("the interactive program: a lens on the functions with parameters, asking for the ranges, one undoable edit, then the normal lenses", async () => {
    const doc = await open("interactive.py", INTERACTIVE);
    assert.deepStrictEqual(await lenses(doc), [[0, "Enable for FPGA"], [4, "Enable for FPGA"], [15, "Enable for FPGA"]], "main() has no parameters: it still gets the lens");

    // The program is run with no input: add() is never called, so Studio asks for the ranges of a and b.
    const a = await answering({ input: ["0..255", "0..255"], confirm: undefined }, () => enable(doc, "add"));
    assert.strictEqual(a.prompts.length, 2);
    assert.match(a.prompts[0], /'a'.*no assert.*never calls it/);
    assert.strictEqual(a.confirms.length, 1);
    assert.strictEqual(a.confirms[0].message, "Add hardware annotations to add()?");
    assert.ok(a.confirms[0].detail!.startsWith("def add(a: UInt[8], b: UInt[8]) -> UInt[9]:\n\na: UInt[8]  (range 0..255 given by you)\nb: UInt[8]  (range 0..255 given by you)\nreturn: UInt[9]"), a.confirms[0].detail);
    assert.match(a.confirms[0].detail!, /Adds: from siliconize import UInt\n\nThis adds type annotations and the @siliconize.hardware decorator.*Run on FPGA/);
    assert.strictEqual(doc.getText(), INTERACTIVE, "Cancel edits nothing");
    assert.strictEqual(doc.isDirty, false);

    const b = await answering({ input: ["0..255", "0..255"], confirm: "Add annotations" }, () => enable(doc, "add"));
    assert.strictEqual(b.confirms.length, 1);
    assert.ok(
      doc.getText().startsWith("import siliconize\nfrom siliconize import UInt\n\n\n@siliconize.hardware\ndef add(a: UInt[8], b: UInt[8]) -> UInt[9]:\n    return a + b\n"),
      doc.getText().slice(0, 200),
    );
    assert.strictEqual(doc.getText().slice(doc.getText().indexOf("def read_number")), INTERACTIVE.slice(INTERACTIVE.indexOf("def read_number")), "the rest of the file is untouched");
    const titles = await lenses(doc);
    assert.deepStrictEqual(titles.filter(([l]) => l === 4).map(([, t]) => t), FIVE, JSON.stringify(titles));
    assert.deepStrictEqual(titles.filter(([, t]) => t === "Enable for FPGA").length, 2, "read_number and main keep their lens");

    await vscode.commands.executeCommand("undo");          // one WorkspaceEdit: one undo step
    assert.strictEqual(doc.getText(), INTERACTIVE);
    assert.deepStrictEqual((await lenses(doc)).map(([, t]) => t), ["Enable for FPGA", "Enable for FPGA", "Enable for FPGA"]);
  });

  it("read_number reads input: the service says why, and nothing is edited", async () => {
    const doc = await open("interactive2.py", INTERACTIVE);
    const r = await answering({}, () => enable(doc, "read_number"));
    assert.strictEqual(r.prompts.length, 0);
    assert.strictEqual(r.confirms.length, 0);
    assert.strictEqual(r.warnings.length, 1);
    assert.match(r.warnings[0], /^read_number\(\) can't run on the FPGA\ninput\(\) reads the keyboard; hardware has no keyboard, screen or files, and cannot do that \(line 8\)\n\nA function can run on the FPGA when:\n- /);
    assert.strictEqual(doc.getText(), INTERACTIVE);
  });

  it("observed calls give the types with no question; the confirmation names the evidence", async () => {
    const doc = await open("scale.py", SCALE);
    const r = await answering({ confirm: "Add annotations" }, () => enable(doc, "scale"));
    assert.strictEqual(r.prompts.length, 0);
    assert.match(r.confirms[0].detail!, /a: UInt\[8\]  \(2 observed calls, values 3\.\.200\)\nb: SInt\[4\]  \(2 observed calls, values -5\.\.7\)\nreturn: SInt\[11\]/);
    assert.match(r.confirms[0].detail!, /a guess from this run of your program/);
    assert.ok(doc.getText().startsWith("import siliconize\nfrom siliconize import SInt, UInt\n\n\n@siliconize.hardware\ndef scale(a: UInt[8], b: SInt[4]) -> SInt[11]:\n"), doc.getText());
    assert.deepStrictEqual((await lenses(doc)).map(([, t]) => t), FIVE);
  });

  it("floats: Float32 unless the user picks another format, and the edit says what rounds", async () => {
    const doc = await open("axpy.py", AXPY);
    const r = await answering({ pick: "Float16", confirm: "Add annotations" }, () => enable(doc, "axpy"));
    assert.deepStrictEqual(r.picks, ["Float format for a, x, y: Float32,Float16,BFloat16,Float64"]);
    assert.match(r.confirms[0].detail!, /def axpy\(a: Float16, x: Float16, y: Float16\) -> Float16:/);
    assert.match(r.confirms[0].detail!, /Python rounds in a 64-bit double/);
    assert.ok(doc.getText().startsWith("import siliconize\nfrom siliconize import Float16\n\n\n@siliconize.hardware\ndef axpy(a: Float16, x: Float16, y: Float16) -> Float16:\n"), doc.getText());
  });

  it("an existing siliconize import is extended, not duplicated", async () => {
    const doc = await open("merge.py", "from siliconize import SInt\n\n\ndef f(a, b):\n    return a - b\n\n\nif __name__ == '__main__':\n    f(1, 2)\n    f(20, 3)\n");
    await answering({ confirm: "Add annotations" }, () => enable(doc, "f"));
    assert.ok(doc.getText().startsWith("from siliconize import SInt, UInt\nimport siliconize\n\n\n@siliconize.hardware\ndef f(a: UInt[5], b: UInt[2]) -> SInt[6]:\n"), doc.getText());
    assert.strictEqual(doc.getText().split("from siliconize").length, 2);
  });

  it("gcd: the guarded divisor asks for the ranges, then the loop's result range, and the edit is made", async () => {
    const src = "def gcd(a, b):\n    while b != 0:\n        a, b = b, a % b\n    return a\n";
    const doc = await open("gcd.py", src);
    const r = await answering({ input: ["0..255", "0..255", "0..255"], confirm: "Add annotations" }, () => enable(doc, "gcd"));
    assert.strictEqual(r.prompts.length, 3, JSON.stringify(r.prompts));
    assert.match(r.prompts[2], /result type/);
    assert.ok(doc.getText().includes("@siliconize.hardware\ndef gcd(a: UInt[8], b: UInt[8]) -> UInt[8]:\n"), doc.getText());
  });

  it("a cancelled question edits nothing", async () => {
    const doc = await open("cancel.py", "def add(a, b):\n    return a + b\n");
    const r = await answering({ input: [undefined] }, () => enable(doc, "add"));
    assert.strictEqual(r.confirms.length, 0);
    assert.strictEqual(doc.getText(), "def add(a, b):\n    return a + b\n");
  });
});
