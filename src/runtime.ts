import { compile, type Ctx, type Program } from "./compiler.ts";
import * as d from "./diff.ts";

// How a world moves, one heartbeat at a time:
//
//   1. Every base clock ticks.
//   2. Every event clock (`clock x when ...`) whose condition holds ticks.
//
// When a clock ticks:
//   a. it observes: watches record, and feedback measures its loss and
//      pushes pressure into its target streams;
//   b. it moves: every rule on this clock computes its stream's next value
//      from the current values, then all of them change at once;
//   c. clocks counting this one (`every N`) tick if their turn has come.
//
// A stream's pressure builds up across feedback until the stream next moves.

export interface Shape {
  shape: string;
  args: Record<string, number>;
}

export interface Series {
  label: string;
  clock: string;
  /** Most recent values, oldest first. */
  values: number[];
  /** How many values have ever been recorded. */
  total: number;
}

export interface StreamState {
  name: string;
  value: number;
  /** Pressure built up so far, waiting for the stream's next move. */
  pressure: number;
  /** Pressure the stream responded to on its last move. */
  lastPressure: number;
  isTarget: boolean;
}

export interface WorldOptions {
  seed?: number;
  /** Values kept per watch series. */
  history?: number;
  /** Base steps of history kept for feedback to flow back through. */
  horizon?: number;
}

export class World implements Ctx {
  readonly program: Program;
  step = 0;
  private values: d.V[];
  private pressures: number[];
  private lastPressures: number[];
  private counts: number[];
  private defineCache: (d.V | null)[];
  private rng: () => number;
  private readonly series: Series[];
  private readonly history: number;
  private readonly horizon: number;
  private readonly children: number[][];
  private readonly baseClocks: number[];
  private readonly eventClocks: number[];

  constructor(program: Program, options: WorldOptions = {}) {
    this.program = program;
    this.rng = mulberry32(options.seed ?? 1);
    this.history = options.history ?? 2000;
    this.horizon = options.horizon ?? 5000;
    const p = program;
    this.counts = p.clocks.map(() => 0);
    this.defineCache = p.defines.map(() => null);
    this.pressures = p.streams.map(() => 0);
    this.lastPressures = p.streams.map(() => 0);
    this.children = p.clocks.map((_, i) => p.clocks.flatMap((c, j) => (c.kind === "every" && c.parent === i ? [j] : [])));
    this.baseClocks = p.clocks.flatMap((c, i) => (c.kind === "base" ? [i] : []));
    this.eventClocks = p.clocks.flatMap((c, i) => (c.kind === "when" ? [i] : []));
    this.series = p.watches.map((w) => ({ label: w.label, clock: p.clocks[w.clock].name, values: [], total: 0 }));

    // Starting values may refer to each other's starting values, in order.
    this.values = p.streams.map(() => d.zero());
    p.streams.forEach((s, i) => {
      this.values[i] = this.own(i, s.init(this));
      this.invalidate();
    });
  }

  static fromSource(source: string, options?: WorldOptions): World {
    return new World(compile(source), options);
  }

  // ── Ctx ────────────────────────────────────────────────────────────────

  value(stream: number): d.V {
    return this.values[stream];
  }
  define(index: number): d.V {
    let v = this.defineCache[index];
    if (!v) {
      v = this.program.defines[index].fn(this);
      this.defineCache[index] = v;
    }
    return v;
  }
  clockCount(clock: number): number {
    return this.counts[clock];
  }
  pressure(stream: number): number {
    return this.pressures[stream];
  }
  random(): number {
    return this.rng();
  }

  // ── running ────────────────────────────────────────────────────────────

  /** Advance the world by `n` heartbeats. */
  run(n = 1): void {
    for (let k = 0; k < n; k++) this.heartbeat();
  }

  private heartbeat(): void {
    this.step++;
    for (const c of this.baseClocks) this.tick(c);
    for (const c of this.eventClocks) {
      if (this.program.clocks[c].cond!(this).v) this.tick(c);
    }
    if (this.step % this.horizon === 0) d.truncate(this.values, this.step - this.horizon);
  }

  private tick(clock: number): void {
    const p = this.program;
    this.counts[clock]++;
    this.invalidate();

    // a. observe
    p.watches.forEach((w, i) => {
      if (w.clock === clock) this.record(this.series[i], w.fn(this).v);
    });
    for (const f of p.feedback[clock]) {
      const loss = f.fn(this);
      const push = d.backward(loss, f.targets);
      f.targets.forEach((t, k) => (this.pressures[t] += push[k]));
    }

    // b. move: compute every next value from current values, then commit
    const rules = p.rules[clock];
    if (rules.length) {
      const next = rules.map((r) => r.fn(this));
      rules.forEach((r, k) => {
        this.values[r.stream] = this.own(r.stream, next[k]);
        this.lastPressures[r.stream] = this.pressures[r.stream];
        this.pressures[r.stream] = 0;
      });
      this.invalidate();
    }

    // c. clocks that count this one
    for (const child of this.children[clock]) {
      if (this.counts[clock] % p.clocks[child].every === 0) this.tick(child);
    }
  }

  /** Wrap a computed value as the latest tick of a stream. */
  private own(stream: number, v: d.V): d.V {
    const s = this.program.streams[stream];
    // Targets stop pressure, and streams no feedback reaches through don't
    // need their past: both can forget how their value was computed.
    const keep = s.keepsHistory;
    return new d.V(v.v, keep ? [v] : null, keep ? [1] : null, stream, this.step);
  }

  private invalidate(): void {
    this.defineCache.fill(null);
  }

  private record(s: Series, value: number): void {
    s.values.push(value);
    s.total++;
    if (s.values.length > this.history * 1.5) s.values.splice(0, s.values.length - this.history);
  }

  // ── looking ────────────────────────────────────────────────────────────

  /** The picture: every draw statement evaluated against current values. */
  draw(): Shape[] {
    return this.program.draws.map((dr) => {
      const args: Record<string, number> = {};
      for (const [k, fn] of Object.entries(dr.args)) args[k] = fn(this).v;
      return { shape: dr.shape, args };
    });
  }

  watches(): readonly Series[] {
    return this.series;
  }

  streams(): StreamState[] {
    return this.program.streams.map((s, i) => ({
      name: s.name,
      value: this.values[i].v,
      pressure: this.pressures[i],
      lastPressure: this.lastPressures[i],
      isTarget: s.isTarget,
    }));
  }

  clocks(): { name: string; count: number }[] {
    return this.program.clocks.map((c, i) => ({ name: c.name, count: this.counts[i] }));
  }

  /** Read any stream or definition by name. */
  get(name: string): number {
    const p = this.program;
    const s = p.streams.findIndex((x) => x.name === name);
    if (s >= 0) return this.values[s].v;
    const dfn = p.defines.findIndex((x) => x.name === name);
    if (dfn >= 0) return this.define(dfn).v;
    const c = p.clocks.findIndex((x) => x.name === name);
    if (c >= 0) return this.counts[c];
    throw new Error(`no stream, definition or clock named '${name}'`);
  }
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
