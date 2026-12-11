import { BdslError, type Expr, type Pos, type Ref, type Stmt, type Within } from "./ast.ts";
import * as d from "./diff.ts";
import { BUILTIN_FUNCTIONS, inlineFunctions } from "./functions.ts";
import { parse } from "./parser.ts";
import { expandUnits } from "./units.ts";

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
  /** Seconds per tick, if known (`clock sim every 0.02 seconds`). */
  dt: number | null;
}
export type Crossing = (now: Ctx, before: Ctx) => d.V;
export interface StreamDef {
  name: string;
  init: Fn;
  /** Declared `yielding`: gives way to pressure, and pressure stops at it. */
  yields: boolean;
  /** Its history matters for some feedback, so keep the graph behind it. */
  keepsHistory: boolean;
}
export interface DefineDef {
  name: string;
  fn: Fn;
}
export interface RuleDef {
  stream: number;
  /** `<~`: what the stream becomes (null: it stays where it is). */
  fn: Fn | null;
  /** `+<~`: nudges, all added on top. */
  nudges: Fn[];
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
/** Built-in clocks of time, in seconds: `clock sim every 0.02 seconds`. */
export const TIME_UNITS: Record<string, number> = { milliseconds: 0.001, seconds: 1, minutes: 60, hours: 3600 };
const BINARY_FNS: Record<string, (a: d.V, b: d.V) => d.V> = { min: d.min, max: d.max };

export function compile(source: string): Program {
  return new Compiler(inlineFunctions(expandUnits(parse(source)))).run();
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
    const bases = p.clocks.filter((c) => c.kind === "base");
    if (bases.length > 1) {
      throw new BdslError(
        `there can only be one heartbeat for now ('${bases[0].name}'). For a slower clock, use 'clock ${bases[1].name} every N ${bases[0].name}'`,
        this.names.get(bases[1].name)!.pos,
      );
    }
    if (!p.clocks.some((c) => c.kind === "base")) {
      // Every program has a heartbeat. If none is named, it's called `tick`.
      if (this.names.has("tick")) throw new BdslError("'tick' is used, so declare a heartbeat with 'clock NAME'", this.names.get("tick")!.pos);
      this.bind("tick", { kind: "clock", index: p.clocks.length }, { line: 1, col: 1 });
      p.clocks.push({ name: "tick", kind: "base", every: 0, parent: -1, cond: null, crossing: null, dt: null });
    }
    this.heartbeat = p.clocks.findIndex((c) => c.kind === "base");
    const heartbeat = this.heartbeat;
    p.rules = p.clocks.map(() => []);
    p.feedback = p.clocks.map(() => []);

    // Clocks first: how they count each other, and how long their ticks are.
    for (const s of this.stmts) {
      if (s.kind !== "clock" || s.trigger.kind !== "every" || s.trigger.parent.name in TIME_UNITS) continue;
      const self = this.lookupClock({ name: s.name, pos: s.pos });
      p.clocks[self].parent = this.lookupClock(s.trigger.parent);
      if (this.dependsOn(p.clocks[self].parent, self)) {
        throw new BdslError(`clock '${s.name}' can't count its own ticks`, s.trigger.parent.pos);
      }
    }
    const dtOf = (c: number): number | null => {
      const clock = p.clocks[c];
      if (clock.kind !== "every") return clock.dt;
      const parent = dtOf(clock.parent);
      return parent === null ? null : parent * clock.every;
    };
    p.clocks.forEach((c, i) => (c.dt = dtOf(i)));

    // Feedback without names (and springs) push on whatever yields
    // upstream, which needs every rule's reads: compiled after the rest.
    const upstreamFeedback: Extract<Stmt, { kind: "feedback" | "spring" }>[] = [];

    // Second pass: compile bodies now that every name is known.
    this.defineExprs.forEach((e, i) => (p.defines[i].fn = this.expr(e, null)));
    for (const s of this.stmts) {
      switch (s.kind) {
        case "clock": {
          const c = p.clocks[this.lookupClock({ name: s.name, pos: s.pos })];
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
            let rule = p.rules[clock].find((r) => r.stream === stream);
            if (!rule) p.rules[clock].push((rule = { stream, fn: null, nudges: [] }));
            const reads = new Set<number>();
            const fn = this.expr(s.expr, stream, false, reads);
            if (s.nudge) {
              rule.nudges.push(fn);
              reads.add(stream); // a nudge adds to where the stream already is
            } else if (rule.fn) {
              throw new BdslError(
                `'${t.name}' already has a '<~' rule on clock '${p.clocks[clock].name}'. To add effects together, use '+<~' (a nudge)`,
                t.pos,
              );
            } else {
              rule.fn = fn;
            }
            this.ruleReads.set(stream, new Set([...(this.ruleReads.get(stream) ?? []), ...reads]));
          }
          break;
        }
        case "feedback": {
          if (!s.targets.length) {
            upstreamFeedback.push(s);
            break;
          }
          const clock = s.clock ? this.lookupClock(s.clock) : heartbeat;
          const targets = s.targets.map((t) => this.yieldingStream(t, "feel feedback"));
          p.feedback[clock].push({
            targets,
            fn: this.expr(s.expr, null),
            source: s.targets.map((t) => t.name).join(", "),
            within: this.within(s.within),
          });
          break;
        }
        case "spring":
          upstreamFeedback.push(s);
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
        case "function":
        case "unit":
          break;
      }
    }
    for (const s of upstreamFeedback) this.pushUpstream(s, s.clock ? this.lookupClock(s.clock) : heartbeat);
    this.markHistory();
    return p;
  }

  private heartbeat = 0;

  /**
   * Feedback with no names pushes on every yielding stream upstream of it.
   * A spring `a <=> b` is exactly that, with the loss ½(a - b)²: if both
   * ends have something yielding behind them, both move.
   */
  private pushUpstream(s: Extract<Stmt, { kind: "feedback" | "spring" }>, clock: number): void {
    const p = this.prog;
    const reads = new Set<number>();
    let fn: Fn;
    let source: string;
    if (s.kind === "spring") {
      const l = this.expr(s.left, null, false, reads);
      const r = this.expr(s.right, null, false, reads);
      const half = d.constant(0.5);
      fn = (ctx) => {
        const gap = d.sub(l(ctx), r(ctx));
        return d.mul(half, d.mul(gap, gap));
      };
      source = `${exprText(s.left)} <=> ${exprText(s.right)}`;
    } else {
      fn = this.expr(s.expr, null, false, reads);
      source = `<= ${exprText(s.expr)}`;
    }

    // Everything upstream, through rules and definitions. Pressure can't
    // pass through a yielding stream, so the search stops at those too.
    const upstream = new Set<number>();
    const queue = [...reads];
    while (queue.length) {
      const x = queue.pop()!;
      if (upstream.has(x)) continue;
      upstream.add(x);
      if (!p.streams[x].yields) queue.push(...(this.ruleReads.get(x) ?? []));
    }
    const targets = [...upstream].filter((x) => p.streams[x].yields).sort((a, b) => a - b);
    if (!targets.length) {
      const what = s.kind === "spring" ? "this spring" : "this feedback";
      throw new BdslError(`nothing upstream of ${what} yields. Mark what should give way: 'yielding stream NAME = ...'`, s.pos);
    }
    p.feedback[clock].push({ targets, fn, source, within: this.within(s.within) });
  }

  /** `within` in heartbeats. */
  private within(w: Within | null): number | null {
    if (!w) return null;
    if (w.unit === null) return w.amount;
    const unit = TIME_UNITS[w.unit];
    if (unit === undefined) throw new BdslError(`'${w.unit}' isn't a unit of time. Try: ${Object.keys(TIME_UNITS).join(", ")}`, w.pos);
    const dt = this.prog.clocks[this.heartbeat].dt;
    if (dt === null) {
      throw new BdslError(
        `'within ${w.amount} ${w.unit}' needs to know how long a heartbeat is: 'clock ${this.prog.clocks[this.heartbeat].name} every 0.02 seconds'`,
        w.pos,
      );
    }
    return Math.max(1, Math.round((w.amount * unit) / dt));
  }

  /** A stream that must be yielding to be used this way. */
  private yieldingStream(ref: Ref, purpose: string): number {
    const s = this.lookupStream(ref);
    if (!this.prog.streams[s].yields) {
      throw new BdslError(`'${ref.name}' doesn't yield, so it can't ${purpose}. Declare it 'yielding stream ${ref.name} = ...'`, ref.pos);
    }
    return s;
  }

  // ── names ──────────────────────────────────────────────────────────────

  private bind(name: string, b: Binding, pos: Pos): void {
    if (name === "self" || name in CONSTANTS || name in TIME_UNITS || BUILTIN_FUNCTIONS.has(name)) {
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
        const t = s.trigger;
        // `every 0.02 seconds`: counting a clock of time makes the heartbeat.
        const timed = t.kind === "every" && t.parent.name in TIME_UNITS;
        if (t.kind === "every" && !timed && !Number.isInteger(t.n)) {
          throw new BdslError(`'every' counts whole ticks of '${t.parent.name}'. Fractions only work with time, like '0.02 seconds'`, s.pos);
        }
        p.clocks.push({
          name: s.name,
          kind: timed ? "base" : t.kind,
          every: t.kind === "every" && !timed ? t.n : 0,
          parent: -1,
          cond: null,
          crossing: null,
          dt: timed && t.kind === "every" ? t.n * TIME_UNITS[t.parent.name] : null,
        });
      } else if (s.kind === "stream") {
        this.bind(s.name, { kind: "stream", index: p.streams.length }, s.pos);
        p.streams.push({ name: s.name, init: () => d.zero(), yields: s.yields, keepsHistory: false });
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
    if (ref.name in TIME_UNITS) {
      throw new BdslError(`'${ref.name}' is time itself, not a clock that ticks. Make one: 'clock sim every 0.02 ${ref.name}'`, ref.pos);
    }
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
    const reaches = streams.map((s) => s.yields);
    for (let changed = true; changed; ) {
      changed = false;
      for (const [s, reads] of this.ruleReads) {
        if (!reaches[s] && [...reads].some((r) => reaches[r])) {
          reaches[s] = true;
          changed = true;
        }
      }
    }
    streams.forEach((s, i) => (s.keepsHistory = reaches[i] && !s.yields));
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
        if (e.name.endsWith(".dt") && this.names.get(e.name.slice(0, -3))?.kind === "clock") {
          const c = this.prog.clocks[this.names.get(e.name.slice(0, -3))!.index];
          if (c.dt === null) {
            const hint = c.kind === "when" ? "events don't tick regularly" : `declare 'clock ${c.name} every 0.02 seconds'`;
            throw new BdslError(`'${c.name}' has no tick length: ${hint}`, e.pos);
          }
          const dt = d.constant(c.dt);
          return () => dt;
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
      if (a.name === "self" && self === null) throw new BdslError("'self' only means something inside a rule ('<~')", a.pos);
      const s = a.name === "self" ? self! : this.yieldingStream(a, "feel pressure");
      if (!this.prog.streams[s].yields) {
        throw new BdslError(`'${this.prog.streams[s].name}' doesn't yield, so it never feels pressure. Declare it 'yielding stream'`, a.pos);
      }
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
      // On a tie, the value itself wins, so pressure still flows when x sits
      // exactly at a limit (a stream starting at 0 under clamp(x, 0, 1)).
      return (ctx) => d.max(d.min(x(ctx), hi(ctx)), lo(ctx));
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
    case "num":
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
