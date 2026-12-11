import { compile, type Ctx, type Program } from "./compiler.ts";
import * as d from "./diff.ts";

// How a world moves, one heartbeat at a time:
//
//   1. Every base clock ticks.
//   2. Every event clock (`clock x when ...`) whose condition holds ticks.
//      Events happen *between* heartbeats: the runtime finds how far
//      through the last heartbeat the condition became true, and while the
//      event observes and computes, every stream reads as its value at that
//      exact moment. That moment is smooth in the values that caused it, so
//      feedback can push on *when* something happened, not just on what.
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
  /** Declared yielding: pressure stops here and it can move against it. */
  yields: boolean;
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
  /** Values one heartbeat ago, for locating events between heartbeats. */
  private before: d.V[] = [];
  private readonly beforeCtx: Ctx;
  /** While an event ticks: how far through the heartbeat it happened. */
  private at: d.V | null = null;
  private inEvents = false;
  /** The heartbeat in which streams last moved. */
  private lastMove = 0;
  private atCache: (d.V | null)[] = [];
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
    const beforeCache: (d.V | null)[] = p.defines.map(() => null);
    this.beforeCtx = {
      value: (i) => this.before[i],
      define: (i) => (beforeCache[i] ??= p.defines[i].fn(this.beforeCtx)),
      clockCount: (i) => this.counts[i],
      pressure: (i) => this.pressures[i],
      random: () => this.rng(),
    };
    this.resetBefore = () => beforeCache.fill(null);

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
    const now = this.values[stream];
    if (!this.at) return now;
    // Inside an event: the value at the moment the event happened.
    let v = this.atCache[stream];
    if (!v) {
      const was = this.before[stream];
      v = was === now ? now : d.add(was, d.mul(this.at, d.sub(now, was)));
      this.atCache[stream] = v;
    }
    return v;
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
    this.before = this.values.slice();
    this.resetBefore();
    for (const c of this.baseClocks) this.tick(c);
    this.inEvents = true;
    for (const c of this.eventClocks) {
      const clock = this.program.clocks[c];
      if (clock.cond!(this).v) this.tick(c, clock.crossing!(this, this.beforeCtx));
    }
    this.inEvents = false;
    if (this.step % this.horizon === 0) d.truncate(this.values, this.step - this.horizon);
  }

  private tick(clock: number, at: d.V | null = null): void {
    const p = this.program;
    this.counts[clock]++;
    this.enterMoment(at);

    // a. observe
    p.watches.forEach((w, i) => {
      if (w.clock === clock) this.record(this.series[i], w.fn(this).v);
    });
    for (const f of p.feedback[clock]) {
      const loss = f.fn(this);
      // Follow history back `within` heartbeats, counting from the newest
      // values (made this heartbeat if streams already moved, else the last).
      const cutoff = f.within === null ? -Infinity : this.lastMove - f.within + 1;
      const push = d.backward(loss, f.targets, cutoff);
      f.targets.forEach((t, k) => (this.pressures[t] += push[k]));
    }

    // b. move: compute every next value from current values, then commit
    const rules = p.rules[clock];
    const next = rules.map((r) => {
      let v = r.fn ? r.fn(this) : this.value(r.stream);
      for (const n of r.nudges) v = d.add(v, n(this));
      return v;
    });
    this.enterMoment(null);
    if (rules.length) this.lastMove = this.step;
    rules.forEach((r, k) => {
      this.values[r.stream] = this.own(r.stream, next[k]);
      // A stream an event just set has no "between" any more.
      if (this.inEvents) this.before[r.stream] = this.values[r.stream];
      this.lastPressures[r.stream] = this.pressures[r.stream];
      this.pressures[r.stream] = 0;
    });
    if (rules.length) this.invalidate();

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

  private readonly resetBefore: () => void;

  /** Read streams at a moment inside the last heartbeat (or at its end). */
  private enterMoment(at: d.V | null): void {
    this.at = at && at.v < 1 ? at : null;
    this.atCache = this.program.streams.map(() => null);
    this.invalidate();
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
      yields: s.yields,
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
