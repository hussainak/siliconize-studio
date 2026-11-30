// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hussain Khan and contributors
import * as path from "path";
import { ServiceClient } from "../src/serviceClient";

export const FAKE = path.resolve(__dirname, "../../test/fixtures/fakeService.js");

export function fakeClient(env: NodeJS.ProcessEnv = {}): { client: ServiceClient; log: string[] } {
  const log: string[] = [];
  const client = new ServiceClient(() => ({ command: process.execPath, args: [FAKE], env }), { info: (l) => log.push(l) }, "/work");
  return { client, log };
}

// The test-only methods of the fake service are not in MethodMap.
export function raw(client: ServiceClient, method: string, params?: unknown, token?: Parameters<ServiceClient["request"]>[2]): Promise<any> {
  return (client as any).request(method, params, token);
}
