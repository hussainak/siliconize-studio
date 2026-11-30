// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hussain Khan and contributors

// When may a board be used? The rules (owner decision):
//  - the first time for each board + port: ask, remember the answer;
//  - ALWAYS ask before writing flash, however often it was confirmed before.

export interface MementoLike {
  get<T>(key: string): T | undefined;
  update(key: string, value: unknown): PromiseLike<void>;
}

const KEY = "siliconizeStudio.confirmedBoards";

export class ConfirmationState {
  constructor(private readonly store: MementoLike) {}

  private id(board: string, port: string): string {
    return `${board}|${port}`;
  }
  private all(): string[] {
    return this.store.get<string[]>(KEY) ?? [];
  }

  isConfirmed(board: string, port: string): boolean {
    return this.all().includes(this.id(board, port));
  }

  needsConfirmation(board: string, port: string, flash: boolean): boolean {
    return flash || !this.isConfirmed(board, port);
  }

  async remember(board: string, port: string): Promise<void> {
    if (!this.isConfirmed(board, port)) {
      await this.store.update(KEY, [...this.all(), this.id(board, port)]);
    }
  }

  async clear(): Promise<void> {
    await this.store.update(KEY, []);
  }
}
