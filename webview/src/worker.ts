// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hussain Khan and contributors

/** Layout worker: runs the layout engine off the UI thread. */

import { layoutGraph } from "./layout/layered";
import type { LayoutOptions, LGraphIn } from "./layout/types";

interface Req {
  id: number;
  graph: LGraphIn;
  options?: Partial<LayoutOptions>;
}

const ctx = self as unknown as { onmessage: (e: MessageEvent<Req>) => void; postMessage: (m: unknown) => void };
ctx.onmessage = (e) => {
  const { id, graph, options } = e.data;
  try {
    ctx.postMessage({ id, result: layoutGraph(graph, options) });
  } catch (err) {
    ctx.postMessage({ id, error: String(err) });
  }
};
