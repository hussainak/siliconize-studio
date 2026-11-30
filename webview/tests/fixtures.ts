// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hussain Khan and contributors

import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// tests are bundled to out/tests: the fixtures are two levels up
const here = dirname(fileURLToPath(import.meta.url));
export const FIXTURES = join(here, "..", "..", "demo", "fixtures");

export function fixture<T = any>(name: string): T {
  return JSON.parse(readFileSync(join(FIXTURES, name), "utf8"));
}

export function fixtureNames(prefix: string): string[] {
  return readdirSync(FIXTURES).filter((f: string) => f.startsWith(prefix) && f.endsWith(".json")).sort();
}
