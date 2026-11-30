// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hussain Khan and contributors

import { CompileResult, IrGraphResult, Summary } from "./protocol";

export interface CompileEntry {
  file: string;
  top: string;
  docVersion: number;
  /** The board the design was compiled for (options.board). */
  board?: string;
  result: CompileResult;
  summary?: Summary;
  verilogText?: string;
  graph?: IrGraphResult;
  stale: boolean;
}

export const entryKey = (file: string, top: string): string => `${file}::${top}`;

/** Last compile result per (file, function). Marked stale when the file is edited. */
export class ResultStore {
  private map = new Map<string, CompileEntry>();
  private listeners = new Set<(file: string) => void>();

  onDidChange(l: (file: string) => void): { dispose(): void } {
    this.listeners.add(l);
    return { dispose: () => this.listeners.delete(l) };
  }
  private fire(file: string): void {
    for (const l of this.listeners) {
      l(file);
    }
  }

  set(e: CompileEntry): void {
    this.map.set(entryKey(e.file, e.top), e);
    this.fire(e.file);
  }
  get(file: string, top: string): CompileEntry | undefined {
    return this.map.get(entryKey(file, top));
  }
  forFile(file: string): CompileEntry[] {
    return [...this.map.values()].filter((e) => e.file === file);
  }
  markStale(file: string): void {
    let changed = false;
    for (const e of this.forFile(file)) {
      if (!e.stale) {
        e.stale = true;
        changed = true;
      }
    }
    if (changed) {
      this.fire(file);
    }
  }
}
