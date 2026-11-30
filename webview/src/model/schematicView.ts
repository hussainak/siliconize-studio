// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hussain Khan and contributors

/**
 * A schematic model to a hierarchical view. Cells are grouped by the Python source (loop,
 * statement, line inside a called function; by Verilog line when there is no source map), inside
 * the module instances; the per-bit cells of one signal form a cell array (one block with bus
 * wires). No level shows more than MAX_BLOCKS blocks: bigger ones are split by line ranges, by
 * generated statement, then by how their cells connect; the parts of one Python line are named
 * after what the line computes there (the variable, or the operation and its expression). Also
 * subset views: drill into one group,
 * or focus on a neighbourhood.
 */

import { CellKind, chainPort } from "./celltypes";
import { GroupSpec, LeafEdge, LeafSpec, ViewInput } from "./view";
import { analyseLine, LineOps } from "./pyexpr";
import { baseSignal, derivedNames, PathLevel } from "./source";
import { SchCell, Schematic } from "./yosys";

export type Grouping = "source" | "module" | "flat";

/** The most blocks one level of the drawing shows; a drawing within it opens as its cells and buses. */
export const MAX_BLOCKS = 30;
/** A grouped drawing with fewer blocks than this shows the inside of its biggest block instead. */
const MIN_BLOCKS = 4;

const KIND_WIDTH: Record<string, number> = {
  lut: 64, ff: 64, latch: 64, carry: 64, dsp: 128, ram: 128, mux: 48, gate: 48, arith: 64, fsm: 96,
  io: 64, clock: 64, const: 48, other: 96,
};

export const KIND_SHORT: Record<string, string> = {
  lut: "LUT", ff: "FF", latch: "latch", carry: "carry", dsp: "DSP", ram: "RAM", mux: "mux", gate: "gate",
  arith: "arith", fsm: "FSM", io: "IO", clock: "clock", const: "const", module: "module", other: "other",
};

/** Ports drawn for a cell: inputs tied to constants and unused wide-block outputs are omitted. */
export function visiblePorts(c: SchCell, used: Set<string>) {
  return c.ports.filter((p) => {
    if (c.kind === "port") return true;
    if (p.dir === "in") return !(p.tag !== undefined && /^[01xz]$|'b/.test(p.tag)) || c.ports.length <= 6;
    if (c.kind === "dsp" || c.kind === "ram") return used.has(c.id + "." + p.name);
    return true;
  });
}

export function cellWidth(c: SchCell): number {
  if (c.kind === "port") return Math.min(176, Math.max(64, Math.ceil((c.name.length * 7 + 28) / 16) * 16));
  return KIND_WIDTH[c.kind] ?? 96;
}

export interface CellArray {
  id: string;
  /** The signal the array produces (or feeds). */
  name: string;
  title: string;
  kind: CellKind;
  members: string[];
}

const ARRAY_KINDS = new Set(["lut", "ff", "latch", "carry", "gate", "mux", "arith"]);

/**
 * Cell arrays: the per-bit cells that drive the bits of one named vector (one flip-flop per bit of
 * `a_q`), then, backwards, the cells that drive the same pin of the members (the LUT per bit
 * feeding those flip-flops). The bits need not all have a cell of their own: the cells of one type
 * that drive most of them form the array (a sign bit drives several bits, the top bit of a sum
 * comes straight from the carry); only a vector with a name Yosys made up needs a cell of that type
 * for every bit. A carry chain stays together: cells of a chain that are left
 * over join the array of the rest of the chain. Each cell joins at most one array; order is
 * deterministic.
 */
export function findArrays(s: Schematic): CellArray[] {
  const assigned = new Set<string>();
  const arrays: CellArray[] = [];
  const derived = derivedNames(s.cells);
  const tryArray = (name: string, drv: ({ cell: string; port: string } | undefined)[]) => {
    if (drv.length < 2) return;
    // the cells by type and pin, each once, in bit order; the biggest set wins
    const sets = new Map<string, SchCell[]>();
    const seen = new Set<string>();
    for (const d of drv) {
      const c = d && s.cellById.get(d.cell);
      if (!d || !c || !ARRAY_KINDS.has(c.kind) || assigned.has(c.id) || seen.has(c.id)) continue;
      seen.add(c.id);
      const k = `${c.title}|${c.inst}|${d.port}`;
      let l = sets.get(k);
      if (!l) sets.set(k, (l = []));
      l.push(c);
    }
    let cells: SchCell[] = [];
    for (const l of sets.values()) if (l.length > cells.length) cells = l;
    if (cells.length < 2 || cells.length < (derived(name) ? drv.length : drv.length / 2)) return;
    cells.forEach((c) => assigned.add(c.id));
    arrays.push({ id: "A:" + arrays.length, name, title: cells[0].title, kind: cells[0].kind as CellKind, members: cells.map((c) => c.id) });
  };
  const vecs = [...s.vectors].sort((a, b) => Number(b.top) - Number(a.top));
  for (const v of vecs) {
    if (v.bits.some((b) => !b.startsWith("b"))) continue;
    tryArray(v.name, v.bits.map((b) => s.driverOf.get(b)));
  }
  // backwards through the pins of existing arrays
  for (let round = 0, from = 0; round < 4; round++) {
    const to = arrays.length;
    for (let a = from; a < to; a++) {
      const members = arrays[a].members.map((id) => s.cellById.get(id)!);
      for (const p of members[0].ports) {
        if (p.dir !== "in" || p.width !== 1) continue;
        const drv = members.map((m) => {
          const q = m.ports.find((x) => x.name === p.name);
          const b = q?.bits?.[0];
          return q && q.tag === undefined && b && b.startsWith("b") ? s.driverOf.get(b) : undefined;
        });
        tryArray(`${arrays[a].name}.${p.name}`, drv);
      }
    }
    from = to;
    if (to === arrays.length) break;
  }
  // carry chains stay together
  const home = new Map<string, CellArray>();
  for (const a of arrays) for (const m of a.members) home.set(m, a);
  for (const e of s.edges) {
    const a = s.cellById.get(e.from)!, b = s.cellById.get(e.to)!;
    if (a.kind !== "carry" || b.kind !== "carry" || chainPort("carry", a.type, e.fromPort) !== "out" || chainPort("carry", b.type, e.toPort) !== "in") continue;
    for (const [x, y] of [[a, b], [b, a]]) {
      const arr = home.get(x.id);
      if (!arr || home.has(y.id) || y.title !== arr.title || y.inst !== x.inst) continue;
      // in chain order: next to its neighbour
      const at = arr.members.indexOf(x.id);
      arr.members.splice(x === a ? at + 1 : at, 0, y.id);
      home.set(y.id, arr);
    }
  }
  return arrays;
}

export interface GroupLabel {
  title: string;
  summary: string;
  /** Source text shown next to the title (the Python statement of a line block). */
  text?: string;
  line?: { file: string; line: number };
  kind?: string;
  array?: boolean;
}

export interface SchematicViewInput extends ViewInput {
  groupLabels: Map<string, GroupLabel>;
  /** Tags on pins whose wires lead to cells outside the shown subset ("cell.port" -> label). */
  portTags: Map<string, string>;
  /**
   * The tag drawn at a pin ("cell.port"): a constant, a global net, or where its wires lead outside
   * the view. `text` is short (a name Yosys derived is cut back to its signal), `full` is whole.
   */
  tags: Map<string, { text: string; full: string }>;
  /** Room for the tags beside a cell (pixels, part of the width of its layout node). */
  margins: Map<string, { w: number; e: number }>;
  arrays: CellArray[];
  /** Groups left out of this view: their contents are drawn in their place. */
  opened: Set<string>;
}

export interface Subset {
  /** Leaf cells shown. */
  leaves: Set<string>;
  /** Group drilled into: its ancestors are dropped, its children become top level. */
  root?: string;
  /** Show groups other than cell arrays (default true). */
  groups?: boolean;
}

// ---- the group tree of a design (built once per grouping) ----------------------------------------

interface Tree {
  groups: Map<string, GroupSpec>;
  leafGroup: Map<string, string>;
  labels: Map<string, GroupLabel>;
  arrays: CellArray[];
}

const trees = new WeakMap<Schematic, Map<Grouping, Tree>>();

const isBundle = (g: string) => g.startsWith("A:") || g.startsWith("P:");

function groupTree(s: Schematic, grouping: Grouping): Tree {
  let per = trees.get(s);
  if (!per) trees.set(s, (per = new Map()));
  let t = per.get(grouping);
  if (!t) per.set(grouping, (t = buildTree(s, grouping)));
  return t;
}

function buildTree(s: Schematic, grouping: Grouping): Tree {
  const groups = new Map<string, GroupSpec>();
  const leafGroup = new Map<string, string>();
  const labels = new Map<string, GroupLabel>();
  if (grouping !== "flat") {
    for (const i of s.instances) {
      const gid = "I:" + i.path;
      groups.set(gid, { id: gid, label: i.name, parent: i.parent ? "I:" + i.parent : undefined });
      labels.set(gid, { title: i.name, summary: "", text: i.module });
    }
    for (const c of s.cells) if (c.inst) leafGroup.set(c.id, "I:" + c.inst);
  }
  if (grouping === "source") {
    for (const c of s.cells) {
      if (c.kind === "port") continue;
      // the Python path of the cell; without a source map, its Verilog line
      const s0 = c.src[0];
      const levels: PathLevel[] = c.path ?? (s0 ? [{ id: `${s0.file}:${s0.line}`, kind: "line", title: `${s0.file}:${s0.line}`, text: "", file: s0.file, line: s0.line }] : []);
      let parent = c.inst ? "I:" + c.inst : undefined;
      for (const l of levels) {
        const gid = `S:${c.inst}|${l.id}`;
        if (!groups.has(gid)) {
          groups.set(gid, { id: gid, label: l.title, parent });
          labels.set(gid, { title: l.title, summary: "", text: l.text, line: l.file !== undefined && l.line !== undefined ? { file: l.file, line: l.line } : undefined });
        }
        parent = gid;
      }
      if (parent) leafGroup.set(c.id, parent);
    }
  }
  // cell arrays (bus bundling): inside the group most of their members are in; the members from
  // other groups (other Python statements) stay where they are
  const arrays: CellArray[] = [];
  for (const a of findArrays(s)) {
    const votes = new Map<string, number>();
    for (const m of a.members) {
      const g = leafGroup.get(m) ?? "";
      votes.set(g, (votes.get(g) ?? 0) + 1);
    }
    let home = "", best = -1;
    for (const [g, n] of votes) if (n > best) [home, best] = [g, n];
    a.members = a.members.filter((m) => (leafGroup.get(m) ?? "") === home);
    if (a.members.length < 2) continue;
    arrays.push(a);
    groups.set(a.id, { id: a.id, label: a.name, parent: home || undefined });
    labels.set(a.id, { title: `${a.title} ×${a.members.length}`, summary: a.name, kind: a.kind, array: true });
    for (const m of a.members) leafGroup.set(m, a.id);
  }
  // numbered module ports (x_0 .. x_63) bundle into one port symbol with a bus
  const byBase = new Map<string, SchCell[]>();
  for (const c of s.cells) {
    if (c.kind !== "port") continue;
    const m = c.name.match(/^(.*?)_?(\d+)$/);
    if (!m || !m[1]) continue;
    const k = c.portDir + "|" + m[1];
    if (!byBase.has(k)) byBase.set(k, []);
    byBase.get(k)!.push(c);
  }
  for (const [k, cs] of byBase) {
    if (cs.length < 3) continue;
    const [dir, base] = k.split("|");
    const gid = `P:${k}`;
    const bits = cs.reduce((a, c) => a + (c.ports[0]?.width ?? 1), 0);
    groups.set(gid, { id: gid, label: base, pin: dir === "in" ? "first" : "last" });
    labels.set(gid, { title: `${base}[${cs.length}]`, summary: `${cs.length} ports, ${bits} bits`, kind: "port", array: true });
    for (const c of cs) leafGroup.set(c.id, gid);
  }
  if (grouping !== "flat") {
    const shape = new Shaper(s, groups, leafGroup, labels);
    shape.simplify();
    shape.split();
  }
  // summaries: cell counts by type
  const counts = new Map<string, Map<string, number>>();
  for (const c of s.cells) {
    if (c.kind === "port") continue;
    const k = KIND_SHORT[c.kind] ?? c.kind;
    for (let g = leafGroup.get(c.id); g; g = groups.get(g)?.parent) {
      let m = counts.get(g);
      if (!m) counts.set(g, (m = new Map()));
      m.set(k, (m.get(k) ?? 0) + 1);
    }
  }
  for (const [gid, lbl] of labels) {
    if (lbl.array) continue;
    lbl.summary = [...(counts.get(gid) ?? [])].sort((a, b) => b[1] - a[1]).map(([k, n]) => `${n} ${k}`).join(", ");
  }
  return { groups, leafGroup, labels, arrays };
}

/**
 * Shapes the group tree for reading: drops levels that add nothing, and splits levels with more
 * than MAX_BLOCKS blocks.
 */
class Shaper {
  private kids = new Map<string, string[]>(); // group ("" = root) -> child groups
  private own = new Map<string, string[]>(); // group -> its direct leaves (no ports)
  private fanout = new Map<string, string[]>();
  private made = 0;
  /** Groups whose blocks all implement one source line. */
  private oneLine = new Set<string>();
  private derived: ReturnType<typeof derivedNames>;
  /** Every name in the Python lines that became hardware. */
  private pyNames = new Set<string>();

  constructor(private s: Schematic, private groups: Map<string, GroupSpec>, private leafGroup: Map<string, string>, private labels: Map<string, GroupLabel>) {
    for (const g of groups.values()) this.list(this.kids, g.parent ?? "").push(g.id);
    for (const c of s.cells) if (c.kind !== "port") this.list(this.own, leafGroup.get(c.id) ?? "").push(c.id);
    for (const [g, l] of labels) if (g.startsWith("S:") && l.title.startsWith("line ")) this.oneLine.add(g);
    this.derived = derivedNames(s.cells);
    const seen = new Set<string>();
    for (const c of s.cells) {
      for (const l of c.path ?? []) {
        if (!l.text || seen.has(l.text)) continue;
        seen.add(l.text);
        for (const n of analyseLine(l.text).names) this.pyNames.add(n);
      }
    }
  }

  private list(m: Map<string, string[]>, k: string): string[] {
    let l = m.get(k);
    if (!l) m.set(k, (l = []));
    return l;
  }

  private drop(g: string): void {
    const parent = this.groups.get(g)!.parent;
    const pk = parent ?? "";
    for (const k of this.kids.get(g) ?? []) {
      this.groups.get(k)!.parent = parent;
      this.list(this.kids, pk).push(k);
    }
    for (const l of this.own.get(g) ?? []) {
      if (parent) this.leafGroup.set(l, parent);
      else this.leafGroup.delete(l);
      this.list(this.own, pk).push(l);
    }
    this.kids.set(pk, this.list(this.kids, pk).filter((k) => k !== g));
    this.kids.delete(g);
    this.own.delete(g);
    this.groups.delete(g);
    this.labels.delete(g);
  }

  /** A source block around a single block is dropped; one that only wraps another absorbs it. */
  simplify(g = ""): void {
    for (const k of [...(this.kids.get(g) ?? [])]) this.simplify(k);
    if (!g.startsWith("S:")) return;
    const kids = this.kids.get(g) ?? [], own = this.own.get(g) ?? [];
    if (kids.length + own.length <= 1 && (!kids.length || isBundle(kids[0]))) this.drop(g);
    else if (kids.length === 1 && !own.length && kids[0].startsWith("S:")) {
      if (this.oneLine.has(kids[0])) this.oneLine.add(g);
      this.drop(kids[0]);
    }
  }

  /**
   * Split every level with more than MAX_BLOCKS blocks, top down: by line ranges, then by
   * generated statement, then by connections (which always gets under the limit).
   */
  split(g = "", inLine = false): void {
    inLine = inLine || this.oneLine.has(g);
    const ways = [inLine ? undefined : this.byLines, this.byUnits, this.byWires];
    for (const way of ways) {
      const items = [...(this.kids.get(g) ?? []).filter((k) => !k.startsWith("P:")), ...(this.own.get(g) ?? [])];
      if (items.length <= MAX_BLOCKS || isBundle(g)) break;
      const parts = way?.call(this, items) ?? [];
      // parts with one name are numbered, in order
      const same = new Map<string, Part[]>();
      for (const p of parts) {
        const k = p.title + "\u0000" + p.text;
        const l = same.get(k);
        if (l) l.push(p);
        else same.set(k, [p]);
      }
      for (const l of same.values()) if (l.length > 1) l.forEach((p, i) => (p.title = `${p.title} (${i + 1} of ${l.length})`));
      for (const p of parts) if (p.items.length > 1) this.wrap(g, p);
    }
    for (const k of [...(this.kids.get(g) ?? [])]) if (!isBundle(k)) this.split(k, inLine);
  }

  private wrap(g: string, p: Part): void {
    const gid = `C:${g}#${this.made++}`;
    this.groups.set(gid, { id: gid, label: p.title, parent: g || undefined });
    this.labels.set(gid, { title: p.title, summary: "", text: p.text, line: p.line });
    const moved = new Set(p.items);
    this.kids.set(g, [...this.list(this.kids, g).filter((k) => !moved.has(k)), gid]);
    this.own.set(g, this.list(this.own, g).filter((l) => !moved.has(l)));
    for (const it of p.items) {
      if (this.groups.has(it)) {
        this.groups.get(it)!.parent = gid;
        this.list(this.kids, gid).push(it);
      } else {
        this.leafGroup.set(it, gid);
        this.list(this.own, gid).push(it);
      }
    }
  }

  /** A cell of an item (a leaf, or the first leaf inside a group). */
  private sample(it: string): SchCell | undefined {
    for (let g = it; ; ) {
      if (!this.groups.has(g)) return this.s.cellById.get(g);
      const own = this.own.get(g);
      if (own?.length) return this.s.cellById.get(own[0]);
      const kids = this.kids.get(g);
      if (!kids?.length) return undefined;
      g = kids[0];
    }
  }

  private lineOf(it: string): { file: string; line: number } | undefined {
    return this.labels.get(it)?.line ?? this.sample(it)?.src[0];
  }

  /** The source line of an item, as the text of a block made inside that line. */
  private where(it: string): { text: string; line?: { file: string; line: number } } {
    const c = this.sample(it);
    const lv = c?.path?.filter((l) => l.kind === "line").pop();
    if (lv) return { text: `line ${lv.line}: ${lv.text}`, line: { file: lv.file!, line: lv.line! } };
    const s0 = c?.src[0];
    return s0 ? { text: `${baseName(s0.file)}:${s0.line}`, line: s0 } : { text: "" };
  }

  /** Contiguous ranges of source lines with about the same number of blocks each. */
  private byLines(items: string[]): Part[] | null {
    const at = items.map((it) => ({ it, at: this.lineOf(it) }));
    const key = (a: { file: string; line: number } | undefined) => (a ? `${a.file}:${a.line}` : "");
    if (new Set(at.map((a) => key(a.at))).size < 2) return null;
    at.sort((a, b) => (a.at ? 0 : 1) - (b.at ? 0 : 1) || (a.at && b.at ? a.at.file.localeCompare(b.at.file) || a.at.line - b.at.line : 0));
    const want = partCount(items.length);
    const parts: Part[] = [];
    let cur: typeof at = [];
    const flush = () => {
      if (!cur.length) return;
      const a = cur[0].at, b = cur[cur.length - 1].at;
      const title = !a ? "no source line" : a.line === b!.line ? `line ${a.line}` : `lines ${a.line}–${b!.line}`;
      parts.push({ title, text: a ? baseName(a.file) : "generated", line: a, items: cur.map((c) => c.it) });
      cur = [];
    };
    at.forEach((a, i) => {
      // cut only between different lines, when this part has its share of the blocks
      if (cur.length && key(a.at) !== key(cur[cur.length - 1].at) && (i >= (items.length * (parts.length + 1)) / want || !a.at)) flush();
      cur.push(a);
    });
    flush();
    return parts.length > 1 ? parts : null;
  }

  /** One part per generated statement (a signal of the Verilog: one operator of the Python line). */
  private byUnits(items: string[]): Part[] | null {
    const by = new Map<string, string[]>();
    for (const it of items) this.list(by, this.sample(it)?.unit ?? "").push(it);
    if (by.size < 2 || by.size === items.length) return null;
    return [...by].map(([u, its]) => this.named(its) ?? { title: u ? u.split("@")[0] || "statement" : "other", ...this.where(its[0]), items: its });
  }

  /** The cells of an item (a leaf, or everything inside a group). */
  private eachCell(it: string, f: (c: SchCell) => void): void {
    if (!this.groups.has(it)) {
      const c = this.s.cellById.get(it);
      if (c) f(c);
      return;
    }
    for (const l of this.own.get(it) ?? []) this.eachCell(l, f);
    for (const k of this.kids.get(it) ?? []) this.eachCell(k, f);
  }

  /**
   * A part of one Python line, named from the line: the variables its cells compute (the signals
   * of the generated Verilog carry their names), else the operation its cells are (multiplier,
   * adder, registers, logic) with the expression of the line that needs it. Undefined when the
   * items have no Python line.
   */
  private named(items: string[]): Part | undefined {
    const lv = this.sample(items[0])?.path?.filter((l) => l.kind === "line").pop();
    if (!lv || !lv.text) return undefined;
    const ops = analyseLine(lv.text);
    let total = 0, ff = 0, mul = 0, add = 0, mulNamed = 0, varNamed = 0;
    const vars = new Map<string, number>();
    for (const it of items) {
      this.eachCell(it, (c) => {
        total++;
        if (c.kind === "ff" || c.kind === "latch") ff++;
        else if (c.kind === "dsp" || (c.kind === "arith" && c.title === "\u00d7")) mul++;
        else if (c.kind === "carry" || (c.kind === "arith" && c.title !== "\u00d7")) add++;
        const v = unitVariable(c.unit ?? "");
        if (/^mul\d*$/.test(v)) mulNamed++;
        else if (this.pyNames.has(v)) {
          vars.set(v, (vars.get(v) ?? 0) + 1);
          varNamed++;
        }
      });
    }
    const line = lv.file !== undefined && lv.line !== undefined ? { file: lv.file, line: lv.line } : undefined;
    const comb = total - ff;
    const targets = ops.targets.map((t) => t.target).join(", ");
    if (varNamed * 2 >= total) {
      // the variables, in the order of the line
      const place = (v: string) => {
        const at = lv.text.search(new RegExp(`\\b${v}\\b`));
        return at < 0 ? lv.text.length : at;
      };
      const top = [...vars].sort((a, b) => b[1] - a[1]).slice(0, 3).map((v) => v[0]).sort((a, b) => place(a) - place(b));
      const hit = ops.targets.filter((t) => top.includes(t.name));
      const title = top.join(", ") + (comb === 0 || (ff > 0 && !hit.length) ? " register" : "");
      const text = !hit.length || hit.length === ops.targets.length ? lv.text : hit.map((t) => `${t.target} ${t.op} ${t.value}`).join(", ");
      return { title, text, line, items };
    }
    const [title, text] = operation(ops, { total, comb, mul: mul > 0 || mulNamed * 2 >= total, addShare: comb ? add / comb : 0 });
    return { title, text: text || (comb === 0 ? targets || this.signals(items) : "") || lv.text, line, items };
  }

  /**
   * By connections: the pieces that are not wired to each other (the iterations of an unrolled
   * loop), packed into a few parts; one connected piece is cut into stages along the data flow.
   */
  private byWires(items: string[]): Part[] {
    if (!this.fanout.size) for (const e of this.s.edges) this.list(this.fanout, e.from).push(e.to);
    const index = new Map<string, number>(); // leaf -> item
    const mark = (g: string, i: number) => {
      if (!this.groups.has(g)) {
        index.set(g, i);
        return;
      }
      for (const l of this.own.get(g) ?? []) index.set(l, i);
      for (const k of this.kids.get(g) ?? []) mark(k, i);
    };
    items.forEach(mark);
    const n = items.length;
    const succ: Set<number>[] = Array.from({ length: n }, () => new Set());
    const pred: Set<number>[] = Array.from({ length: n }, () => new Set());
    const root = Array.from({ length: n }, (_, i) => i);
    const find = (x: number): number => {
      while (root[x] !== x) x = root[x] = root[root[x]];
      return x;
    };
    for (const [leaf, a] of index) {
      for (const to of this.fanout.get(leaf) ?? []) {
        const b = index.get(to);
        if (b === undefined || a === b) continue;
        succ[a].add(b);
        pred[b].add(a);
        const ra = find(a), rb = find(b);
        if (ra !== rb) root[Math.max(ra, rb)] = Math.min(ra, rb);
      }
    }
    const comps = new Map<number, number[]>();
    for (let i = 0; i < n; i++) {
      const r = find(i);
      if (!comps.has(r)) comps.set(r, []);
      comps.get(r)!.push(i);
    }
    const want = partCount(n);
    let order: number[], cutAfter: (i: number) => boolean, word: string;
    if (comps.size > 1) {
      // whole pieces, in order, packed into parts of about the same size
      order = [...comps.values()].flat();
      const last = new Set<number>();
      let at = 0;
      for (const c of comps.values()) last.add((at += c.length) - 1);
      cutAfter = (i) => last.has(i);
      word = "part";
    } else {
      // stages: depth along the data flow (loops are cut where the walk first comes back)
      const depth = new Int32Array(n).fill(-1); // set when a block is queued
      const reach = new Int32Array(n); // longest path found so far
      const indeg = pred.map((p) => p.size);
      const queue: number[] = [];
      for (let i = 0; i < n; i++) if (!indeg[i]) queue.push(i), (depth[i] = 0);
      for (let head = 0, scan = 0; head < n; head++) {
        if (head === queue.length) {
          while (depth[scan] >= 0) scan++;
          depth[scan] = reach[scan];
          queue.push(scan);
        }
        const u = queue[head];
        for (const v of succ[u]) {
          if (depth[v] >= 0) continue;
          reach[v] = Math.max(reach[v], depth[u] + 1);
          if (--indeg[v] === 0) queue.push(v), (depth[v] = reach[v]);
        }
      }
      order = Array.from({ length: n }, (_, i) => i).sort((a, b) => depth[a] - depth[b] || a - b);
      const levels = new Set(depth).size;
      cutAfter = levels >= want ? (i) => i + 1 >= n || depth[order[i + 1]] !== depth[order[i]] : () => true;
      word = "stage";
    }
    const parts: number[][] = [];
    let cur: number[] = [];
    order.forEach((it, i) => {
      cur.push(it);
      if (i + 1 === n || (cutAfter(i) && cur.length >= n / want)) {
        parts.push(cur);
        cur = [];
      }
    });
    if (parts.length < 2) {
      // one stage holds everything: equal shares, in order
      parts.length = 0;
      const size = Math.ceil(n / want);
      for (let i = 0; i < n; i += size) parts.push(order.slice(i, i + size));
    }
    return parts.map((p, i) => {
      const its = p.map((k) => items[k]);
      const at = this.where(its[0]);
      return this.named(its) ?? { title: `${word} ${i + 1} of ${parts.length}`, text: this.signals(its) || at.text, line: at.line, items: its };
    });
  }

  /** The named signals inside some items (the two with the most cells), for a part's label. */
  private signals(items: string[]): string {
    const named: [string, number][] = [];
    for (const it of items) {
      const g = this.groups.get(it);
      if (g && it.startsWith("A:") && !g.label.includes(".") && !this.derived(g.label)) named.push([g.label, (this.own.get(it) ?? []).length]);
    }
    named.sort((a, b) => b[1] - a[1]);
    return named.slice(0, 2).map((x) => x[0]).join(", ") + (named.length > 2 ? ", …" : "");
  }
}

interface Part {
  title: string;
  text: string;
  line?: { file: string; line: number };
  items: string[];
}

/** The Python variable a signal of the generated Verilog stands for: `dr_p0_8` (copy 8, pipeline stage 0) is `dr`. */
export function unitVariable(unit: string): string {
  let b = unit.split("@")[0];
  for (;;) {
    const n = b.replace(/(_p\d*|_q|_\d+)$/, "");
    if (n === b || !n) return b;
    b = n;
  }
}

/**
 * The operation some cells of a Python line are, and the expression of the line that needs it:
 * multipliers (DSP blocks, or logic with few carry cells on a line that multiplies), adders (carry
 * chains), registers, and plain logic (a conversion that rounds or saturates, a choice, a
 * comparison).
 */
export function operation(ops: LineOps, cells: { total: number; comb: number; mul: boolean; addShare: number }): [string, string] {
  const list = (l: string[]) => l.join(", ");
  const sum = (): [string, string] => [ops.accumulate ? "accumulate" : ops.plus && ops.minus ? "add, subtract" : ops.minus ? "subtract" : "add", list(ops.add)];
  // a conversion that costs logic: rounding or saturating (wrapping only drops bits)
  const rounding = ops.convert.find((c) => c.word !== "wrap");
  if (cells.mul) return ["multiply", list(ops.mul)];
  if (cells.comb === 0 || cells.comb * 5 <= cells.total) return ["register", ""];
  if (cells.addShare >= 0.2) {
    if (ops.add.length) return sum();
    if (ops.compare.length) return ["compare", list(ops.compare)];
    if (ops.mul.length) return ["multiply", list(ops.mul)];
    if (rounding) return [`${rounding.text} ${rounding.word}`, ""];
    return [ops.kind === "loop" ? "count" : "arithmetic", ""];
  }
  if (ops.mul.length) return ["multiply", list(ops.mul)];
  const convert = rounding ?? (ops.select.length || ops.compare.length || ops.add.length ? undefined : ops.convert[0]);
  if (convert) return [`${convert.text} ${convert.word}`, ""];
  if (ops.select.length) return ["select", list(ops.select)];
  if (ops.compare.length) return ["compare", list(ops.compare)];
  if (ops.add.length) return sum();
  return ["logic", ""];
}

/** How many parts a level of n blocks is split into: about the square root, so both levels stay small. */
function partCount(n: number): number {
  return Math.min(16, Math.max(4, Math.ceil(Math.sqrt(n))));
}

const baseName = (f: string) => f.replace(/^.*[\\/]/, "");

/** What a schematic draws, whatever the view: the blocks of its cells, their pins, the wires between them. */
interface Drawable {
  leaves: LeafSpec[];
  pins: Map<string, Set<string>>;
  edges: LeafEdge[];
}
const drawables = new WeakMap<Schematic, Drawable>();

function drawable(s: Schematic): Drawable {
  let d = drawables.get(s);
  if (d) return d;
  const used = new Set<string>();
  for (const e of s.edges) {
    used.add(e.from + "." + e.fromPort);
    used.add(e.to + "." + e.toPort);
  }
  d = { leaves: [], pins: new Map(), edges: [] };
  for (const c of s.cells) {
    const ports = visiblePorts(c, used).map((p) => ({
      id: p.name,
      side: p.dir === "out" ? ("E" as const) : ("W" as const),
      chain: c.kind === "port" ? undefined : chainPort(c.kind, c.type, p.name),
    }));
    d.pins.set(c.id, new Set(ports.map((p) => p.id)));
    d.leaves.push({
      id: c.id,
      width: cellWidth(c),
      ports,
      pin: c.kind === "port" ? (c.portDir === "in" ? "first" : "last") : undefined,
      state: c.kind === "ff" || c.kind === "latch" || c.kind === "ram" || c.kind === "dsp",
    });
  }
  for (const e of s.edges) {
    if (d.pins.get(e.from)!.has(e.fromPort) && d.pins.get(e.to)!.has(e.toPort)) d.edges.push({ id: e.id, from: e.from, fromPort: e.fromPort, to: e.to, toPort: e.toPort });
  }
  drawables.set(s, d);
  return d;
}

// ---- one view of the tree ------------------------------------------------------------------------

/**
 * `expanded`: the groups drawn as boxes around their contents, or "default" for the view as it
 * opens (nothing expanded, and `opened` chosen so the drawing is neither crowded nor trivial).
 */
export function schematicView(s: Schematic, grouping: Grouping, expanded: Set<string> | "default", subset?: Subset, opened?: Set<string>): SchematicViewInput {
  const base = drawable(s);
  const shown = (id: string) => !subset || subset.leaves.has(id);
  let leaves = subset ? base.leaves.filter((l) => shown(l.id)) : base.leaves.slice();
  let edges = base.edges;
  const portTags = new Map<string, string>();
  if (subset) {
    const tagAdd = (k: string, label: string) => {
      const cur = portTags.get(k);
      if (!cur) portTags.set(k, label);
      else if (!cur.includes(label) && !cur.endsWith("…")) portTags.set(k, cur.split(", ").length >= 2 ? cur + ", …" : `${cur}, ${label}`);
    };
    edges = [];
    for (const e of s.edges) {
      const a = shown(e.from) && base.pins.get(e.from)!.has(e.fromPort), b = shown(e.to) && base.pins.get(e.to)!.has(e.toPort);
      if (a && b) edges.push({ id: e.id, from: e.from, fromPort: e.fromPort, to: e.to, toPort: e.toPort });
      else if (a) tagAdd(e.from + "." + e.fromPort, `${e.net} ▸`);
      else if (b) tagAdd(e.to + "." + e.toPort, `◂ ${e.net}`);
    }
  }
  // ---- tags: short text, and room for them beside the cell ---------------------------------------
  const short = shortNames(s);
  const tags = new Map<string, { text: string; full: string }>();
  const margins = new Map<string, { w: number; e: number }>();
  leaves = leaves.map((l) => {
    const c = s.cellById.get(l.id)!;
    if (c.kind === "port") return l;
    const m = { w: 0, e: 0 };
    for (const p of l.ports) {
      const k = l.id + "." + p.id;
      const full = portTags.get(k) ?? c.ports.find((q) => q.name === p.id)?.tag;
      if (full === undefined) continue;
      // "◂ net", "net ▸", "a, b, …": every name is shortened
      const text = full.split(", ").map((part) => part.replace(/[^\s\u25b8\u25c2\u2026]+/, (nm) => short(nm))).join(", ");
      tags.set(k, { text, full });
      const room = Math.ceil((text.length * TAG_CHAR + 8) / 16) * 16;
      if (p.side === "E") m.e = Math.max(m.e, room);
      else m.w = Math.max(m.w, room);
    }
    if (!m.w && !m.e) return l;
    margins.set(l.id, m);
    return { ...l, width: l.width + m.w + m.e };
  });
  // ---- the groups of this view: the tree, without what the subset hides --------------------------
  const withGroups = !subset || subset.groups !== false;
  const tree = groupTree(s, withGroups ? grouping : "flat");
  const partial = new Set<string>(); // buses with hidden members are drawn as their cells
  if (subset) for (const a of tree.arrays) if (!a.members.every(shown)) partial.add(a.id);
  const keep = (g: string) => !partial.has(g) && (withGroups || g.startsWith("A:"));
  const groups = new Map<string, GroupSpec>();
  const outer = (g: string | undefined): string | undefined => {
    while (g && !keep(g)) g = tree.groups.get(g)!.parent;
    return g;
  };
  for (const [id, g] of tree.groups) if (keep(id)) groups.set(id, { ...g, parent: outer(g.parent) });
  const leafGroup = new Map<string, string>();
  for (const l of leaves) {
    const g = outer(tree.leafGroup.get(l.id));
    if (g) leafGroup.set(l.id, g);
  }
  const groupLabels = new Map([...tree.labels].filter(([g]) => groups.has(g)));
  const arrays = tree.arrays.filter((a) => groups.has(a.id));
  // drill-in: the root group's children become top level
  if (subset?.root && groups.has(subset.root)) {
    const drop = new Set<string>();
    for (let g: string | undefined = subset.root; g; g = groups.get(g)?.parent) drop.add(g);
    for (const g of groups.values()) if (g.parent && drop.has(g.parent)) g.parent = undefined;
    for (const d of drop) groups.delete(d);
    for (const [leaf, g] of leafGroup) if (drop.has(g)) leafGroup.delete(leaf);
  }
  const open = expanded === "default" ? defaultOpen(groups, leafGroup, leaves) : opened ?? new Set<string>();
  if (open.size) {
    const up = (g: string | undefined): string | undefined => {
      while (g && open.has(g)) g = groups.get(g)!.parent;
      return g;
    };
    for (const g of groups.values()) g.parent = up(g.parent);
    for (const [leaf, g] of leafGroup) {
      const k = up(g);
      if (k) leafGroup.set(leaf, k);
      else leafGroup.delete(leaf);
    }
    for (const g of open) groups.delete(g);
  }
  return {
    leaves, leafGroup, groups, edges, expanded: expanded === "default" ? new Set() : expanded, groupLabels, portTags, tags, margins, arrays, opened: open,
    collapsedSize: (g) => {
      const l = groupLabels.get(g.id);
      if (l?.array) return { width: Math.max(80, Math.min(160, Math.ceil(((Math.max(l.summary.length, l.title.length) + 2) * 6.2) / 16) * 16)), height: 48 };
      const chars = Math.max((l?.title.length ?? 8) + Math.min(TEXT_CHARS, l?.text?.length ?? 0) + 2, Math.min(34, (l?.summary.length ?? 8) + 12));
      return { width: Math.min(384, Math.max(128, Math.ceil((chars * 6.6 + 34) / 16) * 16)), height: 64 };
    },
  };
}

/** Width of a character of a tag (8.5 px monospace). */
export const TAG_CHAR = 5.2;
/** The most characters of a net name on a tag or a net label. */
const NAME_CHARS = 14;

const shorts = new WeakMap<Schematic, (name: string) => string>();

/**
 * Short net names for labels: without the instance path, a name Yosys derived cut back to the
 * signal it came from (`a_q…` for `a_q_SB_DFFE_Q_D`), and at most NAME_CHARS characters.
 */
export function shortNames(s: Schematic): (name: string) => string {
  let f = shorts.get(s);
  if (!f) {
    const base = baseSignal(s.cells);
    f = (name) => {
      const b = base(name);
      const leaf = b.replace(/^.*[./]/, "") || b;
      const cut = leaf.length > NAME_CHARS ? leaf.slice(0, NAME_CHARS - 1) : leaf;
      return cut.length < leaf.length || b !== name ? cut + "\u2026" : cut;
    };
    shorts.set(s, f);
  }
  return f;
}

/** Characters of source text shown on a collapsed block. */
export const TEXT_CHARS = 36;

/**
 * The groups a view opens without (their contents take their place). A drawing of at most
 * MAX_BLOCKS blocks shows its cells and buses directly. A bigger one shows its top-level blocks;
 * while those are fewer than MIN_BLOCKS, the biggest one is replaced by what is inside it, if
 * that fits.
 */
function defaultOpen(groups: Map<string, GroupSpec>, leafGroup: Map<string, string>, leaves: LeafSpec[]): Set<string> {
  const open = new Set<string>();
  const size = new Map<string, number>(); // cells inside (any depth)
  const blocks = new Map<string, number>(); // blocks a group shows when opened
  const bump = (m: Map<string, number>, k: string) => m.set(k, (m.get(k) ?? 0) + 1);
  let flat = 0;
  for (const l of leaves) {
    if (l.pin) continue;
    const g0 = leafGroup.get(l.id);
    if (!g0 || !g0.startsWith("A:")) flat++;
    bump(blocks, g0 ?? "");
    for (let g = g0; g; g = groups.get(g)?.parent) bump(size, g);
  }
  for (const [id, g] of groups) {
    if (!size.has(id)) continue;
    if (id.startsWith("A:")) flat++;
    bump(blocks, g.parent ?? "");
  }
  const openable = (g: string) => !isBundle(g) && size.has(g);
  if (flat <= MAX_BLOCKS) {
    for (const g of groups.keys()) if (openable(g)) open.add(g);
    return open;
  }
  let visible = blocks.get("") ?? 0;
  const closed = [...groups.values()].filter((g) => !g.parent && openable(g.id)).map((g) => g.id);
  while (closed.length) {
    const g = closed.reduce((a, b) => (size.get(b)! > size.get(a)! ? b : a));
    const after = visible - 1 + (blocks.get(g) ?? 0);
    if (visible >= MIN_BLOCKS || after > MAX_BLOCKS) break;
    open.add(g);
    closed.splice(closed.indexOf(g), 1);
    visible = after;
    for (const k of groups.values()) if (k.parent === g && openable(k.id)) closed.push(k.id);
  }
  return open;
}

/** Cell counts by type, e.g. "47 LUT, 24 FF, 8 carry". */
export function summarize(cs: SchCell[]): string {
  const counts = new Map<string, number>();
  for (const c of cs) {
    if (c.kind === "port") continue;
    const k = KIND_SHORT[c.kind] ?? c.kind;
    counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([k, n]) => `${n} ${k}`).join(", ");
}

/** Leaves within `depth` wires of the seeds (fan-in and fan-out). */
export function neighbourhood(s: Schematic, seeds: Iterable<string>, depth: number): Set<string> {
  const adj = new Map<string, string[]>();
  for (const e of s.edges) {
    if (!adj.has(e.from)) adj.set(e.from, []);
    if (!adj.has(e.to)) adj.set(e.to, []);
    adj.get(e.from)!.push(e.to);
    adj.get(e.to)!.push(e.from);
  }
  const seen = new Set(seeds);
  let frontier = [...seen];
  for (let d = 0; d < depth; d++) {
    const next: string[] = [];
    for (const v of frontier) for (const w of adj.get(v) ?? []) if (!seen.has(w)) {
      seen.add(w);
      next.push(w);
    }
    frontier = next;
  }
  return seen;
}

/** All leaves inside a group of a view (any depth). */
export function leavesOf(vi: SchematicViewInput, gid: string): string[] {
  const out: string[] = [];
  for (const [leaf, g0] of vi.leafGroup) {
    let g: string | undefined = g0;
    while (g) {
      if (g === gid) {
        out.push(leaf);
        break;
      }
      g = vi.groups.get(g)?.parent;
    }
  }
  return out;
}
