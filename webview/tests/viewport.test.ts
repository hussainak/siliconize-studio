// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hussain Khan and contributors

import assert from "node:assert/strict";
import { test } from "node:test";
import { canvasSize, clampZoom, fitTransform, MAX_ZOOM, MIN_ZOOM, tooNarrow } from "../src/model/viewport";

test("fit and zoom stay finite and bounded for any width from 0 to 20", () => {
  for (let w = -5; w <= 20; w++) {
    for (const h of [-1, 0, 1, 20, 600]) {
      const t = fitTransform(w, h, 0, 0, 500, 300);
      for (const v of [t.x, t.y, t.k]) assert.ok(Number.isFinite(v), `${w}x${h}`);
      assert.ok(t.k >= MIN_ZOOM && t.k <= 1.5);
      const d = fitTransform(w, h, 0, 0, 0, 0);
      assert.ok(Number.isFinite(d.k) && Number.isFinite(d.x));
      assert.ok(canvasSize(w, 2) >= 1);
    }
  }
  for (const k of [NaN, Infinity, -Infinity, -3, 0, 1e9]) {
    const z = clampZoom(k);
    assert.ok(Number.isFinite(z) && z >= MIN_ZOOM && z <= MAX_ZOOM);
  }
  assert.equal(canvasSize(NaN, NaN), 1);
});

test("narrow panels show the message instead of the view", () => {
  assert.ok(tooNarrow(20, 600));
  assert.ok(tooNarrow(0, 0));
  assert.ok(tooNarrow(800, 100));
  assert.ok(tooNarrow(NaN, 600));
  assert.ok(!tooNarrow(240, 160));
  assert.ok(!tooNarrow(900, 600));
});
