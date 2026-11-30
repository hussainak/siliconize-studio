// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hussain Khan and contributors

// The text of the call snippet. Pure; the extension only ever inserts it, never edits the function.

export function buildSnippet(opts: { file: string; top: string; port: string; params: string[] }): string {
  const args = opts.params.length ? opts.params.join(", ") : "";
  const file = opts.file.replace(/\\/g, "/").split("/").pop() ?? opts.file;
  return [
    "",
    "import siliconize.device",
    "",
    `with siliconize.device.open(${JSON.stringify(file)}, target="fpga", port=${JSON.stringify(opts.port)}) as fpga:`,
    `    y = fpga.${opts.top}(${args})  # one call; fpga.call_many(batch) pipelines many calls`,
    "    # target=\"sim\", \"ir\" or \"python\" runs the same code on another model",
    "",
  ].join("\n");
}
