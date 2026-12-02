// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hussain Khan and contributors

// The private Python environment: finding Python, building pip commands. No vscode import.
import { spawn } from "child_process";
import * as path from "path";

export const MIN_PYTHON: [number, number] = [3, 10];

export interface PythonInfo {
  command: string;
  /** leading arguments (for the Windows launcher: ["-3"]) */
  args: string[];
  version: [number, number, number];
}

export interface ExecResult {
  code: number | null;
  stdout: string;
}
export type ExecFn = (command: string, args: string[]) => Promise<ExecResult>;

export function parsePythonVersion(out: string): [number, number, number] | undefined {
  const m = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(out);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3] ?? 0)] : undefined;
}

export function isSupported(v: [number, number, number]): boolean {
  return v[0] > MIN_PYTHON[0] || (v[0] === MIN_PYTHON[0] && v[1] >= MIN_PYTHON[1]);
}

export function pythonCandidates(configured: string, platform: NodeJS.Platform): Array<{ command: string; args: string[] }> {
  const c: Array<{ command: string; args: string[] }> = [];
  if (configured.trim()) {
    c.push({ command: configured.trim(), args: [] });
  }
  for (let minor = 14; minor >= 10; minor--) {
    c.push({ command: `python3.${minor}`, args: [] });
  }
  c.push({ command: "python3", args: [] }, { command: "python", args: [] });
  if (platform === "win32") {
    c.push({ command: "py", args: ["-3"] });
  }
  return c;
}

/** First candidate that runs and is Python 3.10 or newer. */
export async function findPython(
  configured: string,
  platform: NodeJS.Platform,
  exec: ExecFn,
): Promise<PythonInfo | undefined> {
  for (const c of pythonCandidates(configured, platform)) {
    try {
      const r = await exec(c.command, [...c.args, "--version"]);
      const v = r.code === 0 ? parsePythonVersion(r.stdout) : undefined;
      if (v && isSupported(v)) {
        return { command: c.command, args: c.args, version: v };
      }
    } catch {
      /* not installed */
    }
  }
  return undefined;
}

/**
 * Where the private venv lives: the extension's global storage, unless its path has whitespace (macOS always does:
 * "~/Library/Application Support/..."). Verilator's pip package cannot run from such a path (its Perl driver and the
 * generated makefiles split it), so then `~/.siliconize-studio/venv` is used. If that has whitespace too, the global
 * storage is kept and the simulator reports the problem.
 */
export function venvLocation(globalStorage: string, home: string): string {
  const candidates = [path.join(globalStorage, "venv"), path.join(home, ".siliconize-studio", "venv")];
  return candidates.find((p) => !/\s/.test(p)) ?? candidates[0];
}

export function venvPython(venvDir: string, platform: NodeJS.Platform): string {
  return platform === "win32" ? path.join(venvDir, "Scripts", "python.exe") : path.join(venvDir, "bin", "python");
}

/**
 * The pip requirement for the configured source and extras.
 *  - a name or requirement ("siliconize", "siliconize>=0.1"): extras go after the name;
 *  - an existing path (checkout directory or wheel): a direct reference "siliconize[extras] @ file:///...".
 */
export function buildRequirement(
  source: string,
  extras: string[],
  pathExists: (p: string) => boolean,
  toFileUrl: (p: string) => string,
): string {
  const ex = extras.length ? `[${extras.join(",")}]` : "";
  const s = source.trim() || "siliconize";
  if (pathExists(s)) {
    return `siliconize${ex} @ ${toFileUrl(path.resolve(s))}`;
  }
  if (/^[A-Za-z0-9_.-]+\[/.test(s)) {
    return s; // the user already wrote extras
  }
  const m = /^([A-Za-z0-9_.-]+)(.*)$/.exec(s);
  return m ? `${m[1]}${ex}${m[2]}` : s;
}

export interface Command {
  command: string;
  args: string[];
}

export function createVenvCommand(py: PythonInfo, venvDir: string): Command {
  return { command: py.command, args: [...py.args, "-m", "venv", venvDir] };
}
export function pipInstallCommand(venvPy: string, requirement: string): Command {
  return { command: venvPy, args: ["-m", "pip", "install", "--upgrade", requirement] };
}

/** The command as a person would type it (shown before it runs and in the log). */
export function displayCommand(c: Command): string {
  const q = (s: string) => (/[\s\[\]<>=@"'&|;*]/.test(s) ? `"${s.replace(/"/g, '\\"')}"` : s);
  return [c.command, ...c.args].map(q).join(" ");
}

export function runProcess(
  c: Command,
  opts: { onData?: (s: string) => void; cancel?: { onCancellationRequested(l: () => void): { dispose(): void } } } = {},
): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    const p = spawn(c.command, c.args, { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    const feed = (d: Buffer) => {
      const s = d.toString("utf8");
      out += s;
      opts.onData?.(s);
    };
    p.stdout.on("data", feed);
    p.stderr.on("data", feed);
    const sub = opts.cancel?.onCancellationRequested(() => p.kill());
    p.once("error", (e) => {
      sub?.dispose();
      reject(e);
    });
    p.once("close", (code) => {
      sub?.dispose();
      resolve({ code, stdout: out });
    });
  });
}

export const defaultExec: ExecFn = (command, args) => runProcess({ command, args });

export type EnvState = "missing" | "broken" | "noPackage" | "ready";

/**
 * missing: no venv; broken: python does not run, or siliconize is not importable and pip is missing (a venv whose
 * creation was interrupted: it is made again); noPackage: siliconize not importable, pip present; ready.
 */
export async function checkEnv(venvPy: string, exists: (p: string) => boolean, exec: ExecFn = defaultExec): Promise<EnvState> {
  if (!exists(venvPy)) {
    return "missing";
  }
  try {
    const v = await exec(venvPy, ["--version"]);
    if (v.code !== 0) {
      return "broken";
    }
    const r = await exec(venvPy, ["-c", "import siliconize"]);
    if (r.code === 0) {
      return "ready";
    }
    const pip = await exec(venvPy, ["-m", "pip", "--version"]);
    return pip.code === 0 ? "noPackage" : "broken";
  } catch {
    return "broken";
  }
}

/** Extras named in an install hint such as: pip install "siliconize[synth,place]". */
export function extrasFromHint(hint: string | undefined): string[] {
  const m = hint ? /siliconize\[([^\]]+)\]/.exec(hint) : null;
  return m ? m[1].split(",").map((s) => s.trim()).filter(Boolean) : [];
}
