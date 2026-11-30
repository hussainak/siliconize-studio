// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hussain Khan and contributors

/** Pure sizing rules shared by every view: a tiny or zero-sized panel must never produce NaN, Infinity or huge values. */

export const MIN_VIEW_W = 240;
export const MIN_VIEW_H = 160;
export const MIN_ZOOM = 0.02;
export const MAX_ZOOM = 20;

/** True when the view area is too small to lay out and draw (or has no usable size). */
export function tooNarrow(w: number, h: number): boolean {
  return !(w >= MIN_VIEW_W) || !(h >= MIN_VIEW_H);
}

/** A finite number, or the fallback. */
export function finite(v: number, fallback: number): number {
  return Number.isFinite(v) ? v : fallback;
}

/** A zoom factor bounded to [min, max]; NaN and infinities become 1. */
export function clampZoom(k: number, min = MIN_ZOOM, max = MAX_ZOOM): number {
  return Math.min(max, Math.max(min, finite(k, 1)));
}

/** A canvas dimension in device pixels: an integer of at least 1. */
export function canvasSize(cssPx: number, dpr: number): number {
  return Math.max(1, Math.round(finite(cssPx, 0) * finite(dpr, 1)));
}

/** Frame a w x h box in a W x H viewport with padding: the zoom (bounded) and the translation. */
export function fitTransform(W: number, H: number, x: number, y: number, w: number, h: number, pad = 24, maxK = 1.5, minK = MIN_ZOOM): { x: number; y: number; k: number } {
  W = finite(W, 0) > 0 ? W : 800;
  H = finite(H, 0) > 0 ? H : 600;
  const k = clampZoom(Math.min(maxK, (W - 2 * pad) / Math.max(w, 1), (H - 2 * pad) / Math.max(h, 1)), minK, maxK);
  return { x: finite((W - w * k) / 2 - x * k, 0), y: finite((H - h * k) / 2 - y * k, 0), k };
}
