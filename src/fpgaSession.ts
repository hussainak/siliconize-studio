// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hussain Khan and contributors

// The state machine behind the hardware view's "Load onto FPGA" button.
// Owner rule: nothing is loaded onto a board except by that button, after a build and a passing
// verification. This class is the single gate: load() throws unless the state is ready.
import { VerifyStep } from "./protocol";

export type LoadState = "idle" | "building" | "ready" | "loading" | "done" | "error";

export class LoadNotAllowedError extends Error {
  constructor(state: LoadState) {
    super(`Loading onto an FPGA needs a finished build and passing verification (state: ${state}).`);
    this.name = "LoadNotAllowedError";
  }
}

/** Thrown by the load action when the user declined a confirmation: back to ready, not an error. */
export class LoadDeclined extends Error {}

export class FpgaSession {
  state: LoadState = "idle";
  detail = "";
  private listeners = new Set<(s: LoadState, detail: string) => void>();

  onChange(l: (s: LoadState, detail: string) => void): { dispose(): void } {
    this.listeners.add(l);
    return { dispose: () => this.listeners.delete(l) };
  }

  private set(s: LoadState, detail = ""): void {
    this.state = s;
    this.detail = detail;
    for (const l of this.listeners) {
      l(s, detail);
    }
  }

  beginBuild(): void {
    this.set("building", "building");
  }

  /** ready only when the build succeeded and every verification step passed ("not run" is not a pass). */
  finishBuild(buildOk: boolean, steps: VerifyStep[]): void {
    if (!buildOk) {
      this.set("error", "build failed");
      return;
    }
    const bad = steps.find((s) => s.state !== "pass");
    if (steps.length === 0) {
      this.set("error", "verification did not run");
    } else if (bad) {
      this.set("error", `verification: ${bad.step} ${bad.state === "notRun" ? "not run" : "failed"}${bad.detail ? ` (${bad.detail})` : ""}`);
    } else {
      this.set("ready", "build and verification passed");
    }
  }

  fail(detail: string): void {
    this.set("error", detail);
  }

  /** The design changed: whatever was built no longer matches the source. */
  invalidate(): void {
    if (this.state !== "idle") {
      this.set("idle", "source changed");
    }
  }

  canLoad(): boolean {
    return this.state === "ready" || this.state === "done";
  }

  async load(action: () => Promise<string | void>): Promise<void> {
    if (!this.canLoad()) {
      throw new LoadNotAllowedError(this.state);
    }
    this.set("loading", "loading");
    try {
      const detail = await action();
      this.set("done", detail || "loaded");
    } catch (e) {
      if (e instanceof LoadDeclined) {
        this.set("ready", "load cancelled");
        return;
      }
      this.set("error", e instanceof Error ? e.message : String(e));
      throw e;
    }
  }
}
