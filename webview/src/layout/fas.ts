// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hussain Khan and contributors

/**
 * Weighted greedy feedback arc set (Eades, Lin and Smyth, 1993).
 *
 * Returns a linear order of the vertices (position per vertex). Arcs that go backwards in that order
 * form the feedback set. Sinks are moved to the end, sources to the front; otherwise the vertex with
 * the largest (weighted out-degree - weighted in-degree) goes to the front. Light arcs (for example the
 * outputs of registers) are therefore the ones that end up reversed. Ties are broken by vertex index,
 * so the result is deterministic. O((V + E) log V).
 */
export interface Arc {
  u: number;
  v: number;
  w: number;
}

class MaxHeap {
  private keys: number[] = [];
  private ids: number[] = [];
  push(key: number, id: number): void {
    const k = this.keys, d = this.ids;
    let i = k.length;
    k.push(key);
    d.push(id);
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (!this.less(p, i)) break;
      this.swap(p, i);
      i = p;
    }
  }
  /** Larger key first; equal keys: smaller id first. */
  private less(a: number, b: number): boolean {
    const ka = this.keys[a], kb = this.keys[b];
    return ka < kb || (ka === kb && this.ids[a] > this.ids[b]);
  }
  private swap(a: number, b: number): void {
    const k = this.keys, d = this.ids;
    [k[a], k[b]] = [k[b], k[a]];
    [d[a], d[b]] = [d[b], d[a]];
  }
  get size(): number {
    return this.keys.length;
  }
  topKey(): number {
    return this.keys[0];
  }
  pop(): number {
    const k = this.keys, d = this.ids;
    const top = d[0];
    const lk = k.pop()!, ld = d.pop()!;
    if (k.length > 0) {
      k[0] = lk;
      d[0] = ld;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1, r = l + 1;
        let m = i;
        if (l < k.length && this.less(m, l)) m = l;
        if (r < k.length && this.less(m, r)) m = r;
        if (m === i) break;
        this.swap(i, m);
        i = m;
      }
    }
    return top;
  }
}

export function greedyFas(n: number, arcs: Arc[]): Int32Array {
  const outA: number[][] = Array.from({ length: n }, () => []);
  const inA: number[][] = Array.from({ length: n }, () => []);
  const win = new Float64Array(n), wout = new Float64Array(n);
  const cin = new Int32Array(n), cout = new Int32Array(n);
  arcs.forEach((a, i) => {
    if (a.u === a.v) return;
    outA[a.u].push(i);
    inA[a.v].push(i);
    wout[a.u] += a.w;
    win[a.v] += a.w;
    cout[a.u]++;
    cin[a.v]++;
  });
  const removed = new Uint8Array(n);
  const front: number[] = [];
  const back: number[] = [];
  const heap = new MaxHeap();
  for (let v = 0; v < n; v++) heap.push(wout[v] - win[v], v);
  // Sinks and sources are taken in index order for determinism.
  const sinks: number[] = [], sources: number[] = [];
  for (let v = 0; v < n; v++) {
    if (cout[v] === 0) sinks.push(v);
    else if (cin[v] === 0) sources.push(v);
  }
  let remaining = n;
  const remove = (v: number) => {
    removed[v] = 1;
    remaining--;
    for (const ai of outA[v]) {
      const t = arcs[ai].v;
      if (removed[t]) continue;
      win[t] -= arcs[ai].w;
      if (--cin[t] === 0 && cout[t] > 0) sources.push(t);
      heap.push(wout[t] - win[t], t);
    }
    for (const ai of inA[v]) {
      const s = arcs[ai].u;
      if (removed[s]) continue;
      wout[s] -= arcs[ai].w;
      if (--cout[s] === 0) sinks.push(s);
      heap.push(wout[s] - win[s], s);
    }
  };
  while (remaining > 0) {
    let progressed = true;
    while (progressed) {
      progressed = false;
      while (sinks.length) {
        const v = sinks.pop()!;
        if (removed[v]) continue;
        back.push(v);
        remove(v);
        progressed = true;
      }
      while (sources.length) {
        const v = sources.pop()!;
        if (removed[v] || cout[v] === 0) continue;
        front.push(v);
        remove(v);
        progressed = true;
      }
    }
    if (remaining === 0) break;
    // Pop until a live vertex with an up-to-date key appears.
    for (;;) {
      const key = heap.topKey();
      const v = heap.pop();
      if (removed[v] || key !== wout[v] - win[v]) continue;
      front.push(v);
      remove(v);
      break;
    }
  }
  const pos = new Int32Array(n);
  let p = 0;
  for (const v of front) pos[v] = p++;
  for (let i = back.length - 1; i >= 0; i--) pos[back[i]] = p++;
  return pos;
}
