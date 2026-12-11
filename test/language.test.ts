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
  assert.match(compileError("stream x = 0\nx <~ 1\nx <~ 2").message, /already has a rule/);
});

test("'self' is only meaningful in rules", () => {
  assert.match(compileError("stream x = 0\nx <= self").message, /'self'/);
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
    stream p = 0.5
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
    "stream p = 1\nstream x = 0\nx <~ 0.9 * x + p\np <= x^2 on tick\np <~ p - 0.0001 * pressure(p)",
    { horizon: 100 },
  );
  w.run(20000); // would be slow (quadratic) without truncation
  assert.ok(Number.isFinite(w.get("p")));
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
