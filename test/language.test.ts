import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { BdslError } from "../src/ast.ts";
import { compile } from "../src/compiler.ts";
import * as d from "../src/diff.ts";
import { parse } from "../src/parser.ts";
import { World } from "../src/runtime.ts";

const example = (name: string) => readFileSync(new URL(`../examples/${name}`, import.meta.url), "utf8");

function compileError(source: string): BdslError {
  try {
    compile(source);
  } catch (e) {
    if (e instanceof BdslError) return e;
    throw e;
  }
  assert.fail("expected a compile error");
}

// ── parsing ──────────────────────────────────────────────────────────────

test("parses every kind of statement", () => {
  const stmts = parse(`
    clock sim
    clock think every 10 sim
    clock landed when h < 0 or t > 3
    stream h = 10
    v = -h / 2 + sigmoid(h)^2
    h, t <~ self + v on sim
    h <= (h - 1)^2 on landed
    draw rocket(x: 0, y: h)
    watch h on landed as "height"
  `);
  assert.deepEqual(
    stmts.map((s) => s.kind),
    ["clock", "clock", "clock", "stream", "define", "rule", "feedback", "draw", "watch"],
  );
});

test("expressions can continue across lines after an operator", () => {
  const stmts = parse("x = 1 +\n  2 *\n  3\n");
  assert.equal(stmts.length, 1);
  const w = World.fromSource("stream y = 0\nx = 1 +\n  2 *\n  3\n");
  assert.equal(w.get("x"), 7);
});

test("comparisons are only allowed in event conditions", () => {
  const e = compileError("stream x = 0\nx <~ x < 1");
  assert.match(e.message, /only allowed in event conditions/);
  assert.equal(e.line, 2);
});

test("power binds tighter than negation", () => {
  assert.equal(World.fromSource("stream s = 0\nx = -2^2").get("x"), -4);
});

// ── checking ─────────────────────────────────────────────────────────────

test("reports unknown names with their position", () => {
  const e = compileError("stream x = 0\nx <~ x + y");
  assert.equal(e.line, 2);
  assert.equal(e.col, 10);
  assert.match(e.message, /unknown name 'y'/);
});

test("rejects definitions that loop through themselves", () => {
  assert.match(compileError("a = b + 1\nb = a").message, /defined in terms of itself/);
});

test("rejects two rules for one stream on one clock", () => {
  assert.match(compileError("stream x = 0\nx <~ 1\nx <~ 2").message, /already has a '<~' rule.*'\+<~'/);
});

test("'self' is only meaningful in rules", () => {
  assert.match(compileError("yielding stream x = 0\nx <= self").message, /'self'/);
});

// ── differentiation ─────────────────────────────────────────────────────

test("gradients match finite differences", () => {
  const f = (a: d.V, b: d.V) =>
    d.add(d.mul(d.apply1("sigmoid", d.mul(a, b)), d.pow(a, d.constant(3))), d.div(d.apply1("tanh", b), d.add(a, d.constant(2))));
  const at = (x: number, y: number) => f(d.constant(x), d.constant(y)).v;
  const a = new d.V(0.7, null, null, 0);
  const b = new d.V(-1.3, null, null, 1);
  const [ga, gb] = d.backward(f(a, b), [0, 1]);
  const h = 1e-6;
  assert.ok(Math.abs(ga - (at(0.7 + h, -1.3) - at(0.7 - h, -1.3)) / (2 * h)) < 1e-6);
  assert.ok(Math.abs(gb - (at(0.7, -1.3 + h) - at(0.7, -1.3 - h)) / (2 * h)) < 1e-6);
});

test("pressure flows back through many ticks of a stream", () => {
  // p is constant; x grows by p each tick, so after n ticks x = n * p and
  // the pressure from x^2 / 2 on p is x * n.
  const w = World.fromSource(`
    yielding stream p = 0.5
    stream x = 0
    x <~ x + p
    clock done every 10 tick
    p <= x^2 / 2 on done
    watch pressure(p) on done
  `);
  w.run(10);
  const s = w.streams().find((x) => x.name === "p")!;
  assert.equal(w.get("x"), 5);
  assert.ok(Math.abs(s.pressure - 5 * 10) < 1e-9, `pressure ${s.pressure}`);
});

// ── running ─────────────────────────────────────────────────────────────

test("one stream slides to where the feedback wants it", () => {
  const w = World.fromSource(example("one-stream.bdsl"));
  w.run(300);
  assert.ok(Math.abs(w.get("x") - 3) < 1e-6);
});

test("clocks: every-N and events tick, and read as their counts", () => {
  const w = World.fromSource(`
    stream t = 0
    t <~ t + 1
    clock tens every 10 tick
    clock big when t > 24
    t <~ 0 on big
  `);
  w.run(100);
  const counts = Object.fromEntries(w.clocks().map((c) => [c.name, c.count]));
  assert.equal(counts.tick, 100);
  assert.equal(counts.tens, 10);
  assert.equal(counts.big, 4); // t climbs 0..25 then resets: every 25 ticks
});

test("rules on one clock move together (from the same old values)", () => {
  const w = World.fromSource("stream a = 1\nstream b = 2\na <~ b\nb <~ a");
  w.run(1);
  assert.equal(w.get("a"), 2);
  assert.equal(w.get("b"), 1);
});

test("memory stays bounded for streams that never reset", () => {
  const w = World.fromSource(
    "yielding stream p = 1\nstream x = 0\nx <~ 0.9 * x + p\np <= x^2 on tick\np <~ p - 0.0001 * pressure(p)",
    { horizon: 100 },
  );
  w.run(20000); // would be slow (quadratic) without truncation
  assert.ok(Number.isFinite(w.get("p")));
});

test("events happen between heartbeats, and their timing feels pressure", () => {
  // A ball falls; the loss is *when* it lands. Heavier gravity lands sooner.
  const source = (g: number) => `
    yielding stream g = ${g}
    stream h = 100
    stream v = 0
    stream t = 0
    v <~ v - g * 0.01
    h <~ h + v * 0.01
    t <~ t + 0.01
    clock landed when h < 0 or t > 1000
    g <= t on landed
    watch t on landed
    watch h on landed
  `;
  const land = (g: number) => {
    const w = World.fromSource(source(g));
    w.run(600);
    return { w, t: w.watches()[0].values[0], h: w.watches()[1].values[0] };
  };
  const { w, t, h } = land(9.8);
  assert.ok(Math.abs(h) < 1e-9, `event sees the exact crossing, h = ${h}`);
  assert.ok(Math.round(t * 100) !== t * 100, "landing time falls between heartbeats");
  const pressure = w.streams().find((s) => s.name === "g")!.pressure;
  const eps = 1e-5;
  const fd = (land(9.8 + eps).t - land(9.8 - eps).t) / (2 * eps);
  assert.ok(Math.abs(pressure - fd) < 1e-6, `pressure ${pressure} vs finite difference ${fd}`);
  assert.ok(Math.abs(pressure - -Math.sqrt(200 / 9.8) / (2 * 9.8)) < 0.002, "close to the continuous answer");
});

test("a stream an event resets is not blended by later events", () => {
  // `a` resets x; `b` fires on the same heartbeat (because `a` ticked) and
  // must see the reset value, not something between the old x and 0.
  const w = World.fromSource(`
    stream x = 0
    x <~ x + 1
    clock a when x > 2.5
    clock b when a > 0
    x <~ 0 on a
    watch x on b
  `);
  w.run(3);
  assert.deepEqual(w.watches()[0].values, [0]);
});

test("a spring pulls on whatever yields at both ends", () => {
  // a and b both listen to their pressure, so both move and meet halfway.
  const w = World.fromSource(`
    yielding stream a = 0
    yielding stream b = 10
    a <~ a - 0.1 * pressure(a)
    b <~ b - 0.1 * pressure(b)
    a <=> b
  `);
  w.run(200);
  assert.ok(Math.abs(w.get("a") - 5) < 1e-6 && Math.abs(w.get("b") - 5) < 1e-6, `a ${w.get("a")}, b ${w.get("b")}`);
});

test("a spring only moves streams that yield", () => {
  // c is upstream but doesn't yield: it stays put.
  const w = World.fromSource(`
    stream c = 3
    yielding stream a = 0
    a <~ a - 0.1 * pressure(a)
    x = a + c
    x <=> 10
  `);
  w.run(200);
  assert.equal(w.get("c"), 3);
  assert.ok(Math.abs(w.get("a") - 7) < 1e-6);
});

test("a spring with nothing that can yield is an error", () => {
  assert.match(compileError("stream x = 1\nx <~ x + 1\nx <=> 0").message, /nothing upstream of this spring yields/);
});

test("'within' limits how far back pressure reaches", () => {
  // x gains u every heartbeat, so each of u's ticks contributes 1 to x.
  // Reaching back 3 heartbeats, the pressure is x * 3, not x * (ticks so far).
  const pressureAfter = (within: string) => {
    const w = World.fromSource(`
      yielding stream u = 1
      stream x = 0
      x <~ x + u
      u <~ u + 0 * pressure(u)
      x <=> 0 ${within}
      watch pressure(u)
    `);
    w.run(20);
    // The spring measured x just before x's last move, when it was 1 less.
    return { x: w.get("x") - 1, p: w.streams().find((s) => s.name === "u")!.lastPressure };
  };
  const near = pressureAfter("within 3");
  const far = pressureAfter("");
  assert.equal(near.p, near.x * 3);
  assert.equal(far.p, far.x * far.x, "unlimited: every one of u's ticks so far");
});

test("the spring rocket comes to rest on the ground", () => {
  const w = World.fromSource(example("rocket-spring.bdsl"), { seed: 1 });
  w.run(20000);
  const speeds = w.watches().find((s) => s.label === "touchdown speed")!.values;
  assert.ok(speeds.length >= 3, `${speeds.length} landings`);
  assert.ok(speeds.every((v) => v < 0.1), `touchdowns ${speeds}`);
});

test("reflex + pilot: after the reflex fades, the pilot lands alone", () => {
  const w = World.fromSource(example("rocket-adaptive.bdsl"), { seed: 2 });
  w.run(200000);
  const speeds = w.watches().find((s) => s.label === "touchdown speed")!.values;
  assert.ok(speeds.length > 65, `${speeds.length} landings`);
  const alone = speeds.slice(62); // reflex strength is 0 from landing 60 on
  assert.ok(Math.max(...alone) < 1, `pilot alone: ${alone.map((v) => v.toFixed(2))}`);
  assert.ok(w.get("w_speed") < 0, "falling faster means more throttle");
});

test("a spring is feedback with no names: <= (a - b)^2 / 2", () => {
  const run = (line: string) => {
    const w = World.fromSource(`
      yielding stream a = 0
      yielding stream b = 10
      stream c = 4
      a, b <~ self - 0.1 * pressure(self)
      ${line}
    `);
    w.run(50);
    return [w.get("a"), w.get("b"), w.get("c")];
  };
  assert.deepEqual(run("<= (a + c - b)^2 / 2 within 5"), run("a + c <=> b within 5"));
});

test("pressure stops only at yielding streams, and only they can feel it", () => {
  assert.match(compileError("stream w = 0\nw <= w^2").message, /'w' doesn't yield/);
  assert.match(compileError("stream w = 0\nw <~ w - pressure(w)").message, /'w' doesn't yield/);
  assert.match(compileError("stream x = 0\n<= x^2").message, /nothing upstream of this feedback yields/);
});

test("clocks own their tick length", () => {
  const w = World.fromSource(`
    clock sim every 0.02 seconds
    clock slow every 5 sim
    stream t = 0
    t <~ t + sim.dt
    big = slow.dt
  `);
  w.run(50);
  assert.ok(Math.abs(w.get("t") - 1) < 1e-12);
  assert.ok(Math.abs(w.get("big") - 0.1) < 1e-12);
  assert.match(compileError("clock sim\nx = sim.dt").message, /no tick length/);
  assert.match(compileError("clock a\nclock b").message, /only be one heartbeat/);
});

test("'within N seconds' is measured in heartbeats of the clock", () => {
  const src = (w: string) => `
    clock sim every 0.5 seconds
    yielding stream u = 1
    stream x = 0
    x <~ x + u
    u <~ u + 0 * pressure(u)
    x <=> 0 ${w}
  `;
  const a = World.fromSource(src("within 1.5 seconds"));
  const b = World.fromSource(src("within 3"));
  a.run(20);
  b.run(20);
  assert.deepEqual(a.streams(), b.streams());
  assert.match(compileError("yielding stream u = 0\nu <~ u - pressure(u)\nu <=> 1 within 2 seconds").message, /how long a heartbeat is/);
});

// ── functions, nudges, units ────────────────────────────────────────────

test("functions are plain math with names", () => {
  const w = World.fromSource(`
    sq(x) = x * x
    hyp(a, b) = sqrt(sq(a) + sq(b))
    stream s = 3
    h = hyp(s, 4)
  `);
  assert.equal(w.get("h"), 5);
  assert.match(compileError("f(x) = f(x) + 1\ny = f(2)").message, /calls itself/);
  assert.match(compileError("f(x) = x\ny = f(1, 2)").message, /takes 1 argument/);
  assert.match(compileError("sigmoid(x) = x").message, /built-in/);
});

test("nudges add up, on top of a rule or on their own", () => {
  const w = World.fromSource(`
    stream v = 10
    v +<~ 1
    v +<~ -3
    stream x = 0
    x <~ 100
    x +<~ 5
  `);
  w.run(2);
  assert.equal(w.get("v"), 6);
  assert.equal(w.get("x"), 105);
});

test("'within' still reaches a weight that hasn't moved in a long time", () => {
  // w only moves on `done`, every 50 heartbeats. Pressure within 1
  // heartbeat must still reach it: it was used in the latest step.
  const w = World.fromSource(`
    yielding stream w = 1
    stream x = 0
    x <~ x + w
    clock done every 50 tick
    w <= x on done within 1
  `);
  w.run(50);
  assert.equal(w.streams().find((s) => s.name === "w")!.pressure, 1);
});

test("clamp passes pressure when a value sits exactly at its limit", () => {
  const w = World.fromSource(`
    yielding stream x = 0
    y = clamp(x, 0, 1)
    x <= -y within 1
  `);
  w.run(1);
  assert.equal(w.streams().find((s) => s.name === "x")!.pressure, -1);
});

test("pressure flows back through nudges", () => {
  const w = World.fromSource(`
    yielding stream push = 2
    stream x = 0
    x +<~ push
    x +<~ 1
    push <= x^2 / 2 within 1
  `);
  w.run(4);
  // push never moves, so its pressure builds up over all 4 measurements:
  // x was 0, 3, 6, 9, and each time push had been used once within reach.
  assert.equal(w.streams().find((s) => s.name === "push")!.pressure, 0 + 3 + 6 + 9);
});

test("time units are built-in clocks", () => {
  const w = World.fromSource("clock sim every 0.5 minutes\nx = sim.dt");
  assert.equal(w.get("x"), 30);
  assert.match(compileError("clock sim every 0.5 sim2\nclock sim2").message, /whole ticks/);
  assert.match(compileError("stream x = 0\nx <~ 1 on seconds").message, /time itself/);
});

const twoCounters = `
  clock sim every 0.1 seconds
  unit counter(step) on c
    stream n = 0
    n <~ n + step * c.dt
  end
  a = counter(1) on sim
  b = counter(10) on sim
`;

test("units make independent instances, named by their user", () => {
  const w = World.fromSource(twoCounters);
  w.run(10);
  assert.ok(Math.abs(w.get("a.n") - 1) < 1e-12);
  assert.ok(Math.abs(w.get("b.n") - 10) < 1e-12);
});

test("a unit needs to be told its clock", () => {
  assert.match(compileError(twoCounters.replace("counter(1) on sim", "counter(1)")).message, /runs on a clock/);
  assert.match(compileError("unit k(x)\n  stream y = 0\n  y <~ x\nend\na = k(1)").message, /has none/);
});

test("units can be given streams by name, and nest", () => {
  const w = World.fromSource(`
    stream total = 0
    unit adder(into, amount) on c
      into +<~ amount
    end
    unit pair(amount) on c
      first = adder(total, amount) on c
      second = adder(total, amount * 2) on c
    end
    p = pair(1) on tick
  `);
  w.run(5);
  assert.equal(w.get("total"), 15);
});

test("feedback inside a unit pushes on that instance only", () => {
  const w = World.fromSource(`
    unit settle(goal) on c
      yielding stream x = 0
      x <~ x - 0.2 * pressure(x)
      x <=> goal
    end
    a = settle(3) on tick
    b = settle(-2) on tick
  `);
  w.run(200);
  assert.ok(Math.abs(w.get("a.x") - 3) < 1e-6 && Math.abs(w.get("b.x") + 2) < 1e-6);
});

test("two rockets from one unit both come to rest", () => {
  const w = World.fromSource(example("two-rockets.bdsl"), { seed: 1 });
  w.run(40000);
  for (const who of ["eager", "patient"]) {
    const speeds = w.watches().find((s) => s.label === `${who}: touchdown speed`)!.values;
    assert.ok(speeds.length >= 3 && speeds.every((v) => v < 0.1), `${who}: ${speeds}`);
  }
});

test("plug-in controllers: either one lands the same lander", () => {
  const src = example("plugged-in.bdsl");
  const springs = World.fromSource(src, { seed: 1 });
  springs.run(20000);
  const s = springs.watches().find((w) => w.label === "touchdown speed")!.values;
  assert.ok(s.length >= 5 && s.every((v) => v < 0.1), `springs: ${s}`);

  const swapped = src
    .replace("\nbrain = springs(", "\n// brain = springs(")
    .replace("\n// brain = learner(", "\nbrain = learner(");
  assert.notEqual(swapped, src);
  const learner = World.fromSource(swapped, { seed: 1 });
  learner.run(200000);
  const l = learner.watches().find((w) => w.label === "touchdown speed")!.values;
  assert.ok(l.length > 65 && Math.max(...l.slice(62)) < 1, `learner alone: ${l.slice(62)}`);
});

test("the solver rocket settles on the suicide-burn height", () => {
  const w = World.fromSource(example("rocket-solver.bdsl"));
  w.run(40000);
  const miss = w.watches().find((s) => s.label === "missed by (m)")!.values;
  // Settled, and stays settled (no limit cycle).
  const late = miss.slice(-40).map(Math.abs);
  assert.ok(Math.max(...late) < 0.01, `late misses up to ${Math.max(...late)} m`);
  // Continuous answer for a hard burn: 100 * gravity / max_thrust = 39.2 m.
  assert.ok(Math.abs(w.get("ignite") - 39.2) < 2, `ignite ${w.get("ignite")}`);
});

test("the rocket learns to land more softly", () => {
  const w = World.fromSource(example("rocket.bdsl"), { seed: 1 });
  w.run(400000);
  const speeds = w.watches().find((s) => s.label === "touchdown speed")!.values;
  const avg = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
  const first = avg(speeds.slice(0, 30));
  const last = avg(speeds.slice(-30));
  assert.ok(last < first / 3, `first ${first.toFixed(2)} → last ${last.toFixed(2)}`);
});
