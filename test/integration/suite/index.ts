// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hussain Khan and contributors
import * as path from "path";
import Mocha from "mocha";

export function run(): Promise<void> {
  const real = process.env.SILICONIZE_TEST_SUITE === "real";
  const mocha = new Mocha({ ui: "bdd", color: true, timeout: real ? 600000 : 60000 });
  mocha.addFile(path.resolve(__dirname, real ? "real.test.js" : "extension.test.js"));
  return new Promise((resolve, reject) => {
    mocha.run((failures) => (failures ? reject(new Error(`${failures} tests failed`)) : resolve()));
  });
}
