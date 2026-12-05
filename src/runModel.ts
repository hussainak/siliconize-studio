// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hussain Khan and contributors

// "Run on FPGA": the process the terminal starts. No vscode import. The terminal runs the program directly
// (shellPath + shellArgs), so no shell quoting is involved on any OS.
import * as path from "path";
import { DoctorResult } from "./protocol";

export interface RunSpec {
  /** The terminal's name; running the same file again reuses it. */
  name: string;
  shellPath: string;
  shellArgs: string[];
  cwd: string;
}

export const SIM_PORT = "sim";

/**
 * `<python> -m siliconize run --board B [--port P] [--bitstream BIN] [--no-auto-lanes] FILE`, started in the folder
 * of FILE. `autoLanes` is the "Automatic lanes" setting; off, the run gets one lane per loop design.
 */
export function runSpec(python: string, file: string, board: string, port?: string, bitstream?: string,
  autoLanes = true): RunSpec {
  return {
    name: `Siliconize: ${path.basename(file)}`,
    shellPath: python,
    shellArgs: ["-m", "siliconize", "run", "--board", board, ...(port ? ["--port", port] : []),
      ...(bitstream ? ["--bitstream", bitstream] : []), ...(autoLanes ? [] : ["--no-auto-lanes"]), file],
    cwd: path.dirname(file),
  };
}

/** The command as a person would type it (for the log), quoting only what needs it. */
export function displayRun(spec: RunSpec): string {
  const q = (s: string) => (/^[\w@%+=:,./\\-]+$/.test(s) ? s : `"${s.replace(/(["\\$`])/g, "\\$1")}"`);
  return [spec.shellPath, ...spec.shellArgs].map(q).join(" ");
}

/**
 * What the environment lacks for a run: the pip extras that install the missing tools of the `needs` features, and
 * the missing features no extra installs (vendor tools), with their install hints.
 */
export function missingForRun(doctor: DoctorResult, needs: string[]): { extras: string[]; manual: Array<{ title: string; how: string }> } {
  const extras: string[] = [];
  const manual: Array<{ title: string; how: string }> = [];
  for (const f of doctor.features.filter((x) => needs.includes(x.id) && !x.ok)) {
    for (const need of f.missing ?? []) {
      const tool = doctor.tools.find((t) => t.name === need.split("|")[0]);
      if (tool?.extra) {
        if (!extras.includes(tool.extra)) {
          extras.push(tool.extra);
        }
      } else {
        manual.push({ title: tool?.title ?? f.title ?? need, how: tool?.install ?? (f.install ?? []).join("; ") });
      }
    }
  }
  return { extras, manual };
}
