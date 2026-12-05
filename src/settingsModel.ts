// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hussain Khan and contributors

// The settings that mirror the command-line switches, as plain data for the service and the terminal. No vscode import:
// the caller passes `get`, the reader of the extension's settings (defaults come from package.json, equal to the CLI's).
import * as path from "path";
import { CompileOptions } from "./protocol";
import { RunSpec } from "./runModel";

export type Get = (key: string) => unknown;

const num = (v: unknown): number | undefined => (typeof v === "number" ? v : undefined);
const text = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);
const list = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x !== "") : []);

/** The options of the service's `compile` (docs/SERVICE_PROTOCOL.md): board, clock, strict, lanes and the overrides. */
export function compileOptions(get: Get): CompileOptions {
  return {
    board: text(get("board")) ?? null,
    clock: num(get("clockMHz")) ?? null,
    strict: get("strict") === true,
    autoLanes: get("autoLanes") !== false,
    lanes: num(get("lanes")) ?? null,
    multipliers: num(get("maxMultipliers")) ?? null,
    dividers: num(get("maxDividers")) ?? null,
    exampleArgs: text(get("exampleArgs")) ?? null,
    exampleMargin: num(get("exampleMargin")) ?? 0,
    examples: list(get("examples")),
  };
}

/** The extra parameters of `simulate` and `verify`: vectors, seed, simulator, and the netlist family of Verify. */
export function verifyParams(get: Get): { vectors: number; seed: number; simulator: "auto" | "iverilog" | "verilator"; family?: string } {
  return { vectors: num(get("vectors")) ?? 1000, seed: num(get("seed")) ?? 1, simulator: (text(get("simulator")) ?? "auto") as "auto" | "iverilog" | "verilator",
    ...(text(get("netlist")) ? { family: text(get("netlist")) } : {}) };
}

/**
 * `<python> -m siliconize FILE --top FN [switches]`: the command-line checks, one switch per setting that is not at
 * its default. The terminal runs it directly (no shell). Runs in the folder of FILE; the output goes to `build/` there.
 */
export function commandLineSpec(python: string, file: string, top: string, get: Get): RunSpec {
  const flag = (on: boolean, name: string) => (on ? [name] : []);
  const value = (name: string, v: string | number | undefined) => (v === undefined ? [] : [name, String(v)]);
  const margin = num(get("exampleMargin")) ?? 0;
  const args = [
    file, "--top", top,
    ...value("--board", text(get("board"))),
    ...value("--clock", num(get("clockMHz"))),
    ...flag(get("strict") === true, "--strict"),
    ...value("--lanes", num(get("lanes"))),
    ...flag(get("autoLanes") === false, "--no-auto-lanes"),
    ...value("--max-multipliers", num(get("maxMultipliers"))),
    ...value("--max-dividers", num(get("maxDividers"))),
    ...value("--vectors", num(get("vectors")) === 1000 ? undefined : num(get("vectors"))),
    ...value("--seed", num(get("seed")) === 1 ? undefined : num(get("seed"))),
    ...value("--simulator", text(get("simulator")) === "auto" ? undefined : text(get("simulator"))),
    ...value("--example-args", text(get("exampleArgs"))),
    ...list(get("examples")).flatMap((f) => ["--examples", f]),
    ...(margin ? ["--example-margin", String(margin)] : []),
    ...flag(get("sim") === true, "--sim"),
    ...flag(get("vcd") === true, "--vcd"),
    ...flag(get("lint") === true, "--lint"),
    ...value("--netlist", text(get("netlist"))),
    ...flag(get("prove") === true, "--prove"),
    ...flag(get("portability") === true, "--portability"),
    ...value("--synth", text(get("synth"))),
    ...value("--timing", text(get("timing"))),
    ...flag(get("build") === true, "--build"),
    ...flag(get("bundle") === true, "--bundle"),
    ...list(get("toolchain")).flatMap((t) => ["--toolchain", t]),
    ...flag(get("quick") === true, "--quick"),
    ...flag(get("leds") === true, "--leds"),
    ...flag(get("dumpIr") === true, "--dump-ir"),
  ];
  return { name: `Siliconize: ${path.basename(file)} checks`, shellPath: python, shellArgs: ["-m", "siliconize", ...args],
    cwd: path.dirname(file) };
}
