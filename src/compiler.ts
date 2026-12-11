import { BdslError, type Expr, type Pos, type Ref, type Stmt } from "./ast.ts";
import * as d from "./diff.ts";
import { parse } from "./parser.ts";

/** What compiled code can ask of the running world. */
export interface Ctx {
  value(stream: number): d.V;
  define(index: number): d.V;
  clockCount(clock: number): number;
  pressure(stream: number): number;
  random(): number;
}

export type Fn = (ctx: Ctx) => d.V;

export interface ClockDef {
  name: string;
  kind: "base" | "every" | "when";
  every: number;
  parent: number; // for "every"
  cond: Fn | null; // for "when"
  /**
   * For "when": given the world now and one heartbeat ago, how far through
   * that heartbeat (0..1) the condition became true. Smooth in the values
   * involved, so pressure can flow through *when* an event happened.
   */
  crossing: Crossing | null;
}
export type Crossing = (now: Ctx, before: Ctx) => d.V;
export interface StreamDef {
  name: string;
  init: Fn;
  /** Receives feedback: its ticks are where pressure stops. */
  isTarget: boolean;
  /** Its history matters for some feedback, so keep the graph behind it. */
  keepsHistory: boolean;
}
export interface DefineDef {
  name: string;
  fn: Fn;
}
export interface RuleDef {
  stream: number;
  fn: Fn;
}
export interface FeedbackDef {
  targets: number[];
  fn: Fn;
  source: string;
  /** How many heartbeats back pressure reaches (null: as far as history goes). */
  within: number | null;
}
export interface WatchDef {
  label: string;
  clock: number;
  fn: Fn;
}
export interface DrawDef {
  shape: string;
  args: Record<string, Fn>;
}

export interface Program {
  clocks: ClockDef[];
  streams: StreamDef[];
  defines: DefineDef[];
  /** Indexed by clock. */
  rules: RuleDef[][];
  feedback: FeedbackDef[][];
  watches: WatchDef[];
  draws: DrawDef[];
}

/** Shapes the visualizer knows how to draw, with default argument values. */
export const SHAPES: Record<string, Record<string, number>> = {
  camera: { x: 0, y: 0, size: 100 },
  ground: { y: 0 },
  pad: { x: 0, y: 0, width: 10 },
  rocket: { x: 0, y: 0, angle: 0, flame: 0, size: 6 },
  circle: { x: 0, y: 0, r: 1 },
  line: { x1: 0, y1: 0, x2: 0, y2: 0 },
  spring: { x1: 0, y1: 0, x2: 0, y2: 0, tension: 0 },
  planet: { x: 0, y: 0, r: 10 },
};

const CONSTANTS: Record<string, number> = { pi: Math.PI, e: Math.E };
const BINARY_FNS: Record<string, (a: d.V, b: d.V) => d.V> = { min: d.min, max: d.max };

export function compile(source: string): Program {
  return new Compiler(parse(source)).run();
}

type Binding =
  | { kind: "stream"; index: number }
  | { kind: "define"; index: number }
  | { kind: "clock"; index: number };

class Compiler {
  private readonly stmts: Stmt[];
  private readonly names = new Map<string, Binding & { pos: Pos }>();
  private readonly prog: Program = { clocks: [], streams: [], defines: [], rules: [], feedback: [], watches: [], draws: [] };
  private readonly defineExprs: Expr[] = [];
  /** Streams each define reads (directly or through other defines). */
  private readonly ruleReads = new Map<number, Set<number>>();

  constructor(stmts: Stmt[]) {
    this.stmts = stmts;
  }

  run(): Program {
    this.declareNames();
    this.checkDefineCycles();

    const p = this.prog;
    if (!p.clocks.some((c) => c.kind === "base")) {
      // Every program has a heartbeat. If none is named, it's called `tick`.
      if (this.names.has("tick")) throw new BdslError("'tick' is used, so declare a base clock with 'clock NAME'", this.names.get("tick")!.pos);
      this.bind("tick", { kind: "clock", index: p.clocks.length }, { line: 1, col: 1 });
      p.clocks.push({ name: "tick", kind: "base", every: 0, parent: -1, cond: null, crossing: null });
    }
    const heartbeat = p.clocks.findIndex((c) => c.kind === "base");
    p.rules = p.clocks.map(() => []);
    p.feedback = p.clocks.map(() => []);

    const springs: Extract<Stmt, { kind: "spring" }>[] = [];

    // Second pass: compile bodies now that every name is known.
    this.defineExprs.forEach((e, i) => (p.defines[i].fn = this.expr(e, null)));
    for (const s of this.stmts) {
      switch (s.kind) {
        case "clock": {
          const c = p.clocks[this.lookupClock({ name: s.name, pos: s.pos })];
          if (s.trigger.kind === "every") {
            c.parent = this.lookupClock(s.trigger.parent);
            if (this.dependsOn(c.parent, this.lookupClock({ name: s.name, pos: s.pos }))) {
              throw new BdslError(`clock '${s.name}' can't count its own ticks`, s.trigger.parent.pos);
            }
          }
          if (s.trigger.kind === "when") {
            c.cond = this.expr(s.trigger.cond, null, true);
            c.crossing = this.crossing(s.trigger.cond);
          }
          break;
        }
        case "stream":
          p.streams[this.lookupStream({ name: s.name, pos: s.pos })].init = this.expr(s.init, null);
          break;
        case "rule": {
          const clock = s.clock ? this.lookupClock(s.clock) : heartbeat;
          for (const t of s.targets) {
            const stream = this.lookupStream(t);
            if (p.rules[clock].some((r) => r.stream === stream)) {
              throw new BdslError(`'${t.name}' already has a rule on clock '${p.clocks[clock].name}'`, t.pos);
            }
            const reads = new Set<number>();
            p.rules[clock].push({ stream, fn: this.expr(s.expr, stream, false, reads) });
            this.ruleReads.set(stream, new Set([...(this.ruleReads.get(stream) ?? []), ...reads]));
          }
          break;
        }
        case "feedback": {
          const clock = s.clock ? this.lookupClock(s.clock) : heartbeat;
          const targets = s.targets.map((t) => this.lookupStream(t));
          for (const t of targets) p.streams[t].isTarget = true;
          p.feedback[clock].push({ targets, fn: this.expr(s.expr, null), source: s.targets.map((t) => t.name).join(", "), within: s.within });
          break;
        }
        case "spring":
          springs.push(s); // needs every rule's reads: handled below
          break;
        case "watch": {
          const clock = s.clock ? this.lookupClock(s.clock) : heartbeat;
          const label = s.label ?? exprText(s.expr) + (s.clock ? ` on ${s.clock.name}` : "");
          p.watches.push({ label, clock, fn: this.expr(s.expr, null) });
          break;
        }
        case "draw": {
          const defaults = SHAPES[s.shape];
          if (!defaults) throw new BdslError(`unknown shape '${s.shape}'. Shapes: ${Object.keys(SHAPES).join(", ")}`, s.pos);
          const args: Record<string, Fn> = {};
          for (const [k, v] of Object.entries(defaults)) args[k] = () => d.constant(v);
          for (const a of s.args) {
            if (!(a.name in defaults)) {
              throw new BdslError(`'${s.shape}' has no '${a.name}'. It takes: ${Object.keys(defaults).join(", ")}`, a.pos);
            }
            args[a.name] = this.expr(a.value, null);
          }
          p.draws.push({ shape: s.shape, args });
          break;
        }
        case "define":
          break;
      }
    }
    for (const s of springs) this.spring(s, s.clock ? this.lookupClock(s.clock) : heartbeat);
    this.markHistory();
    return p;
  }

  /**
   * A spring `a <=> b` stores energy ½(a - b)². Its pressure flows into every
   * stream upstream of either end that *yields*: one whose pressure some
   * rule listens to. If both ends have something soft behind them, both move.
   */
  private spring(s: Extract<Stmt, { kind: "spring" }>, clock: number): void {
    const p = this.prog;
    const reads = new Set<number>();
    const l = this.expr(s.left, null, false, reads);
    const r = this.expr(s.right, null, false, reads);

    // Everything upstream of the spring, through rules and definitions.
    const upstream = new Set(reads);
    const queue = [...reads];
    while (queue.length) {
      for (const x of this.ruleReads.get(queue.pop()!) ?? []) {
        if (!upstream.has(x)) {
          upstream.add(x);
          queue.push(x);
        }
      }
    }
    const yielding = this.yielding();
    const targets = [...upstream].filter((x) => yielding.has(x)).sort((a, b) => a - b);
    if (!targets.length) {
      throw new BdslError(
        "nothing upstream of this spring can yield. A stream yields when a rule listens to its pressure, e.g. x <~ x - 0.1 * pressure(x)",
        s.pos,
      );
    }
    for (const t of targets) p.streams[t].isTarget = true;
    const half = d.constant(0.5);
    p.feedback[clock].push({
      targets,
      fn: (ctx) => {
        const gap = d.sub(l(ctx), r(ctx));
        return d.mul(half, d.mul(gap, gap));
      },
      source: `${exprText(s.left)} <=> ${exprText(s.right)}`,
      within: s.within,
    });
  }

  private yieldingCache: Set<number> | null = null;

  /** Streams whose pressure some rule reads (directly or via definitions). */
  private yielding(): Set<number> {
    if (this.yieldingCache) return this.yieldingCache;
    const out = new Set<number>();
    const seen = new Set<number>();
    const scan = (e: Expr, self: number | null): void => {
      switch (e.kind) {
        case "name": {
          const b = this.names.get(e.name);
          if (b?.kind === "define" && !seen.has(b.index)) {
            seen.add(b.index);
            scan(this.defineExprs[b.index], null);
          }
          return;
        }
        case "neg":
          return scan(e.arg, self);
        case "binary":
          scan(e.left, self);
          return scan(e.right, self);
        case "call": {
          const a = e.args[0];
          if (e.callee === "pressure" && a?.kind === "name") {
            if (a.name === "self" && self !== null) out.add(self);
            const b = this.names.get(a.name);
            if (b?.kind === "stream") out.add(b.index);
          }
          e.args.forEach((x) => scan(x, self));
          return;
        }
        case "num":
          return;
      }
    };
    for (const s of this.stmts) {
      if (s.kind === "rule") for (const t of s.targets) scan(s.expr, this.names.get(t.name)?.index ?? null);
    }
    this.yieldingCache = out;
    return out;
  }

  // ── names ──────────────────────────────────────────────────────────────

  private bind(name: string, b: Binding, pos: Pos): void {
    if (name === "self" || name in CONSTANTS || name in d.SMOOTH || name in BINARY_FNS || name === "pressure" || name === "random") {
      throw new BdslError(`'${name}' is a built-in name`, pos);
    }
    const prev = this.names.get(name);
    if (prev) throw new BdslError(`'${name}' is already defined on line ${prev.pos.line}`, pos);
    this.names.set(name, { ...b, pos });
  }

  private declareNames(): void {
    const p = this.prog;
    for (const s of this.stmts) {
      if (s.kind === "clock") {
        this.bind(s.name, { kind: "clock", index: p.clocks.length }, s.pos);
        p.clocks.push({ name: s.name, kind: s.trigger.kind, every: s.trigger.kind === "every" ? s.trigger.n : 0, parent: -1, cond: null, crossing: null });
      } else if (s.kind === "stream") {
        this.bind(s.name, { kind: "stream", index: p.streams.length }, s.pos);
        p.streams.push({ name: s.name, init: () => d.zero(), isTarget: false, keepsHistory: false });
      } else if (s.kind === "define") {
        this.bind(s.name, { kind: "define", index: p.defines.length }, s.pos);
        p.defines.push({ name: s.name, fn: () => d.zero() });
        this.defineExprs.push(s.expr);
      }
    }
  }

  private lookup(ref: Ref): Binding {
    const b = this.names.get(ref.name);
    if (!b) throw new BdslError(`unknown name '${ref.name}'`, ref.pos);
    return b;
  }
  private lookupStream(ref: Ref): number {
    const b = this.lookup(ref);
    if (b.kind !== "stream") throw new BdslError(`'${ref.name}' is a ${b.kind}, not a stream`, ref.pos);
    return b.index;
  }
  private lookupClock(ref: Ref): number {
    const b = this.lookup(ref);
    if (b.kind !== "clock") throw new BdslError(`'${ref.name}' is a ${b.kind}, not a clock`, ref.pos);
    return b.index;
  }

  private dependsOn(clock: number, on: number): boolean {
    for (let c = clock; c >= 0; c = this.prog.clocks[c].parent) {
      if (c === on) return true;
      if (this.prog.clocks[c].kind !== "every") break;
    }
    return false;
  }

  private checkDefineCycles(): void {
    const state = new Map<number, "visiting" | "done">();
    const visit = (i: number, pos: Pos) => {
      if (state.get(i) === "done") return;
      if (state.get(i) === "visiting") {
        throw new BdslError(`'${this.prog.defines[i].name}' is defined in terms of itself. Use a stream and '<~' for loops`, pos);
      }
      state.set(i, "visiting");
      walk(this.defineExprs[i], (n) => {
        const b = this.names.get(n.name);
        if (b?.kind === "define") visit(b.index, n.pos);
      });
      state.set(i, "done");
    };
    this.defineExprs.forEach((_, i) => visit(i, this.names.get(this.prog.defines[i].name)!.pos));
  }

  /**
   * A stream must keep the graph behind its values if feedback can reach a
   * target through it. Everything else is stored as plain numbers, which
   * keeps memory flat.
   */
  private markHistory(): void {
    const streams = this.prog.streams;
    // reaches[s]: some target is upstream of s
    const reaches = streams.map((s) => s.isTarget);
    for (let changed = true; changed; ) {
      changed = false;
      for (const [s, reads] of this.ruleReads) {
        if (!reaches[s] && [...reads].some((r) => reaches[r])) {
          reaches[s] = true;
          changed = true;
        }
      }
    }
    streams.forEach((s, i) => (s.keepsHistory = reaches[i] && !s.isTarget));
  }

  // ── expressions ────────────────────────────────────────────────────────

  private expr(e: Expr, self: number | null, cond = false, reads?: Set<number>): Fn {
    const recur = (x: Expr) => this.expr(x, self, cond, reads);
    switch (e.kind) {
      case "num": {
        const c = d.constant(e.value);
        return () => c;
      }
      case "name": {
        if (e.name === "self") {
          if (self === null) throw new BdslError("'self' only means something inside a rule ('<~')", e.pos);
          reads?.add(self);
          const s = self;
          return (ctx) => ctx.value(s);
        }
        if (e.name in CONSTANTS) {
          const c = d.constant(CONSTANTS[e.name]);
          return () => c;
        }
        const b = this.lookup(e);
        if (b.kind === "stream") {
          reads?.add(b.index);
          return (ctx) => ctx.value(b.index);
        }
        if (b.kind === "define") {
          if (reads) this.defineReads(b.index, reads);
          return (ctx) => ctx.define(b.index);
        }
        return (ctx) => d.constant(ctx.clockCount(b.index));
      }
      case "neg": {
        const a = recur(e.arg);
        return (ctx) => d.neg(a(ctx));
      }
      case "binary": {
        const l = recur(e.left);
        const r = recur(e.right);
        switch (e.op) {
          case "+":
            return (ctx) => d.add(l(ctx), r(ctx));
          case "-":
            return (ctx) => d.sub(l(ctx), r(ctx));
          case "*":
            return (ctx) => d.mul(l(ctx), r(ctx));
          case "/":
            return (ctx) => d.div(l(ctx), r(ctx));
          case "^":
            return (ctx) => d.pow(l(ctx), r(ctx));
          case "<":
            return (ctx) => d.constant(l(ctx).v < r(ctx).v ? 1 : 0);
          case ">":
            return (ctx) => d.constant(l(ctx).v > r(ctx).v ? 1 : 0);
          case "and":
            return (ctx) => d.constant(l(ctx).v && r(ctx).v ? 1 : 0);
          case "or":
            return (ctx) => d.constant(l(ctx).v || r(ctx).v ? 1 : 0);
        }
      }
      // falls through (unreachable)
      case "call":
        return this.call(e as Extract<Expr, { kind: "call" }>, self, cond, reads);
    }
  }

  /**
   * Where inside the last heartbeat a condition became true.
   *
   * Each comparison is a gap that is negative when true (`a < b` is
   * a - b). If the gap was still >= 0 a heartbeat ago, the values moved
   * linearly in between, so it closed at  before / (before - now).
   * `or` happens at its earliest true part, `and` at its latest.
   */
  private crossing(e: Expr): Crossing {
    if (e.kind === "binary" && (e.op === "<" || e.op === ">")) {
      const l = this.expr(e.left, null, true);
      const r = this.expr(e.right, null, true);
      const gap = e.op === "<" ? (c: Ctx) => d.sub(l(c), r(c)) : (c: Ctx) => d.sub(r(c), l(c));
      return (now, before) => {
        const g1 = gap(now);
        const g0 = gap(before);
        if (g1.v >= 0) return d.constant(1); // not true now
        if (g0.v < 0) return d.constant(0); // already true a heartbeat ago
        return d.div(g0, d.sub(g0, g1));
      };
    }
    if (e.kind === "binary" && (e.op === "and" || e.op === "or")) {
      const a = this.crossing(e.left);
      const b = this.crossing(e.right);
      const l = this.expr(e.left, null, true);
      const r = this.expr(e.right, null, true);
      return (now, before) => {
        const la = l(now).v !== 0;
        const rb = r(now).v !== 0;
        if (e.op === "or" && la !== rb) return la ? a(now, before) : b(now, before);
        return (e.op === "or" ? d.min : d.max)(a(now, before), b(now, before));
      };
    }
    // Anything else (a plain value): treat it as true from the start.
    return () => d.constant(0);
  }

  private defineReads(index: number, reads: Set<number>): void {
    walk(this.defineExprs[index], (n) => {
      const b = this.names.get(n.name);
      if (b?.kind === "stream") reads.add(b.index);
      if (b?.kind === "define") this.defineReads(b.index, reads);
    });
  }

  private call(e: Extract<Expr, { kind: "call" }>, self: number | null, cond: boolean, reads?: Set<number>): Fn {
    const arity = (n: number) => {
      if (e.args.length !== n) throw new BdslError(`'${e.callee}' takes ${n} argument${n === 1 ? "" : "s"}, got ${e.args.length}`, e.pos);
    };
    if (e.callee === "pressure") {
      arity(1);
      const a = e.args[0];
      if (a.kind !== "name") throw new BdslError("'pressure' takes the name of a stream", a.pos);
      const s = a.name === "self" ? self : this.lookupStream(a);
      if (s === null) throw new BdslError("'self' only means something inside a rule ('<~')", a.pos);
      // Pressure is a measurement, not part of the graph: no gradient flows through it.
      return (ctx) => d.constant(ctx.pressure(s));
    }
    if (e.callee === "random") {
      arity(0);
      return (ctx) => d.constant(ctx.random());
    }
    const args = e.args.map((a) => this.expr(a, self, cond, reads));
    if (e.callee in d.SMOOTH) {
      arity(1);
      const [a] = args;
      return (ctx) => d.apply1(e.callee, a(ctx));
    }
    if (e.callee in BINARY_FNS) {
      arity(2);
      const [a, b] = args;
      const f = BINARY_FNS[e.callee];
      return (ctx) => f(a(ctx), b(ctx));
    }
    if (e.callee === "clamp") {
      arity(3);
      const [x, lo, hi] = args;
      return (ctx) => d.max(lo(ctx), d.min(hi(ctx), x(ctx)));
    }
    const builtins = [...Object.keys(d.SMOOTH), ...Object.keys(BINARY_FNS), "clamp", "pressure", "random"];
    throw new BdslError(`unknown function '${e.callee}'. Built-ins: ${builtins.join(", ")}`, e.pos);
  }
}

function walk(e: Expr, visit: (n: Extract<Expr, { kind: "name" }>) => void): void {
  switch (e.kind) {
    case "name":
      visit(e);
      return;
    case "neg":
      walk(e.arg, visit);
      return;
    case "binary":
      walk(e.left, visit);
      walk(e.right, visit);
      return;
    case "call":
      // pressure(x) is a measurement: it doesn't make x part of the graph.
      if (e.callee !== "pressure") e.args.forEach((a) => walk(a, visit));
      return;
  }
}

/** Reconstruct readable source for an expression (used for watch labels). */
export function exprText(e: Expr): string {
  switch (e.kind) {
    case "num":
      return String(e.value);
    case "name":
      return e.name;
    case "neg":
      return `-${exprText(e.arg)}`;
    case "binary": {
      const wrap = (x: Expr) => (x.kind === "binary" ? `(${exprText(x)})` : exprText(x));
      return e.op === "^" ? `${wrap(e.left)}^${wrap(e.right)}` : `${wrap(e.left)} ${e.op} ${wrap(e.right)}`;
    }
    case "call":
      return `${e.callee}(${e.args.map(exprText).join(", ")})`;
  }
}
