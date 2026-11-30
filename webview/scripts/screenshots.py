# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Hussain Khan and contributors
"""Render the demo views to PNG files (light, dark, high contrast) with Playwright and a local Chromium/Chrome.

    python scripts/screenshots.py [--out screenshots] [--browser /path/to/chrome]

Needs the `playwright` Python package; the browser is any installed Chromium or Chrome (found on
PATH, or given with --browser), so no browser download is needed. Build the bundle first
(`npm run build`).
"""

from __future__ import annotations

import argparse
import re
import functools
import http.server
import shutil
import threading
from pathlib import Path

HERE = Path(__file__).resolve().parent
WEBVIEW = HERE.parent
ROOT = WEBVIEW.parent

# (name, query) for each shot. The current set (v4: carry chains as columns and buses, labels that
# never overlap, the parts of a Python line named after its expression) is rendered by default in
# light, dark and high contrast; the earlier sets (--set v3, v2, v1) are kept for comparison.
V4_SHOTS = [
    ("v4_schematic_gcd_ice40", "schematic=netlist_gcd_ice40.json&tab=schematic"),
    ("v4_schematic_gcd_ice40_open", "schematic=netlist_gcd_ice40.json&tab=schematic&open=largest"),
    ("v4_schematic_mac_ice40", "schematic=netlist_mac_ice40.json&device=placement_mac_up5k.json&tab=schematic"),
    ("v4_schematic_mac_xilinx", "schematic=netlist_mac_xilinx.json&tab=schematic"),
    ("v4_schematic_mac_gowin", "schematic=netlist_mac_gowin.json&tab=schematic"),
    ("v4_schematic_mac_ecp5", "schematic=netlist_mac_ecp5.json&tab=schematic"),
    ("v4_schematic_iris_ecp5", "schematic=netlist_iris_ecp5.json&device=placement_iris_12k.json&tab=schematic"),
    ("v4_schematic_add_ice40", "schematic=netlist_add_ice40.json&tab=schematic"),
    ("v4_schematic_ocr8_cnn_top", "schematic=netlist_ocr8_cnn_ice40.json&tab=schematic&context=ml"),
    ("v4_schematic_ocr8_cnn_open", "schematic=netlist_ocr8_cnn_ice40.json&tab=schematic&context=ml&open=largest"),
    ("v4_schematic_fft32_loop_top", "schematic=netlist_fft32_loop_ice40.json&tab=schematic"),
    ("v4_schematic_fft32_loop_open", "schematic=netlist_fft32_loop_ice40.json&tab=schematic&open=largest"),
    ("v4_dataflow_gcd", "dataflow=dataflow_gcd.json&tab=dataflow"),
    ("v4_device_gcd_up5k", "device=placement_gcd_up5k.json&schematic=netlist_gcd_ice40.json&tab=device"),
]
V3_SHOTS = [
    ("v3_schematic_gcd_ice40", "schematic=netlist_gcd_ice40.json&tab=schematic"),
    ("v3_schematic_gcd_ice40_open", "schematic=netlist_gcd_ice40.json&tab=schematic&open=largest"),
    ("v3_schematic_mac_ice40", "schematic=netlist_mac_ice40.json&device=placement_mac_up5k.json&tab=schematic"),
    ("v3_schematic_mac_xilinx", "schematic=netlist_mac_xilinx.json&tab=schematic"),
    ("v3_schematic_ocr8_cnn_top", "schematic=netlist_ocr8_cnn_ice40.json&tab=schematic&context=ml"),
    ("v3_schematic_ocr8_cnn_open", "schematic=netlist_ocr8_cnn_ice40.json&tab=schematic&context=ml&open=largest"),
    ("v3_schematic_ocr8_cnn_focus", "schematic=netlist_ocr8_cnn_ice40.json&tab=schematic&context=ml&open=largest&focus=array"),
    ("v3_schematic_fft32_loop_top", "schematic=netlist_fft32_loop_ice40.json&tab=schematic"),
    ("v3_schematic_fft32_loop_open", "schematic=netlist_fft32_loop_ice40.json&tab=schematic&open=largest"),
    ("v3_dataflow_gcd", "dataflow=dataflow_gcd.json&tab=dataflow"),
    ("v3_dataflow_dot8", "dataflow=dataflow_dot8.json&tab=dataflow"),
    ("v3_device_gcd_up5k", "device=placement_gcd_up5k.json&schematic=netlist_gcd_ice40.json&tab=device"),
    ("v3_device_ocr8_estimate_ml", "device=placement_ocr8_cnn_spartan6_estimate.json&tab=device&context=ml"),
]
V2_SHOTS = [
    ("v2_schematic_ocr8_cnn_top", "schematic=netlist_ocr8_cnn_ice40.json&tab=schematic&context=ml"),
    ("v2_schematic_ocr8_cnn_open", "schematic=netlist_ocr8_cnn_ice40.json&tab=schematic&context=ml&open=largest"),
    ("v2_schematic_ocr8_cnn_focus", "schematic=netlist_ocr8_cnn_ice40.json&tab=schematic&context=ml&open=largest&focus=array"),
    ("v2_schematic_fft32_loop_top", "schematic=netlist_fft32_loop_ice40.json&tab=schematic"),
    ("v2_schematic_gcd_ice40", "schematic=netlist_gcd_ice40.json&tab=schematic"),
    ("v2_schematic_gcd_ice40_focus", "schematic=netlist_gcd_ice40.json&tab=schematic&focus=array"),
    ("v2_schematic_gcd_xilinx", "schematic=netlist_gcd_xilinx.json&tab=schematic"),
    ("v2_schematic_mac_ice40", "schematic=netlist_mac_ice40.json&device=placement_mac_up5k.json&tab=schematic"),
    ("v2_schematic_mac_xilinx", "schematic=netlist_mac_xilinx.json&tab=schematic"),
    ("v2_dataflow_dot8", "dataflow=dataflow_dot8.json&tab=dataflow"),
    ("v2_device_gcd_up5k", "device=placement_gcd_up5k.json&schematic=netlist_gcd_ice40.json&tab=device"),
    ("v2_device_ocr8_estimate_ml", "device=placement_ocr8_cnn_spartan6_estimate.json&tab=device&context=ml"),
]
SHOTS = [
    ("schematic_gcd_ice40", "schematic=netlist_gcd_ice40.json&tab=schematic"),
    ("schematic_gcd_ice40_flat_zoom", "schematic=netlist_gcd_ice40.json&tab=schematic&group=flat&zoomin=6"),
    ("schematic_mac_ice40", "schematic=netlist_mac_ice40.json&device=placement_mac_up5k.json&tab=schematic"),
    ("schematic_mac_xilinx", "schematic=netlist_mac_xilinx.json&tab=schematic"),
    ("schematic_fir_generic_modules", "schematic=netlist_fir_generic.json&tab=schematic"),
    ("schematic_fir_ice40_lines", "schematic=netlist_fir_ice40.json&tab=schematic&group=line"),
    ("schematic_add_generic", "schematic=netlist_add_generic.json&tab=schematic"),
    ("schematic_ocr8_cnn_ice40", "schematic=netlist_ocr8_cnn_ice40.json&tab=schematic&context=ml"),
    ("dataflow_gcd", "dataflow=dataflow_gcd.json&tab=dataflow"),
    ("dataflow_dot8", "dataflow=dataflow_dot8.json&tab=dataflow"),
    ("dataflow_mac4", "dataflow=dataflow_mac4.json&tab=dataflow"),
    ("device_gcd_up5k", "device=placement_gcd_up5k.json&schematic=netlist_gcd_ice40.json&tab=device"),
    ("device_fir_hx8k", "device=placement_fir_hx8k.json&tab=device"),
    ("device_ocr8_estimate_ml", "device=placement_ocr8_cnn_spartan6_estimate.json&tab=device&context=ml"),
    # side panel / button states
    ("panel_load_building", "device=placement_gcd_up5k.json&tab=device&load=building&detail=yosys%20%2B%20nextpnr-ice40"),
    ("panel_load_done", "device=placement_gcd_up5k.json&tab=device&load=done&detail=demo%3A%2065536%2F65536%20results%20matched%20Python%2C%201950%20calls%2Fs%2C%200%20link%20retries"),
    ("panel_load_error", "device=placement_gcd_up5k.json&tab=device&load=error&detail=demo%3A%20no%20board%20answered%20on%20the%20port"),
]


def find_browser(explicit: str | None) -> str:
    for cand in [explicit, shutil.which("google-chrome"), shutil.which("chromium"), shutil.which("chromium-browser")]:
        if cand and Path(cand).exists():
            return cand
    raise SystemExit("no Chromium/Chrome found; pass --browser")


class Quiet(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *a):
        pass


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", type=Path, default=WEBVIEW / "screenshots")
    ap.add_argument("--browser")
    ap.add_argument("--only", help="substring filter on shot names")
    ap.add_argument("--set", choices=("v1", "v2", "v3", "v4"), default="v4", help="which set of shots to render")
    ap.add_argument("--themes", default=None, help="comma-separated themes (default: all of the set's)")
    ap.add_argument("--width", type=int, default=1440)
    ap.add_argument("--height", type=int, default=880)
    args = ap.parse_args()
    from playwright.sync_api import sync_playwright

    args.out = args.out.resolve()
    args.out.mkdir(parents=True, exist_ok=True)
    srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), functools.partial(Quiet, directory=str(ROOT)))
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    base = f"http://127.0.0.1:{srv.server_address[1]}/webview/demo/view.html"
    with sync_playwright() as p:
        browser = p.chromium.launch(executable_path=find_browser(args.browser), args=["--no-sandbox"])
        page = browser.new_page(viewport={"width": args.width, "height": args.height}, device_scale_factor=1)
        errors: list[str] = []
        page.on("pageerror", lambda e: errors.append(str(e)))
        for name, query in {"v1": SHOTS, "v2": V2_SHOTS, "v3": V3_SHOTS, "v4": V4_SHOTS}[args.set]:
            if args.only and args.only not in name:
                continue
            fx = re.search(r"schematic=([\w.]+)", query)
            if fx and not (WEBVIEW / "demo" / "fixtures" / fx.group(1)).exists():
                print(f"skipped {name}: {fx.group(1)} not built (make_fixtures.py --large)")
                continue
            for theme in (args.themes.split(",") if args.themes else ("light", "dark") if args.set == "v1" else ("light", "dark", "hc")):
                page.goto(f"{base}?{query}&theme={theme}")
                page.wait_for_function("document.body.dataset.demoLoaded === '1' && !document.body.dataset.busy", timeout=180000)
                grp = re.search(r"group=(\w+)", query)
                if grp:
                    page.select_option("select.hv-select", grp.group(1))
                    page.wait_for_function("!document.body.dataset.busy", timeout=180000)
                zoom = re.search(r"zoomin=(\d+)", query)
                for _ in range(int(zoom.group(1)) if zoom else 0):
                    page.keyboard.press("+")
                page.wait_for_timeout(400)
                path = args.out / f"{name}_{theme}.png"
                page.screenshot(path=str(path))
                status = page.inner_text(".hv-status")
                print(path.relative_to(WEBVIEW) if path.is_relative_to(WEBVIEW) else path, "|", " ".join(status.split()))
        browser.close()
    srv.shutdown()
    if errors:
        raise SystemExit("page errors:\n" + "\n".join(errors))


if __name__ == "__main__":
    main()
