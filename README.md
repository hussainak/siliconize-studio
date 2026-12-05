# Siliconize Studio

**Put a trained model, or a plain Python function, on an FPGA without leaving VS Code.** Siliconize Studio
converts it to hardware, checks that the hardware still computes what the Python computes, shows you the
circuit, and loads it onto your board when you press the button.

![A Python function on the left; on the right the hardware it became, the verification results and the Load onto FPGA button](https://raw.githubusercontent.com/hussainak/siliconize-studio/main/images/overview.png)

**Where to find it.** Click the **Siliconize** icon in the activity bar: the *Hardware* view lists your Python
functions and model files, each with its actions. In any Python file the **Prepare for FPGA** button (a chip) sits
in the editor's title bar; *View hardware* is in the menu next to it. The **Siliconize** entry in the status bar
opens the sidebar.

What you get:

* **Models to hardware.** Right-click an `.onnx`, `.tflite`, `.keras`, `.h5` or `.pt2` file and get an integer
  (int8) hardware version of it, with a report of how much accuracy the conversion cost.
* **Run your whole program with the FPGA.** Mark functions with **Enable for FPGA**, press **Run on FPGA**:
  your program runs as usual and those functions run on the board.
* **Python to hardware.** `Compile | Simulate | View hardware | View Verilog | Prepare for FPGA` above every function,
  errors at the line that caused them, and the generated Verilog beside your source.
* **Checked, not assumed.** Every design is run against the Python it came from: as a compiler model, as RTL
  in a simulator, and as the synthesized netlist. The Load button stays disabled until all of it has passed.
* **A hardware view you can read.** A schematic grouped by the Python lines it came from, the dataflow graph
  with its clock schedule, and the device grid showing where the design sits in the chip.
* **Nothing to set up.** The extension keeps its own Python environment and installs the open-source
  [siliconize](https://github.com/hussainak/siliconize) compiler and tools into it.

All screenshots on this page are from the extension running in
VS Code.

## Put a trained model on an FPGA

**1. Right-click the model file and choose _Import model_.** Supported files: ONNX (`.onnx`), TensorFlow Lite
(`.tflite`), Keras (`.keras`, `.h5`) and exported PyTorch programs (`.pt2`). The command is also in the
Command Palette as *Siliconize: Import model*.

![The Explorer context menu of iris.onnx with the Import model entry](https://raw.githubusercontent.com/hussainak/siliconize-studio/main/images/model-import-menu.png)

You are asked for three things:

* **Calibration data**: a `.npy` or `.csv` file of example inputs, one per row. They decide the integer scales
  of the hardware model, so use inputs like the ones the model will see.
* **Labels** (optional): the correct answers for those rows. With labels the report shows real accuracy
  figures; without them it shows how often the integer model agrees with the original.
* **A name** for the generated Python module (it is written next to the model file).

**2. Read the report.** The model is now an ordinary Python module of integer arithmetic that you can read,
run and test. The report shows the accuracy of the original floating-point model, the accuracy of the integer
model that becomes hardware, how often the two agree, and the layers that were converted.

![The generated Python module beside the model import report: float accuracy, integer accuracy, agreement and the layer list](https://raw.githubusercontent.com/hussainak/siliconize-studio/main/images/model-report.png)

**3. Press _Prepare for FPGA_.** This builds the design for the board selected in the status bar, runs the
verification, and opens the hardware view. Nothing is sent to a board. The results arrive in the side panel
as they finish.

![Three columns: the generated module, the import report, and the hardware view while the build and the verification run](https://raw.githubusercontent.com/hussainak/siliconize-studio/main/images/model-prepare.png)

**4. Look at the hardware.** The schematic is the model as it will exist in the chip, grouped by the Python
lines it was made from: here the two dense layers, the final argmax, and the control logic. Each block says
how many lookup tables (LUT), carry cells and flip-flops (FF) it costs. On the right: the board, the
verification steps with a tick for each one that passed, and the **Load onto FPGA** button, which is enabled
only now that the build and every verification step have passed.

![The hardware view: the schematic of the model grouped by Python line, three verification ticks, and the Load onto FPGA button enabled](https://raw.githubusercontent.com/hussainak/siliconize-studio/main/images/model-hardware.png)

Double-click a block to open it. Inside the first layer are its four multipliers, the loop that sums each row,
and the clamp, each still named after the Python expression it implements. Clicking a block jumps to its line
in the source.

![The first dense layer opened: four multiply blocks, the row loop and the clamp, with a breadcrumb back to the top](https://raw.githubusercontent.com/hussainak/siliconize-studio/main/images/model-schematic-open.png)

**5. Press _Load onto FPGA_.** You type the serial port of your board (the Studio never lists or opens serial ports itself), and the
first time for each board and port you confirm the load.

![The confirmation dialog: Load iris_fpga onto the board on this port? This is the first time for this board and port.](https://raw.githubusercontent.com/hussainak/siliconize-studio/main/images/model-load-confirm.png)

The design is loaded, and the same test vectors that were used in simulation are then sent through the board
and compared with the Python model. The result is added to the verification list as a fourth tick. From here,
*Insert call snippet* writes the Python code that calls your FPGA, and *Try it* lets you call it by hand.

![The hardware view after loading: Done, 1512 of 1512 results matched, and a Board tick in the verification list](https://raw.githubusercontent.com/hussainak/siliconize-studio/main/images/model-loaded.png)

*This last screenshot was taken with the built-in simulated board (type `sim` as the port), which runs the
whole flow without hardware. It is a good way to try the extension before you connect a board.*

Not every model fits every chip. The cell counts in the schematic and the utilization figures in the side
panel tell you how large a design is before you load it.

Two kinds of file are refused on purpose. Pickle files (`.pkl`, `.joblib`, and scikit-learn, XGBoost or
LightGBM models saved that way) are refused because opening a pickle can run arbitrary code. A `.safetensors`
file is refused because it holds only weights, not the model that uses them.

## Run your program with the FPGA

Write an ordinary Python program, mark the functions that should run on the board, and press Run. The rest of the
program (input, printing, loops, files) stays plain Python; each call of a marked function goes to the FPGA and its
result comes back.

**1. Enable for FPGA.** Every top-level function has an **Enable for FPGA** lens. No types are needed yet.

![A calculator program: Enable for FPGA above add, gcd, read_numbers and main, and Run on FPGA at the top of the file](https://raw.githubusercontent.com/hussainak/siliconize-studio/main/images/enable-lens.png)

Click it above `add`. Studio looks for the range of each parameter in your asserts and in the calls your program
makes; when nothing tells it, it asks.

![An input box: Nothing tells the range of 'a'. Range of its values, e.g. 0..255](https://raw.githubusercontent.com/hussainak/siliconize-studio/main/images/enable-question.png)

It then shows exactly what it will write: the types it worked out, why, and the `@siliconize.hardware` decorator.
**Add annotations** makes the edit (one Ctrl+Z undoes it), and the function gets the hardware lenses: Compile,
Simulate, View hardware, View Verilog, Prepare for FPGA.

![The confirmation: def add(a: UInt[8], b: UInt[8]) -> UInt[9], with the evidence for each type](https://raw.githubusercontent.com/hussainak/siliconize-studio/main/images/enable-confirm.png)

A function that cannot run on an FPGA gets the reason and what a hardware function must be like, instead of an edit:

![main() can't run on the FPGA; then the list of what a function needs](https://raw.githubusercontent.com/hussainak/siliconize-studio/main/images/enable-refusal.png)

**2. Run on FPGA.** Select your board in the status bar, then press **Run on FPGA**: the run button in the editor
title bar, or the lens at the top of the file. The first time for a board you confirm once.

![Run calculator.py on the board? Its hardware functions are built, verified and loaded into the board's RAM, never its flash](https://raw.githubusercontent.com/hussainak/siliconize-studio/main/images/run-confirm.png)

Your program starts in a terminal. At the first call of a hardware function, all of the program's hardware
functions are compiled together into one design, checked against your Python, built and loaded into the FPGA. From
then on every call goes to the board, while your program reads the keyboard and prints as usual:

![The terminal: compiling add, gcd; verified; building; loading into the RAM of the FPGA; on the FPGA: add, gcd; then 12 + 18 = 30, gcd(12, 18) = 6 and more answers from the board](https://raw.githubusercontent.com/hussainak/siliconize-studio/main/images/run-terminal.png)

The build is cached, so the next run of an unchanged program starts in a second. If the board already holds the
design, nothing is loaded again.

* **The tools a board needs** (the serial link, its loader, the open-source build tools for Lattice and Gowin boards)
  are installed into the private environment the first time you run on that board, after you confirm the exact pip
  command.
* **A bitstream built elsewhere?** **Run on FPGA with a bitstream...** (in the menu next to the run button) loads a
  bitstream file instead of building one, so a computer without the board's vendor tools can run the program. The
  board must then report this program's design, so a file for a different program is refused, not used. Boards whose
  bitstreams need a vendor tool (Xilinx ISE for Spartan-6, for example) offer this option when the tool is missing.
* **No board?** **Run with simulated board** (in the menu next to the run button) runs the same flow against a
  simulation of the board, so you can try everything without hardware.
* **Board not connected or a tool missing?** The program still runs: the functions run as plain Python and the terminal
  says why, once.
* **Hardware disagrees with Python?** The program stops with the mismatch. Hardware that gives a different answer is
  never used silently.
* **Outside VS Code** it is the same command: `python -m siliconize run --board <board> program.py`.

### What makes a function FPGA-ready

* It returns a result and takes parameters (or none): each call sends the arguments to the board and gets the result back.
* Parameters and result are numbers: integers (`UInt[8]`, `SInt[16]`), `bool`, floats (`Float32`), fixed point, or
  fixed-size lists of them.
* No text, dictionaries, objects, `input()`, `print()`, files, time or random: it only computes from its arguments.
* Loops are bounded (`range`) or driven by the numbers (`while b != 0`); sizes are fixed when compiled.
* It may call other functions like it, but not itself.

Keep the reading, printing and other program logic in ordinary functions that call the hardware ones, as `main()`
does above.

## From a Python function

The same flow works for hardware you write yourself. A function with typed arguments is a design:

```python
from siliconize import UInt


def gcd(a: UInt[8], b: UInt[8]) -> UInt[8]:
    if a == 0:
        a = b
    if b == 0:
        b = a
    while a != b:
        if a > b:
            a -= b
        else:
            b -= a
    return a
```

**CodeLens.** Above every function that can become hardware: `Compile | Simulate | View hardware | View Verilog |
Prepare for FPGA`. At the top of a program file (one with a `__main__` block, or a hardware-decorated function) a **Run on FPGA** lens runs the whole program. A function qualifies when a hardware type is in its annotations (`UInt`, `SInt`, fixed point,
floats such as `Float32`, `Array`, pins, NumPy types, or an alias of one defined in the file), or when every parameter
and the return are plain `int` / `bool`. After a compile, a summary joins them: size, latency in clock cycles, and
whether the design meets the clock of the selected board. Hover over a line to see what the compiler proved about it:
the hardware operation, its type and bit width, the range of values it can take, and its delay.

**Enable for FPGA** (see [Run your program with the FPGA](#run-your-program-with-the-fpga)). Every top-level function
that is not hardware yet gets this lens. Click it and Studio works out the types the same way the compiler does, in this order: the range asserts at the top of the function
(proven), then the calls your own program makes (it is run in the background with no keyboard input, its output
thrown away and stopped after 10 seconds, so an interactive program cannot hang it), and otherwise it asks you for
the range of the values (`0..255`, `-100..100`) or a type (`Float32`). When the result type of a loop cannot be
worked out from the parameters, it asks for the result's range too.

* Floats seen in the calls become `Float32` by default; a pick offers Float32, Float16, BFloat16 and Float64. The
  hardware then rounds every operation in that format, unlike Python's 64-bit double, and the dialog says so.
* A list of the same length in every call becomes `Array[T, n]`; lists of different lengths are refused with the
  reason.
* A function that cannot become hardware at all (it calls `input()` or `print`, uses strings or a
  `try`) is not changed: Studio shows the reason, the line and what a hardware function must be like.

Before anything is written a dialog shows the signature, for example `def add(a: UInt[8], b: UInt[8]) -> UInt[9]:`,
with the evidence for each type ("assert at line 2", "3 observed calls, values 0..200", "range 0..255 given by
you"). **Add annotations** writes the types, the return type, the `@siliconize.hardware` decorator and the imports (added to an
existing siliconize import if there is one) in one edit, so one Ctrl+Z undoes all of it; the rest of your file is not
reformatted. **Cancel** changes nothing. The function then has the lenses above, and the sidebar lists it. Types
taken from observed calls are a guess from that run of your program: an input outside those ranges does not fit
the ports, so check them. It needs a siliconize that has this feature; with an older one Studio offers **Upgrade
siliconize**.

![CodeLens above the gcd function with the summary 79 LUT, 0 DSP, 2 to 65538 cycles, 12 MHz met; a hover shows that the subtraction is a 9-bit signed value between -255 and 255](https://raw.githubusercontent.com/hussainak/siliconize-studio/main/images/python-codelens.png)

**Compiling is always your decision.** Nothing compiles while you type or when you save. An edit only marks
the last result as stale.

**Diagnostics.** Whatever cannot become hardware is reported at the line that caused it, like any other
problem in VS Code.

![A compile error underlined in the source: operator Div is not supported](https://raw.githubusercontent.com/hussainak/siliconize-studio/main/images/python-diagnostic.png)

**The Verilog beside the source.** *Siliconize: Open generated Verilog beside the source* opens the generated
Verilog-2001, read-only. Put the cursor on a Python line and the Verilog made from it is highlighted, and the
other way round.

![The Python source and the generated Verilog side by side; the cursor is on a Python line and the matching Verilog line is highlighted](https://raw.githubusercontent.com/hussainak/siliconize-studio/main/images/python-verilog.png)

**Try it.** A small panel to call the function with your own values, or with a batch of random ones, and
compare the result with Python. It runs in simulation; once a design has been loaded from the hardware view,
it can also call the FPGA.

![The Try it panel: inputs a and b, a Call button, a Random batch button, and the result 1000 of 1000 calls matched the Python model](https://raw.githubusercontent.com/hussainak/siliconize-studio/main/images/python-tryit.png)

**Prepare for FPGA** then works exactly as for a model: build, verify, hardware view, **Load onto FPGA**.

## The hardware view

One panel, three views of the same design. In all of them, clicking a part takes you to the Python line it
came from, and moving the cursor in the source highlights the matching hardware.

### Schematic

What will exist in the chip, after synthesis. Blocks are grouped by the Python line they were made from, so a
design of thousands of cells still reads like your program. Double-click a block to go inside it (the
breadcrumb leads back up), or press its `+` to expand it in place. Wires that belong together are drawn as one
bus with its width. Select a block and use *Focus* to see only that block and what it connects to. The search
box finds cells and nets by name, and the *Group* menu switches between grouping by Python source, by module,
and a flat view.

![The schematic of gcd: the while loop, the two subtractions and the control logic as blocks named after their Python lines, with bus widths on the wires](https://raw.githubusercontent.com/hussainak/siliconize-studio/main/images/view-schematic.png)

### Dataflow / FSM

What the compiler understood, before synthesis: every operation with its type and Python line, and the
schedule that says which operations run in which clock cycle. Loops are drawn as loops, with their iterations
laid out along the cycle axis, so you can see where the latency of a design comes from.

![The dataflow view of gcd: a schedule with one loop iteration per clock cycle, and below it the graph of comparisons, subtractions and multiplexers inside the while loop](https://raw.githubusercontent.com/hussainak/siliconize-studio/main/images/view-dataflow.png)

### Device

Where the design sits in the chip after place and route: logic cells, carry chains, block RAM, DSP and I/O on
the real grid of the device, with the share of each resource that is used. This view needs a place-and-route
tool for the device (see [Requirements](#requirements)); without one the panel still shows the resource
estimate.

![The device view: the grid of the chip with the placed cells of gcd in one corner, and LUT, DSP and block RAM utilization bars](https://raw.githubusercontent.com/hussainak/siliconize-studio/main/images/view-device.png)

### Themes

The view follows your VS Code color theme: light, dark and high contrast.

![The schematic in a dark theme and the device view in a high-contrast theme](https://raw.githubusercontent.com/hussainak/siliconize-studio/main/images/themes.png)

## Requirements

* **VS Code 1.90** or newer.
* **Python 3.10** or newer on your computer. It is used only to create the extension's private environment.

That is all you install by hand. The first time you use a command, the extension offers to create a private
virtual environment in its own storage and to install the `siliconize` package into it. It shows the exact
commands first and runs nothing until you agree. Your own Python environments are not touched, and nothing
needs administrator rights.

**Where the environment is.** In the extension's storage folder, unless that folder's path contains a space (on
macOS it always does: `~/Library/Application Support/...`); then in `~/.siliconize-studio/venv`, because the
Verilator simulator cannot run from a path with a space. To run your own programs with it, or to let Pylance find
`siliconize` (no squiggle under the import), choose its Python with *Python: Select Interpreter*:
`~/.siliconize-studio/venv/bin/python` on macOS, `~/.config/Code/User/globalStorage/hussainak.siliconize-studio/venv/bin/python`
on Linux, `%APPDATA%\Code\User\globalStorage\hussainak.siliconize-studio\venv\Scripts\python.exe` on Windows
(`~/.siliconize-studio/venv` instead wherever that path would contain a space). Installing `siliconize` into your own
environment with `pip install siliconize` works as well.

**Optional tools.** *Siliconize: Toolchain check (doctor)* lists every feature, whether it is ready, and what
it needs. The open-source tools (a simulator, synthesis, place and route, board loaders) are installed into
the private environment with one click from that panel.

![The toolchain panel: a table of features, each ready or missing, with an install button for what can be installed](https://raw.githubusercontent.com/hussainak/siliconize-studio/main/images/toolchain.png)

**Vendor tools.** The tools of the FPGA vendors are used when they are already installed and on your `PATH`.
They are needed only for the devices that have no open-source flow, they cannot be installed from the
extension, and the extension works without them. Some only run on certain systems: Xilinx ISE 14.7 (Spartan-6
and older devices) has Linux and Windows versions only; on macOS it can run from a Docker image named by the
`ISE_IMAGE` environment variable.

## Commands

All commands are in the Command Palette under **Siliconize**.

| Command | What it does |
|---|---|
| Compile | Compiles the function at the cursor and shows its summary and diagnostics |
| Simulate | Runs the generated design against the Python function in a simulator |
| Verify (equivalence chain) | Runs every verification step: compiler model, RTL simulation, netlist simulation |
| View hardware | Opens the hardware view (does not enable the Load button) |
| Switch hardware view (schematic, dataflow, device) | Changes the tab of the hardware view |
| Open generated Verilog beside the source | Shows the read-only Verilog with linked highlighting |
| Enable for FPGA (add hardware type annotations) | Writes hardware types into the signature of a function that is not hardware yet |
| Run on FPGA | Runs the current Python file in a terminal; its hardware functions are loaded onto the selected board (RAM) |
| Run on FPGA with a bitstream... | The same, with a bitstream you pick instead of building one |
| Run with simulated board | The same with a simulated board |
| Run command-line checks in a terminal | Runs `siliconize FILE --top FUNCTION` in a terminal with the switches your settings select (prove, portability, synth, timing, build, ...): the checks the other commands do not cover |
| Prepare for FPGA (build, verify, open the hardware view) | The only way to enable the **Load onto FPGA** button |
| Import model | Converts a model file to a Python module and shows the report |
| Insert call snippet | Writes Python code that calls the design (your function is never edited) |
| Open the Try it panel | Calls the design with your values, in simulation or on the FPGA |
| Select board | Chooses the target board (also in the status bar) |
| Forget confirmed boards and ports | Makes every board and port ask for confirmation again |
| Toolchain check (doctor) | Shows what is installed and what each feature needs |
| Set up or repair the private Python environment | Creates the environment again |
| Install or upgrade siliconize in the private environment | Runs the upgrade (the command is shown first) |
| Restart the siliconize service | Restarts the background compiler process |
| Show the Siliconize sidebar | Opens the sidebar with the functions of the file |
| Refresh the sidebar | Updates the sidebar |
| Show log | Opens the Siliconize output channel |
| Clear diagnostics | Removes the Siliconize problems from the Problems panel |

*Import model* is also in the Explorer context menu of model files. Only **Run on FPGA** and the hardware view's
button load a board, and neither writes flash.

## Settings

| Setting | Default | Meaning |
|---|---|---|
| `siliconizeStudio.board` | empty | The selected board (set it from the status bar) |
| `siliconizeStudio.clockMHz` | `null` | Target clock in MHz; `null` means the board's clock, or the compiler default |
| `siliconizeStudio.strict` | `false` | Treat compiler warnings as errors |
| `siliconizeStudio.autoLanes` | `true` | Automatic lanes: run several copies of a loop design when the device has room, so more calls finish per second; off means one copy (an explicit `lanes=` in the program still wins) |
| `siliconizeStudio.vectors` | `1000` | Random test vectors for Simulate, Verify and the command-line checks when the inputs cannot all be tried |
| `siliconizeStudio.seed` | `1` | Starting number of the random vectors; the same number gives the same vectors |
| `siliconizeStudio.simulator` | `auto` | The open-source simulator: `auto`, `iverilog` or `verilator` |
| `siliconizeStudio.netlist` | empty | The synthesizer behind Verify's netlist step: `ise`, `quartus`, `vivado`, or `yosys-<family>`; empty is Yosys for the board's chip family |
| `siliconizeStudio.prove` | `false` | Command-line checks: also prove the Verilog equals the compiler's model for every input |
| `siliconizeStudio.portability` | `false` | Command-line checks: also check the portable Verilog subset |
| `siliconizeStudio.lint` | `false` | Command-line checks: also lint with Verilator |
| `siliconizeStudio.sim` | `false` | Command-line checks: also run the generated testbench |
| `siliconizeStudio.vcd` | `false` | With the command-line simulation: write the waveforms to a `.vcd` file |
| `siliconizeStudio.dumpIr` | `false` | Command-line checks: also print the optimized dataflow graph |
| `siliconizeStudio.synth` | empty | Command-line checks: synthesize with Yosys for this chip family and report resources |
| `siliconizeStudio.timing` | empty | Command-line checks: place and route with `ise`, `quartus` or `vivado` and report whether the clock is met |
| `siliconizeStudio.build` | `false` | Command-line checks, with a board: build the bitstream and report the clock speed and resources |
| `siliconizeStudio.bundle` | `false` | Command-line checks, with a board: build all hardware functions of the file as one design |
| `siliconizeStudio.toolchain` | `[]` | With a board: generate only these build flows; empty is all of the board's |
| `siliconizeStudio.quick` | `false` | With a board: skip the slow netlist simulation of the command-line checks |
| `siliconizeStudio.leds` | `false` | With a board: show the low bits of each result on the LEDs |
| `siliconizeStudio.port` | empty | Serial port for Run on FPGA (`sim` is the simulated board); empty is the last used port, else found by USB ids |
| `siliconizeStudio.bitstream` | empty | A bitstream built elsewhere that *Run on FPGA with a bitstream* loads without asking |
| `siliconizeStudio.lanes` | `null` | Advanced: this many copies of a multi-cycle design; `null` is automatic |
| `siliconizeStudio.maxMultipliers` | `null` | Advanced: share multipliers so at most this many are used; `null` is the board's chip |
| `siliconizeStudio.maxDividers` | `null` | Advanced: share dividers so at most this many are used; `null` is no limit |
| `siliconizeStudio.exampleArgs` | empty | Prototyping, UNPROVEN: infer the widths of unannotated `int` parameters from a list of example calls such as `[(1, 2), (300, -5)]` |
| `siliconizeStudio.examples` | `[]` | Prototyping, UNPROVEN: Python files run to observe calls of the function |
| `siliconizeStudio.exampleMargin` | `0` | Prototyping: extra bits for every width inferred from examples |
| `siliconizeStudio.defaultHardwareView` | `dataflow` | The view shown first by *View hardware*: `schematic`, `dataflow` or `device` |
| `siliconizeStudio.codeLens.enabled` | `true` | Show the CodeLens above functions |
| `siliconizeStudio.extras` | `["sim", "synth"]` | Tool sets installed into the private environment: `sim`, `synth`, `place`, `boards`, `all` |
| `siliconizeStudio.packageSource` | `siliconize` | What pip installs: a package name, a requirement such as `siliconize>=0.1`, or the path of a local checkout or wheel |
| `siliconizeStudio.pythonPath` | empty | The Python 3.10+ used to create the private environment; empty means search the `PATH` |
| `siliconizeStudio.serviceCommand` | `[]` | Advanced: your own command that starts the service, instead of the private environment |
| `siliconizeStudio.logProtocol` | `false` | Log every message exchanged with the service in the output channel |

In the Settings editor they are grouped as Verification, Board and build, Run, Advanced overrides and Prototyping.
Defaults equal the command line's. The compile service gets the compile options (board, clock, strict, lanes,
multipliers, dividers, automatic lanes, examples); Simulate and Verify get vectors, seed, simulator and netlist;
Run on FPGA passes the board, port, bitstream and automatic lanes to `siliconize run`; the checks that have no
editor view run through the command above.

### Every command-line switch

Each `siliconize` and `siliconize run` option has a counterpart in Studio (`tests/test_docs_current.py` fails when
one has none). Options that make no sense in an editor map to an existing behaviour:

| Option | Studio |
|---|---|
| `source` | The Python file in the editor |
| `--top` | The function the command, lens or sidebar entry is on |
| `--out` | Studio chooses the folder: the service's cache (Open Verilog shows the files); the command-line checks write `build/` next to the file |
| `--version` | The siliconize version in the Toolchain check (doctor) |
| `--list-boards` | The board picker (Select board) |
| `--sim` | `siliconizeStudio.sim`, and the Simulate command |
| `--simulator` | `siliconizeStudio.simulator` |
| `--vcd` | `siliconizeStudio.vcd` |
| `--lint` | `siliconizeStudio.lint`, and the lint step of Verify |
| `--netlist` | `siliconizeStudio.netlist` |
| `--prove` | `siliconizeStudio.prove` |
| `--portability` | `siliconizeStudio.portability` |
| `--synth` | `siliconizeStudio.synth` |
| `--board` | `siliconizeStudio.board` (status bar) |
| `--bundle` | `siliconizeStudio.bundle` |
| `--toolchain` | `siliconizeStudio.toolchain` |
| `--quick` | `siliconizeStudio.quick` |
| `--build` | `siliconizeStudio.build` |
| `--leds` | `siliconizeStudio.leds` |
| `--timing` | `siliconizeStudio.timing` |
| `--strict` | `siliconizeStudio.strict` |
| `--dump-ir` | `siliconizeStudio.dumpIr`, and the dataflow hardware view |
| `--clock` | `siliconizeStudio.clockMHz` |
| `--lanes` | `siliconizeStudio.lanes` |
| `--no-auto-lanes` | `siliconizeStudio.autoLanes` (off is the switch) |
| `--max-multipliers` | `siliconizeStudio.maxMultipliers` |
| `--max-dividers` | `siliconizeStudio.maxDividers` |
| `--vectors` | `siliconizeStudio.vectors` |
| `--seed` | `siliconizeStudio.seed` |
| `--example-args` | `siliconizeStudio.exampleArgs` |
| `--examples` | `siliconizeStudio.examples` |
| `--example-margin` | `siliconizeStudio.exampleMargin` |
| `--port` | `siliconizeStudio.port` |
| `--bitstream` | `siliconizeStudio.bitstream` |

## Safety

An FPGA board is real hardware, so the extension is deliberately careful with it.

* **Two ways to the board, both explicit.** Nothing is loaded by a save, an import or a lens other than the ones
  you press. The paths are the **Load onto FPGA** button inside the hardware view and **Run on FPGA**, which
  runs your program with its hardware functions on the board (RAM only; the first run on a board asks you to
  confirm).
* **Verified first.** The button is enabled only after *Prepare for FPGA* has built the design and every
  verification step has passed. A step that could not run counts as not passed. Editing the source disables
  the button again.
* **You name the port.** For *Load onto FPGA* you type the port, and it is remembered for that board. The Studio
  itself never lists or opens serial ports. *Run on FPGA* passes `--port` only if a port is remembered; otherwise
  `siliconize run` lists the serial devices and opens only the one whose USB ids match the board.
* **Confirmation.** The first load for each board and port asks you to confirm, and remembers the answer.
  *Forget confirmed boards and ports* resets this.
* **RAM, not flash.** The button loads the design into the FPGA's configuration memory: it is gone after a
  power cycle, and what is stored in the board's flash is left as it was. Writing a board's flash is never
  done implicitly, and a flash write asks for confirmation every time: that answer is never remembered.
* **Checked on the board.** After a load, the test vectors are run through the board and compared with the
  Python model. A mismatch is reported as an error, not as a success with a warning.

## Privacy

Siliconize Studio has no telemetry and uses no cloud service. Your code and your models are compiled on your
own computer by a local process that the extension starts. The network is used only when you agree to an
install, which downloads packages with pip.

## Links

* [siliconize](https://github.com/hussainak/siliconize): the compiler and its documentation (language
  reference, supported boards, machine-learning import)
* [Source code of this extension](https://github.com/hussainak/siliconize-studio) and
  [notes for contributors](https://github.com/hussainak/siliconize-studio/blob/main/DEVELOPMENT.md)
* [Report a problem](https://github.com/hussainak/siliconize-studio/issues)
* [Changelog](https://github.com/hussainak/siliconize-studio/blob/main/CHANGELOG.md)

## License

Apache License 2.0. See [LICENSE](https://github.com/hussainak/siliconize-studio/blob/main/LICENSE).
Copyright 2026 Hussain Khan and contributors.

## Disclaimer

Siliconize Studio and siliconize are provided "as is", without warranty of any kind. Passing verification is
strong evidence, not a guarantee: tests cover a finite set of inputs, and tools have bugs. Loading a design
onto hardware is at your own risk. Wrong pin assignments, I/O standards or voltages can damage a board, the
circuits attached to it, or your computer, so check the constraints against your board's documentation before
you load anything. Do not use generated designs where a failure could cause injury or damage without your own
independent review and testing. The full text is in the
[siliconize disclaimer](https://github.com/hussainak/siliconize/blob/main/DISCLAIMER.md).
