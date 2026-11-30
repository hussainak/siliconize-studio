// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hussain Khan and contributors
import * as assert from "assert";
import { FrameDecoder, RpcError, cancelledError, encodeFrame, isCancelled, serviceErrorName } from "../../src/protocol";

describe("framing", () => {
  it("encodes with the byte length", () => {
    const f = encodeFrame({ jsonrpc: "2.0", method: "x", params: { s: "é" } });
    const text = f.toString("utf8");
    const len = Number(/Content-Length: (\d+)/.exec(text)![1]);
    assert.strictEqual(len, Buffer.byteLength(text.split("\r\n\r\n")[1]));
  });

  it("decodes a message split at every byte boundary", () => {
    const f = encodeFrame({ jsonrpc: "2.0", id: 1, result: { t: "größe ☃" } });
    for (let cut = 1; cut < f.length; cut++) {
      const d = new FrameDecoder();
      const a = d.push(f.subarray(0, cut));
      const b = d.push(f.subarray(cut));
      assert.strictEqual(a.length + b.length, 1, `cut ${cut}`);
    }
  });

  it("decodes several messages in one chunk", () => {
    const f = Buffer.concat([1, 2, 3].map((id) => encodeFrame({ jsonrpc: "2.0", id, result: id })));
    assert.strictEqual(new FrameDecoder().push(f).length, 3);
  });

  it("reports a bad header and a bad body, then carries on", () => {
    const errors: string[] = [];
    const d = new FrameDecoder((e) => errors.push(e.message));
    const bad = Buffer.from("X-Other: 1\r\n\r\n");
    const badBody = Buffer.from("Content-Length: 3\r\n\r\n{x}");
    const good = encodeFrame({ jsonrpc: "2.0", id: 9, result: 1 });
    const out = d.push(Buffer.concat([bad, badBody, good]));
    assert.strictEqual(out.length, 1);
    assert.strictEqual(errors.length, 2);
  });
});

describe("error names", () => {
  it("reads data.kind, else the numeric code", () => {
    assert.strictEqual(serviceErrorName({ code: -32003, message: "", data: { kind: "stale" } }), "stale");
    assert.strictEqual(serviceErrorName({ code: -32002, message: "" }), "toolMissing");
    assert.strictEqual(serviceErrorName({ code: -32007, message: "" }), "toolFailed");
    assert.strictEqual(serviceErrorName({ code: -32006, message: "", data: { kind: "boardError" } }), "boardError");
    assert.strictEqual(serviceErrorName({ code: -32000, message: "" }), undefined);
    assert.strictEqual(serviceErrorName({ code: -32000, message: "", data: { kind: "nonsense" } }), undefined);
  });

  it("gives the data of an error by name", () => {
    const e = new RpcError({ code: -32002, message: "m", data: { kind: "toolMissing", feature: "schematic", install: "pip install x" } }, "netlist_json");
    assert.deepStrictEqual([e.kind, e.feature, e.install], ["toolMissing", "schematic", "pip install x"]);
    const link = { retries: 3, crcErrors: 1, timeouts: 2, outOfStep: 0 };
    assert.deepStrictEqual(new RpcError({ code: -32006, message: "m", data: { kind: "boardError", link } }, "run_board").link, link);
    assert.ok(isCancelled(cancelledError("compile")));
    assert.ok(!isCancelled(e));
  });
});
