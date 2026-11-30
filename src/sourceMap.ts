// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hussain Khan and contributors

// Source <-> Verilog mapping from the "// file.py:N" comments of the generated Verilog.

export interface SourceRef {
  file: string;
  line: number; // 1-based, first line of the reference
  endLine: number;
}

export interface SourceMap {
  /** Verilog line index (0-based) -> Python references on that line. */
  byVerilogLine: Map<number, SourceRef[]>;
  /** Python line (1-based) -> Verilog line indexes (0-based), ascending. */
  byPythonLine: Map<number, number[]>;
}

// One file's items in a comment: "fft.py:65-66,91" (",..." closes a list the compiler shortened).
const REF = /([^\s,;:()'"]+\.py):(\d[\d,-]*)/g;

/**
 * Parse the comments. `matchFile` decides which references belong to the document of interest
 * (default: all). A comment may name several files and several lines of each:
 * "// a.py:13,15-16 b.py:4".
 */
export function parseSourceMap(verilog: string, matchFile: (file: string) => boolean = () => true): SourceMap {
  const byVerilogLine = new Map<number, SourceRef[]>();
  const byPythonLine = new Map<number, number[]>();
  const lines = verilog.split(/\r?\n/);
  lines.forEach((text, i) => {
    const c = text.indexOf("//");
    if (c < 0) {
      return;
    }
    const refs: SourceRef[] = [];
    for (const m of text.slice(c).matchAll(REF)) {
      const file = m[1];
      if (!matchFile(file)) {
        continue;
      }
      for (const item of m[2].split(",").filter(Boolean)) {
        const [lo, hi] = item.split("-").map(Number);
        const line = lo;
        const endLine = hi ? Math.max(lo, hi) : lo;
        refs.push({ file, line, endLine });
        for (let l = line; l <= endLine; l++) {
          const arr = byPythonLine.get(l) ?? [];
          if (arr[arr.length - 1] !== i) {
            arr.push(i);
          }
          byPythonLine.set(l, arr);
        }
      }
    }
    if (refs.length) {
      byVerilogLine.set(i, refs);
    }
  });
  return { byVerilogLine, byPythonLine };
}

/** File-name match used with the comments: same base name (the comment usually holds a short path). */
export function sameFile(commentFile: string, documentPath: string): boolean {
  const norm = (s: string) => s.replace(/\\/g, "/");
  const a = norm(commentFile);
  const b = norm(documentPath);
  return b === a || b.endsWith("/" + a.replace(/^\.\//, "")) || b.split("/").pop() === a.split("/").pop();
}
