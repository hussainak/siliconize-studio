// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hussain Khan and contributors
import * as assert from "assert";
import {
  buildRequirement,
  checkEnv,
  displayCommand,
  extrasFromHint,
  findPython,
  isSupported,
  parsePythonVersion,
  pipInstallCommand,
  pythonCandidates,
  venvLocation,
  venvPython,
} from "../../src/pythonEnv";

describe("python environment", () => {
  it("parses and checks versions", () => {
    assert.deepStrictEqual(parsePythonVersion("Python 3.12.1\n"), [3, 12, 1]);
    assert.ok(isSupported([3, 10, 0]));
    assert.ok(!isSupported([3, 9, 18]));
    assert.ok(isSupported([4, 0, 0]));
  });

  it("finds the first interpreter that is 3.10 or newer", async () => {
    const answers: Record<string, string> = { python3: "Python 3.9.2", python: "Python 3.11.4" };
    const py = await findPython("", "linux", async (cmd) => {
      if (cmd in answers) {
        return { code: 0, stdout: answers[cmd] };
      }
      throw new Error("ENOENT");
    });
    assert.strictEqual(py?.command, "python");
    assert.deepStrictEqual(py?.version, [3, 11, 4]);
    assert.strictEqual(await findPython("", "linux", async () => ({ code: 1, stdout: "" })), undefined);
  });

  it("tries the configured interpreter first, and the launcher on Windows", () => {
    assert.strictEqual(pythonCandidates("/opt/py", "linux")[0].command, "/opt/py");
    assert.deepStrictEqual(pythonCandidates("", "win32").at(-1), { command: "py", args: ["-3"] });
    assert.ok(!pythonCandidates("", "linux").some((c) => c.command === "py"));
  });

  it("builds the pip requirement", () => {
    const no = () => false;
    const yes = () => true;
    const url = (p: string) => "file://" + p;
    assert.strictEqual(buildRequirement("siliconize", ["sim", "synth"], no, url), "siliconize[sim,synth]");
    assert.strictEqual(buildRequirement("siliconize>=0.1", ["sim"], no, url), "siliconize[sim]>=0.1");
    assert.strictEqual(buildRequirement("siliconize", [], no, url), "siliconize");
    assert.strictEqual(buildRequirement("siliconize[all]", ["sim"], no, url), "siliconize[all]");
    assert.match(buildRequirement("/src/siliconize", ["sim"], yes, url), /^siliconize\[sim\] @ file:\/\/\/src\/siliconize$/);
  });

  it("shows the exact command with quoting", () => {
    const c = pipInstallCommand("/v/bin/python", "siliconize[sim,synth]");
    assert.strictEqual(displayCommand(c), '/v/bin/python -m pip install --upgrade "siliconize[sim,synth]"');
  });

  it("keeps the venv off paths with whitespace", () => {
    assert.strictEqual(venvLocation("/home/u/.config/Code/User/globalStorage/x", "/home/u"),
      "/home/u/.config/Code/User/globalStorage/x/venv");
    assert.strictEqual(venvLocation("/Users/h.k/Library/Application Support/Code/User/globalStorage/x", "/Users/h.k"),
      "/Users/h.k/.siliconize-studio/venv");
    assert.strictEqual(venvLocation("/Users/a b/Library/Application Support/x", "/Users/a b"),
      "/Users/a b/Library/Application Support/x/venv");
  });

  it("locates the venv interpreter per platform", () => {
    assert.strictEqual(venvPython("/v", "linux"), "/v/bin/python");
    assert.match(venvPython("C:\\v", "win32"), /Scripts[\\/]python\.exe$/);
  });

  it("classifies the environment", async () => {
    const run = (version: number, pkg: number, pip = 0) => async (_c: string, a: string[]) =>
      ({ code: a[0] === "--version" ? version : a[0] === "-c" ? pkg : pip, stdout: "" });
    assert.strictEqual(await checkEnv("/v/python", () => false), "missing");
    assert.strictEqual(await checkEnv("/v/python", () => true, run(1, 0)), "broken");
    assert.strictEqual(await checkEnv("/v/python", () => true, run(0, 1)), "noPackage");
    assert.strictEqual(await checkEnv("/v/python", () => true, run(0, 0)), "ready");
  });

  it("a venv without pip (its creation was interrupted) is broken, so it is made again", async () => {
    const run = async (_c: string, a: string[]) => ({ code: a[0] === "--version" ? 0 : 1, stdout: "" });
    assert.strictEqual(await checkEnv("/v/python", () => true, run), "broken");
  });

  it("reads extras out of an install hint", () => {
    assert.deepStrictEqual(extrasFromHint('pip install "siliconize[synth,place]"'), ["synth", "place"]);
    assert.deepStrictEqual(extrasFromHint("apt install iverilog"), []);
  });
});
