# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Hussain Khan and contributors
"""Results of the real editor service (`siliconize serve`), saved as it answered, for the regression tests of the
hardware view: the `netlist_json` and `placement` results of the imported Iris classifier
(examples/ml/iris_onnx_fpga.py, made by import_model from examples/ml/iris.onnx) compiled for an ECP5 board
(TRELLIS_FF, CCU2C, MULT18X18D and LUT4 cells, the placed board design, `utilization.raw`, `timing`).

The fields that depend on the cache (inputHash, tool, cached) are left out, and the placement keeps a sample of
its cells (all of the DSP, block RAM and global ones) to keep the file small. make_fixtures.py lists the files.

    python scripts/make_service_fixtures.py [--out demo/fixtures]

Needs the siliconize package importable, Yosys and nextpnr-ecp5.
"""

from __future__ import annotations

import argparse
import io
import json
import shutil
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent

# (fixture file, method) for one design and board
DESIGN, TOP, BOARD = "examples/ml/iris_onnx_fpga.py", "iris_onnx", "ulx3s_12f"
FIXTURES = [("netlist_iris_ecp5.json", "netlist_json"), ("placement_iris_12k.json", "placement")]
SAMPLE = 80          # placed cells kept per kind (lut, ff, io, ...)


def sample(cells: list[dict]) -> list[dict]:
    """Every n-th cell of each kind, at most SAMPLE of a kind (all of the rarer ones)."""
    out = []
    for kind in dict.fromkeys(c["kind"] for c in cells):
        same = [c for c in cells if c["kind"] == kind]
        out += same[::max(1, -(-len(same) // SAMPLE))]
    return out


def main():
    import siliconize
    from siliconize import serve

    ap = argparse.ArgumentParser()
    ap.add_argument("--out", type=Path, default=HERE.parent / "demo" / "fixtures")
    args = ap.parse_args()
    root = Path(siliconize.__file__).resolve().parent.parent
    with tempfile.TemporaryDirectory() as tmp:
        server = serve.Server(io.BytesIO(), io.BytesIO(), Path(tmp) / "cache", workers=1)
        src = Path(tmp) / Path(DESIGN).name
        shutil.copy(root / DESIGN, src)
        req = serve.Request(server, 1, "compile", {})
        h = server.compile(req, {"file": str(src), "top": TOP, "options": {"board": BOARD}})["inputHash"]
        for name, method in FIXTURES:
            result = {k: v for k, v in getattr(server, "m_" + method)(req, {"inputHash": h}).items()
                      if k not in ("inputHash", "tool", "cached")}
            if method == "placement":
                result["cells"] = sample(result["cells"])
            text = json.dumps(result, separators=(",", ":"))
            assert tmp not in text, f"{method}: the result names a local path"
            (args.out / name).write_text(text + "\n")
            print(f"{name}: {len(text) // 1024} KB")


if __name__ == "__main__":
    main()
