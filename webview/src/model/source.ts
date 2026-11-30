// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hussain Khan and contributors

/**
 * Python source of the hardware: the compiler ends every generated Verilog statement with the
 * Python lines it implements, Yosys keeps the Verilog line of every cell, so each cell maps to
 * Python lines. From those and the scopes of the Python file (functions and loops) every cell
 * gets a path: loop, statement, the line inside a called function. The schematic groups by it.
 */

import type { SchCell, SchEdge, SrcRef } from "./yosys";

export interface PyScope {
  kind: "function" | "for" | "while";
  name?: string;
  line: number;
  endLine: number;
  /** Index of the enclosing scope (-1: module level). */
  parent: number;
  /** Functions: calls away from the top function (0: the top function). */
  depth?: number;
}

/** The `source` part of a netlist result. */
export interface SourceMapData {
  /** Generated Verilog file -> statements: [line, name of the net or register driven, [[Python file, line], ...]]. */
  verilog: Record<string, [number, string, [string, number][]][]>;
  /** Python file -> text of the lines that became hardware, and the file's functions and loops. */
  python: Record<string, { lines: Record<string, string>; scopes: PyScope[] }>;
  top?: string;
}

/** One level of a cell's path through the Python source (outermost first). */
export interface PathLevel {
  id: string;
  kind: "scope" | "line" | "control";
  title: string;
  /** The source text of the line (the statement, or the loop header). */
  text: string;
  file?: string;
  line?: number;
  endLine?: number;
}

interface Stmt {
  file: string;
  line: number;
  name: string;
  refs: [string, number][];
  key: string;
}

const CONTROL: PathLevel[] = [{ id: "control", kind: "control", title: "control", text: "handshake and state machine" }];

/**
 * Names Yosys derives from a signal and a cell (`a_q_SB_DFFE_Q_D`: the D input of the flip-flop
 * whose output Q is `a_q`), as opposed to the names of signals in the generated Verilog.
 */
export function derivedNames(cells: SchCell[]): (name: string) => boolean {
  const base = baseSignal(cells);
  return (name) => base(name) !== name;
}

/** The signal a name stands for: itself, or the signal Yosys derived it from (`a_q` for `a_q_SB_DFFE_Q_D`). */
export function baseSignal(cells: SchCell[]): (name: string) => string {
  const types = [...new Set(cells.map((c) => c.type))].filter((t) => /^\w+$/.test(t));
  if (!types.length) return (name) => name;
  const re = new RegExp(`._(?:${types.sort((a, b) => b.length - a.length).join("|")})_`);
  return (name) => {
    const at = name.search(re);
    return at < 0 ? name : name.slice(0, at + 1);
  };
}

function sourceIndex(m: SourceMapData) {
  const at = new Map<string, Stmt>();
  const byName = new Map<string, Stmt>();
  const lines = new Map<string, number[]>();
  for (const [file, stmts] of Object.entries(m.verilog)) {
    const ls: number[] = [];
    for (const [line, name, refs] of stmts) {
      if (!refs.length) continue;
      const st: Stmt = { file, line, name, refs, key: refs.map((r) => r[0] + ":" + r[1]).join(";") };
      at.set(file + ":" + line, st);
      ls.push(line);
      if (name && !byName.has(name)) byName.set(name, st);
    }
    lines.set(file, ls.sort((a, b) => a - b));
  }
  return { at, byName, lines };
}

/** The path of a set of Python references: loops and the line in the top function, then in called functions. */
function pathBuilder(m: SourceMapData): (refs: [string, number][]) => PathLevel[] {
  const memo = new Map<string, PathLevel[]>();
  const text = (file: string, line: number) => m.python[file]?.lines[String(line)] ?? "";
  interface Pick { file: string; line: number; fn: number; depth: number; chain: PyScope[] }
  const locate = (file: string, line: number): Pick => {
    const scopes = m.python[file]?.scopes ?? [];
    let inner = -1;
    scopes.forEach((s, i) => {
      if (line >= s.line && line <= s.endLine && (inner < 0 || s.line >= scopes[inner].line)) inner = i;
    });
    const chain: PyScope[] = [];
    let fn = -1;
    for (let i = inner; i >= 0; i = scopes[i].parent) {
      if (scopes[i].kind === "function") {
        fn = i;
        break;
      }
      chain.unshift(scopes[i]);
    }
    return { file, line, fn, depth: fn >= 0 ? scopes[fn].depth ?? 99 : 0, chain };
  };
  return (refs) => {
    const key = refs.map((r) => r[0] + ":" + r[1]).join(";");
    const hit = memo.get(key);
    if (hit) return hit;
    // one line per function: the most deeply nested, then the first
    const perFn = new Map<string, Pick>();
    for (const [file, line] of refs) {
      const p = locate(file, line);
      const k = file + "#" + p.fn;
      const cur = perFn.get(k);
      if (!cur || p.chain.length > cur.chain.length || (p.chain.length === cur.chain.length && p.line < cur.line)) perFn.set(k, p);
    }
    const picks = [...perFn.values()].sort((a, b) => a.depth - b.depth || a.file.localeCompare(b.file) || a.line - b.line);
    const levels: PathLevel[] = [];
    let id = "";
    const push = (l: Omit<PathLevel, "id">, tag: string) => {
      id += (id ? "/" : "") + tag;
      levels.push({ id, ...l });
    };
    picks.forEach((p, i) => {
      const scopes = m.python[p.file]?.scopes ?? [];
      if (i === 0 && p.depth > 0 && p.fn >= 0) {
        const f = scopes[p.fn];
        push({ kind: "scope", title: `${f.name}()`, text: text(p.file, f.line), file: p.file, line: f.line, endLine: f.endLine }, `${p.file}:${f.line}f`);
      }
      // a loop header with hardware of its own is a line inside its loop's block
      for (const s of p.chain) {
        push({ kind: "scope", title: `loop ${s.line}–${s.endLine}`, text: text(p.file, s.line), file: p.file, line: s.line, endLine: s.endLine }, `${p.file}:${s.line}+`);
      }
      push({ kind: "line", title: `line ${p.line}`, text: text(p.file, p.line), file: p.file, line: p.line }, `${p.file}:${p.line}`);
    });
    memo.set(key, levels);
    return levels;
  };
}

/**
 * Give every cell its Python lines (`src`, innermost first; the Verilog references move to
 * `vsrc`), its path through the source (`path`) and the Verilog statement it implements (`unit`).
 * Cells Yosys left without a line take the line of the signal they drive, then of the cells they
 * feed (logic belongs to what it computes), then of the cells that feed them; cells of signals the
 * compiler added (handshake, state) form the control group.
 */
export function applySourceMap(cells: SchCell[], edges: SchEdge[], m: SourceMapData): void {
  const derived = derivedNames(cells);
  const { at, byName, lines } = sourceIndex(m);
  const pathOf = pathBuilder(m);
  const stmtOf = new Map<string, Stmt | null>(); // cell -> statement, null: control
  const inferred = new Set<string>();
  const inRange = (r: SrcRef): Stmt | undefined => {
    const end = r.endLine ?? r.line;
    if (end === r.line) return at.get(r.file + ":" + r.line);
    const ls = lines.get(r.file);
    if (!ls) return undefined;
    // a block of several statements: only when they all implement the same Python lines
    let lo = 0, hi = ls.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (ls[mid] < r.line) lo = mid + 1;
      else hi = mid;
    }
    let found: Stmt | undefined;
    for (let i = lo; i < ls.length && ls[i] <= end; i++) {
      const st = at.get(r.file + ":" + ls[i])!;
      if (found && found.key !== st.key) return undefined;
      found = found ?? st;
    }
    return found;
  };
  const pending: SchCell[] = [];
  for (const c of cells) {
    if (c.kind === "port") continue;
    let st: Stmt | null | undefined;
    if (!c.srcInferred) for (const r of c.src) if ((st = inRange(r))) break;
    if (!st) {
      for (const nm of c.drives) {
        if ((st = byName.get(nm))) break;
      }
    }
    // a signal of the Verilog that implements no Python line: the compiler's own control logic
    if (!st && c.drives.some((nm) => !derived(nm))) st = null;
    if (st !== undefined) stmtOf.set(c.id, st);
    else pending.push(c);
  }
  // the rest: whatever they feed, else whatever feeds them
  const outs = new Map<string, string[]>(), ins = new Map<string, string[]>();
  for (const e of edges) {
    if (!outs.has(e.from)) outs.set(e.from, []);
    outs.get(e.from)!.push(e.to);
    if (!ins.has(e.to)) ins.set(e.to, []);
    ins.get(e.to)!.push(e.from);
  }
  let todo = pending;
  for (const near of [outs, ins]) {
    for (let pass = 0; pass < 64 && todo.length; pass++) {
      const next: SchCell[] = [];
      const found: [string, Stmt | null][] = [];
      for (const c of todo) {
        const n = near.get(c.id)?.find((o) => stmtOf.has(o));
        if (n !== undefined) found.push([c.id, stmtOf.get(n)!]);
        else next.push(c);
      }
      if (!found.length) break;
      for (const [id, st] of found) {
        stmtOf.set(id, st);
        inferred.add(id);
      }
      todo = next;
    }
  }
  for (const c of cells) {
    if (c.kind === "port") continue;
    const st = stmtOf.get(c.id);
    c.vsrc = c.src;
    if (!st) {
      c.src = [];
      c.srcInferred = false;
      c.path = CONTROL;
      continue;
    }
    c.path = pathOf(st.refs);
    c.unit = st.name ? `${st.name}@${st.line}` : `@${st.line}`;
    c.srcInferred = inferred.has(c.id);
    const own = c.path.filter((l) => l.kind === "line").reverse();
    c.src = own.map((l) => ({ file: l.file!, line: l.line! }));
  }
}
