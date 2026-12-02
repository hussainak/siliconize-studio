// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hussain Khan and contributors
//
// Runs the extension tests inside a real VS Code (needs a display: use xvfb-run when headless).
import * as fs from "fs";
import * as path from "path";
import { runTests } from "@vscode/test-electron";

const STUDIO = path.resolve(__dirname, "../../..");
const REPO = path.resolve(STUDIO, "..");

/** One VS Code session on a fresh workspace with `file` in it and the given service command. */
async function session(suite: string, file: string, text: string, service: (ws: string) => string[], env: Record<string, string>, board = "icebreaker"): Promise<void> {
  if (process.env.SILICONIZE_TEST_ONLY && !process.env.SILICONIZE_TEST_ONLY.split(",").includes(suite)) {
    return;       // (SILICONIZE_TEST_ONLY=enable,fake runs just those sessions)
  }
  const cache = path.join(STUDIO, ".vscode-test");
  fs.mkdirSync(cache, { recursive: true });
  const ws = fs.mkdtempSync(path.join(cache, "ws-"));
  fs.mkdirSync(path.join(ws, ".vscode"));
  fs.writeFileSync(path.join(ws, file), text);
  fs.writeFileSync(
    path.join(ws, ".vscode", "settings.json"),
    JSON.stringify({ "siliconizeStudio.serviceCommand": service(ws), ...(board ? { "siliconizeStudio.board": board } : {}) }),
  );
  try {
    await runTests({
      extensionDevelopmentPath: STUDIO,
      extensionTestsPath: path.join(__dirname, "suite", "index"),
      launchArgs: [ws, "--disable-extensions", "--disable-workspace-trust", "--user-data-dir", path.join(ws, ".user")],
      extensionTestsEnv: { SILICONIZE_TEST_SUITE: suite, ...env },
      cachePath: cache,
    });
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
}

/**
 * Four sessions: the fake service with no board selected (the sidebar's board entry and the picker), the fake service (which records the methods it was sent: what the extension asks
 * for, and that it never asks for a board), then the real `python -m siliconize serve` of this
 * checkout (skipped with SILICONIZE_TEST_REAL=0; Python: $SILICONIZE_PYTHON, else the checkout's
 * .venv, else python3), once on gcd.py and once on the Enable for FPGA flow (functions without types).
 */
async function main(): Promise<void> {
  await session(
    "fake",
    "sample.py",
    "def mac(a: int, b: int) -> int:\n    return a * b\n\n\ndef _hidden(x):\n    return x\n",
    (ws) => [process.execPath, path.join(STUDIO, "test/fixtures/fakeService.js"), "--log", path.join(ws, "service.log")],
    {},
  );
  await session(
    "noboard",
    "sample.py",
    "def mac(a: int, b: int) -> int:\n    return a * b\n",
    (ws) => [process.execPath, path.join(STUDIO, "test/fixtures/fakeService.js"), "--log", path.join(ws, "service.log")],
    {},
    "",
  );
  if (process.env.SILICONIZE_TEST_REAL === "0") {
    return;
  }
  const venv = path.join(REPO, ".venv", "bin", "python");
  const python = process.env.SILICONIZE_PYTHON || (fs.existsSync(venv) ? venv : "python3");
  await session(
    "real",
    "gcd.py",
    fs.readFileSync(path.join(REPO, "examples", "gcd.py"), "utf8"),
    (ws) => [python, "-m", "siliconize", "serve", "--cache-dir", path.join(ws, "cache")],
    { PYTHONPATH: REPO },
  );
  await session(
    "enable",
    "start.py",
    "def mac(a: int, b: int) -> int:\n    return a * b\n",
    (ws) => [python, "-m", "siliconize", "serve", "--cache-dir", path.join(ws, "cache")],
    { PYTHONPATH: REPO },
  );
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
