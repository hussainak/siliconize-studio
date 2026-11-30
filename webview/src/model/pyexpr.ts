// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hussain Khan and contributors

/**
 * The operations of one line of Python: what it assigns, multiplies, adds, compares, converts and
 * selects, each with its source text. The hardware below one line (the parts of a big statement)
 * is named after these.
 */

export interface LineOps {
  kind: "assign" | "augassign" | "condition" | "loop" | "return" | "other";
  /** What the line assigns: the variable, the target as written, and the value it gets. */
  targets: { name: string; target: string; value: string; op: string }[];
  /** Products of two values (not by a number), outermost first. */
  mul: string[];
  /** Sums and differences (the whole chain), and which of + and - they use. */
  add: string[];
  plus: boolean;
  minus: boolean;
  /** A sum that feeds its own target (`acc += x`, `acc = acc + x`). */
  accumulate: boolean;
  compare: string[];
  /** Conversions to a type: `SInt[13](…)` wraps, `SFixed[2, 15](…)` rounds, `saturate(…)`. */
  convert: { text: string; word: string }[];
  /** Choices: `x if c else y`, `min`/`max`, a table read with a computed index. */
  select: string[];
  /** Every name on the line. */
  names: Set<string>;
}

interface Tok {
  t: "name" | "num" | "str" | "op";
  v: string;
  s: number;
  e: number;
}

interface Node {
  t: "name" | "num" | "str" | "bin" | "un" | "cmp" | "bool" | "call" | "sub" | "attr" | "tuple" | "ifexp";
  op?: string;
  kids: Node[];
  s: number;
  e: number;
  /** In parentheses of its own (the span includes them). */
  paren?: boolean;
}

const TOKEN = /\s*(?:(#.*$)|([A-Za-z_]\w*)|(\d[\w.]*|\.\d\w*)|("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')|(\*\*=|\/\/=|<<=|>>=|\*\*|\/\/|<<|>>|<=|>=|==|!=|->|:=|[-+*/%@&|^]=|[-+*/%@&|^~<>=()[\]{},:.;]))/y;

function tokens(text: string): Tok[] {
  const out: Tok[] = [];
  TOKEN.lastIndex = 0;
  for (;;) {
    const at = TOKEN.lastIndex;
    const m = TOKEN.exec(text);
    if (!m || m[1] !== undefined) break;
    const v = m[2] ?? m[3] ?? m[4] ?? m[5];
    if (v === undefined) break;
    const e = TOKEN.lastIndex, s = e - v.length;
    out.push({ t: m[2] !== undefined ? "name" : m[3] !== undefined ? "num" : m[4] !== undefined ? "str" : "op", v, s, e });
    if (e === at) break;
  }
  return out;
}

/** Binary operators by binding strength (Python's order). */
const BIN: Record<string, number> = {
  or: 1, and: 2, in: 4, is: 4, "<": 4, ">": 4, "<=": 4, ">=": 4, "==": 4, "!=": 4,
  "|": 5, "^": 6, "&": 7, "<<": 8, ">>": 8, "+": 9, "-": 9, "*": 10, "/": 10, "//": 10, "%": 10, "@": 10, "**": 12,
};
const KEYWORDS = new Set(["if", "elif", "else", "for", "while", "in", "is", "not", "and", "or", "lambda", "return", "yield", "def", "assert"]);

class Parser {
  private i = 0;
  constructor(private toks: Tok[]) {}

  get done(): boolean {
    return this.i >= this.toks.length;
  }
  private peek(): Tok | undefined {
    return this.toks[this.i];
  }
  private is(v: string): boolean {
    const t = this.toks[this.i];
    return !!t && t.t !== "str" && t.v === v;
  }
  private eat(v: string): boolean {
    if (!this.is(v)) return false;
    this.i++;
    return true;
  }

  /** `a, b, c` (a tuple without parentheses) or one expression. */
  tuple(): Node {
    const first = this.ternary();
    if (!this.is(",")) return first;
    const kids = [first];
    while (this.eat(",")) {
      const t = this.peek();
      if (!t || (t.t === "op" && /^[)\]}=:]|^.=$/.test(t.v))) break;
      kids.push(this.ternary());
    }
    return { t: "tuple", kids, s: first.s, e: kids[kids.length - 1].e };
  }

  private ternary(): Node {
    const a = this.binary(0);
    if (!this.is("if")) return a;
    this.i++;
    const c = this.binary(0);
    if (!this.eat("else")) return a;
    const b = this.ternary();
    return { t: "ifexp", kids: [a, c, b], s: a.s, e: b.e };
  }

  private binary(min: number): Node {
    let left = this.unary();
    for (;;) {
      const t = this.peek();
      if (!t || t.t === "str" || t.t === "num") break;
      let op = t.v, width = 1;
      if (op === "not" && this.toks[this.i + 1]?.v === "in") [op, width] = ["in", 2];
      else if (op === "is" && this.toks[this.i + 1]?.v === "not") width = 2;
      const p = BIN[op];
      if (p === undefined || p <= min) break;
      this.i += width;
      const right = op === "**" ? this.binary(p - 1) : this.binary(p);
      left = { t: p === 4 ? "cmp" : p <= 2 ? "bool" : "bin", op, kids: [left, right], s: left.s, e: right.e };
    }
    return left;
  }

  private unary(): Node {
    const t = this.peek();
    if (t && t.t !== "str" && (t.v === "-" || t.v === "+" || t.v === "~" || t.v === "not")) {
      this.i++;
      const x = t.v === "not" ? this.binary(3) : this.binary(11);
      return { t: "un", op: t.v, kids: [x], s: t.s, e: x.e };
    }
    return this.postfix();
  }

  private postfix(): Node {
    let x = this.atom();
    for (;;) {
      const t = this.peek();
      if (!t || t.t !== "op") break;
      if (t.v === "(" || t.v === "[") {
        this.i++;
        const close = t.v === "(" ? ")" : "]";
        const args: Node[] = [];
        while (!this.done && !this.is(close)) {
          const before = this.i;
          args.push(this.argument());
          this.eat(",");
          if (this.i === before) this.i++;
        }
        const end = this.peek()?.e ?? x.e;
        this.eat(close);
        x = { t: t.v === "(" ? "call" : "sub", kids: [x, ...args], s: x.s, e: end };
      } else if (t.v === "." && this.toks[this.i + 1]?.t === "name") {
        const nm = this.toks[this.i + 1];
        this.i += 2;
        x = { t: "attr", op: nm.v, kids: [x], s: x.s, e: nm.e };
      } else break;
    }
    return x;
  }

  /** A call argument or an index: an expression, `name=value`, or a slice. */
  private argument(): Node {
    if (this.peek()?.t === "name" && this.toks[this.i + 1]?.v === "=" && this.toks[this.i + 1].t === "op") this.i += 2;
    if (this.is(":")) {
      const t = this.peek()!;
      this.i++;
      return { t: "num", kids: [], s: t.s, e: t.e };
    }
    const x = this.ternary();
    while (this.eat(":")) if (!this.is("]") && !this.is(",")) this.ternary();
    return x;
  }

  private atom(): Node {
    const t = this.peek();
    if (!t) return { t: "num", kids: [], s: 0, e: 0 };
    this.i++;
    if (t.t === "op" && (t.v === "(" || t.v === "[" || t.v === "{")) {
      const close = t.v === "(" ? ")" : t.v === "[" ? "]" : "}";
      const kids: Node[] = [];
      while (!this.done && !this.is(close)) {
        const before = this.i;
        kids.push(this.ternary());
        while (!this.done && !this.is(",") && !this.is(close)) this.i++; // comprehensions, dict values
        this.eat(",");
        if (this.i === before) this.i++;
      }
      const end = this.peek()?.e ?? t.e;
      this.eat(close);
      // parentheses around one expression only group it
      if (t.v === "(" && kids.length === 1) return { ...kids[0], s: t.s, e: end, paren: true };
      return { t: "tuple", op: t.v, kids, s: t.s, e: end };
    }
    if (t.t === "name" && !KEYWORDS.has(t.v)) return { t: "name", op: t.v, kids: [], s: t.s, e: t.e };
    return { t: t.t === "str" ? "str" : "num", kids: [], s: t.s, e: t.e };
  }
}

const CONVERSIONS: Record<string, string> = { saturate: "saturate", wrap: "wrap", int: "truncate", round: "round" };
const ASSIGN = /^(=|\*\*=|\/\/=|<<=|>>=|[-+*/%@&|^]=)$/;

const memo = new Map<string, LineOps>();

export function analyseLine(line: string): LineOps {
  const hit = memo.get(line);
  if (hit) return hit;
  const ops: LineOps = { kind: "other", targets: [], mul: [], add: [], plus: false, minus: false, accumulate: false, compare: [], convert: [], select: [], names: new Set() };
  memo.set(line, ops);
  let toks = tokens(line);
  for (const t of toks) if (t.t === "name" && !KEYWORDS.has(t.v)) ops.names.add(t.v);
  const src = (n: Node) => {
    const t = line.slice(n.s, n.e).replace(/\s+/g, " ");
    return n.paren ? t.slice(1, -1).trim() : t;
  };
  if (toks.length && toks[toks.length - 1].v === ":" && toks[toks.length - 1].t === "op") toks = toks.slice(0, -1);
  const head = toks[0]?.t === "name" ? toks[0].v : "";
  const push = (list: string[], s: string) => {
    if (!list.includes(s)) list.push(s);
  };
  /** A value the compiler folds: numbers and constants (names in capitals). */
  const constant = (n: Node): boolean =>
    n.t === "num" || (n.t === "name" && /^[A-Z_][A-Z0-9_]*$/.test(n.op!)) || ((n.t === "bin" || n.t === "un") && n.kids.every(constant));
  const additive = (n: Node) => n.t === "bin" && (n.op === "+" || n.op === "-");
  const walk = (n: Node, parent?: Node): void => {
    if (n.t === "bin") {
      if (constant(n)) return;
      if (n.op === "*" && parent?.op !== "*" && !n.kids.some(constant)) push(ops.mul, src(n));
      if (additive(n)) {
        if (!parent || !additive(parent)) push(ops.add, src(n));
        if (n.op === "+") ops.plus = true;
        else ops.minus = true;
      }
      // a shift is wiring, its amount is not datapath; a shifted constant is a constant
      const shift = n.op === "<<" || n.op === ">>";
      if (!shift || !constant(n.kids[0])) walk(n.kids[0], n);
      if (!shift) walk(n.kids[1], n);
      return;
    }
    if (n.t === "cmp") push(ops.compare, src(n));
    else if (n.t === "ifexp") push(ops.select, src(n));
    else if (n.t === "call") {
      const f = n.kids[0];
      const inner = n.kids.length > 1 ? "…" : "";
      if (f.t === "sub" && f.kids[0].t === "name") {
        // a type applied to a value: integers wrap, fixed point rounds
        ops.convert.push({ text: `${src(f)}(${inner})`, word: /Fixed/.test(f.kids[0].op!) ? "round" : "wrap" });
      } else if (f.t === "name" && CONVERSIONS[f.op!]) ops.convert.push({ text: `${f.op}(${inner})`, word: CONVERSIONS[f.op!] });
      else if (f.t === "name" && (f.op === "min" || f.op === "max")) push(ops.select, src(n));
      for (const k of n.kids.slice(1)) walk(k, n);
      return;
    } else if (n.t === "sub") {
      // a table read with a computed index; the index itself is addressing, not datapath
      if (n.kids.slice(1).some((k) => !constant(k))) {
        let top = true;
        if (parent?.t === "sub" && parent.kids[0] === n) top = false;
        if (top) push(ops.select, src(n));
      }
      walk(n.kids[0], n);
      return;
    }
    for (const k of n.kids) walk(k, n);
  };
  const expr = (ts: Tok[]) => new Parser(ts).tuple();
  const items = (n: Node) => (n.t === "tuple" && n.op === undefined ? n.kids : [n]);
  const base = (n: Node): string => (n.t === "name" ? n.op! : n.kids.length ? base(n.kids[0]) : "");
  if (head === "while" || head === "if" || head === "elif" || head === "assert") {
    ops.kind = "condition";
    if (toks.length > 1) walk(expr(toks.slice(1)));
  } else if (head === "for") {
    ops.kind = "loop";
  } else if (head === "return" || head === "yield") {
    ops.kind = "return";
    if (toks.length > 1) walk(expr(toks.slice(1)));
  } else if (head === "def" || head === "class" || head === "import" || head === "from" || head === "else" || !toks.length) {
    ops.kind = "other";
  } else {
    // the first assignment operator outside brackets
    let depth = 0, at = -1;
    for (let i = 0; i < toks.length && at < 0; i++) {
      const t = toks[i];
      if (t.t !== "op") continue;
      if ("([{".includes(t.v)) depth++;
      else if (")]}".includes(t.v)) depth--;
      else if (depth === 0 && ASSIGN.test(t.v)) at = i;
    }
    if (at < 0) walk(expr(toks));
    else {
      const op = toks[at].v;
      const lhs = items(expr(toks.slice(0, at))), rhsNode = expr(toks.slice(at + 1));
      const rhs = items(rhsNode);
      ops.kind = op === "=" ? "assign" : "augassign";
      lhs.forEach((l, i) => {
        const value = lhs.length === rhs.length ? src(rhs[i]) : src(rhsNode);
        ops.targets.push({ name: base(l), target: src(l), value, op });
      });
      walk(rhsNode);
      if (op === "+=" || op === "-=") {
        const whole = line.slice(lhs[0].s, rhsNode.e).replace(/\s+/g, " ");
        ops.add.unshift(whole);
        if (op === "+=") ops.plus = ops.accumulate = true;
        else ops.minus = true;
      } else if (op === "*=" && !constant(rhsNode)) ops.mul.unshift(line.slice(lhs[0].s, rhsNode.e).replace(/\s+/g, " "));
      else if (op === "=" && ops.plus && lhs.length === 1) {
        // acc = acc + x: the target is a term of its own sum
        const sum = (n: Node): boolean => (additive(n) ? n.kids.some(sum) : n.t === lhs[0].t && src(n) === src(lhs[0]));
        const top = rhs[0].t === "call" && rhs[0].kids.length === 2 ? rhs[0].kids[1] : rhs[0];
        if (additive(top) && sum(top)) ops.accumulate = true;
      }
    }
  }
  return ops;
}
