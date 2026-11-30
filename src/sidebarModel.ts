// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hussain Khan and contributors

// The tree of the Siliconize sidebar as plain data (no vscode import: unit-testable). sidebar.ts turns
// it into tree items. A node that is the argument of a command carries `uri` and `name` like a CodeLens does.
import { DoctorResult } from "./protocol";

export type NodeKind = "section" | "file" | "function" | "model" | "board" | "toolchain" | "action";

export interface TreeNode {
  id: string;
  kind: NodeKind;
  label: string;
  description?: string;
  tooltip?: string;
  /** Codicon name. */
  icon?: string;
  /** The document (as a string) of a file, function or model node; with `name` it is the argument of the commands. */
  uri?: string;
  name?: string;
  /** 0-based line of a function's "def". */
  line?: number;
  /** The command a click runs (the arguments are the node itself). */
  command?: string;
  children?: TreeNode[];
  collapsed?: boolean;
}

export interface PythonFileInfo {
  uri: string;
  /** Path relative to the workspace folder. */
  rel: string;
  functions: Array<{ name: string; line: number; summary?: string }>;
}

export interface ModelFileInfo {
  uri: string;
  rel: string;
}

export interface SidebarInput {
  python: PythonFileInfo[];
  models: ModelFileInfo[];
  board?: string;
  /** From the last toolchain check, if one was made. */
  toolchain?: string;
}

/** "all tools found" or "yosys, verilator missing": what the last toolchain check found. */
export function doctorSummary(r: DoctorResult): string {
  const missing = r.tools.filter((t) => !t.found).map((t) => t.title ?? t.name);
  return missing.length ? `${missing.join(", ")} missing` : "all tools found";
}

const byRel = <T extends { rel: string }>(a: T, b: T): number => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0);

/** True when there is nothing of the workspace to list: the sidebar then shows its welcome text. */
export function isEmpty(i: SidebarInput): boolean {
  return i.python.length === 0 && i.models.length === 0;
}

export function buildTree(i: SidebarInput): TreeNode[] {
  if (isEmpty(i)) {
    return [];
  }
  const out: TreeNode[] = [];
  if (i.python.length) {
    out.push({
      id: "python",
      kind: "section",
      label: "Python designs",
      icon: "symbol-function",
      children: [...i.python].sort(byRel).map((f) => ({
        id: `file:${f.uri}`,
        kind: "file" as const,
        label: f.rel,
        icon: "file-code",
        uri: f.uri,
        children: f.functions.map((fn) => ({
          id: `fn:${f.uri}:${fn.name}`,
          kind: "function" as const,
          label: fn.name,
          description: fn.summary,
          tooltip: `${fn.name}: compile it, view its hardware, or prepare it for the FPGA`,
          icon: "symbol-method",
          uri: f.uri,
          name: fn.name,
          line: fn.line,
          command: "siliconizeStudio.revealFunction",
        })),
      })),
    });
  }
  if (i.models.length) {
    out.push({
      id: "models",
      kind: "section",
      label: "Trained models",
      icon: "beaker",
      children: [...i.models].sort(byRel).map((m) => ({
        id: `model:${m.uri}`,
        kind: "model" as const,
        label: m.rel,
        tooltip: "Import this model: convert it to an int8 Python design",
        icon: "package",
        uri: m.uri,
        command: "siliconizeStudio.importModel",
      })),
    });
  }
  out.push(
    {
      id: "board",
      kind: "board",
      label: "Board",
      description: i.board || "none selected (click to choose)",
      tooltip: "The target board. Click to select one.",
      icon: "circuit-board",
      command: "siliconizeStudio.selectBoard",
    },
    {
      id: "toolchain",
      kind: "toolchain",
      label: "Toolchain",
      description: i.toolchain ?? "click to check",
      tooltip: "Which tools are installed. Click to open the toolchain check.",
      icon: "tools",
      command: "siliconizeStudio.doctor",
    },
    {
      id: "environment",
      kind: "section",
      label: "Environment",
      description: "private Python environment",
      icon: "server-environment",
      collapsed: true,
      children: [
        { id: "env:setup", kind: "action", label: "Set up or repair", icon: "wrench", command: "siliconizeStudio.setupEnvironment" },
        { id: "env:upgrade", kind: "action", label: "Install or upgrade siliconize", icon: "cloud-download", command: "siliconizeStudio.upgradePackage" },
      ],
    },
  );
  return out;
}
