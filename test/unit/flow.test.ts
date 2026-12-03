// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hussain Khan and contributors
import * as assert from "assert";
import * as fs from "fs";
import * as path from "path";
import { FpgaSession, LoadDeclined, LoadNotAllowedError } from "../../src/fpgaSession";
import { buildImportParams, classifyModelFile, defaultOutName } from "../../src/modelFiles";
import { renderReport } from "../../src/modelReport";
import { VerifyStep } from "../../src/protocol";
import { fakeClient, raw } from "../helpers";

const pass = (s: string): VerifyStep => ({ step: s, state: "pass" });
const root = path.resolve(__dirname, "../../..");

describe("the Load onto FPGA gate", () => {
  it("refuses to load in every state but ready and done", async () => {
    const s = new FpgaSession();
    let called = false;
    const act = async () => void (called = true);
    await assert.rejects(s.load(act), LoadNotAllowedError);
    s.beginBuild();
    await assert.rejects(s.load(act), LoadNotAllowedError);
    s.finishBuild(false, []);
    await assert.rejects(s.load(act), LoadNotAllowedError);
    assert.strictEqual(called, false);
  });

  it("is ready only when the build passed and every verification step passed", () => {
    const s = new FpgaSession();
    s.beginBuild();
    s.finishBuild(true, [pass("ir"), pass("rtl"), pass("netlist")]);
    assert.strictEqual(s.state, "ready");
    assert.ok(s.canLoad());

    for (const bad of [
      [pass("ir"), { step: "netlist", state: "fail" } as VerifyStep],
      [pass("ir"), { step: "rtl", state: "notRun", detail: "verilator not found" } as VerifyStep],
      [],
    ]) {
      const t = new FpgaSession();
      t.beginBuild();
      t.finishBuild(true, bad);
      assert.strictEqual(t.state, "error");
      assert.ok(!t.canLoad());
    }
  });

  it("loads once ready, reports done, and goes back to idle when the source changes", async () => {
    const s = new FpgaSession();
    const seen: string[] = [];
    s.onChange((st) => seen.push(st));
    s.beginBuild();
    s.finishBuild(true, [pass("ir")]);
    await s.load(async () => "4096/4096");
    assert.strictEqual(s.state, "done");
    assert.strictEqual(s.detail, "4096/4096");
    s.invalidate();
    assert.strictEqual(s.state, "idle");
    assert.ok(!s.canLoad());
    assert.deepStrictEqual(seen, ["building", "ready", "loading", "done", "idle"]);
  });

  it("a declined confirmation returns to ready; a failure is an error", async () => {
    const s = new FpgaSession();
    s.beginBuild();
    s.finishBuild(true, [pass("ir")]);
    await s.load(async () => {
      throw new LoadDeclined();
    });
    assert.strictEqual(s.state, "ready");
    await assert.rejects(
      s.load(async () => {
        throw new Error("port busy");
      }),
      /port busy/,
    );
    assert.strictEqual(s.state, "error");
  });

  it("the fake service sees no run_board unless the gate let the load through", async () => {
    const { client } = fakeClient();
    const s = new FpgaSession();
    const load = () => s.load(async () => void (await client.request("run_board", { inputHash: "h1", port: "sim" })));
    await assert.rejects(load(), LoadNotAllowedError);
    s.beginBuild();
    s.finishBuild(true, [pass("ir")]);
    assert.ok(!(await raw(client, "test/received")).includes("run_board"));
    await load();
    assert.ok((await raw(client, "test/received")).includes("run_board"));
    client.stop();
  });

  it("a failed verification from the service keeps the gate closed", async () => {
    const { client } = fakeClient({ FAKE_VERIFY_FAIL: "1" });
    const r = await client.request("verify", { inputHash: "h1", steps: ["ir", "rtl", "netlist"] });
    const s = new FpgaSession();
    s.beginBuild();
    s.finishBuild(true, r.steps);
    assert.strictEqual(s.state, "error");
    assert.match(s.detail, /netlist failed/);
    assert.ok(!s.canLoad());
    client.stop();
  });
});

describe("no load path outside the hardware view", () => {
  const src = (f: string) => fs.readFileSync(path.join(root, "src", f), "utf8");

  it("run_board is requested from hardwareView.ts only", () => {
    const hits = fs.readdirSync(path.join(root, "src")).filter((f) => /"run_board"/.test(src(f)) && f !== "protocol.ts");
    assert.deepStrictEqual(hits, ["hardwareView.ts"]);
  });

  it("run_board is requested inside the session gate", () => {
    const s = src("hardwareView.ts");
    const at = s.indexOf('"run_board"');
    const gate = s.lastIndexOf("session.load(", at);
    assert.ok(gate > 0 && at - gate < 4000, "the request must sit inside session.load()");
  });

  it("no command, lens or menu entry loads a board", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
    const ids: string[] = pkg.contributes.commands.map((c: { command: string }) => c.command);
    for (const id of ids) {
      assert.ok(!/runOnFpga|writeFlash|loadOnto|runBoard/i.test(id), id);
    }
    assert.ok(ids.includes("siliconizeStudio.prepareForFpga"));
    // Run on FPGA (M15) is the one deliberate exception: it runs the user's program, whose hardware functions go into the
    // board's RAM (never flash), after the same first-time confirmation per board as the hardware view.
    const titles: string[] = pkg.contributes.commands.map((c: { title: string }) => c.title);
    assert.deepStrictEqual(ids.filter((id) => /run/i.test(id)).sort(), ["siliconizeStudio.runProgram", "siliconizeStudio.runProgramSimulated", "siliconizeStudio.runProgramWithBitstream"]);
    assert.ok(titles.includes("Run on FPGA"));
    const run = src("runProgram.ts");
    assert.match(run, /needsConfirmation\(board\.name, port \?\? "", false\)/);
    assert.ok(!/--flash|flash: true/.test(run + src("runModel.ts")));
  });

  it("try_call reaches the board only on the port the hardware view loaded", () => {
    const s = src("tryIt.ts");
    assert.match(s, /const port = loadedPort\(file, top\);/);
    assert.match(s, /m\.target === "fpga" && port !== undefined \? "fpga" : "sim"/);
  });
});

describe("model import flow", () => {
  it("refuses pickles before anything is sent", () => {
    for (const f of ["m.pkl", "forest.joblib", "x.pickle", "xgb.model"]) {
      const r = buildImportParams({ model: f, out: "o.py" });
      assert.ok(!r.ok && /pickle/.test(r.reason), f);
    }
    assert.ok(!classifyModelFile("m.bin").ok);
  });

  it("refuses weight-only files, and needs calibration data of a known kind", () => {
    const st = buildImportParams({ model: "w.safetensors", out: "o.py", calib: "c.npy" });
    assert.ok(!st.ok && /weights only/.test(st.reason));
    assert.ok(!buildImportParams({ model: "m.onnx", out: "o.py" }).ok);
    assert.ok(!buildImportParams({ model: "m.onnx", out: "o.py", calib: "c.txt" }).ok);
    assert.ok(!buildImportParams({ model: "m.onnx", out: "o.py", calib: "c.npy", labels: "y.json" }).ok);
    const r = buildImportParams({ model: "m.onnx", out: "o.py", calib: "c.npy", labels: "y.csv" });
    assert.ok(r.ok);
    assert.deepStrictEqual(r.params, { path: "m.onnx", out: "o.py", calib: "c.npy", labels: "y.csv" });
  });

  it("names the output module", () => {
    assert.strictEqual(defaultOutName("/x/my-model.onnx"), "my_model_fpga.py");
    assert.strictEqual(defaultOutName("/x/3d.h5"), "m_3d_fpga.py");
  });

  it("imports through the service and renders the report", async () => {
    const { client } = fakeClient();
    const built = buildImportParams({ model: "/m/net.onnx", out: "/m/net_fpga.py", calib: "/m/c.npy" });
    assert.ok(built.ok);
    const r = await client.request("import_model", built.params);
    assert.strictEqual(r.module, "/m/net_fpga.py");
    const html = renderReport(r);
    assert.match(html, /96\.7 %/);
    assert.match(html, /96\.0 %/);
    assert.match(html, /99\.0 %/);
    assert.match(html, /Dense\(4 -&#62; 3\)/);
    assert.strictEqual(r.top, "net_fpga");
    assert.match(html, /Prepare for FPGA/);
    assert.doesNotMatch(html, /Load onto FPGA/);
    client.stop();
  });

  it("a pickle never reaches the service", async () => {
    const { client } = fakeClient();
    await client.start();
    assert.ok(!buildImportParams({ model: "rf.pkl", out: "o.py" }).ok);
    assert.ok(!(await raw(client, "test/received")).includes("import_model"));
    client.stop();
  });
});
