// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hussain Khan and contributors
import * as path from "path";
import Mocha from "mocha";

export function run(): Promise<void> {
  const suite = process.env.SILICONIZE_TEST_SUITE ?? "fake";
  const real = suite === "real" || suite === "enable";
  const mocha = new Mocha({ ui: "bdd", color: true, timeout: real ? 600000 : 60000 });
  const file = { real: "real.test.js", enable: "enable.test.js", noboard: "noboard.test.js" }[suite] ?? "extension.test.js";
  mocha.addFile(path.resolve(__dirname, file));
  return new Promise((resolve, reject) => {
    mocha.run((failures) => (failures ? reject(new Error(`${failures} tests failed`)) : resolve()));
  });
}
