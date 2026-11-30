# Developing Siliconize Studio

Notes for people who work on the extension itself. For what the extension does, see
[README.md](https://github.com/hussainak/siliconize-studio#readme).

The extension is thin. Compilation, analysis and verification all happen in the Python package
[siliconize](https://github.com/hussainak/siliconize), which the extension starts as a service
(`python -m siliconize serve`, JSON-RPC 2.0 over stdio).

## Build and test

```
export PATH=/path/to/node/bin:$PATH
npm install && (cd webview && npm install)
npm run build              # bundle with esbuild: dist/extension.js and media/webview.js (the hardware view)
npm test                   # type check and unit tests (mocha, fake service)
npm run test:service       # the client against the real service: python -m siliconize serve of this checkout
(cd webview && npm test)   # the hardware view: models, layout, protocol
xvfb-run -a npm run test:integration   # real VS Code through @vscode/test-electron (downloads VS Code)
npm run package            # local .vsix
```

Unit tests run in plain Node against `test/fixtures/fakeService.js`, a fake service that answers with the
shapes of the protocol. `test:service` starts the real service (Python: `$SILICONIZE_PYTHON`, else `.venv` of the
checkout, else `python3`) and drives every method the extension uses, running the results through the code of
the hardware view; the only board it uses is the simulated one (port `sim`). The integration test runs VS Code
twice: with the fake service (which records what it was asked: nothing loads a board), then with the real one
(`SILICONIZE_TEST_REAL=0` skips that).

To run the extension against a checkout of siliconize, set `siliconizeStudio.packageSource` to the path of the
checkout (the private environment then installs it from there: `pip install "siliconize[sim,synth] @ file://..."`),
or set `siliconizeStudio.serviceCommand` to your own `["python", "-m", "siliconize", "serve"]`.


## Hardware view message protocol

The view is the script `media/webview.js`, built from `webview/` (its own layout engine and renderers; the
message types are in `webview/src/protocol.ts`, the extension's side in `src/viewModel.ts`). Strict CSP:
nonce-only scripts and styles, no remote content, and `worker-src blob:` for the layout worker the page starts
from its own code.

* extension to view: `{type:"show", view:"schematic"|"dataflow"|"device", data, focus?}`,
  `{type:"theme", kind:"light"|"dark"|"highContrast"}`,
  `{type:"context", data:{top, board:{name, title, device, port}, build:{state, detail}, verify:[{step, state, detail}], fit}}`,
  `{type:"loadState", state:"idle"|"building"|"ready"|"loading"|"done"|"error", detail}`,
  `{type:"highlight", file, line}` (the cursor moved in the source), `{type:"error", view?, message}`.
* view to extension: `{type:"ready"}`, `{type:"reveal", file, line, col?}`, `{type:"load", board, port?}`. The
  extension ignores `load` unless the state is ready or done.

`data` is the service result as it came: `netlist_json` for the schematic (its `source` part groups the cells by
Python line), `{graph: <ir_graph>, schedule: <schedule>, top, file}` for the dataflow view, `placement` for the
device view. All three are requested when the view opens; `focus` selects the tab of the configured view. A
`reveal` names a Python file by its base name (the design's file or a module next to it) or the generated
Verilog (`<top>.v`, opened as the read-only document).

## The service protocol

The contract is `docs/SERVICE_PROTOCOL.md` in the siliconize repository; `src/protocol.ts` is the one module of
the extension that knows it. In short:

* JSON-RPC 2.0 over stdio with `Content-Length` framing; cancellation is the notification `$/cancelRequest`
  with `{id}`; a cancelled request is rejected at once on this side, whatever the service answers later.
* `initialize {protocol: 1, root}`; a service that speaks another protocol refuses with `invalidParams` and its
  own number in `error.data.protocol`: the extension then says which side to update.
* Errors have numeric codes and their name in `error.data.kind`: `compileError`, `toolMissing` (with `feature` and
  the `install` hint), `stale` (unknown `inputHash`: compile again), `boardBusy`, `boardError` (with the link
  counters), `invalidParams`, `cancelled`, `internalError`.
* `compile {file, text, version, top, options: {board, clock, strict}}` answers `{ok, inputHash, diagnostics,
  summary, signature, verilog: {design, ...}}`; a program that does not compile is a result with `ok: false`,
  not an error. The Verilog is read from the path in `verilog.design` (the service's cache).
* Every other method on a design takes the `inputHash` of that compile: `ir_graph`, `schedule`, `netlist_json`,
  `placement`, `fit`, `simulate`, `verify`, `run_board`, `try_call`. The board of `fit`, `placement`, `run_board`
  and `try_call` is the one the design was compiled for (`options.board`), so changing the board compiles again.
* `verify {steps: ["ir", "rtl", "netlist"]}` streams `verify/step` notifications and returns `{ok, allRan,
  steps: [{step, state: "pass"|"fail"|"notRun", detail}]}`. A step that did not run is not a pass: the Load
  button stays disabled.
* `run_board {inputHash, port, build: true, flash?}` is sent only by the Load button: the service builds the
  bitstream with the board's own flow, loads it and runs the golden vectors through the board. The port is
  what the user typed (`sim` is the simulated board); the service never looks for one.
* `try_call {inputHash, target: "sim"|"fpga", args | random, port?}`; `import_model {path, calib, out, labels?}`
  returns `{module, top, report: {layers, inputs, agreement, floatAccuracy?, intAccuracy?}}`.


## Third-party software

The extension has no runtime dependencies (framing and the JSON-RPC client are in `src/`). Development tools:
TypeScript (Apache-2.0), esbuild (MIT), mocha (MIT), `@vscode/test-electron` (MIT), `@vscode/vsce` (MIT),
`@types/vscode`, `@types/node` and `@types/mocha` (MIT).
