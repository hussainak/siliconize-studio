// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hussain Khan and contributors

/**
 * Layout off the UI thread when the page allows workers (a Blob worker, needs `worker-src blob:`
 * in the webview's content security policy); otherwise on the UI thread after a paint.
 */

import { layoutGraph } from "./layered";
import type { LayoutOptions, LayoutResult, LGraphIn } from "./types";

declare const __WORKER_SOURCE__: string;

let worker: Worker | null | undefined;
let seq = 0;
const pending = new Map<number, { resolve: (r: LayoutResult) => void; reject: (e: Error) => void }>();

function getWorker(): Worker | null {
  if (worker !== undefined) return worker;
  try {
    if (typeof Worker === "undefined" || typeof __WORKER_SOURCE__ !== "string") throw new Error("no worker");
    const url = URL.createObjectURL(new Blob([__WORKER_SOURCE__], { type: "text/javascript" }));
    worker = new Worker(url);
    worker.onmessage = (e: MessageEvent<{ id: number; result?: LayoutResult; error?: string }>) => {
      const p = pending.get(e.data.id);
      if (!p) return;
      pending.delete(e.data.id);
      if (e.data.result) p.resolve(e.data.result);
      else p.reject(new Error(e.data.error ?? "layout failed"));
    };
    worker.onerror = () => {
      // a CSP that forbids blob workers fails here: fall back to the UI thread
      worker?.terminate();
      worker = null;
      for (const [, p] of pending) p.reject(new Error("worker unavailable"));
      pending.clear();
    };
  } catch {
    worker = null;
  }
  return worker;
}

/** Below this size the layout runs inline (a worker round trip costs more). */
const INLINE_NODES = 400;

export async function layoutAsync(graph: LGraphIn, options?: Partial<LayoutOptions>): Promise<LayoutResult> {
  const size = countNodes(graph);
  const w = size > INLINE_NODES ? getWorker() : null;
  if (w) {
    try {
      return await new Promise<LayoutResult>((resolve, reject) => {
        const id = ++seq;
        pending.set(id, { resolve, reject });
        w.postMessage({ id, graph, options });
      });
    } catch {
      /* fall through to the inline layout */
    }
  }
  await new Promise((r) => setTimeout(r, 0));
  return layoutGraph(graph, options);
}

function countNodes(g: LGraphIn): number {
  let n = 0;
  for (const nd of g.nodes) n += 1 + (nd.child ? countNodes(nd.child) : 0);
  return n;
}
