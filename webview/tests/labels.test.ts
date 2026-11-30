// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hussain Khan and contributors

/** Label placement: no two texts of a schematic drawing overlap, and none lies on a foreign block. */

import assert from "node:assert/strict";
import { test } from "node:test";
import { layoutGraph } from "../src/layout/layered";
import { LGraphIn } from "../src/layout/types";
import { neighbourhood, schematicView } from "../src/model/schematicView";
import { buildView } from "../src/model/view";
import { Schematic } from "../src/model/yosys";
import { Box, Label, LabelPlacer, schematicLabels, textBox } from "../src/render/labels";
import { fixtureNames } from "./fixtures";
import { biggestBlock, loadSchematic, openView, Shown, topView } from "./views";

const hit = (a: Box, b: Box) => a.x0 < b.x1 - 0.5 && b.x0 < a.x1 - 0.5 && a.y0 < b.y1 - 0.5 && b.y0 < a.y1 - 0.5;

/** The labels of a view as the application draws it (the default zoom: layout pixels). */
function labelsOf(s: Schematic, v: Shown) {
  const lay = layoutGraph(v.view.graph, { maxSpan: 16 });
  const byId = new Map(s.edges.map((e) => [e.id, e]));
  return schematicLabels(s, v.vi, v.view, lay, (id) => {
    const per = new Map<string, number>();
    let net = "";
    for (const l of v.view.edgeLeaves.get(id) ?? []) {
      const e = byId.get(l)!;
      per.set(e.from + "." + e.fromPort, Math.max(per.get(e.from + "." + e.fromPort) ?? 0, e.width));
      net = net || e.net;
    }
    return { net, width: Math.max(1, [...per.values()].reduce((a, b) => a + b, 0)), crit: false };
  });
}

/** Pairs of overlapping labels (sweep over x). */
function overlaps(labels: Label[]): string[] {
  const byX = [...labels].sort((a, b) => a.box.x0 - b.box.x0);
  const out: string[] = [];
  for (let i = 0; i < byX.length; i++) {
    for (let j = i + 1; j < byX.length && byX[j].box.x0 < byX[i].box.x1; j++) {
      if (hit(byX[i].box, byX[j].box)) out.push(`"${byX[i].text}" (${byX[i].cls}) / "${byX[j].text}" (${byX[j].cls})`);
    }
  }
  return out;
}

const totals = { labels: 0, hidden: 0, short: 0 };

for (const f of fixtureNames("netlist_")) {
  test(`labels of ${f}: none overlap, as it opens, with a block opened, and focused`, () => {
    const s = loadSchematic(f);
    const top = topView(s);
    const views: [string, Shown][] = [["top", top]];
    const g = biggestBlock(top);
    if (g) views.push(["open", openView(s, top, g)]);
    // focus on a flip-flop: cells with tags towards the hidden part
    const seed = s.cells.find((c) => c.kind === "ff");
    if (seed) {
      const vi = schematicView(s, "flat", "default", { leaves: neighbourhood(s, [seed.id], 2), groups: false });
      views.push(["focus", { vi, view: buildView(vi) }]);
    }
    // a bus expanded in place: its cells in a box inside the drawing
    const bus = [...top.view.nodeInfo.values()].find((i) => i.kind === "group" && top.vi.groupLabels.get(i.ref)?.array);
    if (bus) {
      const vi = { ...top.vi, expanded: new Set([bus.ref]) };
      views.push(["bus expanded", { vi, view: buildView(vi) }]);
    }
    for (const [what, v] of views) {
      const r = labelsOf(s, v);
      assert.deepEqual(overlaps(r.labels), [], `${f} ${what}: overlapping labels`);
      const onBlock: string[] = [];
      for (const l of r.labels) for (const b of r.blocks) if (b.owner !== l.owner && hit(l.box, b.box)) onBlock.push(`"${l.text}" (${l.cls}) on ${b.owner}`);
      assert.deepEqual(onBlock.slice(0, 5), [], `${f} ${what}: labels on foreign blocks`);
      totals.labels += r.labels.length;
      totals.hidden += r.hidden;
      totals.short += r.labels.filter((l) => l.cls !== "blk-sub" && l.text.endsWith("…") && !l.full.endsWith("…") && l.text.length < l.full.length).length;
      // nearly every label has a place
      assert.ok(r.hidden <= Math.max(2, 0.05 * r.labels.length), `${f} ${what}: ${r.hidden} of ${r.labels.length + r.hidden} labels left out`);
      // every tag of the view is drawn
      const tags = r.labels.filter((l) => l.cls === "tag").length;
      const count = (g: LGraphIn): number =>
        g.nodes.reduce((n, nd) => n + (nd.child ? count(nd.child) : v.view.nodeInfo.get(nd.id)?.kind === "leaf" ? nd.ports.filter((p) => v.vi.tags.has(nd.id + "." + p.id)).length : 0), 0);
      const want = count(v.view.graph);
      assert.equal(tags, want, `${f} ${what}: tags drawn`);
    }
  });
}

test("labels: totals over the fixtures", () => {
  console.log(`labels placed ${totals.labels}, left out ${totals.hidden}`);
  assert.ok(totals.labels > 2000);
});

test("label placer: a label moves, then shortens, then is left out", () => {
  const P = new LabelPlacer();
  P.block("a", { x0: 0, y0: 0, x1: 64, y1: 48 });
  P.block("b", { x0: 100, y0: 0, x1: 164, y1: 48 });
  // inside its own block: fine; the same text in the other block's place is not
  assert.ok(P.put("a", "pin", "I0", [{ x: 3, y: 19, anchor: "start" }]));
  assert.equal(P.put("a", "pin", "I0", [{ x: 103, y: 19, anchor: "start" }]), undefined);
  // between the blocks there are 36 px: a long name is cut to what fits
  const l = P.put("a", "tag", "a_long_net_name", [{ x: 67, y: 13, anchor: "start" }], { min: 3 })!;
  assert.ok(l.text.length < l.full.length && l.text.endsWith("…"), l.text);
  assert.ok(l.box.x1 <= 100.5);
  // the place is taken now: the next label goes to its second spot
  const m = P.put("a", "tag", "abc", [{ x: 67, y: 13, anchor: "start" }, { x: 67, y: 29, anchor: "start" }])!;
  assert.equal(m.y, 29);
  // and with no spot left, it is left out (and counted)
  assert.equal(P.put("a", "tag", "abc", [{ x: 67, y: 13, anchor: "start" }, { x: 67, y: 29, anchor: "start" }]), undefined);
  assert.equal(P.hidden, 2);
  const w = textBox(10, 10, 4, "pin", "end");
  assert.ok(w.x1 === 10 && w.x0 < 10 && w.y0 < 10 && w.y1 > 10);
});
