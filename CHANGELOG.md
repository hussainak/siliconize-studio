# Changelog

## 0.4.0

* The netlist and timing settings offer `vivado` (AMD Artix-7, tested in siliconize 0.10.0) next to `ise` and `quartus`.
* **Every command-line switch is in Studio** (M16.10): new settings, grouped Verification, Board and build, Run, Advanced
  overrides and Prototyping, each with a plain description (vectors, seed, simulator, netlist, prove, portability, lint,
  sim, vcd, dumpIr, synth, timing, build, bundle, toolchain, quick, leds, port, bitstream, lanes, maxMultipliers,
  maxDividers, exampleArgs, examples, exampleMargin). The compile service and Simulate/Verify get the settings that
  apply to them; the new command **Run command-line checks in a terminal** runs the rest. A table in the README maps
  every option to its setting or behaviour, and a test fails when an option has none.
* A function with no parameters can run on the FPGA (siliconize with M16.2); the rules text says so.
* **Automatic lanes** setting (`siliconizeStudio.autoLanes`, on by default): the compiler picks how many copies of a loop
  design to run, as many as the device has room for and the link can feed. Every compile and every run Studio starts
  gets the setting (off: `--no-auto-lanes`, one copy). Needs a siliconize that has the option.

## 0.3.0

* **Run on FPGA**: a run button in the editor title bar and a lens at the top of a Python file with a `__main__` block
  or an `@siliconize.hardware` function. It saves the file and runs `python -m siliconize run` with the selected board
  in a terminal (named after the file, replaced on re-run). The first run on a board asks for confirmation; the design
  goes into RAM only. **Run with simulated board** does the same with `--port sim`. Needs a siliconize that has the
  `run` command.
* **Enable for FPGA** is now offered on every top-level function that is not hardware, also without parameters. It adds
  `@siliconize.hardware` with the types. A refusal opens a message with the reason and the rules of a function that can
  run on the FPGA, with a **Learn more** button; the first confirmation says what the edit is for.
* Enable for FPGA asks follow-up questions until every type is known: a loop's result range is asked after the
  parameters' ranges (it gave up with "the types are still open" before).
* The lenses of a decorated function sit above its decorators.
* **Run on FPGA with a bitstream...** loads a bitstream built on another computer instead of building one; it is also
  offered when the board's vendor build tool is missing.
* Run on FPGA installs the tools the board needs (serial link, loader, open-source build tools) into the private
  environment after one confirmation, instead of failing in the terminal.
* Run on FPGA offers the upgrade when the siliconize in the environment has no `run` command.
* The Marketplace page has a new section, "Run your program with the FPGA", with screenshots of the whole flow.

## 0.2.0

* **Enable for FPGA**: a CodeLens above every function that is not hardware yet and has parameters (unannotated, or
  plain `int` / `float` / `list`). Studio asks the service for the types, shows the signature with the evidence for each
  type (range asserts, the program's own calls, or a range you type; floats get a Float32 / Float16 / BFloat16 /
  Float64 pick), and on **Add annotations** writes the annotations, the return type and the `from siliconize import`
  line as one undoable edit. The function then gets Compile, Simulate, View hardware, View Verilog and Prepare for
  FPGA, and the sidebar lists it. A function that cannot become hardware (`input()`, `print`, strings, `try`) is
  explained and not changed. The program is run for its calls with no input and a 10 second limit.
* Needs siliconize with the `infer_signature` service method (protocol 1, one method added); an older environment
  gets a message with **Upgrade siliconize**.

## 0.1.6

* Documentation: how to have the FPGA compute the calls of your own program (`@siliconize.hardware`, then Prepare for
  FPGA and Load onto FPGA), where the private Python environment is on each system and how to select it as the
  interpreter (so Pylance finds `siliconize`), the current CodeLens entries and which functions get them, and that
  Xilinx ISE has no macOS version.

## 0.1.5

* **Fixed: Simulate failed on macOS** with `Can't exec ".../Library/Application": No such file or directory`. VS Code
  keeps extension data under `~/Library/Application Support`, and Verilator cannot run from a path with a space (its
  driver script and the makefiles it writes split the path). The private Python environment now goes to
  `~/.siliconize-studio/venv` whenever the default location has whitespace. After updating, the first Compile or
  Simulate asks once to set the environment up again in the new place.

## 0.1.4

* **View Verilog** is now a CodeLens entry above every function (between View hardware and Prepare for FPGA) and a
  button in the hardware view, above Load onto FPGA. It opens the generated Verilog beside the source, compiling
  first when needed.
* **CodeLens and the sidebar list only functions that can become hardware**: those with a hardware type in their
  annotations (`UInt`, `SInt`, fixed point, `Array`, pins, NumPy integers, or an alias of one defined in the file), or
  with every parameter and the return annotated as plain `int` / `bool`. Helpers, tests and computer-side code such as
  `def main() -> None` no longer show Compile or Prepare for FPGA.

## 0.1.3

* Released as a regular version (no preview label).

## 0.1.2

* **Fixed: a stuck environment setup.** If the first setup was cancelled or failed while the private Python
  environment was being created, the half-made environment had no pip, and every later attempt failed with
  "No module named pip". Such an environment is now recognised and made again, and a cancelled or failed creation
  removes what it left behind.
* Tested in VS Code with no board selected: the sidebar says so, and its board entry opens the board picker.

## 0.1.1

Easier to find.

* **Siliconize in the activity bar.** A new icon opens a *Hardware* tree: the Python files of the workspace
  with their functions (Compile, View hardware and Prepare for FPGA on each), trained model files (Import
  model), the selected board, the toolchain check and the environment. It refreshes as files change and
  explains how to start when the workspace has nothing to list.
* **Prepare for FPGA in the editor title bar** of every Python file, acting on the function at the cursor (a
  pick list when there is none); View hardware is in the overflow menu. A **Siliconize** entry in the
  status bar opens the sidebar. The CodeLens stays.
* **Programs on pins** (cycle-level designs such as a blinking LED) can now be loaded: *Load onto FPGA* builds
  the design on the board's pins and loads it, and the view says that the pins are the result. They are verified
  as RTL and as the vendor netlist (they have no IR step).

## 0.1.0

First release.

* **Model import.** Right-click an ONNX, TensorFlow Lite, Keras or exported PyTorch model to convert it to an
  int8 Python module, with a report of float accuracy, integer accuracy and agreement. Pickle files and
  weight-only files are refused.
* **CodeLens** above Python functions: Compile, Simulate, View hardware, Prepare for FPGA, and a summary of
  size, latency and timing. Compiling is on demand only.
* **Diagnostics and hovers**: compile errors at their lines; type, bit width, value range and delay on hover.
* **Generated Verilog beside the source**, read-only, with highlighting linked in both directions.
* **Hardware view**: schematic grouped by Python line (hierarchy, buses, focus, search), dataflow graph with
  the clock schedule, and device grid with utilization; light, dark and high-contrast themes. The device grid
  shows the placed board design (what is built and loaded). Timing is the place-and-route tool's own figure
  where there is one, else the compiler's estimate for the board's family, labelled as an estimate.
* **Prepare for FPGA, then Load onto FPGA.** The button in the hardware view is the only way to a board, and
  it is enabled only after the build and every verification step passed. Ports are typed, never scanned for;
  the first load for each board and port is confirmed.
* **Try it** panel and **Insert call snippet**.
* **Board picker** in the status bar.
* **Private Python environment**, created and repaired by the extension, with the commands shown before they
  run; **toolchain panel** with one-click install of the open-source tools.
* No telemetry.
