// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hussain Khan and contributors

/**
 * Label placement for the schematic: every text of the drawing gets a place where it overlaps no
 * other text and no block but its own. A label that does not fit where it belongs tries its other
 * places, then loses characters, and is left out when a few characters do not fit either (its
 * full text stays in the tooltip of the block or wire). No DOM here: the renderer draws the
 * result, the tests check it.
 */

import { DEFAULT_OPTIONS, LayoutResult, LGraphIn, NodeOut } from "../layout/types";
import { SchematicViewInput, shortNames, TEXT_CHARS } from "../model/schematicView";
import { ViewOutput } from "../model/view";
import { SchCell, Schematic } from "../model/yosys";

export interface Box {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

export type Anchor = "start" | "middle" | "end";

export interface Label {
  /** The block or wire ("e:" + edge id) the label belongs to. */
  owner: string;
  x: number;
  y: number;
  text: string;
  /** The whole text, when `text` was shortened. */
  full: string;
  cls: string;
  anchor: Anchor;
  box: Box;
  /** What the label is to its owner, for the renderer ("toggle": the +/- of a group). */
  role?: string;
}

/** Font size and mean character width (pixels) per text class of the style sheet. */
const FONT: Record<string, [number, number]> = {
  "blk-title": [11, 6.6], "blk-sub": [9.5, 5.2], "blk-code": [10, 6.1], "grp-code": [10, 6.1], "grp-t": [11, 6.6], "grp-s": [9.5, 5.2],
  "grp-tog": [11, 6.7], pin: [8.5, 5.2], tag: [8.5, 5.2], srcl: [9, 5.5], wlabel: [8.5, 5.2], nlabel: [9.5, 5.8],
};

export function textBox(x: number, y: number, chars: number, cls: string, anchor: Anchor): Box {
  const [size, cw] = FONT[cls.split(" ")[0]] ?? [11, 6.6];
  const w = chars * cw;
  const x0 = anchor === "start" ? x : anchor === "end" ? x - w : x - w / 2;
  return { x0, y0: y - size * 0.78, x1: x0 + w, y1: y + size * 0.22 };
}

export const cut = (s: string, n: number) => (s.length <= n ? s : s.slice(0, Math.max(1, n - 1)) + "…");

export interface Spot {
  x: number;
  y: number;
  anchor: Anchor;
}

const CELL = 64;

export class LabelPlacer {
  readonly labels: Label[] = [];
  private boxes: { box: Box; owner: string; block: boolean }[] = [];
  private grid = new Map<number, number[]>();
  /** Labels that found no place. */
  hidden = 0;

  private cells(b: Box, f: (key: number) => void): void {
    for (let cx = Math.floor(b.x0 / CELL); cx <= Math.floor(b.x1 / CELL); cx++) {
      for (let cy = Math.floor(b.y0 / CELL); cy <= Math.floor(b.y1 / CELL); cy++) f((cx + 32768) * 65536 + cy + 32768);
    }
  }

  private add(box: Box, owner: string, block: boolean): void {
    const i = this.boxes.length;
    this.boxes.push({ box, owner, block });
    this.cells(box, (k) => {
      const l = this.grid.get(k);
      if (l) l.push(i);
      else this.grid.set(k, [i]);
    });
  }

  /** A block: labels of other owners keep out of it. */
  block(owner: string, box: Box): void {
    this.add(box, owner, true);
  }

  get blocks(): { owner: string; box: Box }[] {
    return this.boxes.filter((b) => b.block);
  }

  /** True when the box is free: it touches no label, and no block but the owner's own. */
  free(b: Box, owner: string): boolean {
    let ok = true;
    this.cells(b, (k) => {
      if (!ok) return;
      for (const i of this.grid.get(k) ?? []) {
        const o = this.boxes[i];
        if (o.block && o.owner === owner) continue;
        if (b.x0 < o.box.x1 - 0.5 && o.box.x0 < b.x1 - 0.5 && b.y0 < o.box.y1 - 0.5 && o.box.y0 < b.y1 - 0.5) {
          ok = false;
          return;
        }
      }
    });
    return ok;
  }

  /**
   * Place a label at the first of its spots where it fits, whole if it can be, else with fewer
   * characters (not fewer than `min`); `fixed` labels (the title of a block) are always placed.
   */
  put(owner: string, cls: string, full: string, spots: Spot[], opts: { min?: number; fixed?: boolean; role?: string } = {}): Label | undefined {
    if (!full) return undefined;
    const min = Math.min(full.length, opts.min ?? full.length);
    for (let n = full.length; n >= min; n--) {
      const text = cut(full, n);
      for (const s of spots) {
        const box = textBox(s.x, s.y, text.length, cls, s.anchor);
        if (!opts.fixed && !this.free(box, owner)) continue;
        const l: Label = { owner, x: s.x, y: s.y, text, full, cls, anchor: s.anchor, box, role: opts.role };
        this.labels.push(l);
        this.add(box, owner, false);
        return l;
      }
    }
    this.hidden++;
    return undefined;
  }
}

export interface EdgeInfo {
  net: string;
  width: number;
  crit: boolean;
}

export interface SchematicLabels {
  labels: Label[];
  byOwner: Map<string, Label[]>;
  /** The blocks the labels keep out of (each label may lie in its owner's). */
  blocks: { owner: string; box: Box }[];
  /** Labels left out: no place for them. */
  hidden: number;
}

const O = DEFAULT_OPTIONS;

/** The text under the title of a cell: the LUT table, the flip-flop variant, the primitive. */
export function subLabel(c: SchCell): string {
  const init = c.params.LUT_INIT ?? c.params.INIT;
  if (c.kind === "lut" && init && /^[01]+$/.test(init)) return "0x" + BigInt("0b" + init).toString(16).toUpperCase();
  if (c.kind === "ff") {
    const m = c.type.match(/^SB_DFF(\w*)$/) ?? c.type.match(/^\$_(\w+?)_/) ?? c.type.match(/^(FD\w+)$/);
    return m ? m[1] : c.type;
  }
  if (c.kind === "lut" || c.kind === "carry") return "";
  return c.type.length <= 14 ? c.type : "";
}

/** The block of a cell inside its layout node: the node without the room for its tags. */
export function cellBody(vi: SchematicViewInput, nd: NodeOut, x: number, y: number): { x: number; y: number; w: number; h: number } {
  const m = vi.margins.get(nd.id);
  return { x: x + (m?.w ?? 0), y, w: nd.width - (m?.w ?? 0) - (m?.e ?? 0), h: nd.height };
}

/**
 * All labels of a schematic drawing, placed. In order of rank: the texts inside the blocks
 * (titles first), the tags at pins, the names on net stubs, the widths on buses, the source lines
 * under the cells.
 */
export function schematicLabels(s: Schematic, vi: SchematicViewInput, view: ViewOutput, lay: LayoutResult, edge: (id: string) => EdgeInfo): SchematicLabels {
  const P = new LabelPlacer();
  const short = shortNames(s);
  const oneFile = new Set(s.cells.flatMap((c) => (c.src[0] ? [c.src[0].file] : []))).size <= 1;
  type Pass = "blocks" | "tags" | "nets" | "widths" | "lines";

  const cell = (c: SchCell, nd: NodeOut, x: number, y: number, pass: Pass) => {
    const b = cellBody(vi, nd, x, y);
    const id = nd.id;
    if (pass === "blocks") {
      P.block(id, { x0: b.x, y0: b.y, x1: b.x + b.w, y1: b.y + b.h });
      if (c.kind === "port") {
        const wdt = c.ports[0]?.width ?? 1;
        P.put(id, "blk-title", cut(c.name, Math.floor((b.w - 20) / 6.5)) + (wdt > 1 ? ` [${wdt}]` : ""), [{ x: b.x + b.w / 2 + (c.portDir === "in" ? -4 : 4), y: b.y + b.h / 2 + 4, anchor: "middle" }], { fixed: true });
        return;
      }
      P.put(id, "blk-title", c.title, [{ x: b.x + b.w / 2, y: b.y + (c.kind === "mux" ? 14 : 10), anchor: "middle" }], { fixed: true });
      for (const [pid, p] of Object.entries(nd.ports)) {
        const sp = c.ports.find((q) => q.name === pid);
        if (!sp) continue;
        if (p.side === "W") {
          if (c.kind !== "gate") P.put(id, "pin", pid, [{ x: b.x + (sp.clock ? 8 : 3), y: p.y + y - nd.y + 3, anchor: "start" }]);
        } else if (c.kind !== "gate" && c.kind !== "mux") P.put(id, "pin", pid, [{ x: b.x + b.w - 3, y: p.y + y - nd.y + 3, anchor: "end" }]);
      }
      if (c.kind !== "mux") {
        const sub = cut(subLabel(c), Math.floor(b.w / 5.2));
        const yy = b.y + b.h - 4;
        P.put(id, "blk-sub", sub, [{ x: b.x + b.w / 2, y: yy, anchor: "middle" }, { x: b.x + b.w - 3, y: yy, anchor: "end" }, { x: b.x + 3, y: yy, anchor: "start" }]);
      }
    } else if (pass === "tags" && c.kind !== "port") {
      for (const [pid, p] of Object.entries(nd.ports)) {
        const t = vi.tags.get(c.id + "." + pid);
        if (!t) continue;
        const py = p.y + y - nd.y - 3;
        const l = P.put(id, "tag", t.text, [p.side === "W" ? { x: b.x - 3, y: py, anchor: "end" } : { x: b.x + b.w + 3, y: py, anchor: "start" }], { min: 3 });
        if (l) l.full = t.full;
      }
    } else if (pass === "lines" && c.kind !== "port" && c.src[0]) {
      const s0 = c.src[0];
      const text = `${oneFile ? "" : s0.file.replace(/^.*[\\/]/, "")}:${s0.line}${c.srcInferred ? "~" : ""}`;
      const l = P.put(id, "srcl", text, [{ x: b.x, y: b.y + b.h + 10, anchor: "start" }]);
      if (l) l.full = `${s0.file}:${s0.line}`;
    }
  };

  const group = (ref: string, nd: NodeOut, x: number, y: number, expanded: boolean, leafCount: number) => {
    const id = nd.id;
    const lbl = vi.groupLabels.get(ref);
    const title = lbl?.title ?? ref;
    const summary = `${leafCount} cells` + (lbl?.summary ? `: ${lbl.summary}` : "");
    if (expanded) {
      P.block(id, { x0: x, y0: y, x1: x + nd.width, y1: y + O.compoundHeader - 8 });
      P.put(id, "grp-tog", "−", [{ x: x + 8, y: y + 16, anchor: "start" }], { fixed: true, role: "toggle" });
      const room = Math.floor((nd.width - 30) / 6.6);
      const t = P.put(id, "grp-t", cut(title, Math.max(2, room)), [{ x: x + 22, y: y + 16, anchor: "start" }], { fixed: true });
      // the statement, then the cell counts, as far as the header has room
      let at = x + 22 + (t?.text.length ?? 0) * 6.6 + 10;
      const codeRoom = Math.floor((x + nd.width - 6 - at) / 6.1);
      const code = cut(lbl?.text ?? "", Math.min(TEXT_CHARS + 12, codeRoom));
      if (codeRoom >= 6 && code) {
        P.put(id, "grp-code", code, [{ x: at, y: y + 16, anchor: "start" }], { min: 6 });
        at += code.length * 6.1 + 12;
      }
      const sumRoom = Math.floor((x + nd.width - 6 - at) / 5.2);
      if (sumRoom >= 12) P.put(id, "grp-s", cut(summary, sumRoom), [{ x: at, y: y + 16, anchor: "start" }], { min: 8 });
    } else if (lbl?.array) {
      P.block(id, { x0: x, y0: y - 4, x1: x + nd.width, y1: y + nd.height });
      const cx = x + (nd.width - 4) / 2;
      P.put(id, "blk-title", title, [{ x: cx, y: y + 13, anchor: "middle" }], { fixed: true });
      // "a_q.D": the pin D of the cells of a_q; only the signal is shortened
      const name = lbl.summary.split(".").map((part, i) => (i === 0 ? short(part) : part)).join(".");
      const l = P.put(id, "blk-sub", cut(name, Math.floor(nd.width / 5.6)), [{ x: cx, y: y + nd.height - 6, anchor: "middle" }]);
      if (l) l.full = lbl.summary;
    } else {
      P.block(id, { x0: x, y0: y, x1: x + nd.width, y1: y + nd.height });
      P.put(id, "grp-tog", "+", [{ x: x + 10, y: y + 18, anchor: "start" }], { fixed: true, role: "toggle" });
      const t = P.put(id, "blk-title", cut(title, Math.floor((nd.width - 30) / 6.6)), [{ x: x + 22, y: y + 18, anchor: "start" }], { fixed: true });
      // the Python statement the block implements
      const at = x + 22 + (t?.text.length ?? 0) * 6.6 + 10;
      const room = Math.floor((x + nd.width - 6 - at) / 6.1);
      if (lbl?.text && room >= 4) P.put(id, "blk-code", cut(lbl.text, Math.min(TEXT_CHARS, room)), [{ x: at, y: y + 18, anchor: "start" }], { min: 4 });
      // cell counts by type, in two lines
      const chars = Math.floor((nd.width - 16) / 5.4);
      P.put(id, "blk-sub", cut(`${leafCount} cells`, chars), [{ x: x + 10, y: y + 34, anchor: "start" }]);
      P.put(id, "blk-sub", cut(summary.split(": ").pop()!, chars), [{ x: x + 10, y: y + 47, anchor: "start" }]);
    }
  };

  const visit = (g: LGraphIn, r: LayoutResult, ox: number, oy: number, pass: Pass): void => {
    if (pass === "nets" || pass === "widths") {
      const seen = new Set<string>();
      for (const e of g.edges) {
        const out = r.edges[e.id];
        if (!out) continue;
        const info = edge(e.id);
        const cls = info.crit ? " crit" : "";
        const id = "e:" + e.id;
        if (out.labelled && out.targetStub) {
          if (pass !== "nets") continue;
          // a named stub at each end instead of a long wire
          const name = short(info.net) + (info.width > 1 ? ` [${info.width}]` : "");
          const t = out.targetStub;
          const key = e.from + "." + e.fromPort;
          if (!seen.has(key)) {
            seen.add(key);
            const dir = out.points[1][0] >= out.points[0][0] ? 1 : -1;
            const a = P.put(id, "nlabel" + cls, `${name} ▸`, [{ x: out.points[1][0] + ox + 3 * dir, y: out.points[1][1] + oy + 3, anchor: dir > 0 ? "start" : "end" }], { min: 5 });
            if (a) a.full = info.net;
          }
          const dir = t[0][0] <= t[1][0] ? -1 : 1;
          const b = P.put(id, "nlabel" + cls, `▸ ${name}`, [{ x: t[0][0] + ox + 3 * dir, y: t[0][1] + oy + 3, anchor: dir < 0 ? "end" : "start" }], { min: 5 });
          if (b) b.full = info.net;
        } else if (pass === "widths" && info.width > 1 && out.points.length >= 2 && !out.stacked) {
          // the width of a bus, once per driving pin: at its start, else at this wire's end
          const key = e.from + "." + e.fromPort + "/" + info.width;
          if (seen.has(key)) continue;
          seen.add(key);
          const pts = out.points, n = pts.length;
          const [p0, p1] = pts, q0 = pts[n - 1], q1 = pts[n - 2];
          const spots: Spot[] = [
            { x: Math.min(p0[0], p1[0]) + ox + 6, y: p0[1] + oy - 3, anchor: "start" },
            { x: Math.max(q0[0], q1[0]) + ox - 6, y: q0[1] + oy - 3, anchor: "end" },
            { x: Math.min(p0[0], p1[0]) + ox + 6, y: p0[1] + oy + 10, anchor: "start" },
          ];
          P.put(id, "wlabel" + cls, String(info.width), p0[1] === p1[1] ? spots : spots.slice(1, 2));
        }
      }
    }
    for (const n of g.nodes) {
      const nd = r.nodes[n.id];
      const info = view.nodeInfo.get(n.id);
      if (!nd || !info) continue;
      const x = nd.x + ox, y = nd.y + oy;
      if (info.kind === "leaf") cell(s.cellById.get(nd.id)!, nd, x, y, pass);
      else if (info.kind === "group") {
        if (pass === "blocks") group(info.ref, nd, x, y, info.expanded, info.leafCount);
        if (info.expanded && nd.child && n.child) visit(n.child, nd.child, x + O.compoundPad, y + O.compoundHeader, pass);
      }
    }
  };
  for (const pass of ["blocks", "tags", "nets", "widths", "lines"] as Pass[]) visit(view.graph, lay, 0, 0, pass);
  const byOwner = new Map<string, Label[]>();
  for (const l of P.labels) {
    const list = byOwner.get(l.owner);
    if (list) list.push(l);
    else byOwner.set(l.owner, [l]);
  }
  return { labels: P.labels, byOwner, blocks: P.blocks, hidden: P.hidden };
}
