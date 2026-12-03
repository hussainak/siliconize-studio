// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hussain Khan and contributors

// "Enable for FPGA": the text the user is shown and the answers the user types. Pure functions; the service decides every
// type (siliconize.annotate), nothing here derives hardware meaning.
import { InferAnswer, InferParam, InferSignatureResult } from "./protocol";

export const FLOAT_NOTE =
  "The hardware rounds every operation in this format. Python rounds in a 64-bit double, so results can differ in the last digits (Float64 matches Python).";

/** A value range such as `0..255`, `-100..100` or `0, 255`, or a type such as `UInt[8]` / `Float32`. */
export function parseAnswer(text: string): InferAnswer | undefined {
  const t = text.trim();
  const range = /^(-?\d+)\s*(?:\.\.|,|\bto\b)\s*(-?\d+)$/.exec(t);
  if (range) {
    const lo = Number(range[1]);
    const hi = Number(range[2]);
    return Number.isSafeInteger(lo) && Number.isSafeInteger(hi) && lo <= hi ? { range: [lo, hi] } : undefined;
  }
  return /^(?:bool|BFloat16|Float(?:16|32|64)|[US]Int\[\s*\d+\s*\]|Array\[[\w\s,[\]]+\])$/.test(t) ? t : undefined;
}

export function validateAnswer(text: string): string | undefined {
  return parseAnswer(text)
    ? undefined
    : "Give the range of values, e.g. 0..255 or -100..100, or a type such as UInt[8], SInt[16] or Float32";
}

/** The questions the service left open: parameters without evidence (and a return type it cannot infer). */
export function openQuestions(r: InferSignatureResult): string[] {
  return [...(r.params ?? []).filter((p) => p.needsInput).map((p) => p.name), ...(r.return?.needsInput ? ["return"] : [])];
}

/** The parameters whose type is a float format the user may change. */
export function floatParams(r: InferSignatureResult): InferParam[] {
  return (r.params ?? []).filter((p) => p.formats && p.source === "observed");
}

export function formatChoices(formats: string[]): Array<{ label: string; description: string }> {
  const text: Record<string, string> = {
    Float32: "32 bits (default)",
    Float16: "16 bits: half the logic, about 3 digits",
    BFloat16: "16 bits: the range of Float32, about 2 digits",
    Float64: "64 bits: the precision of Python's float, the largest hardware",
  };
  return formats.map((f) => ({ label: f, description: text[f] ?? "" }));
}

/** The text of the confirmation: what will be written, with the evidence for every type. */
export function confirmation(r: InferSignatureResult): { message: string; detail: string } {
  const lines = [r.signature ?? "", ""];
  for (const p of r.params ?? []) {
    lines.push(`${p.name}: ${p.type}  (${p.evidence})`);
  }
  if (r.return?.type) {
    lines.push(`return: ${r.return.type}  (${r.return.evidence})`);
  }
  if ((r.params ?? []).some((p) => p.source === "observed")) {
    lines.push("", "Types from observed calls are a guess from this run of your program: an input outside those ranges does not fit the ports.");
  }
  if ((r.params ?? []).some((p) => p.type && /Float|BFloat/.test(p.type))) {
    lines.push("", FLOAT_NOTE);
  }
  if (r.imports?.length) {
    lines.push("", `Adds: from siliconize import ${r.imports.join(", ")}`);
  }
  return { message: `Add hardware annotations to ${r.function}()?`, detail: lines.join("\n") };
}

/** What the service lists in `rules` of a refusal; older services send none, so this short list stands in. */
export const FALLBACK_RULES = [
  "It takes numbers (integers, booleans, floats, arrays of them) and returns numbers.",
  "It does not read input, print, open files or use strings.",
  "It uses only plain arithmetic, comparisons, if / else, bounded loops and calls to other such functions.",
  "It has at least one input, and the range of every input is known (an assert, a call in your program, or a range you give).",
];

export const LEARN_MORE = "Learn more";
export const DOCS_URL = "https://github.com/hussainak/siliconize-studio#run-your-program-with-the-fpga";

/** Why nothing is edited: the modal that names the reason and the rules of a function that can run on the FPGA. */
export function refusalModal(r: InferSignatureResult): { message: string; detail: string } {
  const rules = r.rules?.length ? r.rules : FALLBACK_RULES;
  return {
    message: `${r.function}() can't run on the FPGA`,
    detail: [`${r.reason ?? "The function cannot become hardware."} (line ${r.line})`, "", "A function can run on the FPGA when:", ...rules.map((x) => `- ${x}`)].join("\n"),
  };
}

/** One line, shown the first time Enable for FPGA is confirmed in a workspace. */
export const FIRST_USE_NOTE =
  "This adds type annotations and the @siliconize.hardware decorator: when you press Run on FPGA, this function's calls go to the board.";
