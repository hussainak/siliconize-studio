// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hussain Khan and contributors

// The ONE module that knows the wire format of the siliconize service
// (`python -m siliconize serve`): framing, message shapes, method names, error codes.
// Everything else in the extension goes through the typed ServiceClient.
// The contract is docs/SERVICE_PROTOCOL.md of the siliconize repository; keep the two in step.

export const PROTOCOL_VERSION = 1;

/** Cancellation notification (LSP style). Params: { id }. */
export const CANCEL_METHOD = "$/cancelRequest";

// ---------------------------------------------------------------- JSON-RPC 2.0 -----------------

export type RpcId = number | string;

export interface RpcRequest {
  jsonrpc: "2.0";
  id: RpcId;
  method: string;
  params?: unknown;
}
export interface RpcNotification {
  jsonrpc: "2.0";
  method: string;
  params?: unknown;
}
export interface RpcErrorObject {
  code: number;
  message: string;
  data?: unknown;
}
export interface RpcResponse {
  jsonrpc: "2.0";
  id: RpcId | null;
  result?: unknown;
  error?: RpcErrorObject;
}
export type RpcMessage = RpcRequest | RpcNotification | RpcResponse;

export function isResponse(m: RpcMessage): m is RpcResponse {
  return "id" in m && !("method" in m);
}
export function isRequest(m: RpcMessage): m is RpcRequest {
  return "id" in m && "method" in m;
}

// ---------------------------------------------------------------- error codes ------------------

/** `error.data.kind` of the service's error responses, with their JSON-RPC codes. */
export const ERROR_CODES = {
  parseError: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internalError: -32603,
  compileError: -32001,
  toolMissing: -32002,
  stale: -32003,
  timeout: -32004,
  boardBusy: -32005,
  boardError: -32006,
  toolFailed: -32007,
  cancelled: -32800,
} as const;
export type ServiceErrorName = keyof typeof ERROR_CODES;

/** The name of an error: `data.kind`, else the name of its numeric code. */
export function serviceErrorName(e: RpcErrorObject): ServiceErrorName | undefined {
  const kind = (e.data as { kind?: unknown } | undefined)?.kind;
  if (typeof kind === "string" && kind in ERROR_CODES) {
    return kind as ServiceErrorName;
  }
  return (Object.keys(ERROR_CODES) as ServiceErrorName[]).find((k) => ERROR_CODES[k] === e.code);
}

export class RpcError extends Error {
  constructor(
    public readonly rpc: RpcErrorObject,
    public readonly method: string,
  ) {
    super(rpc.message);
    this.name = "RpcError";
  }
  get kind(): ServiceErrorName | undefined {
    return serviceErrorName(this.rpc);
  }
  private data<T>(key: string): T | undefined {
    return (this.rpc.data as Record<string, T> | undefined)?.[key];
  }
  /** toolMissing: the feature id of the toolchain check. */
  get feature(): string | undefined {
    const f = this.data<unknown>("feature");
    return typeof f === "string" ? f : undefined;
  }
  /** toolMissing: the install command or hint. */
  get install(): string | undefined {
    const f = this.data<unknown>("install");
    return typeof f === "string" ? f : undefined;
  }
  /** compileError: the diagnostics of the failed compile. */
  get diagnostics(): Diagnostic[] | undefined {
    return this.data<Diagnostic[]>("diagnostics");
  }
  /** boardError: the link counters, when the link got that far. */
  get link(): LinkStats | undefined {
    return this.data<LinkStats | null>("link") ?? undefined;
  }
}

/** The error of a request this side cancelled (the service answers the same kind). */
export function cancelledError(method: string): RpcError {
  return new RpcError({ code: ERROR_CODES.cancelled, message: `${method} cancelled`, data: { kind: "cancelled" } }, method);
}
export function isCancelled(e: unknown): boolean {
  return e instanceof RpcError && e.kind === "cancelled";
}

// ---------------------------------------------------------------- framing ----------------------

export function encodeFrame(msg: RpcMessage): Buffer {
  const body = Buffer.from(JSON.stringify(msg), "utf8");
  return Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "ascii"), body]);
}

/** Incremental decoder for "Content-Length" framed JSON (the LSP base protocol). */
export class FrameDecoder {
  private buf: Buffer = Buffer.alloc(0);

  constructor(private readonly onError: (e: Error) => void = () => undefined) {}

  push(chunk: Buffer): RpcMessage[] {
    this.buf = this.buf.length === 0 ? chunk : Buffer.concat([this.buf, chunk]);
    const out: RpcMessage[] = [];
    for (;;) {
      const end = this.buf.indexOf("\r\n\r\n");
      if (end < 0) {
        return out;
      }
      const header = this.buf.subarray(0, end).toString("ascii");
      const m = /^content-length:\s*(\d+)\s*$/im.exec(header);
      if (!m) {
        this.onError(new Error(`frame header without Content-Length: ${JSON.stringify(header)}`));
        this.buf = this.buf.subarray(end + 4);
        continue;
      }
      const len = Number(m[1]);
      const start = end + 4;
      if (this.buf.length < start + len) {
        return out;
      }
      const body = this.buf.subarray(start, start + len).toString("utf8");
      this.buf = this.buf.subarray(start + len);
      try {
        out.push(JSON.parse(body) as RpcMessage);
      } catch (e) {
        this.onError(e instanceof Error ? e : new Error(String(e)));
      }
    }
  }
}

// ---------------------------------------------------------------- shared shapes ----------------

/** Source reference. Lines are 1-based, columns 0-based; `file` is the path the client sent. */
export interface Ref {
  file?: string;
  line: number;
  col?: number;
  endLine?: number;
  endCol?: number;
}

export type Severity = "error" | "warning" | "information";

export interface Diagnostic {
  severity: Severity;
  /** compileError | range | timing | unproven | warning | note */
  code?: string;
  message: string;
  ref?: Ref;
}

/** Versions behind an answer: {siliconize, protocol, <tool>: version or null}. */
export type ToolVersions = Record<string, string | number | null>;

/** What every analysis result also carries. */
export interface Answer {
  inputHash?: string;
  tool?: ToolVersions;
  cached?: boolean;
}

export interface Summary {
  luts?: number | null;
  dsp?: number | null;
  ffs?: number | null;
  /** [observed minimum, proven maximum]; null for cycle-level designs */
  latencyCycles?: [number, number] | null;
  clockMHz?: number | null;
  fmaxMHz?: number | null;
  timingMet?: boolean | null;
  family?: string;
  /** The delay model behind fmaxMHz and timingMet, e.g. "ice40 model, not calibrated". */
  timingModel?: string;
  resourceSource?: string | null;
}

/** The clock a design can run at against the one it must run at, and where the figure is from. */
export interface Timing {
  fmaxMHz: number;
  periodNs: number;
  clockMHz?: number | null;
  met?: boolean | null;
  /** true: the compiler's delay model; false: a place-and-route tool's report. */
  estimated: boolean;
  source: string;
}

export interface Port {
  name: string;
  type: string;
}

export interface FunctionInfo {
  name: string;
  ref?: Ref;
}

// ---------------------------------------------------------------- methods ----------------------

export interface InitializeParams {
  protocol: number;
  root?: string;
  cacheDir?: string;
  cacheLimitMB?: number;
}
export interface InitializeResult {
  version: string;
  protocol: number;
  tools: Record<string, string | null>;
  cacheDir: string;
  methods: string[];
}

export interface CompileOptions {
  board?: string | null;
  /** MHz, or text such as "50MHz" or "20ns" */
  clock?: number | string | null;
  strict?: boolean;
  lanes?: number | null;
  /** false: no automatic choice of the lane count (one lane unless `lanes` is given); default true */
  autoLanes?: boolean;
  multipliers?: number | null;
  dividers?: number | null;
  /** UNPROVEN prototyping: a Python literal list of example calls, extra bits for the inferred widths, and files to observe */
  exampleArgs?: string | null;
  exampleMargin?: number;
  examples?: string[];
}
export interface CompileParams {
  file: string;
  text?: string;
  version?: number;
  top?: string;
  options?: CompileOptions;
}
export interface CompileResult extends Answer {
  ok: boolean;
  top?: string | null;
  version?: number | null;
  kind?: "dataflow" | "stream" | "cycle";
  diagnostics: Diagnostic[];
  summary?: Summary;
  signature?: { inputs: Port[]; outputs: Port[] };
  functions?: FunctionInfo[];
  /** Absolute paths of the generated files in the service's cache. */
  verilog?: { design: string; testbench: string; directory: string };
}

/** A design: the `inputHash` of a compile (`top`, when given, must be that design's top). */
export interface DesignParams {
  inputHash: string;
  top?: string;
}

export interface IrNode {
  id: number;
  op: string;
  args: number[];
  lo?: number;
  hi?: number;
  width?: number;
  signed?: boolean;
  /** The Python lines the node came from (`file`: the base name). */
  refs?: Array<{ file?: string; line: number }>;
  delayNs?: number | null;
  unit?: string | null;
  name?: string;
  value?: number;
  attrs?: Record<string, unknown>;
}
export interface IrGraphResult extends Answer {
  kind: string;
  name: string;
  family?: string;
  nodes: IrNode[];
  inputs: Array<Port & { node: number }>;
  outputs: Array<Port & { node: number }>;
  critical?: { nodes: number[]; delayNs: number; source: string } | null;
}

export interface ScheduleBlock {
  id: number;
  kind: string;
  loopKind?: string;
  line?: number;
  maxTrips?: number;
  cyclesPerIteration?: number;
  /** Initiation interval of a pipelined loop. */
  ii?: number;
  nodes: number[];
}
export interface ScheduleResult extends Answer {
  kind: string;
  blocks: ScheduleBlock[];
  units: Array<{ name: string; class: string; nodes: number[] }>;
  nodeCycle: Record<string, number>;
  latency: { min: number; max: number };
}

/** The view takes these as they are (webview/src/model): only what the extension reads is typed. */
export interface NetlistResult extends Answer {
  family: string;
  top: string;
  yosys: unknown;
  source?: unknown;
  critical?: unknown;
  timing?: Timing | null;
}
export interface PlacementResult extends Answer {
  kind: "placed" | "estimate";
  family: string;
  device: { name?: string | null };
  /** "board": the design inside the board's wrapper was placed (what is built and loaded). */
  scope?: "board" | "design";
  timing?: Timing | null;
}

export interface FitResult extends Answer {
  device: string;
  luts: number;
  limit: number;
  enforced: boolean;
  fits: boolean;
  yosysLuts: number;
  summary: string;
}

export type StepState = "pass" | "fail" | "notRun";
export type VerifyStepName = "ir" | "rtl" | "lint" | "netlist" | "board";

export interface Mismatch {
  vector?: number | null;
  detail?: string;
}
export interface SimulateParams extends DesignParams {
  vectors?: number;
  seed?: number;
  simulator?: "auto" | "iverilog" | "verilator";
}
export interface SimulateResult extends Answer {
  ok: boolean;
  summary: string;
  vectors: number | null;
  exhaustive?: boolean | null;
  mismatches: Mismatch[];
  log: string;
}

export interface VerifyParams extends SimulateParams {
  steps?: VerifyStepName[];
  family?: string;
  /** Only for the `board` step. */
  port?: string;
}
export interface VerifyStep {
  step: string;
  state: StepState;
  detail?: string;
  vectorsRun?: number | null;
  durationMs?: number;
  mismatches?: Mismatch[];
  log?: string;
}
export interface VerifyResult extends Answer {
  ok: boolean;
  allRan: boolean;
  steps: VerifyStep[];
}

export interface BoardInfo {
  name: string;
  title: string;
  vendor: string;
  family: string;
  part: string;
  /** The device of the fit model, when it knows the board's. */
  device: string | null;
  clockHz: number;
  baud: number;
  flow: string[];
  testedFlows: string[];
  loader: string | null;
  hardwareTested: boolean;
  /** Doctor feature ids a program needs to run on the board: built here (runNeeds) or from a given bitstream. */
  runNeeds?: string[];
  loadNeeds?: string[];
}

export interface BoardParams extends DesignParams {
  /** Default: the board the design was compiled for. */
  board?: string;
  /** A serial port the user gave, or "sim" (the simulated board). The service never looks for one. */
  port: string;
}
export interface RunBoardParams extends BoardParams {
  /** Build the bitstream with the board's tested flow and load it first. */
  build?: boolean;
  /** Load this bitstream first. */
  bitstream?: string;
  /** Write the board's flash instead of loading into RAM. Only ever sent after an explicit confirmation. */
  flash?: boolean;
  limit?: number;
}
export interface LinkStats {
  retries: number;
  crcErrors: number;
  timeouts: number;
  outOfStep: number;
  portErrors?: number;
  resyncs?: number;
  boardCrcErrors?: number;
}
export interface RunBoardVectorsResult extends Answer {
  /** Absent (or "vectors"): the golden vectors ran through the board. */
  check?: "vectors";
  board: string;
  port: string;
  matched: number;
  total: number;
  mismatches: Array<{ inputs: number[]; got: number[]; expected: number[] }>;
  callsPerSecond: number;
  inFlight: number;
  link: LinkStats;
  identity: { top: string; designHash: string; matches: boolean } | null;
  /** The timing report of the build of the board design, when there is one. */
  timing?: Timing | null;
}
/** A design on pins (cycle-level): built and loaded, no vectors exchanged; its pins are the result. */
export interface RunBoardPinsResult extends Answer {
  check: "pins";
  board: string;
  port: string;
  /** False on the simulated board (nothing was built or loaded). */
  loaded: boolean;
  message: string;
  timing?: Timing | null;
}
export type RunBoardResult = RunBoardVectorsResult | RunBoardPinsResult;

export type TryTarget = "python" | "sim" | "fpga";
export interface TryCallParams extends DesignParams {
  target: TryTarget;
  /** One call with these arguments (an array argument is a list), or ... */
  args?: unknown[];
  /** ... a batch of this many of the compiler's test vectors. */
  random?: number;
  seed?: number;
  /** target "fpga" */
  board?: string;
  port?: string;
}
export interface TryCallResult extends Answer {
  python?: unknown;
  target?: unknown;
  match?: boolean;
  ms?: number;
  matched?: number;
  total?: number;
  callsPerSecond?: number;
  mismatches?: Array<{ inputs: number[]; got: unknown; expected: unknown }>;
  link?: LinkStats | null;
}

/** What the caller decided for a parameter (or "return"): a type text, an integer range, or a float format. */
export type InferAnswer = string | { range: [number, number] } | { format: string };
export interface InferSignatureParams {
  file: string;
  function: string;
  /** The editor buffer. */
  text?: string;
  version?: number;
  given?: Record<string, InferAnswer>;
}
export interface InferParam {
  name: string;
  /** The annotation the source has now. */
  annotation: string | null;
  /** The proposed annotation, or null while there is no answer. */
  type: string | null;
  evidence: string;
  source: "annotation" | "given" | "assert" | "observed" | "none";
  /** The float formats to choose from, when the type involves one. */
  formats: string[] | null;
  needsInput: boolean;
}
export interface InferReturn {
  type: string | null;
  evidence: string;
  source: "annotation" | "given" | "inferred" | "none";
  needsInput: boolean;
}
export interface TextEditJson {
  range: { start: { line: number; character: number }; end: { line: number; character: number } };
  newText: string;
}
/** `ok: false`: the function cannot become hardware (`reason`, at `line`, 1-based). */
export interface InferSignatureResult {
  ok: boolean;
  function: string;
  line: number;
  version?: number;
  reason?: string;
  /** On a refusal: what makes a function valid hardware, in plain English (newer services only). */
  rules?: string[];
  params?: InferParam[];
  return?: InferReturn;
  /** False while a parameter or the return type needs an answer (`needsInput`); there are no edits then. */
  complete?: boolean;
  signature?: string | null;
  /** The names the edits add to the `from siliconize import` line. */
  imports?: string[];
  edits?: TextEditJson[];
  observed?: { calls: number; ended: "finished" | "timeout" } | null;
}

export interface ImportModelParams {
  path: string;
  /** Example inputs (.npy or .csv): they decide the integer scales. */
  calib: string;
  out: string;
  top?: string;
  labels?: string;
}
export interface ImportModelResult {
  module: string;
  top: string;
  report: {
    layers: unknown[];
    inputs: number;
    /** Share of the calibration rows on which the float and the integer model agree. */
    agreement: number;
    floatAccuracy?: number;
    intAccuracy?: number;
  };
}

export interface DoctorResult {
  siliconize?: string;
  python?: string;
  tools: Array<{ name: string; title?: string; found: boolean; version?: string | null; path?: string | null; how?: string | null; extra?: string | null; install?: string | null }>;
  features: Array<{ id: string; title?: string; ok: boolean; needs?: string[]; missing?: string[]; install?: string[] }>;
}

/** method -> [params, result] */
export interface MethodMap {
  initialize: [InitializeParams, InitializeResult];
  shutdown: [undefined, null];
  compile: [CompileParams, CompileResult];
  ir_graph: [DesignParams, IrGraphResult];
  schedule: [DesignParams, ScheduleResult];
  netlist_json: [DesignParams & { family?: string; board?: string }, NetlistResult];
  placement: [DesignParams & { board?: string; device?: string }, PlacementResult];
  fit: [DesignParams & { board?: string; device?: string }, FitResult];
  simulate: [SimulateParams, SimulateResult];
  verify: [VerifyParams, VerifyResult];
  boards: [undefined, BoardInfo[]];
  run_board: [RunBoardParams, RunBoardResult];
  try_call: [TryCallParams, TryCallResult];
  infer_signature: [InferSignatureParams, InferSignatureResult];
  import_model: [ImportModelParams, ImportModelResult];
  doctor: [undefined, DoctorResult];
}
export type MethodName = keyof MethodMap;

/** Notification from the service as each verify step ends; `id` is the id of the verify request. */
export interface VerifyStepNotification {
  id: RpcId;
  step: string;
  state: StepState;
  detail?: string;
}
export const NOTIFY_VERIFY_STEP = "verify/step";
