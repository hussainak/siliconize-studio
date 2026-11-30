// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hussain Khan and contributors

/** Device grid view (canvas): tiles by type, utilization heat map, placed cells, critical path. */

import { buildDevice, DeviceModel, PlacementData, TILE_TYPES } from "../model/device";
import { canvasSize, clampZoom, MAX_ZOOM, tooNarrow } from "../model/viewport";
import { cssVar, html, tooltip } from "./dom";
import { ViewCallbacks } from "./schematic";

const KIND_VAR: Record<string, string> = {
  lut: "--k-lut", "lut+ff": "--k-ff", ff: "--k-ff", carry: "--k-carry", dsp: "--k-dsp", ram: "--k-ram",
  io: "--blue", global: "--k-clock", other: "--k-other",
};
const TILE_VAR: Record<string, string> = { logic: "--fg", ram: "--k-ram", dsp: "--k-dsp", io: "--blue", ipcon: "--muted", empty: "--muted" };

export class DeviceView {
  private canvas: HTMLCanvasElement;
  private legend: HTMLDivElement;
  private banner: HTMLDivElement;
  private m: DeviceModel | null = null;
  private data: PlacementData | null = null;
  private view = { x: 0, y: 0, k: 1 };
  private drag: { x: number; y: number; vx: number; vy: number; moved: boolean } | null = null;
  private colors: Record<string, string> = {};
  private hover = -1;

  constructor(private host: HTMLElement, private cb: ViewCallbacks) {
    this.canvas = html("canvas", { class: "hv-canvas", role: "img", "aria-label": "Device grid" }, host);
    this.legend = html("div", { class: "hv-legend" }, host);
    this.banner = html("div", { class: "hv-banner" }, host);
    this.banner.style.display = "none";
    new ResizeObserver(() => this.draw()).observe(host);
    this.canvas.addEventListener("wheel", (e) => {
      e.preventDefault();
      const r = this.canvas.getBoundingClientRect();
      const f = Math.exp(-e.deltaY * 0.0015);
      const cx = e.clientX - r.left, cy = e.clientY - r.top;
      const k = clampZoom(this.view.k * f, 0.2, MAX_ZOOM);
      const q = k / this.view.k;
      this.view = { x: cx - (cx - this.view.x) * q, y: cy - (cy - this.view.y) * q, k };
      this.draw();
    }, { passive: false });
    this.canvas.addEventListener("pointerdown", (e) => (this.drag = { x: e.clientX, y: e.clientY, vx: this.view.x, vy: this.view.y, moved: false }));
    window.addEventListener("pointermove", (e) => {
      if (this.drag) {
        const dx = e.clientX - this.drag.x, dy = e.clientY - this.drag.y;
        if (Math.abs(dx) + Math.abs(dy) > 3) this.drag.moved = true;
        if (this.drag.moved) {
          this.view = { ...this.view, x: this.drag.vx + dx, y: this.drag.vy + dy };
          this.draw();
        }
      }
    });
    window.addEventListener("pointerup", (e) => {
      const d = this.drag;
      this.drag = null;
      if (d && !d.moved && e.target === this.canvas) this.click(e);
    });
    this.canvas.addEventListener("mousemove", (e) => this.onHover(e));
    this.canvas.addEventListener("mouseleave", () => {
      this.hover = -1;
      tooltip(null);
      this.draw();
    });
  }

  setData(p: PlacementData): void {
    this.data = p;
    this.m = buildDevice(p);
    this.banner.style.display = p.kind === "estimate" ? "" : "none";
    this.banner.textContent = "estimate, not a placement";
    this.refreshTheme();
    this.fit();
    const used = [...this.m.cells.values()].reduce((a, c) => a + c.length, 0);
    const items: { text: string; cls?: string }[] = [
      { text: `${p.top ?? "design"}${p.scope === "board" ? " with its board wrapper" : ""} on ${this.m.name}` },
      { text: p.kind === "placed" ? `${used} placed cells (${p.placer ?? "placer"})` : `packed estimate (${p.placer ?? "fit model"})` },
    ];
    this.cb.status(items);
    this.drawLegend();
  }

  refreshTheme(): void {
    const keys = new Set([...Object.values(KIND_VAR), ...Object.values(TILE_VAR), "--bg", "--fg", "--muted", "--critical", "--orange", "--border", "--select", "--paper", "--grid-minor", "--grid-major"]);
    for (const k of keys) this.colors[k] = cssVar(k, this.host) || "#888";
    this.draw();
  }

  fit(): void {
    if (!this.m) return;
    const r = this.canvas.getBoundingClientRect();
    if (tooNarrow(r.width, r.height)) return;
    const W = r.width, H = r.height;
    const k = clampZoom(Math.min((W - 48) / Math.max(1, this.m.cols), (H - 88) / Math.max(1, this.m.rows)), 0.2, MAX_ZOOM);
    this.view = { x: (W - this.m.cols * k) / 2, y: (H - 40 - this.m.rows * k) / 2, k };
    this.draw();
  }

  zoom(f: number): void {
    const r = this.canvas.getBoundingClientRect();
    const cx = r.width / 2, cy = r.height / 2;
    const k = clampZoom(this.view.k * f, 0.2, MAX_ZOOM);
    const q = k / this.view.k;
    this.view = { x: cx - (cx - this.view.x) * q, y: cy - (cy - this.view.y) * q, k };
    this.draw();
  }

  /** Tile index under a client point (row 0 is drawn at the bottom, as on the die). */
  private tileAt(e: MouseEvent): number {
    if (!this.m) return -1;
    const r = this.canvas.getBoundingClientRect();
    const tx = Math.floor((e.clientX - r.left - this.view.x) / this.view.k);
    const ty = this.m.rows - 1 - Math.floor((e.clientY - r.top - this.view.y) / this.view.k);
    if (tx < 0 || ty < 0 || tx >= this.m.cols || ty >= this.m.rows) return -1;
    return ty * this.m.cols + tx;
  }

  private onHover(e: MouseEvent): void {
    const m = this.m;
    if (!m || this.drag?.moved) return;
    const i = this.tileAt(e);
    if (i !== this.hover) {
      this.hover = i;
      this.draw();
    }
    if (i < 0) return tooltip(null);
    const x = i % m.cols, y = Math.floor(i / m.cols);
    const t = TILE_TYPES[m.type[i]];
    const cs = m.cells.get(i) ?? [];
    const lines = [`X${x} Y${y}  ${t}`];
    if (m.kind === "estimate") lines.push(`estimated occupancy ${(m.heat[i] * 100).toFixed(0)}%`, "(estimate: cells are not individually placed)");
    else {
      if (t === "logic") lines.push(`${cs.length} / ${m.capacity} logic cells`);
      for (const c of cs.slice(0, 8)) lines.push(`${c.kind ?? c.type}  ${shortName(c.name)}${c.refs?.[0] ? `  ${c.refs[0].file}:${c.refs[0].line}` : ""}`);
      if (cs.length > 8) lines.push(`… ${cs.length - 8} more`);
    }
    tooltip(lines.join("\n"), e);
  }

  private click(e: MouseEvent): void {
    const m = this.m;
    if (!m || m.kind === "estimate") return;
    const i = this.tileAt(e);
    const ref = (m.cells.get(i) ?? []).map((c) => c.refs?.[0]).find((r) => r);
    if (ref) this.cb.reveal(ref);
  }

  draw(): void {
    const m = this.m;
    const cv = this.canvas;
    const dpr = window.devicePixelRatio || 1;
    const r = cv.getBoundingClientRect();
    if (tooNarrow(r.width, r.height)) return;
    const cw = canvasSize(r.width, dpr), ch = canvasSize(r.height, dpr);
    if (cv.width !== cw || cv.height !== ch) {
      cv.width = cw;
      cv.height = ch;
    }
    const ctx = cv.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = this.colors["--paper"] ?? this.colors["--bg"] ?? "#fff";
    ctx.fillRect(0, 0, r.width, r.height);
    if (!m) return;
    const k = this.view.k, ox = this.view.x, oy = this.view.y;
    // graph paper aligned with the tiles: a line per tile, a stronger one every 5 tiles
    const paper = (step: number, color: string, alpha: number) => {
      if (alpha <= 0) return;
      ctx.globalAlpha = alpha;
      ctx.strokeStyle = color;
      ctx.lineWidth = 1;
      ctx.beginPath();
      const x0 = ox - Math.ceil(ox / step) * step, y0 = oy - Math.ceil(oy / step) * step;
      for (let x = x0; x <= r.width; x += step) {
        ctx.moveTo(Math.round(x) + 0.5, 0);
        ctx.lineTo(Math.round(x) + 0.5, r.height);
      }
      for (let y = y0; y <= r.height; y += step) {
        ctx.moveTo(0, Math.round(y) + 0.5);
        ctx.lineTo(r.width, Math.round(y) + 0.5);
      }
      ctx.stroke();
      ctx.globalAlpha = 1;
    };
    paper(k, this.colors["--grid-minor"], Math.max(0, Math.min(1, (k - 4) / 6)));
    paper(k * 5, this.colors["--grid-major"], 1);
    const gap = k > 6 ? 1 : 0;
    const C = this.colors;
    for (let y = 0; y < m.rows; y++) {
      for (let x = 0; x < m.cols; x++) {
        const i = y * m.cols + x;
        const t = TILE_TYPES[m.type[i]];
        const px = ox + x * k, py = oy + (m.rows - 1 - y) * k;
        if (t === "empty") continue;
        ctx.globalAlpha = t === "logic" ? 0.07 : t === "ipcon" ? 0.06 : 0.2;
        ctx.fillStyle = C[TILE_VAR[t]];
        ctx.fillRect(px + gap, py + gap, k - 2 * gap, k - 2 * gap);
        if (m.heat[i] > 0) {
          // logic: the utilization heat ramp; RAM, DSP and I/O sites: their own colour, stronger when used
          ctx.globalAlpha = t === "logic" ? 0.15 + 0.75 * m.heat[i] : 0.25 + 0.4 * m.heat[i];
          ctx.fillStyle = t === "logic" ? C["--orange"] : C[TILE_VAR[t]];
          ctx.fillRect(px + gap, py + gap, k - 2 * gap, k - 2 * gap);
        }
        ctx.globalAlpha = 1;
        if (t !== "logic" && k >= 8) {
          ctx.strokeStyle = C[TILE_VAR[t]];
          ctx.lineWidth = 1;
          ctx.strokeRect(px + gap + 0.5, py + gap + 0.5, k - 2 * gap - 1, k - 2 * gap - 1);
        }
        // placed cells: one slot per logic cell (2 x 4 in a logic tile)
        const cs = m.cells.get(i);
        if (cs && k >= 12 && m.kind === "placed") {
          const sw = (k - 4) / 2, sh = (k - 4) / 4;
          for (const c of cs) {
            const z = c.z ?? 0;
            const sx = px + 2 + (t === "logic" ? (z % 2) * sw : 0), sy = py + 2 + (t === "logic" ? (Math.floor(z / 2) % 4) * sh : 0);
            ctx.fillStyle = C[KIND_VAR[c.kind ?? "other"] ?? "--k-other"];
            ctx.fillRect(sx + 0.5, sy + 0.5, (t === "logic" ? sw : k - 4) - 1, (t === "logic" ? sh : k - 4) - 1);
          }
        }
      }
    }
    if (m.kind === "estimate") {
      // hatched overlay: not a placement
      ctx.save();
      ctx.beginPath();
      ctx.rect(ox, oy, m.cols * k, m.rows * k);
      ctx.clip();
      ctx.strokeStyle = C["--muted"];
      ctx.globalAlpha = 0.25;
      ctx.lineWidth = 1;
      const W = m.cols * k, H = m.rows * k;
      for (let d = -H; d < W; d += 10) {
        ctx.beginPath();
        ctx.moveTo(ox + d, oy + H);
        ctx.lineTo(ox + d + H, oy);
        ctx.stroke();
      }
      ctx.restore();
      ctx.globalAlpha = 1;
    }
    // die outline
    ctx.strokeStyle = C["--border"];
    ctx.lineWidth = 1;
    ctx.strokeRect(ox - 0.5, oy - 0.5, m.cols * k + 1, m.rows * k + 1);
    // critical path overlay
    if (m.critical.length > 1) {
      ctx.strokeStyle = C["--critical"];
      ctx.fillStyle = C["--critical"];
      ctx.lineWidth = Math.max(2, Math.min(4, k / 6));
      ctx.lineJoin = "round";
      ctx.beginPath();
      m.critical.forEach(([x, y], j) => {
        const px = ox + (x + 0.5) * k, py = oy + (m.rows - 1 - y + 0.5) * k;
        if (j === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      });
      ctx.stroke();
      for (const [x, y] of m.critical) {
        ctx.beginPath();
        ctx.arc(ox + (x + 0.5) * k, oy + (m.rows - 1 - y + 0.5) * k, Math.max(2.5, k / 8), 0, 2 * Math.PI);
        ctx.fill();
      }
    }
    if (this.hover >= 0) {
      const x = this.hover % m.cols, y = Math.floor(this.hover / m.cols);
      ctx.strokeStyle = C["--select"];
      ctx.lineWidth = 2;
      ctx.strokeRect(ox + x * k + 1, oy + (m.rows - 1 - y) * k + 1, k - 2, k - 2);
    }
    // axis labels
    if (k >= 10) {
      ctx.fillStyle = C["--muted"];
      ctx.font = "10px sans-serif";
      ctx.textAlign = "center";
      for (let x = 0; x < m.cols; x += 5) ctx.fillText(String(x), ox + (x + 0.5) * k, oy + m.rows * k + 12);
      ctx.textAlign = "right";
      for (let y = 0; y < m.rows; y += 5) ctx.fillText(String(y), ox - 4, oy + (m.rows - 1 - y + 0.5) * k + 3);
    }
  }

  private drawLegend(): void {
    this.legend.replaceChildren();
    const add = (cls: string, kvar: string | null, label: string) => {
      const it = html("span", { class: "it" }, this.legend);
      const sw = html("span", { class: "sw " + cls }, it);
      if (kvar) sw.style.setProperty("--k", `var(${kvar})`);
      html("span", {}, it, label);
    };
    add("heat", null, "utilization");
    if (this.m?.kind === "placed") {
      add("", "--k-lut", "LUT");
      add("", "--k-ff", "FF / LUT+FF");
      add("", "--k-carry", "carry");
    }
    add("", "--k-ram", "RAM tile");
    add("", "--k-dsp", "DSP tile");
    add("", "--blue", "I/O");
    if (this.m?.critical.length) add("crit", null, "critical path");
  }

  get model(): DeviceModel | null {
    return this.m;
  }
  get placement(): PlacementData | null {
    return this.data;
  }
}

function shortName(n: string): string {
  return n.length > 40 ? "…" + n.slice(-39) : n;
}
