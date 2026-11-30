// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hussain Khan and contributors

// Bundles the webview (media/webview.js at the repository root) and, with --tests, the tests (out/tests).
import { build } from "esbuild";
import { readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const tests = process.argv.includes("--tests");
const watch = process.argv.includes("--watch");

// The layout worker is bundled first and embedded in the main bundle as text.
const worker = await build({
  entryPoints: [join(here, "src/worker.ts")],
  bundle: true,
  format: "iife",
  target: "es2022",
  minify: true,
  write: false,
  legalComments: "none",
});
const workerSource = worker.outputFiles[0].text;

const common = {
  bundle: true,
  target: "es2022",
  legalComments: "none",
  define: { __WORKER_SOURCE__: JSON.stringify(workerSource) },
  loader: { ".css": "text" },
};

await build({
  ...common,
  entryPoints: [join(here, "src/main.ts")],
  outfile: join(here, "../media/webview.js"),
  format: "iife",
  minify: !watch,
  sourcemap: false,
  banner: { js: "// SPDX-License-Identifier: Apache-2.0\n// Copyright 2026 Hussain Khan and contributors" },
});

if (tests) {
  const files = readdirSync(join(here, "tests")).filter((f) => f.endsWith(".test.ts"));
  await build({
    ...common,
    entryPoints: files.map((f) => join(here, "tests", f)),
    outdir: join(here, "out/tests"),
    platform: "node",
    format: "esm",
    outExtension: { ".js": ".mjs" },
    sourcemap: "inline",
  });
}
console.log("built media/webview.js" + (tests ? " and out/tests" : ""));
