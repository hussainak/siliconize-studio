// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hussain Khan and contributors

/** Placement results (nextpnr, or the fit model's labelled estimate) to a tile grid with a heat map. */

import { TimingData } from "./timing";
import { SrcRef } from "./yosys";

export type TileType = "logic" | "ram" | "dsp" | "io" | "ipcon" | "empty";
export const TILE_TYPES: TileType[] = ["logic", "ram", "dsp", "io", "ipcon", "empty"];

export interface PlacedCell {
  name: string;
  type: string;
  kind?: string;
  x: number;
  y: number;
  z?: number;
  refs?: SrcRef[];
}

export interface PlacementData {
  kind: "placed" | "estimate";
  /** What made it: the placer's name, or the source of an estimate. */
  placer?: string;
  top?: string;
  /** What was placed: "board", the design inside the board's wrapper (what is built and loaded), or "design", the design alone. */
  scope?: "board" | "design";
  /** The placer's own timing of the placed design. */
  timing?: TimingData | null;
  device: {
    name?: string;
    family?: string;
    cols: number;
    rows: number;
    lcPerTile?: number;
    lutsPerTile?: number;
    tiles?: ([number, number, string] | { x: number; y: number; type: string })[];
    columns?: { x: number; type: string }[];
    ioRing?: boolean;
  };
  cells?: PlacedCell[];
  /** [used, available] per resource (null: not known); `raw` is the placer's own breakdown by cell type. */
  utilization?: Record<string, [number, number] | null | Record<string, [number, number]>>;
  critical?: { cells?: string[]; locs?: [number, number][]; delayNs?: number; fmaxMHz?: number | null; source?: string } | null;
}

export interface DeviceModel {
  kind: "placed" | "estimate";
  name: string;
  cols: number;
  rows: number;
  /** Tile type index (into TILE_TYPES) per tile, row-major: y * cols + x. */
  type: Uint8Array;
  /** Occupancy 0..1 per tile. */
  heat: Float32Array;
  cells: Map<number, PlacedCell[]>;
  capacity: number;
  critical: [number, number][];
  utilization: [string, number, number][];
}

/** A utilization entry as [used, available], or undefined for anything else (null, the `raw` breakdown). */
function usedOf(v: unknown): [number, number] | undefined {
  return Array.isArray(v) && v.length === 2 && v.every((n) => typeof n === "number" && Number.isFinite(n)) ? (v as [number, number]) : undefined;
}

const typeIndex = (t: string): number => {
  const i = TILE_TYPES.indexOf(t as TileType);
  return i >= 0 ? i : TILE_TYPES.indexOf("empty");
};

export function buildDevice(p: PlacementData): DeviceModel {
  const { cols, rows } = p.device;
  const type = new Uint8Array(cols * rows).fill(typeIndex("empty"));
  const heat = new Float32Array(cols * rows);
  const cells = new Map<number, PlacedCell[]>();
  const capacity = p.device.lcPerTile ?? p.device.lutsPerTile ?? 8;
  const tiles = p.device.tiles ?? [];
  if (tiles.length) {
    for (const t of tiles) {
      const [x, y, ty] = Array.isArray(t) ? t : [t.x, t.y, t.type];
      if (x >= 0 && y >= 0 && x < cols && y < rows) type[y * cols + x] = typeIndex(ty);
    }
  } else {
    // generic floor plan: IO ring, the listed RAM/DSP columns, logic elsewhere
    for (let y = 0; y < rows; y++) {
      for (let x = 0; x < cols; x++) {
        const ring = p.device.ioRing !== false && (x === 0 || y === 0 || x === cols - 1 || y === rows - 1);
        type[y * cols + x] = typeIndex(ring ? "io" : "logic");
      }
    }
    for (const c of p.device.columns ?? []) {
      for (let y = 1; y < rows - 1; y++) if (c.x > 0 && c.x < cols - 1) type[y * cols + c.x] = typeIndex(c.type);
    }
  }
  if (p.kind === "placed") {
    for (const c of p.cells ?? []) {
      if (c.x < 0 || c.y < 0 || c.x >= cols || c.y >= rows) continue;
      const i = c.y * cols + c.x;
      if (!cells.has(i)) cells.set(i, []);
      cells.get(i)!.push(c);
    }
    for (const [i, cs] of cells) {
      const t = TILE_TYPES[type[i]];
      heat[i] = t === "logic" ? Math.min(1, cs.length / capacity) : 1;
    }
  } else {
    // packed estimate: the used fraction of each resource fills its tiles from the centre outwards
    const fill = (tt: TileType, frac: number) => {
      const idx: number[] = [];
      for (let i = 0; i < type.length; i++) if (TILE_TYPES[type[i]] === tt) idx.push(i);
      const cx = (cols - 1) / 2, cy = (rows - 1) / 2;
      idx.sort((a, b) => dist(a) - dist(b) || a - b);
      function dist(i: number) {
        // a packed rectangle around the centre (the placer's tendency), scaled to the die's aspect
        const x = i % cols, y = Math.floor(i / cols);
        return Math.max(Math.abs(x - cx) / cols, Math.abs(y - cy) / rows);
      }
      let left = Math.min(1, Math.max(0, frac)) * idx.length;
      for (const i of idx) {
        if (left <= 0) break;
        heat[i] = Math.min(1, left);
        left -= 1;
      }
    };
    const frac = (k: string) => {
      const v = usedOf(p.utilization?.[k]);
      return v ? v[0] / Math.max(1, v[1]) : 0;
    };
    fill("logic", Math.max(frac("luts"), frac("lcs")));
    fill("dsp", frac("dsp"));
    fill("ram", frac("bram"));
    fill("io", frac("io"));
  }
  const critical: [number, number][] = (p.critical?.locs ?? []).filter((l) => Array.isArray(l) && l.length === 2) as [number, number][];
  const NAMES: Record<string, string> = { luts: "LUT", ffs: "FF", lcs: "Logic cells", carry: "Carry", dsp: "DSP", bram: "Block RAM", io: "I/O" };
  const utilization: [string, number, number][] = [];
  for (const [k, v] of Object.entries(p.utilization ?? {})) {
    const pair = usedOf(v);
    if (pair) utilization.push([NAMES[k] ?? k, pair[0], pair[1]]);
  }
  return { kind: p.kind, name: p.device.name ?? "device", cols, rows, type, heat, cells, capacity, critical, utilization };
}
