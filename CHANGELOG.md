# Changelog

## 0.1.0 (preview)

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
