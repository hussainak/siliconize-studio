// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hussain Khan and contributors

/**
 * Yosys `write_json` netlists to a schematic model: typed cells, bus edges between cell ports,
 * global nets (clocks, resets, high fanout) as labels, source references, and the instance
 * hierarchy flattened into groups (so modules can be collapsed and expanded).
 */

import { CellKind, classifyCell, detectFamily, Family, isClockPort, isStateKind } from "./celltypes";
import { applySourceMap, PathLevel, SourceMapData } from "./source";

export interface SrcRef {
  file: string;
  line: number;
  col?: number;
  endLine?: number;
  endCol?: number;
}

export interface SchPort {
  name: string;
  dir: "in" | "out";
  width: number;
  clock: boolean;
  /** Label for a port driven only by constants ("0", "1", "x") or by a global net. */
  tag?: string;
  /** Bits of the port (folded net ids "b..." or constants). */
  bits?: string[];
}

export interface SchCell {
  id: string;
  name: string;
  type: string;
  kind: CellKind | "port";
  family: Family;
  title: string;
  ports: SchPort[];
  src: SrcRef[];
  /** The source line was inferred from the cell's neighbours (the cell has no src attribute). */
  srcInferred: boolean;
  /** With a source map: `src` holds the Python lines (innermost first) and `vsrc` the Verilog ones. */
  vsrc?: SrcRef[];
  /** With a source map: the cell's place in the Python source (loop, statement, line in a called function). */
  path?: PathLevel[];
  /** With a source map: the generated Verilog statement the cell implements ("name@line"). */
  unit?: string;
  /** Named signals (inside the cell's module) on the cell's outputs. */
  drives: string[];
  params: Record<string, string>;
  /** Instance path of the module the cell sits in ("" for the top module). */
  inst: string;
  /** Top-level port cells: direction of the module port. */
  portDir?: "in" | "out";
  hidden: boolean;
}

export interface SchEdge {
  id: string;
  from: string;
  fromPort: string;
  to: string;
  toPort: string;
  width: number;
  net: string;
}

export interface SchInstance {
  path: string;
  name: string;
  module: string;
  parent: string;
  src: SrcRef[];
}

export interface SchGlobal {
  net: string;
  driver: string;
  fanout: number;
}

export interface Schematic {
  top: string;
  family: Family;
  cells: SchCell[];
  edges: SchEdge[];
  instances: SchInstance[];
  globals: SchGlobal[];
  cellById: Map<string, SchCell>;
  /** Public multi-bit nets (signal vectors), as folded bit ids. */
  vectors: { name: string; bits: string[]; top: boolean }[];
  /** Driving cell pin of each bit. */
  driverOf: Map<string, { cell: string; port: string }>;
  netName: Map<string, string>;
  /** Number of I/O and clock buffers folded into nets. */
  folded: number;
}

interface YModule {
  attributes?: Record<string, unknown>;
  ports: Record<string, { direction: string; bits: (number | string)[] }>;
  cells: Record<string, {
    type: string;
    hide_name?: number;
    parameters?: Record<string, string>;
    attributes?: Record<string, unknown>;
    port_directions?: Record<string, string>;
    connections: Record<string, (number | string)[]>;
  }>;
  netnames: Record<string, { bits: (number | string)[]; hide_name?: number; attributes?: Record<string, unknown> }>;
}

export interface YosysJson {
  creator?: string;
  modules: Record<string, YModule>;
}

const SRC_RE = /^(.*?):(\d+)(?:\.(\d+))?(?:-(\d+)(?:\.(\d+))?)?$/;

export function parseSrc(src: unknown): SrcRef[] {
  if (typeof src !== "string" || !src) return [];
  const out: SrcRef[] = [];
  for (const part of src.split("|")) {
    const m = part.match(SRC_RE);
    if (!m || m[1].startsWith("/")) continue; // techmap library ranges are absolute paths
    out.push({
      file: m[1],
      line: +m[2],
      col: m[3] !== undefined ? +m[3] - 1 : undefined,
      endLine: m[4] !== undefined ? +m[4] : undefined,
      endCol: m[5] !== undefined ? +m[5] - 1 : undefined,
    });
  }
  return out;
}

const truthy = (v: unknown) => v !== undefined && v !== null && String(v).replace(/0/g, "") !== "";

/** The top module: the one marked top, else the one no other module instantiates. */
export function findTop(j: YosysJson): string {
  const names = Object.keys(j.modules);
  const marked = names.find((n) => truthy(j.modules[n].attributes?.top));
  if (marked) return marked;
  const used = new Set<string>();
  for (const m of Object.values(j.modules)) for (const c of Object.values(m.cells)) used.add(c.type);
  const free = names.filter((n) => !used.has(n) && !truthy(j.modules[n].attributes?.blackbox));
  if (!free.length) throw new Error("netlist has no top module");
  return free[0];
}

export interface BuildOptions {
  /** A driver feeding more than this many cells is drawn as a label, not a wire. */
  globalFanout?: number;
  family?: Family;
  /** Python source of the generated Verilog: cells then carry Python lines and a source path. */
  source?: SourceMapData;
}

export function buildSchematic(j: YosysJson, opts: BuildOptions = {}): Schematic {
  const top = findTop(j);
  const allTypes = new Set<string>();
  for (const m of Object.values(j.modules)) for (const c of Object.values(m.cells)) allTypes.add(c.type);
  const family = opts.family ?? detectFamily(allTypes);
  const cells: SchCell[] = [];
  const instances: SchInstance[] = [];
  // Global bit space: "b<n>" ids; constants stay "0"/"1"/"x"/"z".
  type Bit = string;
  const drivers = new Map<Bit, { cell: string; port: string }[]>();
  const sinks = new Map<Bit, { cell: string; port: string; idx: number }[]>();
  const cellBits = new Map<string, Map<string, Bit[]>>(); // cell id -> port -> bits
  const bitsOf = (cell: string, port: string): Bit[] | undefined => cellBits.get(cell)?.get(port);
  const netName = new Map<Bit, string>();
  const netSrc = new Map<Bit, SrcRef[]>();
  let fresh = 0;
  // I/O and clock buffers are folded into the nets they connect (union-find over bits)
  const parent = new Map<Bit, Bit>();
  const find = (b: Bit): Bit => {
    let r = b;
    while (parent.has(r)) r = parent.get(r)!;
    while (parent.has(b)) {
      const nx = parent.get(b)!;
      parent.set(b, r);
      b = nx;
    }
    return r;
  };
  const union = (a: Bit, b: Bit) => {
    if (!a.startsWith("b") || !b.startsWith("b")) return;
    const ra = find(a), rb = find(b);
    if (ra !== rb) parent.set(rb, ra);
  };
  const pending: [string, string, "in" | "out", Bit[]][] = [];
  const rawNames: [Bit, string, boolean, SrcRef[], string][] = [];
  const rawVectors: { name: string; bits: Bit[]; top: boolean }[] = [];
  let folded = 0;

  const addCellPort = (cid: string, port: string, dir: "in" | "out", bits: Bit[]) => {
    let pb = cellBits.get(cid);
    if (!pb) cellBits.set(cid, (pb = new Map()));
    pb.set(port, bits);
    bits.forEach((b, i) => {
      if (!b.startsWith("b")) return;
      if (dir === "out") {
        if (!drivers.has(b)) drivers.set(b, []);
        drivers.get(b)!.push({ cell: cid, port });
      } else {
        if (!sinks.has(b)) sinks.set(b, []);
        sinks.get(b)!.push({ cell: cid, port, idx: i });
      }
    });
  };

  const walk = (modName: string, inst: string, bitMap: Map<number, Bit>) => {
    const m = j.modules[modName];
    const prefix = inst ? inst + "/" : "";
    const mapBit = (b: number | string): Bit => {
      if (typeof b === "string") return b;
      let g = bitMap.get(b);
      if (!g) {
        g = inst ? `b_${fresh++}` : `b${b}`;
        bitMap.set(b, g);
      }
      return g;
    };
    // names of nets (resolved after the buffers are folded)
    for (const [nn, n] of Object.entries(m.netnames)) {
      const s = parseSrc(n.attributes?.src);
      const pub = !nn.includes("$") && !n.hide_name;
      const bits = n.bits.map(mapBit);
      bits.forEach((gb, i) => {
        if (gb.startsWith("b")) rawNames.push([gb, prefix + nn + (n.bits.length > 1 ? `[${i}]` : ""), pub, s, nn]);
      });
      if (pub && bits.length > 1) rawVectors.push({ name: prefix + nn, bits, top: !inst && !!m.ports[nn] });
    }
    if (!inst) {
      for (const [pn, p] of Object.entries(m.ports)) {
        const dir = p.direction === "output" ? "out" : "in";
        const cid = "port:" + pn;
        const bits = p.bits.map(mapBit);
        cells.push({
          id: cid, name: pn, type: "$port", kind: "port", family, title: pn,
          ports: [{ name: dir === "in" ? "out" : "in", dir: dir === "in" ? "out" : "in", width: bits.length, clock: false }],
          src: parseSrc(m.netnames[pn]?.attributes?.src), srcInferred: false, params: {}, inst: "", portDir: dir, hidden: false, drives: [],
        });
        pending.push([cid, dir === "in" ? "out" : "in", dir === "in" ? "out" : "in", bits]);
      }
    }
    for (const [cn, c] of Object.entries(m.cells)) {
      if (c.type === "$scopeinfo") continue;
      const sub = j.modules[c.type];
      if (sub && !truthy(sub.attributes?.blackbox)) {
        // module instance: map the sub-module's port bits to ours, then recurse
        const path = prefix + cn;
        instances.push({ path, name: cn, module: c.type, parent: inst, src: parseSrc(c.attributes?.src) });
        const subMap = new Map<number, Bit>();
        for (const [pn, p] of Object.entries(sub.ports)) {
          const outer = c.connections[pn] ?? [];
          p.bits.forEach((b, i) => {
            if (typeof b === "number" && outer[i] !== undefined) subMap.set(b, mapBit(outer[i]));
          });
        }
        walk(c.type, path, subMap);
        continue;
      }
      const cls = classifyCell(c.type, family);
      if (isFoldedBuffer(cls.kind, c.type)) {
        // a buffer between a pad (or clock) and the fabric: its data pins are one net
        const data = Object.entries(c.connections).filter(([pn]) => !BUFFER_CONTROL.test(pn)).flatMap(([, bs]) => bs.map(mapBit));
        const live = data.filter((b) => b.startsWith("b"));
        for (let i = 1; i < live.length; i++) union(live[0], live[i]);
        folded++;
        continue;
      }
      const cid = prefix + cn;
      const ports: SchPort[] = [];
      for (const [pn, bitsRaw] of Object.entries(c.connections)) {
        const d = c.port_directions?.[pn] ?? guessDir(pn);
        const dir = d === "output" ? "out" : "in";
        const bits = bitsRaw.map(mapBit);
        ports.push({ name: pn, dir, width: bits.length, clock: dir === "in" && isClockPort(cls.kind, pn) });
        pending.push([cid, pn, dir, bits]);
      }
      cells.push({
        id: cid, name: cn, type: c.type, kind: cls.kind, family: cls.family, title: cls.title, ports,
        src: parseSrc(c.attributes?.src), srcInferred: false, params: c.parameters ?? {}, inst, hidden: !!c.hide_name, drives: [],
      });
    }
  };
  walk(top, "", new Map());
  for (const [cid, pn, dir, bits] of pending) addCellPort(cid, pn, dir, bits.map(find));
  // net names per folded net: public before generated, top-level before nested, then shorter
  const rank = (name: string, pub: boolean) => (pub ? 0 : 2) + (name.includes("/") ? 1 : 0);
  const best = new Map<Bit, [string, number]>();
  const localNames = new Map<Bit, string[]>();
  for (const [raw, name, pub, src, local] of rawNames) {
    const b = find(raw);
    if (pub) {
      const l = localNames.get(b);
      if (!l) localNames.set(b, [local]);
      else if (!l.includes(local)) l.push(local);
    }
    const r = rank(name, pub);
    const cur = best.get(b);
    if (!cur || r < cur[1] || (r === cur[1] && name.length < cur[0].length)) best.set(b, [name, r]);
    if (src.length && !netSrc.has(b)) netSrc.set(b, src);
  }
  for (const [b, [name]] of best) netName.set(b, name);
  const vectors = rawVectors.map((v) => ({ name: v.name, bits: v.bits.map(find), top: v.top }));
  const driverOf = new Map<Bit, { cell: string; port: string }>();
  for (const [b, ds] of drivers) driverOf.set(b, ds[0]);

  const cellById = new Map(cells.map((c) => [c.id, c]));
  // Constant-only input ports get a tag.
  for (const c of cells) {
    for (const p of c.ports) {
      if (p.dir !== "in") continue;
      const bits = bitsOf(c.id, p.name) ?? [];
      if (bits.length && bits.every((b) => !b.startsWith("b"))) p.tag = bits.length === 1 ? bits[0] : `${bits.length}'b${[...bits].reverse().join("")}`;
    }
  }
  // Edges: per (driver port, sink port), with the number of bits they share.
  const edgeAcc = new Map<string, SchEdge>();
  const fanout = new Map<string, Set<string>>(); // driver endpoint -> sink cells
  const drivesClock = new Set<string>();
  // short numeric keys: cell names of flattened netlists are long
  const cellNo = new Map(cells.map((c, i) => [c.id, i]));
  const clockPorts = new Set<string>();
  cells.forEach((c, i) => c.ports.forEach((p) => p.clock && clockPorts.add(i + "." + p.name)));
  for (const [b, ss] of sinks) {
    const ds = drivers.get(b);
    if (!ds) continue;
    const d = ds[0];
    const dk = d.cell + "." + d.port;
    const dn = cellNo.get(d.cell) + "." + d.port;
    let fo = fanout.get(dk);
    if (!fo) fanout.set(dk, (fo = new Set()));
    for (const s of ss) {
      if (s.cell === d.cell && cellById.get(s.cell)?.kind === "port") continue;
      fo.add(s.cell);
      const sk = cellNo.get(s.cell) + "." + s.port;
      if (clockPorts.has(sk)) drivesClock.add(dk);
      const k = dn + ">" + sk;
      let e = edgeAcc.get(k);
      if (!e) {
        e = { id: "", from: d.cell, fromPort: d.port, to: s.cell, toPort: s.port, width: 0, net: netName.get(b) ?? b };
        edgeAcc.set(k, e);
      }
      e.width++;
    }
  }
  // reset nets: drive the set/reset pins of several flip-flops, or carry a reset name
  const drivesReset = new Map<string, number>();
  for (const e of edgeAcc.values()) {
    const sc = cellById.get(e.to)!;
    if (sc.kind === "ff" && RESET_PIN.test(e.toPort)) {
      const dk = e.from + "." + e.fromPort;
      drivesReset.set(dk, (drivesReset.get(dk) ?? 0) + 1);
    }
  }
  const limit = opts.globalFanout ?? 32;
  const globals: SchGlobal[] = [];
  const globalSet = new Set<string>();
  for (const [dk, s] of fanout) {
    const [dc] = splitKey(dk);
    const named = RESET_NAME.test(dc.replace(/^port:/, "")) && s.size > 1;
    if (s.size > limit || drivesClock.has(dk) || (drivesReset.get(dk) ?? 0) > 2 || named) {
      globalSet.add(dk);
      const [cell, port] = splitKey(dk);
      const bits = bitsOf(cell, port) ?? [];
      const net = baseName(netName.get(bits[0]) ?? dk);
      globals.push({ net, driver: cell, fanout: s.size });
      // the driver end of a label: a tag on the output pin (a module input port is its own label)
      const dcell = cellById.get(cell);
      const dp = dcell?.ports.find((q) => q.name === port);
      if (dp && dcell!.kind !== "port") dp.tag = net;
    }
  }
  const edges: SchEdge[] = [];
  let n = 0;
  for (const e of edgeAcc.values()) {
    const dk = e.from + "." + e.fromPort;
    if (globalSet.has(dk)) {
      const sc = cellById.get(e.to)!;
      const p = sc.ports.find((q) => q.name === e.toPort);
      if (p && !p.tag) p.tag = baseName(e.net);
      continue;
    }
    e.id = "w" + n++;
    e.net = e.width > 1 ? baseName(e.net) : e.net;
    edges.push(e);
  }
  // Source lines for cells without their own: from their output nets, then from neighbours.
  for (const c of cells) {
    if (c.src.length || c.kind === "port") continue;
    for (const p of c.ports) {
      if (p.dir !== "out") continue;
      for (const b of bitsOf(c.id, p.name) ?? []) {
        const s = netSrc.get(b);
        if (s) {
          c.src = s;
          c.srcInferred = true;
          break;
        }
      }
      if (c.src.length) break;
    }
  }
  const outEdges = new Map<string, SchEdge[]>(), inEdges = new Map<string, SchEdge[]>();
  for (const e of edges) {
    if (!outEdges.has(e.from)) outEdges.set(e.from, []);
    outEdges.get(e.from)!.push(e);
    if (!inEdges.has(e.to)) inEdges.set(e.to, []);
    inEdges.get(e.to)!.push(e);
  }
  for (let pass = 0; pass < 4; pass++) {
    let changed = false;
    for (const c of cells) {
      if (c.src.length || c.kind === "port") continue;
      const cand = [...(outEdges.get(c.id) ?? []).map((e) => e.to), ...(inEdges.get(c.id) ?? []).map((e) => e.from)];
      for (const o of cand) {
        const oc = cellById.get(o)!;
        if (oc.src.length && oc.kind !== "port") {
          c.src = oc.src;
          c.srcInferred = true;
          changed = true;
          break;
        }
      }
    }
    if (!changed) break;
  }
  for (const c of cells) {
    const names = new Set<string>();
    for (const p of c.ports) {
      p.bits = bitsOf(c.id, p.name);
      if (p.dir === "out" && c.kind !== "port") for (const b of p.bits ?? []) for (const nm of localNames.get(b) ?? []) names.add(nm);
    }
    c.drives = [...names];
  }
  if (opts.source) applySourceMap(cells, edges, opts.source);
  return { top, family, cells, edges, instances, globals, cellById, vectors, driverOf, netName, folded };
}

/** Pad and clock buffers: folded into the port or net they buffer, never drawn as cells. */
export function isFoldedBuffer(kind: string, type: string): boolean {
  return kind === "io" || /^(SB_GB|BUFG\w*|BUFH\w*|BUFR|BUFIO|DCC|DCCA)$/.test(type);
}
const BUFFER_CONTROL = /^(OUTPUT_ENABLE|OE|OEN|T|TRI|CLOCK_ENABLE|INPUT_CLK|OUTPUT_CLK|LATCH_INPUT_VALUE|CE|CEN)$/;
const RESET_PIN = /^(R|S|SR|CLR|PRE|RST|RESET|SET|LSR)$/;
const RESET_NAME = /(^|[._/])(a?s?rst|reset)(_?n)?$/i;

function splitKey(k: string): [string, string] {
  const i = k.lastIndexOf(".");
  return [k.slice(0, i), k.slice(i + 1)];
}

function baseName(n: string): string {
  return n.replace(/\[\d+\]$/, "");
}

const OUT_PORTS = new Set(["O", "Q", "Y", "Z", "CO", "COUT", "S0", "S1", "P", "DO", "DOUT", "RDATA", "F", "SUM", "LO"]);

function guessDir(port: string): string {
  return OUT_PORTS.has(port) || /^(DO|RDATA|DOA|DOB|P)\d*$/.test(port) ? "output" : "input";
}

/** The first source reference of a cell, as "file:line". */
export function srcKey(c: SchCell): string | undefined {
  const s = c.src[0];
  return s ? `${s.file}:${s.line}` : undefined;
}

export { isStateKind };
