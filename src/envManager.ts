// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hussain Khan and contributors

// The extension's own Python environment (a venv in the global storage) and the service launch spec.
import * as fs from "fs";
import * as os from "os";
import * as vscode from "vscode";
import { pathToFileURL } from "url";
import { cfg, message, workspaceRoot } from "./ctx";
import {
  EnvState,
  PythonInfo,
  buildRequirement,
  checkEnv,
  createVenvCommand,
  defaultExec,
  displayCommand,
  findPython,
  pipInstallCommand,
  runProcess,
  venvLocation,
  venvPython,
} from "./pythonEnv";
import { LaunchSpec } from "./serviceClient";

export class EnvDeclined extends Error {
  constructor() {
    super("The private Python environment was not set up.");
    this.name = "EnvDeclined";
  }
}

export class EnvManager {
  constructor(
    private readonly extension: vscode.ExtensionContext,
    private readonly log: vscode.OutputChannel,
  ) {}

  get venvDir(): string {
    return venvLocation(this.extension.globalStorageUri.fsPath, os.homedir());
  }
  get python(): string {
    return venvPython(this.venvDir, process.platform);
  }

  requirement(): string {
    const c = cfg();
    return buildRequirement(
      c.get<string>("packageSource", "siliconize"),
      c.get<string[]>("extras", ["sim", "synth"]),
      (p) => fs.existsSync(p),
      (p) => pathToFileURL(p).toString(),
    );
  }

  state(): Promise<EnvState> {
    return checkEnv(this.python, (p) => fs.existsSync(p));
  }

  /** The private environment is ready to run programs (set up on first use, after one click). */
  async ensureReady(): Promise<void> {
    if ((await this.state()) !== "ready") {
      await this.setup(true);
    }
  }

  /** Launch spec of the service: the advanced setting, or the private environment (set up on first use). */
  async launchSpec(): Promise<LaunchSpec> {
    const custom = cfg().get<string[]>("serviceCommand", []);
    if (custom.length) {
      return { command: custom[0], args: custom.slice(1), cwd: workspaceRoot() };
    }
    await this.ensureReady();
    return { command: this.python, args: ["-m", "siliconize", "serve"], cwd: workspaceRoot() };
  }

  /**
   * Create or repair the venv and install siliconize with the configured extras.
   * Shows the exact commands and asks first (one click). \`needed\`: wording for a first-use prompt.
   */
  async setup(needed: boolean): Promise<void> {
    const state = await this.state();
    const py = state === "ready" || state === "noPackage" ? undefined : await this.pickPython();
    const steps: Array<{ label: string; cmd: { command: string; args: string[] } }> = [];
    const req = this.requirement();
    if (state === "missing" || state === "broken") {
      if (!py) {
        throw new EnvDeclined();
      }
      steps.push({ label: "Create the virtual environment", cmd: createVenvCommand(py, this.venvDir) });
    }
    steps.push({ label: "Install siliconize", cmd: pipInstallCommand(this.python, req) });
    const shown = steps.map((s) => displayCommand(s.cmd)).join("\n");
    const pick = await vscode.window.showInformationMessage(
      `${needed ? "Siliconize Studio needs a private Python environment." : "Set up the private Python environment."} These commands will run:\n${shown}`,
      { modal: true },
      "Run",
    );
    if (pick !== "Run") {
      throw new EnvDeclined();
    }
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: "Siliconize: setting up the environment", cancellable: true },
      async (progress, token) => {
        for (const s of steps) {
          progress.report({ message: s.label });
          this.log.appendLine(`$ ${displayCommand(s.cmd)}`);
          if (state === "broken" && s.label.startsWith("Create")) {
            fs.rmSync(this.venvDir, { recursive: true, force: true });
          }
          const r = await runProcess(s.cmd, { onData: (d) => this.log.append(d), cancel: token });
          const creating = s.label.startsWith("Create");
          if (creating && (token.isCancellationRequested || r.code !== 0)) {
            fs.rmSync(this.venvDir, { recursive: true, force: true });   // (never leave a venv without pip)
          }
          if (token.isCancellationRequested) {
            throw new EnvDeclined();
          }
          if (r.code !== 0) {
            this.log.show(true);
            throw new Error(`${s.label} failed (exit ${r.code}). See the Siliconize output.`);
          }
        }
      },
    );
  }

  /** Run pip for the configured requirement (upgrade) or for extra extras. */
  async install(extras: string[]): Promise<void> {
    const c = cfg();
    const all = [...new Set([...c.get<string[]>("extras", ["sim", "synth"]), ...extras])];
    const req = buildRequirement(
      c.get<string>("packageSource", "siliconize"),
      all,
      (p) => fs.existsSync(p),
      (p) => pathToFileURL(p).toString(),
    );
    if ((await this.state()) === "missing") {
      await this.setup(false);
    }
    const cmd = pipInstallCommand(this.python, req);
    const pick = await vscode.window.showInformationMessage(
      `This command will run in the private environment:\n${displayCommand(cmd)}`,
      { modal: true },
      "Run",
    );
    if (pick !== "Run") {
      throw new EnvDeclined();
    }
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: "Siliconize: installing", cancellable: true },
      async (_p, token) => {
        this.log.appendLine(`$ ${displayCommand(cmd)}`);
        const r = await runProcess(cmd, { onData: (d) => this.log.append(d), cancel: token });
        if (r.code !== 0 && !token.isCancellationRequested) {
          this.log.show(true);
          throw new Error(`pip failed (exit ${r.code}). See the Siliconize output.`);
        }
      },
    );
    if (all.length !== c.get<string[]>("extras", []).length) {
      const known = ["sim", "synth", "place", "boards", "all"];
      await c.update("extras", all.filter((e) => known.includes(e)), vscode.ConfigurationTarget.Global);
    }
  }

  private async pickPython(): Promise<PythonInfo | undefined> {
    const py = await findPython(cfg().get<string>("pythonPath", ""), process.platform, defaultExec);
    if (!py) {
      void vscode.window.showErrorMessage(
        "Siliconize Studio needs Python 3.10 or newer. Install it, or set siliconizeStudio.pythonPath.",
      );
    }
    return py;
  }
}

export function reportError(e: unknown): void {
  if (e instanceof EnvDeclined) {
    return;
  }
  void vscode.window.showErrorMessage(message(e));
}
