# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Hussain Khan and contributors
"""Build the demo fixtures from real designs.

Every netlist fixture is the Yosys `write_json` output (after `synth_<family>`) of Verilog that
siliconize generated from a Python design, with the source map of that Verilog (`source`: the Python
lines of every generated statement, read from the comments siliconize writes, and the functions and
loops of the Python file); every placed device fixture and every critical path is nextpnr's own
result. Only the dataflow fixtures (ir_graph + schedule) and the vendor "estimate"
fixture are written by hand here, following the JSON shapes of the design document, until the
service provides them.

Usage (needs the siliconize package importable, and yowasp-yosys / yowasp-nextpnr-ice40):

    python scripts/make_fixtures.py [--out demo/fixtures] [--jobs 4]
"""

from __future__ import annotations

import argparse
import concurrent.futures as cf
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent


def find_siliconize_root() -> Path:
    import siliconize  # noqa: F401  (must be importable)
    return Path(siliconize.__file__).resolve().parent.parent


def tool(name: str) -> str:
    cand = Path(sys.executable).parent / name
    if cand.exists():
        return str(cand)
    found = shutil.which(name)
    if not found:
        sys.exit(f"{name} not found (pip install yowasp-yosys yowasp-nextpnr-ice40)")
    return found


# (fixture name, source file relative to the siliconize repo or this folder, top function)
DESIGNS = [
    ("add", "examples/add.py", "add"),
    ("gcd", "examples/gcd.py", "gcd"),
    ("fir", "examples/fir.py", "fir"),
    ("mac", "designs/mac.py", "mac"),
    ("fft32_loop", "benchmarks/fft/fft.py", "fft32_loop"),
    ("ocr8_cnn", "examples/ml/ocr8_cnn_fpga.py", "ocr8_cnn"),
]

# Results of the editor service itself (`siliconize serve`), written by make_service_fixtures.py (the imported Iris
# classifier compiled for ulx3s_12f: netlist_json and placement). Not rebuilt here, only listed.
SERVICE_FIXTURES = [
    ("schematic", "netlist_iris_ecp5.json", "iris_onnx (ecp5, from the service)"),
    ("device", "placement_iris_12k.json", "iris_onnx with its board wrapper on ECP5 12k (placed, sample of cells)"),
]

# (design, family label, yosys synthesis command)
NETLISTS = [
    ("add", "ice40", "synth_ice40"), ("add", "generic", "synth"),
    ("gcd", "ice40", "synth_ice40"), ("gcd", "generic", "synth"),
    ("gcd", "ecp5", "synth_ecp5"), ("gcd", "xilinx", "synth_xilinx -family xc7"),
    ("gcd", "gowin", "synth_gowin"),
    ("fir", "ice40", "synth_ice40"), ("fir", "generic", "synth"),
    ("mac", "ice40", "synth_ice40 -dsp"), ("mac", "ecp5", "synth_ecp5"),
    ("mac", "xilinx", "synth_xilinx -family xc7"), ("mac", "gowin", "synth_gowin"),
    ("ocr8_cnn", "ice40", "synth_ice40"),
    ("ocr8_cnn", "spartan6", "synth_xilinx -family xc6s"),
]

# (design, nextpnr device flags) for real placements
PLACEMENTS = [
    ("gcd", ["--up5k", "--package", "sg48"], "up5k"),
    ("mac", ["--up5k", "--package", "sg48"], "up5k"),
    ("fir", ["--hx8k", "--package", "ct256"], "hx8k"),
]

TILE_TYPES = {"logic_tile": "logic", "io_tile": "io", "ramb_tile": "ram", "ramt_tile": "ram",
              "dsp0_tile": "dsp", "dsp1_tile": "dsp", "dsp2_tile": "dsp", "dsp3_tile": "dsp",
              "ipcon_tile": "ipcon"}


def run(cmd, cwd, timeout=1800):
    r = subprocess.run(cmd, cwd=cwd, capture_output=True, text=True, timeout=timeout)
    if r.returncode != 0:
        raise RuntimeError(f"{' '.join(cmd[:3])}... failed:\n{r.stdout[-2000:]}\n{r.stderr[-2000:]}")
    return r.stdout


def design_src(rel: str, sroot: Path) -> Path:
    p = HERE / rel
    return p if p.exists() else sroot / rel


SRC_RE = re.compile(r"^(?P<file>[^:|]+):(?P<l1>\d+)\.(?P<c1>\d+)-(?P<l2>\d+)\.(?P<c2>\d+)$")


def clean_src(src: str | None) -> str | None:
    """Keep only the design's own source ranges (drop the techmap library ranges)."""
    if not src:
        return None
    keep = [s for s in src.split("|") if not s.startswith("/") and SRC_RE.match(s)]
    return "|".join(keep) or None


KEEP_PARAMS = {"LUT_INIT", "INIT", "WIDTH", "A_WIDTH", "B_WIDTH", "Y_WIDTH", "A_SIGNED", "B_SIGNED",
               "CARRY_ENABLE", "DFF_ENABLE", "TOPOUTPUT_SELECT", "BOTOUTPUT_SELECT", "READ_MODE", "WRITE_MODE"}


def truthy(v) -> bool:
    """Yosys attribute values are numbers or binary strings ("000...1")."""
    return v is not None and str(v).strip("0") != ""


def strip_netlist(d: dict) -> dict:
    """Drop the cell library modules and the attributes the views do not use (keeps files small)."""
    mods = {}
    for name, m in d["modules"].items():
        a = m.get("attributes", {})
        if truthy(a.get("blackbox")) or truthy(a.get("whitebox")):
            continue
        cells = {}
        for cn, c in m["cells"].items():
            if c["type"] == "$scopeinfo":
                continue
            out = {"type": c["type"], "port_directions": c.get("port_directions", {}),
                   "connections": c["connections"]}
            if c.get("hide_name"):
                out["hide_name"] = 1
            params = {k: v for k, v in c.get("parameters", {}).items() if k in KEEP_PARAMS}
            if params:
                out["parameters"] = params
            src = clean_src(c.get("attributes", {}).get("src"))
            if src:
                out["attributes"] = {"src": src}
            cells[cn] = out
        nets = {}
        for nn, n in m["netnames"].items():
            out = {"bits": n["bits"]}
            if n.get("hide_name"):
                out["hide_name"] = 1
            src = clean_src(n.get("attributes", {}).get("src"))
            if src:
                out["attributes"] = {"src": src}
            nets[nn] = out
        mattrs = {k: v for k, v in a.items() if k in ("top",)}
        src = clean_src(a.get("src"))
        if src:
            mattrs["src"] = src
        mods[name] = {"attributes": mattrs, "ports": m["ports"], "cells": cells, "netnames": nets}
    return {"creator": short_creator(d), "modules": mods}


def short_creator(d: dict) -> str:
    """Yosys version without the compiler and build path."""
    return d.get("creator", "Yosys").split(", Clang")[0].split(" (git")[0]


# --- Python source map -------------------------------------------------------------------------------
# siliconize ends every generated Verilog statement with the Python lines it implements
# (`// gcd.py:20` or `// fft.py:65-66,91 util.py:4`). The schematic groups cells by these.
SRC_COMMENT = re.compile(r"  // ([\w.-]+\.py:[\d,.-]+(?: [\w.-]+\.py:[\d,.-]+)*)\s*$")
DRIVEN = re.compile(r"^\s*(?:(?:wire|reg|output\s+reg|output\s+wire|assign)\s+)?(?:signed\s+)?(?:\[[^\]]*\]\s*)?"
                    r"([A-Za-z_]\w*)\s*(?:\[[^\]]*\]\s*)*(?:<=|=|;)")


def parse_refs(comment: str) -> list[tuple[str, int]]:
    refs = []
    for part in comment.split(" "):
        fname, _, items = part.rpartition(":")
        for item in items.split(","):
            if not item or item.startswith("."):  # ",..." marks a shortened list
                continue
            lo, _, hi = item.partition("-")
            refs.extend((fname, n) for n in range(int(lo), int(hi or lo) + 1))
    return refs


def source_map(vfile: Path, pyfile: Path, top: str) -> dict:
    """The `source` part of a netlist result: generated Verilog line -> (driven name, Python lines),
    and for each Python file its scopes and the text of the lines that became hardware."""
    from siliconize.srcmap import python_scopes  # the service's `source` uses the same

    statements = []
    used: dict[str, set[int]] = {}
    for n, line in enumerate(vfile.read_text().splitlines(), 1):
        m = SRC_COMMENT.search(line)
        if not m:
            continue
        refs = parse_refs(m.group(1))
        d = DRIVEN.match(line)
        statements.append([n, d.group(1) if d else "", [[f, ln] for f, ln in refs]])
        for f, ln in refs:
            used.setdefault(f, set()).add(ln)
    files = {}
    for fname, lines in used.items():
        entry: dict = {"lines": {}, "scopes": []}
        path = pyfile if fname == pyfile.name else pyfile.parent / fname
        if path.exists():
            text = path.read_text()
            src = text.splitlines()
            entry["scopes"] = python_scopes(text, top)
            want = set(lines) | {s["line"] for s in entry["scopes"]}
            # a decorated function: `def` is the line that names it
            entry["lines"] = {str(n): " ".join(src[n - 1].split()) for n in sorted(want) if 0 < n <= len(src)}
        files[fname] = entry
    return {"verilog": {vfile.name: statements}, "python": files, "top": top}


def lc_to_cells(name: str, netlist_cells: dict) -> list[str]:
    """nextpnr's packed cell names back to netlist cells: 'X_LC' is LUT X (and the flip-flop it feeds),
    'X$CARRY' the carry X, 'X_DSP'/'X_RAM' the DSP/RAM X; 'p[3]$sb_io' the top-level port p."""
    if name.endswith("$sb_io"):
        return ["port:" + re.sub(r"\[\d+\]$", "", name[: -len("$sb_io")])]
    base = name
    for suf in ("$CARRY", "_LC", "_DSP", "_RAM"):
        if base.endswith(suf):
            base = base[: -len(suf)]
    return [base] if base in netlist_cells else []


def ffs_fed_by(cells: dict) -> dict:
    """{LUT cell: flip-flop cell whose D input is that LUT's output} (one LC holds both)."""
    drv = {}
    for n, c in cells.items():
        if c["type"].startswith("SB_LUT"):
            for b in c["connections"].get("O", []):
                drv[b] = n
    out = {}
    for n, c in cells.items():
        if c["type"].startswith("SB_DFF"):
            for b in c["connections"].get("D", []):
                if b in drv:
                    out[drv[b]] = n
    return out


def critical_from_report(report: dict, netlist_cells: dict) -> dict | None:
    """The worst register-to-register path of nextpnr's timing report (else the worst path), as
    netlist cells (and top-level ports) with their tile locations."""
    paths = report.get("critical_paths") or []
    if not paths:
        return None
    clocked = [p for p in paths if "posedge" in str(p.get("from")) and "posedge" in str(p.get("to"))]
    worst = max(clocked or paths, key=lambda p: sum(s["delay"] for s in p["path"]))
    ff_of = ffs_fed_by(netlist_cells)
    cells, locs = [], []

    def add(c, loc):
        if c not in cells:
            cells.append(c)
            locs.append(loc)

    for seg in worst["path"]:
        for end in ("from", "to"):
            for c in lc_to_cells(seg[end]["cell"], netlist_cells):
                if seg["type"] == "clk-to-q" and end == "from" and c in ff_of:
                    add(ff_of[c], seg[end]["loc"])
                    continue
                add(c, seg[end]["loc"])
                if seg["type"] == "setup" and end == "to" and c in ff_of:
                    add(ff_of[c], seg[end]["loc"])
    delay = sum(s["delay"] for s in worst["path"])
    fmax = report.get("fmax", {})
    clk = next(iter(fmax.values()), {})
    return {"cells": cells, "locs": locs, "delayNs": round(delay, 3),
            "from": worst.get("from"), "to": worst.get("to"),
            "fmaxMHz": round(clk.get("achieved", 0), 2) or None, "source": "nextpnr-ice40 timing report"}


def ref_of(src: str | None) -> list[dict]:
    if not src:
        return []
    refs = []
    for s in src.split("|"):
        m = SRC_RE.match(s)
        if m:
            refs.append({"file": m["file"], "line": int(m["l1"]), "col": int(m["c1"]) - 1,
                         "endLine": int(m["l2"]), "endCol": int(m["c2"]) - 1})
    return refs


def lc_kind(c: dict) -> str:
    p = c.get("parameters", {})
    t = c["type"]
    if t == "ICESTORM_LC":
        ff, carry, lut = truthy(p.get("DFF_ENABLE")), truthy(p.get("CARRY_ENABLE")), truthy(p.get("LUT_INIT"))
        return "carry" if carry else ("lut+ff" if (ff and lut) else ("ff" if ff else "lut"))
    return {"SB_IO": "io", "SB_GB": "global", "ICESTORM_DSP": "dsp", "ICESTORM_RAM": "ram",
            "SB_MAC16": "dsp", "SB_RAM40_4K": "ram"}.get(t, "other")


def placement_from(placed: dict, asc: str, report: dict, device: str, netlist_cells: set[str]) -> dict:
    tiles, cols, rows = [], 0, 0
    for line in asc.splitlines():
        if line.startswith(".") and "_tile " in line:
            kind, x, y = line[1:].split()
            x, y = int(x), int(y)
            tiles.append([x, y, TILE_TYPES.get(kind, kind)])
            cols, rows = max(cols, x + 1), max(rows, y + 1)
    top = next(iter(placed["modules"].values()))
    cells = []
    for name, c in top["cells"].items():
        bel = c.get("attributes", {}).get("NEXTPNR_BEL")
        if not bel:
            continue
        x, y, z = bel.split("/")
        zi = int(re.sub(r"\D", "", z) or 0)
        cells.append({"name": name, "type": c["type"], "kind": lc_kind(c), "x": int(x[1:]), "y": int(y[1:]),
                      "z": zi, "refs": ref_of(clean_src(c.get("attributes", {}).get("src")))})
    cells.sort(key=lambda c: (c["x"], c["y"], c["z"], c["name"]))
    u = report.get("utilization", {})

    def ut(k):
        e = u.get(k)
        return [e["used"], e["available"]] if e else None

    n_lut = sum(1 for c in cells if c["kind"] in ("lut", "lut+ff", "carry"))
    n_ff = sum(1 for c in cells if c["kind"] in ("ff", "lut+ff"))
    lcs = ut("ICESTORM_LC")
    util = {"luts": [n_lut, lcs[1]] if lcs else None, "ffs": [n_ff, lcs[1]] if lcs else None,
            "lcs": lcs, "dsp": ut("ICESTORM_DSP"), "bram": ut("ICESTORM_RAM"), "io": ut("SB_IO")}
    crit = critical_from_report(report, netlist_cells)
    return {"kind": "placed", "placer": "nextpnr-ice40", "device": {"name": device, "family": "ice40",
            "cols": cols, "rows": rows, "lcPerTile": 8, "tiles": tiles},
            "cells": cells, "utilization": {k: v for k, v in util.items() if v},
            "critical": crit}


def build_design(name, rel, top, sroot, work: Path):
    out = work / name
    if (out / f"{top}.v").exists():  # cached in --work
        return out
    env = dict(os.environ)
    subprocess.run([sys.executable, "-m", "siliconize", str(design_src(rel, sroot)), "--top", top, "-o", str(out)],
                   check=True, capture_output=True, text=True, env=env, timeout=1800)
    return out


def synth(design, family, cmd, work: Path, yosys: str, top_of: dict) -> tuple[str, str, Path]:
    d = work / design
    top = top_of[design]
    vfile = f"{top}.v"
    jname = f"{design}_{family}.json"
    if not (d / jname).exists():
            run([yosys, "-q", "-p", f"read_verilog {vfile}; {cmd} -top {top}; write_json {jname}"], cwd=d)
    return design, family, d / jname


def place(design, flags, device, work: Path, nextpnr: str):
    d = work / design
    if (d / f"{design}.asc").exists():
        return design, device
    run([nextpnr, *flags, "--json", f"{design}_ice40.json", "--pcf-allow-unconstrained", "--freq", "50",
         "--seed", "1", "--write", f"{design}_placed.json", "--report", f"{design}_report.json",
         "--asc", f"{design}.asc", "-q"], cwd=d)
    return design, device


def dump(obj, path: Path):
    path.write_text(json.dumps(obj, separators=(",", ":"), sort_keys=False) + "\n")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", type=Path, default=HERE.parent / "demo" / "fixtures")
    ap.add_argument("--jobs", type=int, default=max(1, min(4, (os.cpu_count() or 2) // 2)))
    ap.add_argument("--large", action="store_true",
                    help="also build the 19k-cell fft32_loop ice40 netlist (about 10 MB; not kept in the repository)")
    ap.add_argument("--work", type=Path, default=None, help="build directory (default: a temporary one)")
    args = ap.parse_args()
    sroot = find_siliconize_root()
    yosys, nextpnr = tool("yowasp-yosys"), tool("yowasp-nextpnr-ice40")
    work = args.work or Path(tempfile.mkdtemp(prefix="fixtures-"))
    work.mkdir(parents=True, exist_ok=True)
    args.out.mkdir(parents=True, exist_ok=True)
    top_of = {n: t for n, _, t in DESIGNS}
    src_of = {n: design_src(rel, sroot) for n, rel, _ in DESIGNS}
    if args.large:
        NETLISTS.append(("fft32_loop", "ice40", "synth_ice40"))
    index = {"schematic": [], "dataflow": [], "device": []}
    with cf.ThreadPoolExecutor(args.jobs) as ex:
        needed = {n for n, _, _ in NETLISTS}
        list(ex.map(lambda d: build_design(*d, sroot, work), [d for d in DESIGNS if d[0] in needed]))
        netlists = list(ex.map(lambda n: synth(*n, work, yosys, top_of), NETLISTS))
        list(ex.map(lambda p: place(p[0], p[1], p[2], work, nextpnr), PLACEMENTS))
    placed_devices = {p[0]: p[2] for p in PLACEMENTS}
    s6_counts: dict[str, dict] = {}
    for design, family, jpath in netlists:
        raw = json.loads(jpath.read_text())
        net = strip_netlist(raw)
        top = top_of[design]
        cellnames = net["modules"][top]["cells"] if top in net["modules"] else {}
        result = {"top": top, "family": family, "tool": {"yosys": short_creator(raw)}, "yosys": net,
                  "critical": None, "source": source_map(work / design / f"{top}.v", src_of[design], top)}
        if family == "ice40" and design in placed_devices:
            report = json.loads((work / design / f"{design}_report.json").read_text())
            crit = critical_from_report(report, cellnames)
            if crit:
                crit.pop("locs", None)
                result["critical"] = crit
        fname = f"netlist_{design}_{family}.json"
        if family == "spartan6":
            s6_counts[design] = count_types(net["modules"][top])
            continue
        dump(result, args.out / fname)
        if design == "fft32_loop":  # the --large fixture is not listed (not kept in the repository)
            continue
        index["schematic"].append({"file": fname, "title": f"{design} ({family})",
                                   "cells": sum(len(m["cells"]) for m in net["modules"].values())})
    for design, device in placed_devices.items():
        d = work / design
        net = json.loads((d / f"{design}_ice40.json").read_text())
        cellnames = net["modules"][top_of[design]]["cells"]
        pl = placement_from(json.loads((d / f"{design}_placed.json").read_text()), (d / f"{design}.asc").read_text(),
                            json.loads((d / f"{design}_report.json").read_text()), device, cellnames)
        pl["top"] = top_of[design]
        fname = f"placement_{design}_{device}.json"
        dump(pl, args.out / fname)
        index["device"].append({"file": fname, "title": f"{design} on {device} (placed)"})
    # The vendor-only family: a packed estimate from the cell counts of the real Spartan-6 netlist.
    est = estimate_spartan6("ocr8_cnn", s6_counts["ocr8_cnn"])
    dump(est, args.out / "placement_ocr8_cnn_spartan6_estimate.json")
    index["device"].append({"file": "placement_ocr8_cnn_spartan6_estimate.json",
                            "title": "ocr8_cnn on xc6slx9 (estimate)"})
    for fname, obj in HAND_DATAFLOW.items():
        dump(obj, args.out / fname)
        index["dataflow"].append({"file": fname, "title": obj["title"]})
    for view, fname, title in SERVICE_FIXTURES:   # kept as they were saved, when present
        path = args.out / fname
        if path.exists():
            entry = {"file": fname, "title": title}
            if view == "schematic":
                entry["cells"] = sum(len(m["cells"]) for m in json.loads(path.read_text())["yosys"]["modules"].values())
            index[view].append(entry)
    dump(CONTEXTS, args.out / "contexts.json")
    dump(index, args.out / "index.json")
    print(f"fixtures written to {args.out}")


def count_types(module: dict) -> dict:
    counts: dict[str, int] = {}
    for c in module["cells"].values():
        counts[c["type"]] = counts.get(c["type"], 0) + 1
    return counts


def estimate_spartan6(top: str, counts: dict) -> dict:
    """A packed estimate on xc6slx9: the counts spread over the device's columns in proportion."""
    luts = sum(v for k, v in counts.items() if k.startswith("LUT"))
    ffs = sum(v for k, v in counts.items() if k.startswith("FD"))
    carry = counts.get("CARRY4", 0)
    dsp = sum(v for k, v in counts.items() if k.startswith("DSP48"))
    bram = sum(v for k, v in counts.items() if k.startswith("RAMB"))
    # I/O is left out: on a board the design sits behind the host link wrapper, not on 700 pins
    return {"kind": "estimate", "placer": "fit model (cell counts from yosys synth_xilinx -family xc6s)",
            "top": top,
            "device": {"name": "xc6slx9", "family": "spartan6", "cols": 34, "rows": 32, "slicesPerTile": 2,
                       "lutsPerTile": 8, "columns": [{"x": 6, "type": "ram"}, {"x": 16, "type": "dsp"},
                                                     {"x": 27, "type": "ram"}], "ioRing": True, "tiles": []},
            "cells": [],
            "counts": {"luts": luts, "ffs": ffs, "carry": carry, "dsp": dsp, "bram": bram},
            "utilization": {"luts": [luts, 5720], "ffs": [ffs, 11440], "dsp": [dsp, 16], "bram": [bram, 32]}}


# --- hand-written dataflow fixtures (ir_graph + schedule, design document section 3.1) ---------------
# gcd: transcribed from `siliconize examples/gcd.py --dump-ir` (12 operations, one while loop at line 19).
GCD_GRAPH = {
    "inputs": [0, 1], "outputs": [9],
    "nodes": [
        {"id": 0, "op": "input", "name": "a", "args": [], "lo": 0, "hi": 255, "width": 8, "signed": False, "refs": [{"line": 14}]},
        {"id": 1, "op": "input", "name": "b", "args": [], "lo": 0, "hi": 255, "width": 8, "signed": False, "refs": [{"line": 14}]},
        {"id": 3, "op": "const", "value": 0, "args": [], "lo": 0, "hi": 0, "width": 1, "signed": False, "refs": []},
        {"id": 4, "op": "eq", "args": [0, 3], "lo": 0, "hi": 1, "width": 1, "signed": False, "refs": [{"line": 15}], "delayNs": 1.1},
        {"id": 5, "op": "mux", "args": [4, 1, 0], "lo": 0, "hi": 255, "width": 8, "signed": False, "refs": [{"line": 16}], "delayNs": 0.9},
        {"id": 6, "op": "eq", "args": [1, 3], "lo": 0, "hi": 1, "width": 1, "signed": False, "refs": [{"line": 17}], "delayNs": 1.1},
        {"id": 7, "op": "mux", "args": [6, 5, 1], "lo": 0, "hi": 255, "width": 8, "signed": False, "refs": [{"line": 18}], "delayNs": 0.9},
        {"id": 9, "op": "reg", "name": "a_q", "args": [5, 15], "lo": 0, "hi": 255, "width": 8, "signed": False, "refs": [{"line": 19}]},
        {"id": 10, "op": "reg", "name": "b_q", "args": [7, 16], "lo": 0, "hi": 255, "width": 8, "signed": False, "refs": [{"line": 19}]},
        {"id": 11, "op": "ne", "args": [9, 10], "lo": 0, "hi": 1, "width": 1, "signed": False, "refs": [{"line": 19}], "delayNs": 1.4},
        {"id": 12, "op": "gt", "args": [9, 10], "lo": 0, "hi": 1, "width": 1, "signed": False, "refs": [{"line": 20}], "delayNs": 2.3},
        {"id": 13, "op": "sub", "args": [9, 10], "lo": -255, "hi": 255, "width": 9, "signed": True, "refs": [{"line": 21}], "delayNs": 2.6},
        {"id": 14, "op": "sub", "args": [10, 9], "lo": -255, "hi": 255, "width": 9, "signed": True, "refs": [{"line": 23}], "delayNs": 2.6},
        {"id": 15, "op": "mux", "args": [12, 13, 9], "lo": 0, "hi": 255, "width": 8, "signed": False, "refs": [{"line": 20}, {"line": 21}], "delayNs": 0.9},
        {"id": 16, "op": "mux", "args": [12, 10, 14], "lo": 0, "hi": 255, "width": 8, "signed": False, "refs": [{"line": 20}, {"line": 23}], "delayNs": 0.9},
        {"id": 17, "op": "output", "name": "result", "args": [9], "lo": 0, "hi": 255, "width": 8, "signed": False, "refs": [{"line": 24}]},
    ],
}
GCD_SCHEDULE = {
    "kind": "fsm",
    "blocks": [
        {"id": 0, "kind": "entry", "line": 14, "cyclesPerIteration": 1, "nodes": [0, 1, 3, 4, 5, 6, 7]},
        {"id": 1, "kind": "loop", "loopKind": "while", "line": 19, "maxTrips": 65536, "cyclesPerIteration": 1,
         "ii": 1, "nodes": [9, 10, 11, 12, 13, 14, 15, 16], "carried": [9, 10]},
        {"id": 2, "kind": "exit", "line": 24, "cyclesPerIteration": 1, "nodes": [17]},
    ],
    "units": [],
    "nodeCycle": {"0": 0, "1": 0, "3": 0, "4": 0, "5": 0, "6": 0, "7": 0, "9": 1, "10": 1, "11": 1, "12": 1,
                  "13": 1, "14": 1, "15": 1, "16": 1, "17": 2},
    "latency": {"min": 2, "max": 65538},
}

# dot8: an 8-element dot product as a pipelined hardware loop (one multiplier shared, II = 1, 3 stages):
# illustrates overlapped iterations in the schedule chart.
DOT_NODES = [
    {"id": 0, "op": "input", "name": "x", "args": [], "lo": -128, "hi": 127, "width": 8, "signed": True, "refs": [{"line": 9}]},
    {"id": 1, "op": "input", "name": "w", "args": [], "lo": -128, "hi": 127, "width": 8, "signed": True, "refs": [{"line": 9}]},
    {"id": 2, "op": "reg", "name": "i", "args": [9], "lo": 0, "hi": 8, "width": 4, "signed": False, "refs": [{"line": 11}]},
    {"id": 3, "op": "reg", "name": "acc", "args": [8], "lo": -131072, "hi": 131072, "width": 19, "signed": True, "refs": [{"line": 10}]},
    {"id": 4, "op": "memrd", "name": "x[i]", "args": [0, 2], "lo": -128, "hi": 127, "width": 8, "signed": True, "refs": [{"line": 12}], "delayNs": 2.0},
    {"id": 5, "op": "memrd", "name": "w[i]", "args": [1, 2], "lo": -128, "hi": 127, "width": 8, "signed": True, "refs": [{"line": 12}], "delayNs": 2.0},
    {"id": 6, "op": "mul", "args": [4, 5], "lo": -16256, "hi": 16384, "width": 16, "signed": True, "refs": [{"line": 12}], "delayNs": 4.2, "unit": "mul0"},
    {"id": 7, "op": "reg", "name": "p", "args": [6], "lo": -16256, "hi": 16384, "width": 16, "signed": True, "refs": [{"line": 12}]},
    {"id": 8, "op": "add", "args": [3, 7], "lo": -131072, "hi": 131072, "width": 19, "signed": True, "refs": [{"line": 12}], "delayNs": 2.1},
    {"id": 9, "op": "add", "args": [2, 10], "lo": 0, "hi": 8, "width": 4, "signed": False, "refs": [{"line": 11}], "delayNs": 0.8},
    {"id": 10, "op": "const", "value": 1, "args": [], "lo": 1, "hi": 1, "width": 1, "signed": False, "refs": []},
    {"id": 11, "op": "output", "name": "result", "args": [3], "lo": -131072, "hi": 131072, "width": 19, "signed": True, "refs": [{"line": 13}]},
]
DOT_SCHEDULE = {
    "kind": "fsm",
    "blocks": [
        {"id": 0, "kind": "loop", "loopKind": "for", "line": 11, "maxTrips": 8, "cyclesPerIteration": 3, "ii": 1,
         "nodes": [2, 3, 4, 5, 6, 7, 8, 9, 10], "carried": [2, 3]},
        {"id": 1, "kind": "exit", "line": 13, "cyclesPerIteration": 1, "nodes": [11]},
    ],
    "units": [{"name": "mul0", "class": "mul", "nodes": [6]}],
    "nodeCycle": {"0": 0, "1": 0, "2": 0, "9": 0, "10": 0, "4": 0, "5": 0, "6": 1, "7": 2, "3": 2, "8": 2, "11": 3},
    "latency": {"min": 11, "max": 11},
}

# mac4: four products that share two multipliers (the shared-unit drawing).
MAC4_NODES = [
    {"id": i, "op": "input", "name": n, "args": [], "lo": -128, "hi": 127, "width": 8, "signed": True, "refs": [{"line": 8}]}
    for i, n in enumerate(["a0", "b0", "a1", "b1", "a2", "b2", "a3", "b3"])
] + [
    {"id": 8, "op": "mul", "args": [0, 1], "lo": -16256, "hi": 16384, "width": 16, "signed": True, "refs": [{"line": 9}], "unit": "mul0", "delayNs": 4.2},
    {"id": 9, "op": "mul", "args": [2, 3], "lo": -16256, "hi": 16384, "width": 16, "signed": True, "refs": [{"line": 9}], "unit": "mul1", "delayNs": 4.2},
    {"id": 10, "op": "mul", "args": [4, 5], "lo": -16256, "hi": 16384, "width": 16, "signed": True, "refs": [{"line": 10}], "unit": "mul0", "delayNs": 4.2},
    {"id": 11, "op": "mul", "args": [6, 7], "lo": -16256, "hi": 16384, "width": 16, "signed": True, "refs": [{"line": 10}], "unit": "mul1", "delayNs": 4.2},
    {"id": 12, "op": "add", "args": [8, 9], "lo": -32512, "hi": 32768, "width": 17, "signed": True, "refs": [{"line": 9}], "delayNs": 1.9},
    {"id": 13, "op": "add", "args": [10, 11], "lo": -32512, "hi": 32768, "width": 17, "signed": True, "refs": [{"line": 10}], "delayNs": 1.9},
    {"id": 14, "op": "add", "args": [12, 13], "lo": -65024, "hi": 65536, "width": 18, "signed": True, "refs": [{"line": 11}], "delayNs": 2.0},
    {"id": 15, "op": "output", "name": "result", "args": [14], "lo": -65024, "hi": 65536, "width": 18, "signed": True, "refs": [{"line": 11}]},
]
MAC4_SCHEDULE = {
    "kind": "fsm",
    "blocks": [{"id": 0, "kind": "entry", "line": 8, "cyclesPerIteration": 3, "nodes": list(range(16))}],
    "units": [{"name": "mul0", "class": "mul", "nodes": [8, 10]}, {"name": "mul1", "class": "mul", "nodes": [9, 11]}],
    "nodeCycle": {**{str(i): 0 for i in range(8)}, "8": 0, "9": 0, "12": 0, "10": 1, "11": 1, "13": 1, "14": 2, "15": 2},
    "latency": {"min": 3, "max": 3},
}

HAND_DATAFLOW = {
    "dataflow_gcd.json": {"title": "gcd (FSM, while loop)", "top": "gcd", "file": "gcd.py",
                          "graph": GCD_GRAPH, "schedule": GCD_SCHEDULE},
    "dataflow_dot8.json": {"title": "dot8 (pipelined loop, II 1)", "top": "dot8", "file": "dot8.py",
                           "graph": {"inputs": [0, 1], "outputs": [11], "nodes": DOT_NODES}, "schedule": DOT_SCHEDULE},
    "dataflow_mac4.json": {"title": "mac4 (two shared multipliers)", "top": "mac4", "file": "mac4.py",
                           "graph": {"inputs": list(range(8)), "outputs": [15], "nodes": MAC4_NODES},
                           "schedule": MAC4_SCHEDULE},
}

# Side panel contexts for the demo: verification and, for the ML design, the model summary (the
# accuracy figures are the ones recorded in the generated module's header). No board by default: the
# demo picks one only when a placement for that board's device is shown ("boards", keyed by device).
CONTEXTS = {
    "default": {
        "build": {"state": "ok", "detail": "netlist and bitstream built"},
        "verify": [{"step": "python", "state": "pass", "detail": "golden model"},
                   {"step": "ir", "state": "pass", "detail": "exhaustive or 1000+ vectors"},
                   {"step": "rtl", "state": "pass", "detail": "verilator"},
                   {"step": "netlist", "state": "pass", "detail": "iverilog, yosys netlist"},
                   {"step": "board", "state": "notRun", "detail": "load the design to run it"}],
    },
    "ml": {
        "build": {"state": "ok", "detail": "estimate only (vendor flow)"},
        "verify": [{"step": "python", "state": "pass"}, {"step": "ir", "state": "pass", "detail": "1000 vectors"},
                   {"step": "rtl", "state": "pass", "detail": "verilator, 1000 vectors"},
                   {"step": "netlist", "state": "notRun", "detail": "vendor tool not found"},
                   {"step": "board", "state": "notRun"}],
        "model": {"name": "ocr8_cnn", "framework": "PyTorch", "float_accuracy": 0.933, "int8_accuracy": 0.933,
                  "agreement": 0.989, "split": "test", "n": 360},
    },
    "boards": {
        "up5k": {"name": "icebreaker", "title": "iCEBreaker", "device": "up5k", "port": "/dev/ttyUSB1"},
        "hx8k": {"name": "ice40hx8k_breakout", "title": "iCE40-HX8K Breakout", "device": "hx8k", "port": "/dev/ttyUSB1"},
        "xc6slx9": {"name": "mojo_v3", "title": "Mojo V3", "device": "xc6slx9", "port": None},
    },
}

if __name__ == "__main__":
    main()
