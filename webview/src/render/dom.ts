// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hussain Khan and contributors

/** Small DOM and SVG helpers, pan/zoom, and the shared tooltip. */

import { clampZoom, fitTransform } from "../model/viewport";

export const SVG_NS = "http://www.w3.org/2000/svg";

export function svg<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string | number> = {}, parent?: Element): SVGElementTagNameMap[K] {
  const e = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, String(v));
  if (parent) parent.appendChild(e);
  return e;
}

export function html<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Record<string, string> = {}, parent?: Element, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "class") e.className = v;
    else e.setAttribute(k, v);
  }
  if (text !== undefined) e.textContent = text;
  if (parent) parent.appendChild(e);
  return e;
}

export function text(parent: Element, x: number, y: number, s: string, cls: string, anchor: "start" | "middle" | "end" = "start"): SVGTextElement {
  const t = svg("text", { x, y, class: cls, "text-anchor": anchor }, parent);
  t.textContent = s;
  return t;
}

export function clip(s: string, n: number): string {
  return s.length <= n ? s : s.slice(0, Math.max(1, n - 1)) + "…";
}

/**
 * A theme colour for the canvas renderer, resolved to rgb() through a probe element (so values such
 * as color-mix() and nested var() work whatever the canvas accepts).
 */
export function cssVar(name: string, el: Element = document.body): string {
  const probe = document.createElement("span");
  probe.style.cssText = `display:none;color:var(${name})`;
  el.appendChild(probe);
  const c = getComputedStyle(probe).color;
  probe.remove();
  return c || getComputedStyle(el).getPropertyValue(name).trim();
}

let tipEl: HTMLDivElement | null = null;
export function tooltip(show: string | null, ev?: MouseEvent): void {
  if (!tipEl) {
    tipEl = html("div", { class: "hv-tip", role: "tooltip" }, document.body);
  }
  if (!show || !ev) {
    tipEl.style.display = "none";
    return;
  }
  tipEl.textContent = show;
  tipEl.style.display = "block";
  const pad = 14;
  const w = tipEl.offsetWidth, h = tipEl.offsetHeight;
  let x = ev.clientX + pad, y = ev.clientY + pad;
  if (x + w > window.innerWidth - 4) x = ev.clientX - w - pad;
  if (y + h > window.innerHeight - 4) y = ev.clientY - h - pad;
  tipEl.style.left = `${Math.max(4, x)}px`;
  tipEl.style.top = `${Math.max(4, y)}px`;
}

export interface View {
  x: number;
  y: number;
  k: number;
}

/**
 * Pan and zoom for an SVG: the content group gets a transform; wheel zooms around the cursor,
 * drag pans, and fit() frames a box. Calls onChange so the renderer can switch the level of detail.
 */
export class PanZoom {
  v: View = { x: 0, y: 0, k: 1 };
  private drag: { x: number; y: number; vx: number; vy: number; moved: boolean } | null = null;
  /** True right after a drag, so the click that ends it is ignored. */
  dragged = false;

  constructor(private root: SVGSVGElement, private content: SVGGElement, private onChange: (v: View) => void = () => {}) {
    root.addEventListener("wheel", (e) => {
      e.preventDefault();
      const r = root.getBoundingClientRect();
      const f = Math.exp(-e.deltaY * (e.deltaMode === 1 ? 0.05 : 0.0015));
      this.zoomAt(e.clientX - r.left, e.clientY - r.top, f);
    }, { passive: false });
    root.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      this.drag = { x: e.clientX, y: e.clientY, vx: this.v.x, vy: this.v.y, moved: false };
      this.dragged = false;
    });
    window.addEventListener("pointermove", (e) => {
      if (!this.drag) return;
      const dx = e.clientX - this.drag.x, dy = e.clientY - this.drag.y;
      if (!this.drag.moved && Math.abs(dx) + Math.abs(dy) < 4) return;
      if (!this.drag.moved) root.setPointerCapture?.(e.pointerId);
      this.drag.moved = true;
      root.classList.add("panning");
      this.set({ x: this.drag.vx + dx, y: this.drag.vy + dy, k: this.v.k });
    });
    window.addEventListener("pointerup", () => {
      if (this.drag?.moved) {
        this.dragged = true;
        setTimeout(() => (this.dragged = false), 0);
      }
      this.drag = null;
      root.classList.remove("panning");
    });
  }

  set(v: View): void {
    this.v = v;
    this.content.setAttribute("transform", `translate(${v.x.toFixed(2)},${v.y.toFixed(2)}) scale(${v.k.toFixed(5)})`);
    this.onChange(v);
  }

  zoomAt(cx: number, cy: number, f: number): void {
    const k = clampZoom(this.v.k * f, 0.02, 8);
    const r = k / this.v.k;
    this.set({ x: cx - (cx - this.v.x) * r, y: cy - (cy - this.v.y) * r, k });
  }

  zoom(f: number): void {
    const r = this.root.getBoundingClientRect();
    this.zoomAt(r.width / 2, r.height / 2, f);
  }

  /** Frame the box [x, y, w, h] (content coordinates). */
  fit(x: number, y: number, w: number, h: number, maxK = 1.5): void {
    const r = this.root.getBoundingClientRect();
    this.set(fitTransform(r.width, r.height, x, y, w, h, 24, maxK));
  }

  /** Centre on a point at (at least) the given scale. */
  focus(x: number, y: number, k = Math.max(this.v.k, 1)): void {
    const r = this.root.getBoundingClientRect();
    this.set({ x: r.width / 2 - x * k, y: r.height / 2 - y * k, k: clampZoom(k, 0.02, 8) });
  }
}

let paperSeq = 0;

/**
 * Graph-paper background for an SVG view: a minor grid (one snap-grid cell) and a stronger major
 * line every `major` cells, as two SVG patterns on two rectangles that cover the viewport. The
 * patterns follow pan and zoom through patternTransform (no per-line elements); the minor grid
 * fades out when its lines would be closer than a few pixels. Colours are theme variables.
 */
export class Paper {
  private minor: SVGPatternElement;
  private majorP: SVGPatternElement;
  private minorRect: SVGRectElement;
  private majorRect: SVGRectElement;
  private lines: SVGPathElement[] = [];

  constructor(root: SVGSVGElement, private grid: number, private major = 5) {
    const id = `hv-paper-${++paperSeq}`;
    const defs = svg("defs", {}, root);
    this.minor = svg("pattern", { id: id + "-n", width: grid, height: grid, patternUnits: "userSpaceOnUse" }, defs);
    this.lines.push(svg("path", { d: `M${grid},0V${grid}H0`, class: "paper-minor", fill: "none" }, this.minor));
    const M = grid * major;
    this.majorP = svg("pattern", { id: id + "-m", width: M, height: M, patternUnits: "userSpaceOnUse" }, defs);
    this.lines.push(svg("path", { d: `M${M},0V${M}H0`, class: "paper-major", fill: "none" }, this.majorP));
    this.minorRect = svg("rect", { x: 0, y: 0, width: "100%", height: "100%", fill: `url(#${id}-n)`, class: "paper-layer" });
    this.majorRect = svg("rect", { x: 0, y: 0, width: "100%", height: "100%", fill: `url(#${id}-m)`, class: "paper-layer" });
    root.insertBefore(this.majorRect, root.firstChild);
    root.insertBefore(this.minorRect, root.firstChild);
    const bg = svg("rect", { x: 0, y: 0, width: "100%", height: "100%", class: "paper-bg" });
    root.insertBefore(bg, root.firstChild);
    this.update({ x: 0, y: 0, k: 1 });
  }

  update(v: View): void {
    // lines sit on multiples of the grid: offset the pattern by one cell so they fall on 0, g, 2g...
    const t = `translate(${v.x.toFixed(2)},${v.y.toFixed(2)}) scale(${v.k.toFixed(5)}) translate(${-this.grid},${-this.grid})`;
    this.minor.setAttribute("patternTransform", t);
    this.majorP.setAttribute("patternTransform", t);
    // one device pixel wide at any zoom
    for (const l of this.lines) l.setAttribute("stroke-width", (1 / v.k).toFixed(4));
    const px = this.grid * v.k;
    this.minorRect.style.opacity = String(Math.max(0, Math.min(1, (px - 4) / 6)));
    this.majorRect.style.opacity = String(Math.max(0, Math.min(1, (px * this.major - 6) / 10)));
  }
}
