// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hussain Khan and contributors

/** Yosys cell types (generic and per FPGA family) to typed schematic blocks. */

export type CellKind =
  | "lut"
  | "ff"
  | "latch"
  | "carry"
  | "dsp"
  | "ram"
  | "mux"
  | "gate"
  | "arith"
  | "fsm"
  | "io"
  | "clock"
  | "const"
  | "module"
  | "other";

export type Family = "generic" | "ice40" | "ecp5" | "xilinx" | "gowin" | "intel" | "nexus";

export interface CellClass {
  kind: CellKind;
  family: Family;
  /** Short block title, e.g. "LUT4", "FF", "DSP", "&". */
  title: string;
}

/** Human names of the kinds (legend). */
export const KIND_NAMES: Record<CellKind, string> = {
  lut: "LUT logic",
  ff: "Flip-flop",
  latch: "Latch",
  carry: "Adder / carry chain",
  dsp: "DSP multiplier",
  ram: "RAM",
  mux: "Multiplexer",
  gate: "Logic gate",
  arith: "Arithmetic",
  fsm: "FSM",
  io: "I/O buffer",
  clock: "Clock",
  const: "Constant",
  module: "Module",
  other: "Other",
};

const GATE_SYMBOLS: Record<string, string> = {
  AND: "&", OR: "|", XOR: "^", NAND: "~&", NOR: "~|", XNOR: "~^", ANDNOT: "&~", ORNOT: "|~",
  NOT: "~", BUF: "buf", AOI3: "aoi", OAI3: "oai", AOI4: "aoi", OAI4: "oai",
};

const ARITH_SYMBOLS: Record<string, string> = {
  add: "+", sub: "−", mul: "×", div: "÷", mod: "%", divfloor: "÷", modfloor: "%",
  neg: "−", pos: "+", alu: "ALU", lcu: "LCU", macc: "MACC", lt: "<", le: "≤", gt: ">", ge: "≥",
  eq: "==", ne: "!=", eqx: "===", nex: "!==", shl: "<<", shr: ">>", sshl: "<<<", sshr: ">>>",
  shift: "shift", shiftx: "shiftx", pow: "**",
};

type Rule = [RegExp, CellKind, Family, string | ((m: RegExpMatchArray) => string)];

const RULES: Rule[] = [
  // Yosys fine-grained cells
  [/^\$_(AND|OR|XOR|NAND|NOR|XNOR|ANDNOT|ORNOT|NOT|BUF|AOI3|OAI3|AOI4|OAI4)_$/, "gate", "generic", (m) => GATE_SYMBOLS[m[1]]],
  [/^\$_N?MUX(4|8|16)?_$/, "mux", "generic", "mux"],
  [/^\$_(S?DFFS?R?E?|ALDFFE?|DFF|DFFE|SDFF|SDFFE|SDFFCE)_[NP01]*_$/, "ff", "generic", "FF"],
  [/^\$_(SR|DFFSR|DFFSRE)_[NP]*_$/, "ff", "generic", "FF"],
  [/^\$_DLATCH(SR)?_[NP01]*_$/, "latch", "generic", "LATCH"],
  [/^\$_TBUF_$/, "io", "generic", "tbuf"],
  // Yosys coarse-grained cells
  [/^\$(and|or|xor|xnor|not|reduce_and|reduce_or|reduce_xor|reduce_xnor|reduce_bool|logic_not|logic_and|logic_or|bweqx|bwmux)$/, "gate", "generic", (m) => m[1].replace("reduce_", "r").replace("logic_", "l")],
  [/^\$(add|sub|mul|div|mod|divfloor|modfloor|neg|pos|alu|lcu|macc|lt|le|gt|ge|eq|ne|eqx|nex|shl|shr|sshl|sshr|shift|shiftx|pow)$/, "arith", "generic", (m) => ARITH_SYMBOLS[m[1]]],
  [/^\$(mux|pmux|bmux|demux)$/, "mux", "generic", (m) => m[1]],
  [/^\$(dff|dffe|adff|adffe|sdff|sdffe|sdffce|aldff|aldffe|dffsr|dffsre|sr)$/, "ff", "generic", "FF"],
  [/^\$(dlatch|adlatch|dlatchsr)$/, "latch", "generic", "LATCH"],
  [/^\$(mem|mem_v2|memrd|memrd_v2|memwr|memwr_v2|meminit|meminit_v2)$/, "ram", "generic", "MEM"],
  [/^\$fsm$/, "fsm", "generic", "FSM"],
  [/^\$lut$/, "lut", "generic", "LUT"],
  [/^\$sop$/, "lut", "generic", "SOP"],
  // Lattice iCE40
  [/^SB_LUT4$/, "lut", "ice40", "LUT4"],
  [/^SB_CARRY$/, "carry", "ice40", "CARRY"],
  [/^SB_DFF\w*$/, "ff", "ice40", "FF"],
  [/^SB_MAC16$/, "dsp", "ice40", "MAC16"],
  [/^SB_(RAM40_4K\w*|SPRAM256KA)$/, "ram", "ice40", (m) => (m[1].startsWith("SPRAM") ? "SPRAM" : "RAM4K")],
  [/^SB_(IO\w*|GB_IO)$/, "io", "ice40", "IO"],
  [/^SB_GB$/, "clock", "ice40", "GB"],
  [/^SB_(PLL40\w*|HFOSC|LFOSC)$/, "clock", "ice40", (m) => m[1]],
  [/^ICESTORM_LC$/, "lut", "ice40", "LC"],
  // Lattice ECP5 / Nexus
  [/^LUT4$/, "lut", "ecp5", "LUT4"],
  [/^TRELLIS_FF$/, "ff", "ecp5", "FF"],
  [/^CCU2[CD]?$/, "carry", "ecp5", "CCU2"],
  [/^(MULT18X18D|MULT9X9D|ALU54B|ALU24B)$/, "dsp", "ecp5", (m) => m[1]],
  [/^(DP16KD|PDPW16KD|TRELLIS_DPR16X4|DPR16X4C)$/, "ram", "ecp5", (m) => (m[1].startsWith("DP16") || m[1].startsWith("PDP") ? "EBR" : "DPR16")],
  [/^(PFUMX|L6MUX21)$/, "mux", "ecp5", "mux"],
  [/^(TRELLIS_IO|BB|IB|OB)$/, "io", "ecp5", "IO"],
  [/^(OXIDE_FF|OXIDE_COMB|MULT18_CORE|MULT9_CORE|PREADD9_CORE|DP16K_MODE|LRAM_CORE)$/, "other", "nexus", (m) => m[1]],
  // AMD Xilinx
  [/^LUT([1-6])(_L|_D)?$/, "lut", "xilinx", (m) => "LUT" + m[1]],
  [/^(FD[CPRS]E?|FDRE_1|FDSE_1|FDCE_1|FDPE_1|FD)$/, "ff", "xilinx", "FF"],
  [/^(LD[CP]E?|LDCE|LDPE)$/, "latch", "xilinx", "LATCH"],
  [/^(SRL16E?|SRLC16E|SRLC32E)$/, "ff", "xilinx", "SRL"],
  [/^(CARRY4|CARRY8|MUXCY|XORCY)$/, "carry", "xilinx", (m) => m[1]],
  [/^(MUXF[5-9])$/, "mux", "xilinx", (m) => m[1]],
  [/^(DSP48\w*|DSP58\w*|MULT18X18\w*)$/, "dsp", "xilinx", (m) => m[1]],
  [/^(RAMB\w+|RAM\d+X\d+\w*|RAM\d+M\w*|URAM\w+)$/, "ram", "xilinx", (m) => (m[1].startsWith("RAMB") ? m[1] : "LUTRAM")],
  [/^(IBUF\w*|OBUF\w*|IOBUF\w*|OBUFT|IBUFG\w*)$/, "io", "xilinx", (m) => m[1]],
  [/^(BUFG\w*|BUFH\w*|BUFR|BUFIO|MMCM\w*|PLL\w*|DCM\w*)$/, "clock", "xilinx", (m) => m[1]],
  [/^INV$/, "gate", "xilinx", "~"],
  // Gowin
  [/^(DFF|DFFE|DFFS|DFFSE|DFFR|DFFRE|DFFP|DFFPE|DFFC|DFFCE|DFFN\w*)$/, "ff", "gowin", "FF"],
  [/^ALU$/, "carry", "gowin", "ALU"],
  [/^(MULT9X9|MULT18X18|MULT36X36|MULTALU\w*|MULTADDALU\w*|PADD\w*)$/, "dsp", "gowin", (m) => m[1]],
  [/^(SP|SPX9|DP|DPX9|DPB|DPX9B|SDP|SDPB|SDPX9B|pROM|pROMX9|RAM16S\d|RAM16SDP\d)$/, "ram", "gowin", (m) => m[1]],
  [/^(MUX2_LUT[5-8]|MUX2)$/, "mux", "gowin", "mux"],
  [/^(IBUF|OBUF|IOBUF|TBUF)$/, "io", "gowin", (m) => m[1]],
  [/^(GND|VCC)$/, "const", "gowin", (m) => m[1]],
  // Intel (Yosys mistral flow)
  [/^MISTRAL_(ALUT\d|NOT)$/, "lut", "intel", (m) => m[1]],
  [/^MISTRAL_ALUT_ARITH$/, "carry", "intel", "ARITH"],
  [/^MISTRAL_FF$/, "ff", "intel", "FF"],
  [/^MISTRAL_MUL\w*$/, "dsp", "intel", "MUL"],
  [/^MISTRAL_(M10K|MLAB)$/, "ram", "intel", (m) => m[1]],
  [/^MISTRAL_(IB|OB|IO)$/, "io", "intel", "IO"],
];

/** Gowin LUT1..LUT4 share names with ECP5's LUT4; the family hint decides. */
const GOWIN_LUT = /^LUT([1-4])$/;

export function classifyCell(type: string, familyHint?: Family): CellClass {
  if (familyHint === "gowin") {
    const m = type.match(GOWIN_LUT);
    if (m) return { kind: "lut", family: "gowin", title: "LUT" + m[1] };
  }
  if (familyHint === "xilinx" || familyHint === "gowin") {
    const m = type.match(/^LUT([1-6])$/);
    if (m) return { kind: "lut", family: familyHint, title: "LUT" + m[1] };
  }
  for (const [re, kind, family, title] of RULES) {
    const m = type.match(re);
    if (m) return { kind, family, title: typeof title === "string" ? title : title(m) };
  }
  if (type.startsWith("$")) return { kind: "other", family: "generic", title: type.replace(/^\$_?|_$/g, "") };
  return { kind: "other", family: familyHint ?? "generic", title: type };
}

/** Guess the FPGA family of a netlist from its cell types. */
export function detectFamily(types: Iterable<string>): Family {
  const score: Record<Family, number> = { generic: 0, ice40: 0, ecp5: 0, xilinx: 0, gowin: 0, intel: 0, nexus: 0 };
  for (const t of new Set(types)) {
    if (t.startsWith("SB_") || t.startsWith("ICESTORM_")) score.ice40 += 3;
    else if (/^(TRELLIS_|CCU2|DP16KD|MULT18X18D|PFUMX|L6MUX21)/.test(t)) score.ecp5 += 3;
    else if (/^(FD[CPRS]E|CARRY4|CARRY8|MUXF|DSP48|RAMB|BUFG|IBUF|OBUF|LUT6)/.test(t)) score.xilinx += 2;
    else if (/^(DFF[A-Z]*|ALU|MULT9X9|MULT18X18|SDPB|DPB|MUX2_LUT|GND|VCC)$/.test(t)) score.gowin += 2;
    else if (t.startsWith("MISTRAL_")) score.intel += 3;
    else if (t.startsWith("OXIDE_")) score.nexus += 3;
    else if (t === "LUT4") score.ecp5 += 1;
  }
  let best: Family = "generic";
  for (const f of Object.keys(score) as Family[]) if (score[f] > score[best]) best = f;
  return best;
}

const FF_CLOCK = /^(C|CK|CLK|CLOCK)$/;
/** Wide blocks: "C" is a data input there (SB_MAC16), so only CLK-like names count. */
const BLOCK_CLOCK = /^(CLK\w*|RCLK\w*|WCLK\w*|CLOCK)$/;

export function isClockPort(cellKind: CellKind, port: string): boolean {
  if (cellKind === "ff") return FF_CLOCK.test(port);
  if (cellKind === "latch") return port === "E" || port === "EN" || port === "G";
  if (cellKind === "ram" || cellKind === "dsp") return BLOCK_CLOCK.test(port);
  return false;
}

/** The carry input and output of an adder cell: a chain of such cells is drawn as one column. */
export function chainPort(cellKind: CellKind, type: string, port: string): "in" | "out" | undefined {
  if (cellKind !== "carry") return undefined;
  if (/^(CI|CIN)$/.test(port)) return "in";
  if (/^(CO|COUT)$/.test(port) || (type === "MUXCY" && port === "O")) return "out";
  return undefined;
}

/** State elements: their outputs are where feedback loops are cut. */
export function isStateKind(k: CellKind): boolean {
  return k === "ff" || k === "latch" || k === "ram" || k === "fsm" || k === "dsp";
}

/** Known port directions of library cells (used when a netlist omits port_directions). */
export const LIB_OUTPUTS: Record<string, string[]> = {
  SB_LUT4: ["O"], SB_CARRY: ["CO"], SB_MAC16: ["O", "CO", "ACCUMCO", "SIGNEXTOUT"],
  LUT4: ["Z"], TRELLIS_FF: ["Q"], CCU2C: ["S0", "S1", "COUT"], MULT18X18D: ["P"],
};
