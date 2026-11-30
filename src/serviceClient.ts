// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hussain Khan and contributors

// JSON-RPC client over a child process. No dependency on the vscode module (unit-testable).
import { spawn, ChildProcess } from "child_process";
import {
  CANCEL_METHOD,
  FrameDecoder,
  InitializeResult,
  MethodMap,
  MethodName,
  PROTOCOL_VERSION,
  RpcError,
  RpcMessage,
  RpcRequest,
  cancelledError,
  encodeFrame,
  isRequest,
  isResponse,
} from "./protocol";

export interface LaunchSpec {
  command: string;
  args: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}

export interface Logger {
  info(line: string): void;
}

/** Structurally compatible with vscode.CancellationToken. */
export interface CancelSignal {
  readonly isCancellationRequested: boolean;
  onCancellationRequested(listener: () => void): { dispose(): void };
}

export class ServiceCrashedError extends Error {
  constructor(detail: string) {
    super(`The siliconize service stopped: ${detail}`);
    this.name = "ServiceCrashedError";
  }
}
export class ProtocolMismatchError extends Error {
  constructor(public readonly serviceProtocol: number) {
    super(`The service speaks protocol ${serviceProtocol}, the extension needs ${PROTOCOL_VERSION}. Update siliconize.`);
    this.name = "ProtocolMismatchError";
  }
}

interface Pending {
  method: string;
  resolve(v: unknown): void;
  reject(e: unknown): void;
  sub?: { dispose(): void };
}

type NotificationHandler = (params: unknown) => void;

export class ServiceClient {
  private proc?: ChildProcess;
  private starting?: Promise<InitializeResult>;
  private nextId = 1;
  private pending = new Map<number | string, Pending>();
  private handlers = new Map<string, Set<NotificationHandler>>();
  private crashListeners = new Set<(detail: string) => void>();
  private stopping = false;
  /** Result of the last successful initialize. */
  info?: InitializeResult;

  constructor(
    private readonly getLaunch: () => LaunchSpec | Promise<LaunchSpec>,
    private readonly log: Logger,
    private readonly root?: string,
    private readonly traceProtocol: () => boolean = () => false,
  ) {}

  get running(): boolean {
    return this.proc !== undefined;
  }

  onNotification(method: string, h: NotificationHandler): { dispose(): void } {
    let set = this.handlers.get(method);
    if (!set) {
      set = new Set();
      this.handlers.set(method, set);
    }
    set.add(h);
    return { dispose: () => set.delete(h) };
  }

  onCrash(l: (detail: string) => void): { dispose(): void } {
    this.crashListeners.add(l);
    return { dispose: () => this.crashListeners.delete(l) };
  }

  /** Start the process if needed and run initialize. Called by request(). */
  start(): Promise<InitializeResult> {
    if (!this.starting) {
      const p = this.launch();
      this.starting = p;
      p.catch(() => {
        if (this.starting === p) {
          this.starting = undefined;
        }
      });
    }
    return this.starting;
  }

  private async launch(): Promise<InitializeResult> {
    const spec = await this.getLaunch();
    this.log.info(`start: ${spec.command} ${spec.args.join(" ")}`);
    this.stopping = false;
    const proc = spawn(spec.command, spec.args, {
      cwd: spec.cwd,
      env: { ...process.env, PYTHONUNBUFFERED: "1", ...spec.env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.proc = proc;
    const decoder = new FrameDecoder((e) => this.log.info(`protocol error: ${e.message}`));
    proc.stdout!.on("data", (d: Buffer) => {
      for (const m of decoder.push(d)) {
        this.dispatch(m);
      }
    });
    let errBuf = "";
    proc.stderr!.on("data", (d: Buffer) => {
      errBuf = (errBuf + d.toString("utf8")).slice(-4000);
      for (const line of d.toString("utf8").split(/\r?\n/)) {
        if (line) {
          this.log.info(`[service] ${line}`);
        }
      }
    });
    const failed = new Promise<never>((_, reject) => {
      proc.once("error", (e) => reject(new ServiceCrashedError(e.message)));
    });
    proc.stdin!.on("error", () => undefined);
    proc.once("exit", (code, signal) => {
      const detail = `exit ${code ?? signal}${errBuf ? `: ${errBuf.trim().split("\n").pop()}` : ""}`;
      this.onExit(proc, detail);
    });
    proc.once("error", (e) => this.onExit(proc, e.message));

    const init = this.send("initialize", { protocol: PROTOCOL_VERSION, root: this.root }, undefined);
    let res: InitializeResult;
    try {
      res = (await Promise.race([init, failed])) as InitializeResult;
    } catch (e) {
      // A service that speaks another protocol refuses initialize and names its own.
      const theirs = e instanceof RpcError ? (e.rpc.data as { protocol?: unknown } | undefined)?.protocol : undefined;
      if (typeof theirs === "number" && theirs !== PROTOCOL_VERSION) {
        this.stop();
        throw new ProtocolMismatchError(theirs);
      }
      throw e;
    }
    if (res.protocol !== PROTOCOL_VERSION) {
      this.stop();
      throw new ProtocolMismatchError(res.protocol);
    }
    this.info = res;
    return res;
  }

  private onExit(proc: ChildProcess, detail: string): void {
    if (this.proc !== proc) {
      return;
    }
    this.proc = undefined;
    this.starting = undefined;
    const expected = this.stopping;
    this.stopping = false;
    const err = new ServiceCrashedError(detail);
    const all = [...this.pending.values()];
    this.pending.clear();
    for (const p of all) {
      p.sub?.dispose();
      p.reject(err);
    }
    this.log.info(`service ended (${detail})`);
    if (!expected) {
      for (const l of this.crashListeners) {
        l(detail);
      }
    }
  }

  private dispatch(m: RpcMessage): void {
    if (this.traceProtocol()) {
      this.log.info(`<- ${JSON.stringify(m).slice(0, 2000)}`);
    }
    if (isResponse(m)) {
      if (m.id === null) {
        return;
      }
      const p = this.pending.get(m.id);
      if (!p) {
        return; // late answer to a cancelled request
      }
      this.pending.delete(m.id);
      p.sub?.dispose();
      if (m.error) {
        p.reject(new RpcError(m.error, p.method));
      } else {
        p.resolve(m.result);
      }
    } else if (isRequest(m)) {
      // The extension serves no methods.
      this.write({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: `method not found: ${m.method}` } } as RpcMessage);
    } else {
      const set = this.handlers.get(m.method);
      if (set) {
        for (const h of [...set]) {
          try {
            h(m.params);
          } catch (e) {
            this.log.info(`notification handler failed: ${String(e)}`);
          }
        }
      }
    }
  }

  private write(m: RpcMessage): void {
    if (this.traceProtocol()) {
      this.log.info(`-> ${JSON.stringify(m).slice(0, 2000)}`);
    }
    const stdin = this.proc?.stdin;
    if (!stdin || stdin.destroyed) {
      throw new ServiceCrashedError("not running");
    }
    stdin.write(encodeFrame(m));
  }

  private send(method: string, params: unknown, token: CancelSignal | undefined): Promise<unknown> {
    return new Promise((resolve, reject) => {
      if (token?.isCancellationRequested) {
        reject(cancelledError(method));
        return;
      }
      const id = this.nextId++;
      const entry: Pending = { method, resolve, reject };
      this.pending.set(id, entry);
      if (token) {
        entry.sub = token.onCancellationRequested(() => {
          if (!this.pending.delete(id)) {
            return;
          }
          try {
            this.write({ jsonrpc: "2.0", method: CANCEL_METHOD, params: { id } });
          } catch {
            /* service already gone */
          }
          reject(cancelledError(method));
        });
      }
      const req: RpcRequest = { jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) };
      try {
        this.write(req);
      } catch (e) {
        this.pending.delete(id);
        entry.sub?.dispose();
        reject(e);
      }
    });
  }

  /** Typed request. Starts (or restarts after a crash) the service on demand. */
  async request<M extends Exclude<MethodName, "initialize">>(
    method: M,
    params: MethodMap[M][0],
    token?: CancelSignal,
  ): Promise<MethodMap[M][1]> {
    await this.start();
    return (await this.send(method, params, token)) as MethodMap[M][1];
  }

  stop(): void {
    const p = this.proc;
    if (p) {
      this.stopping = true;
      p.kill();
    }
  }

  async restart(): Promise<void> {
    const p = this.proc;
    if (p) {
      this.stopping = true;
      const gone = new Promise<void>((r) => p.once("exit", () => r()));
      p.kill();
      await gone;
    }
    this.starting = undefined;
  }
}
