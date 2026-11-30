// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hussain Khan and contributors
import * as assert from "assert";
import { RpcError } from "../../src/protocol";
import { ServiceClient, ServiceCrashedError } from "../../src/serviceClient";
import { fakeClient, raw } from "../helpers";

describe("ServiceClient against the fake service", function () {
  this.timeout(15000);
  let client: ServiceClient;
  let log: string[];
  beforeEach(() => ({ client, log } = fakeClient()));
  afterEach(() => client.stop());

  it("starts on demand, initializes and answers typed requests", async () => {
    const boards = await client.request("boards", undefined);
    assert.strictEqual(boards[0].name, "icebreaker");
    assert.strictEqual(client.info?.version, "0.1.0");
  });

  it("runs many requests concurrently with distinct ids", async () => {
    const rs = await Promise.all(
      [1, 2, 3, 4, 5].map((v) => client.request("compile", { file: "/w/a.py", text: "x", version: v, top: "mac" })),
    );
    assert.deepStrictEqual(rs.map((r) => r.inputHash), ["h1", "h2", "h3", "h4", "h5"]);
  });

  it("returns compile diagnostics for a failing compile", async () => {
    const r = await client.request("compile", { file: "/w/a.py", text: "BAD", version: 1, top: "mac" });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.diagnostics[0].ref?.line, 2);
  });

  it("reads the generated Verilog from the path the service names", async () => {
    const r = await client.request("compile", { file: "/w/a.py", text: "x", version: 1, top: "mac" });
    assert.match(require("fs").readFileSync(r.verilog!.design, "utf8"), /module mac[\s\S]*a\.py:2/);
  });

  it("decodes non-ASCII text", async () => {
    assert.strictEqual((await raw(client, "test/unicode")).text, "größe ☃ 😀");
  });

  it("delivers notifications", async () => {
    const seen: string[] = [];
    client.onNotification("verify/step", (p) => seen.push((p as { step: string }).step));
    await client.request("verify", { inputHash: "h1", steps: ["ir", "rtl"] });
    assert.deepStrictEqual(seen, ["ir", "rtl"]);
  });

  it("maps errors to RpcError with a kind", async () => {
    await assert.rejects(raw(client, "test/toolMissing"), (e: unknown) => e instanceof RpcError && e.kind === "toolMissing" && e.feature === "schematic" && /siliconize\[synth\]/.test(e.install ?? ""));
    await assert.rejects(raw(client, "nope"), (e: unknown) => e instanceof RpcError && e.kind === "methodNotFound");
    await assert.rejects(raw(client, "fit", { top: "mac" }), (e: unknown) => e instanceof RpcError && e.kind === "invalidParams");
  });

  it("cancels: sends $/cancelRequest and rejects locally", async () => {
    await client.start();
    let fire = () => {};
    const token = { isCancellationRequested: false, onCancellationRequested: (l: () => void) => ((fire = l), { dispose() {} }) };
    const p = raw(client, "test/slow", undefined, token);
    setTimeout(() => ((token.isCancellationRequested = true), fire()), 50);
    await assert.rejects(p, (e: unknown) => e instanceof RpcError && e.kind === "cancelled");
    await new Promise((r) => setTimeout(r, 100));
    const got: string[] = await raw(client, "test/received");
    assert.ok(got.some((g) => g.startsWith("cancel:")), got.join());
  });

  it("an already cancelled token never sends the request", async () => {
    await client.start();
    const token = { isCancellationRequested: true, onCancellationRequested: () => ({ dispose() {} }) };
    await assert.rejects(client.request("boards", undefined, token));
    const got: string[] = await raw(client, "test/received");
    assert.ok(!got.includes("boards"));
  });

  it("rejects pending requests on a crash, reports it, and restarts on the next request", async () => {
    let crashed = "";
    client.onCrash((d) => (crashed = d));
    await client.start();
    await assert.rejects(raw(client, "test/crash"), (e: unknown) => e instanceof ServiceCrashedError);
    assert.match(crashed, /exit 3/);
    assert.strictEqual(client.running, false);
    const boards = await client.request("boards", undefined);
    assert.strictEqual(boards.length, 1);
    assert.ok(log.filter((l) => l.startsWith("start:")).length >= 2);
  });

  it("explicit restart is not reported as a crash", async () => {
    let crashes = 0;
    client.onCrash(() => crashes++);
    await client.start();
    await client.restart();
    await client.request("boards", undefined);
    assert.strictEqual(crashes, 0);
  });

  it("fails cleanly when the command does not exist", async () => {
    const c = new ServiceClient(() => ({ command: "/nonexistent/python", args: [] }), { info: () => {} });
    await assert.rejects(c.start(), ServiceCrashedError);
    c.stop();
  });
});
