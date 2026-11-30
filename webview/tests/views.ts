// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hussain Khan and contributors

/** The views the application shows for a fixture: as it opens, and with its biggest block opened. */

import { leavesOf, schematicView, SchematicViewInput } from "../src/model/schematicView";
import { buildView, ViewOutput } from "../src/model/view";
import { buildSchematic, Schematic } from "../src/model/yosys";
import { fixture } from "./fixtures";

export interface Shown {
  vi: SchematicViewInput;
  view: ViewOutput;
}

export function loadSchematic(file: string): Schematic {
  const j = fixture(file);
  return buildSchematic(j.yosys, { source: j.source });
}

export function topView(s: Schematic): Shown {
  const vi = schematicView(s, "source", "default");
  return { vi, view: buildView(vi) };
}

/** The biggest block of a view that can be opened (not a bus), if any. */
export function biggestBlock(v: Shown): string | undefined {
  let best: string | undefined, n = -1;
  for (const info of v.view.nodeInfo.values()) {
    if (info.kind === "group" && !info.expanded && !v.vi.groupLabels.get(info.ref)?.array && info.leafCount > n) [best, n] = [info.ref, info.leafCount];
  }
  return best;
}

/** Drill into a block of a view, as a double-click does. */
export function openView(s: Schematic, from: Shown, gid: string): Shown {
  const vi = schematicView(s, "source", "default", { leaves: new Set(leavesOf(from.vi, gid)), root: gid });
  return { vi, view: buildView(vi) };
}
