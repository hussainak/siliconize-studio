// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hussain Khan and contributors

// Finding top-level functions and describing their CodeLens entries. No hardware meaning is derived
// from the source: only names and parameter text, to place lenses and to label form fields.

export interface FunctionDef {
  name: string;
  /** 0-based line of the "def". */
  line: number;
}

export interface ParamDef {
  name: string;
  annotation?: string;
}

const DEF = /^def\s+([A-Za-z_]\w*)\s*\(/;

/** Top-level (column 0) defs, skipping those inside triple-quoted strings. Names starting with "_" are skipped. */
export function findFunctions(text: string): FunctionDef[] {
  const out: FunctionDef[] = [];
  let inString: string | undefined;
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!inString) {
      const m = DEF.exec(line);
      if (m && !m[1].startsWith("_")) {
        out.push({ name: m[1], line: i });
      }
    }
    for (const q of ['"""', "'''"]) {
      const n = line.split(q).length - 1;
      if (n % 2 === 1) {
        inString = inString === q ? undefined : inString ?? q;
      }
    }
  }
  return out;
}

/** Where the lenses of the def at `defLine` go: above its decorators (column-0 lines starting with "@"). */
export function lensLine(text: string, defLine: number): number {
  const lines = text.split(/\r?\n/);
  let line = defLine;
  while (line > 0 && lines[line - 1].startsWith("@")) {
    line--;
  }
  return line;
}

export function functionAtLine(fns: FunctionDef[], line: number, lineCount: number): FunctionDef | undefined {
  let best: FunctionDef | undefined;
  for (const f of fns) {
    if (f.line <= line) {
      best = f;
    }
  }
  if (!best) {
    return undefined;
  }
  void lineCount;
  return best;
}

// Annotation words of a hardware type: the siliconize types, pins, NumPy integer types.
const HW_WORD = /\b(UInt|SInt|UFixed|SFixed|Array|In|Out|NDArray|u?int(8|16|32|64))\b/;
// Annotations built only from Python's int and bool (and tuples of them), which the compiler also takes.
const PLAIN_INT = /^(int|bool|tuple|[\s,\[\]])+$/;

/**
 * The top-level functions that can be compiled for an FPGA: one of their annotations names a hardware type (directly
 * or through an alias such as `X = SFixed[4, 8]` in the same file), or the parameters and the return are all
 * annotated with plain int / bool. Helpers, tests and host code (`def main() -> None`) get no CodeLens.
 */
export function hardwareFunctions(text: string): FunctionDef[] {
  const aliases = [...text.matchAll(/^([A-Za-z_]\w*)\s*(?::[^=]*)?=\s*(.+)$/gm)].filter((m) => HW_WORD.test(m[2])).map((m) => m[1]);
  const word = aliases.length ? new RegExp(`${HW_WORD.source}|\\b(${aliases.join("|")})\\b`) : HW_WORD;
  return findFunctions(text).filter((fn) => {
    const params = parseSignature(text, fn.line);
    const ret = returnAnnotation(text, fn.line);
    const anns = [...params.map((p) => p.annotation), ret];
    if (anns.some((a) => a !== undefined && word.test(a))) {
      return true;
    }
    return ret !== undefined && anns.every((a) => a !== undefined && PLAIN_INT.test(a));
  });
}

/**
 * The top-level functions that are not hardware yet: every function `hardwareFunctions` does not list, with or without
 * parameters (the service decides whether one can become hardware and says why not). They get one lens, "Enable for FPGA", which writes the types into the source.
 */
export function enableableFunctions(text: string): FunctionDef[] {
  const ready = new Set(hardwareFunctions(text).map((f) => f.line));
  return findFunctions(text).filter((fn) => !ready.has(fn.line));
}

/** The def's text from its line to the end of its parameter list (`open`, `close`: the parentheses). */
function defText(text: string, defLine: number): { s: string; open: number; close: number } {
  const lines = text.split(/\r?\n/);
  let s = "";
  for (let i = defLine; i < lines.length; i++) {
    s += lines[i] + "\n";
    if (balanced(s)) {
      break;
    }
  }
  const open = s.indexOf("(");
  let depth = 0;
  let close = -1;
  for (let i = open; i < s.length; i++) {
    if ("([{".includes(s[i])) {
      depth++;
    } else if (")]}".includes(s[i])) {
      depth--;
      if (depth === 0) {
        close = i;
        break;
      }
    }
  }
  return { s, open, close };
}

/** The return annotation of the def at `defLine` (the text after `->`), if any. */
export function returnAnnotation(text: string, defLine: number): string | undefined {
  const { s, close } = defText(text, defLine);
  if (close < 0) {
    return undefined;
  }
  const rest = s.slice(close + 1);                      // (the rest of the line that closes the parameters)
  const m = /^\s*->\s*(.*?)\s*:\s*(#.*)?$/m.exec(rest);
  return m ? m[1] : undefined;
}

/** Parameter names (and annotation text) of the def that starts at `defLine`. */
export function parseSignature(text: string, defLine: number): ParamDef[] {
  const { s, open, close } = defText(text, defLine);
  if (open < 0 || close < 0) {
    return [];
  }
  const inner = s.slice(open + 1, close);
  const parts: string[] = [];
  let d = 0;
  let cur = "";
  for (const ch of inner) {
    if ("([{".includes(ch)) {
      d++;
    } else if (")]}".includes(ch)) {
      d--;
    }
    if (ch === "," && d === 0) {
      parts.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  parts.push(cur);
  const params: ParamDef[] = [];
  for (const raw of parts) {
    const p = raw.trim();
    if (!p || p === "/" || p.startsWith("*")) {
      continue;
    }
    const noDefault = splitTop(p, "=")[0];
    const [name, ann] = splitTop(noDefault, ":");
    if (/^[A-Za-z_]\w*$/.test(name.trim())) {
      params.push({ name: name.trim(), ...(ann?.trim() ? { annotation: ann.trim() } : {}) });
    }
  }
  return params;
}

function splitTop(s: string, sep: string): string[] {
  let d = 0;
  for (let i = 0; i < s.length; i++) {
    if ("([{".includes(s[i])) {
      d++;
    } else if (")]}".includes(s[i])) {
      d--;
    } else if (s[i] === sep && d === 0) {
      return [s.slice(0, i), s.slice(i + 1)];
    }
  }
  return [s];
}

function balanced(s: string): boolean {
  let d = 0;
  let seen = false;
  for (const ch of s) {
    if (ch === "(") {
      d++;
      seen = true;
    } else if (ch === ")") {
      d--;
    }
  }
  return seen && d === 0;
}

export interface LensSpec {
  line: number;
  title: string;
  command: string;
  tooltip?: string;
}

export const LENS_COMMANDS = {
  compile: "siliconizeStudio.compile",
  simulate: "siliconizeStudio.simulate",
  view: "siliconizeStudio.viewHardware",
  verilog: "siliconizeStudio.openVerilog",
  prepare: "siliconizeStudio.prepareForFpga",
  enable: "siliconizeStudio.enableForFpga",
  run: "siliconizeStudio.runProgram",
} as const;

const MAIN_BLOCK = /^if\s+__name__\s*==\s*(["'])__main__\1\s*:/m;
const HARDWARE_DECORATOR = /^@\s*(?:siliconize\s*\.\s*)?hardware\b/m;

/** The "Run on FPGA" lens at the top of a file that is a program (a `__main__` block) or has a hardware-decorated function. */
export function runLens(text: string): LensSpec | undefined {
  return MAIN_BLOCK.test(text) || HARDWARE_DECORATOR.test(text)
    ? {
        line: 0,
        title: "Run on FPGA",
        command: LENS_COMMANDS.run,
        tooltip: "Run this program in a terminal; its hardware functions are built, verified and loaded onto the selected board",
      }
    : undefined;
}

/** The one lens of a function that is not hardware yet. */
export function enableLensFor(fn: FunctionDef): LensSpec {
  return {
    line: fn.line,
    title: "Enable for FPGA",
    command: LENS_COMMANDS.enable,
    tooltip: "Add hardware type annotations to this function. You see them first and can cancel.",
  };
}

/** Compile | Simulate | View hardware | View Verilog | Prepare for FPGA | summary. Nothing here loads a board. */
export function lensesFor(fn: FunctionDef, summaryText?: string): LensSpec[] {
  const l: LensSpec[] = [
    { line: fn.line, title: "Compile", command: LENS_COMMANDS.compile, tooltip: "Compile this function to Verilog" },
    { line: fn.line, title: "Simulate", command: LENS_COMMANDS.simulate, tooltip: "Run the generated testbench against the Python model" },
    { line: fn.line, title: "View hardware", command: LENS_COMMANDS.view, tooltip: "Open the hardware view" },
    { line: fn.line, title: "View Verilog", command: LENS_COMMANDS.verilog, tooltip: "Open the generated Verilog beside the source" },
    {
      line: fn.line,
      title: "Prepare for FPGA",
      command: LENS_COMMANDS.prepare,
      tooltip: "Build, verify and open the hardware view. Nothing is loaded onto a board from here.",
    },
  ];
  if (summaryText) {
    l.push({ line: fn.line, title: summaryText, command: LENS_COMMANDS.view, tooltip: "Open the hardware view" });
  }
  return l;
}
