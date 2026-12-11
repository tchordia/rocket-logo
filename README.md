# BDSL

A first language for differentiable programming. **Streams** and **feedback** are the only basic ideas: you build a learner, give it feedback, and watch it learn. See [VISION.md](VISION.md) for the why.

This is the **seed**: a small language, a compiler and runtime in TypeScript, and a playground that maps stream values to a picture of the world.

```sh
npm install
npm run dev          # playground at http://localhost:8000
npm test
npm run bdsl -- run examples/rocket.bdsl --steps 400000   # headless
```

The playground has a tab per program. **+ duplicate** copies the current tab so you can try a different wiring next to the original, and each tab keeps its own running world. Highlighting colors the wiring: streams, clocks, definitions, `<~` (causes flowing forward) and `<=` (pressure flowing back).

### Examples

- `one-stream.bdsl`: rung 1. One number, one piece of feedback.
- `rocket.bdsl`: a **learner**. A three-weight pilot learns, over hundreds of noisy attempts, to land from any height.
- `rocket-spring.bdsl`: the same rocket **pinned to the ground by springs**. `height <=> 0` and `velocity <=> 0` pull on the throttle at every moment, and a controller falls out of the wiring: the rocket comes to rest on the pad in one flight, with nothing learned.
- `rocket-adaptive.bdsl`: a fast **reflex** and a slow **pilot** both yield to the same springs. The reflex fixes each moment; the pilot's weights learn whatever would have made the reflex unnecessary. The reflex fades out over 60 landings, and the pilot then flies alone.
- `two-rockets.bdsl`: one `lander` **unit**, used twice with different spring stiffness. Its physics is written as nudges, and its springs use a plain function.
- `plugged-in.bdsl`: one `lander` unit and two **controller units** that meet at plain "wire" streams. Swap the controller by changing one line; pressure flows back through the lander into whichever is plugged in. This is ports, written with today's primitives.
- `rocket-solver.bdsl`: the same rocket wired as a **solver** between attempts. One unknown (when to light the engine) is a damped mass on one spring and settles onto the answer. Swap in a Newton step and it solves in about 3 attempts.

## The seed language

```text
// Rung 1: one stream.
yielding stream x = 0.5            // yielding: x gives way to pressure

x <= (x - 3)^2                     // feedback: pressure into x
x <~ x - 0.05 * pressure(x)        // response: x moves against the pressure

watch x
```

| Statement | Meaning |
| :--- | :--- |
| `stream x = 0.5` | A **stream**: a value that moves over time. Positions, counters and weights are all streams. |
| `yielding stream w = 0` | A stream that **gives way** to pressure. Pressure flows backward through ordinary streams and stops only at yielding ones; only they can be pushed by feedback or read `pressure(...)`. |
| `y = x * 2` | A **definition**, recomputed whenever it's read (forward propagation). |
| `x <~ EXPR [on C]` | A **rule**: when clock `C` ticks, `x` becomes `EXPR`. All rules on one clock move together, computed from the old values. Without `on`, it runs on the heartbeat. One `<~` per stream per clock. |
| `x +<~ EXPR [on C]` | A **nudge**: added to the stream's move on that tick. Any number of nudges add up, on top of a `<~` rule or on their own, so each effect (gravity, thrust, wind) can be its own line. |
| `f(a, b) = EXPR` | A **function**: plain math with a name. Calls are replaced by the body, so pressure flows through them like any other expression. |
| `a, b <= EXPR [on C] [within N]` | **Feedback**: when `C` ticks, `EXPR` is a loss, and pressure flows backward through everything that produced it into the yielding streams `a` and `b`. |
| `<= EXPR` | Feedback with no names: pushes on **every yielding stream upstream** of `EXPR`. |
| `a <=> b` | A **spring**. Exactly `<= (a - b)^2 / 2`: it pulls on whatever yields behind either end, every heartbeat. |
| `within N` / `within 2 seconds` | How far back pressure reaches, in heartbeats or seconds. Keeps continuous feedback cheap, and sets how far back the springs "feel". |
| `pressure(x)` | The pressure built up on `x` since it last moved: how much the feedback would rise if `x` were a little bigger. Reading it is how a stream *responds*; gradient descent is `x <~ x - rate * pressure(x)`. |
| `a, b <~ self - 0.1 * pressure(self)` | `self` means each target in turn: shorthand for one rule per stream. |
| `clock sim every 0.02 seconds` | The **heartbeat**, and how long each tick lasts, read as `sim.dt`. Time units (`milliseconds`, `seconds`, `minutes`, `hours`) are built-in clocks, so this is the same form as `every 10 sim`. There's one heartbeat; with none declared, it's called `tick`. |
| `clock think every 10 sim` | Ticks once every 10 ticks of `sim`; `think.dt` is 10 × `sim.dt`. |
| `clock landed when h < 0 or t > 30` | An **event** is a clock too: it ticks whenever its condition holds. Comparisons are only allowed here, so everything else stays smooth. |
| `landed` (in an expression) | A clock reads as its tick count. |
| *(events are exact)* | Events happen **between** heartbeats. While `landed` ticks, every stream reads as its value at the exact moment `height` crossed 0. That moment is smooth in what caused it, so feedback can push on *when* something happened: `w <= time on landed` teaches the rocket to land sooner. |
| `unit lander(x, k) on c` … `end` | A **unit**: a reusable bundle of streams, rules, feedback and pictures. `c` names the clock it runs on, and its rules use it unless they say otherwise. |
| `left = lander(-40, 20) on sim` | Using a unit makes an **instance** with its own streams (`left.height`, …). Its user must say which clock it runs on. Arguments can be values, or names of streams for the unit to read or push on. |
| `draw rocket(x: 0, y: h, flame: f)` | Map values to the picture. Shapes: `camera`, `ground`, `pad`, `rocket`, `circle`, `line`, `spring`, `planet`. |
| `watch EXPR [on C] [as "label"]` | Chart a value every time `C` ticks. Watch on an event clock to see learning across attempts. |

Built-ins: `sigmoid tanh exp log sqrt sin cos softplus relu abs min max clamp random pi e`.

### Training vs. inference is clock wiring

There's no training mode. In `examples/rocket.bdsl` the pilot's weights move `on landed`. Delete that rule and the pilot is frozen: same program, inference only. Add `clock batch every 5 landed` and move the weights `on batch`, and the pilot learns from five attempts' worth of pressure at once. (That pressure is summed, so divide the rate by 5 or it overshoots. Batching in the rocket also learns more slowly, which is a good thing to explore.)

## How it works

- `src/lexer.ts`, `src/parser.ts`: source to AST.
- `src/units.ts`, `src/functions.ts`: units are expanded into plain statements (names prefixed by the instance), and function calls are replaced by their bodies, before compiling.
- `src/compiler.ts`: resolves names, checks the program, and compiles each expression into a closure. It also works out which streams sit between feedback and its targets (only those keep history).
- `src/diff.ts`: reverse-mode differentiation over scalars. Each value remembers its parents. Feedback walks backward and stops at the target streams' ticks, summing the pressure on each.
- `src/runtime.ts`: clocks tick, feedback becomes pressure, rules move streams. History older than a horizon is truncated so long-running worlds keep bounded memory.
- `web/`: the playground. Editor, world view, watch charts, and an inspector showing each stream's value and pressure.

## Not yet

From the vision, still to come: units with ports that pin (`<=>`) or sum when connected, several heartbeats running at different rates, arrays and matrices of streams (the ladder up to attention), `.wake` as a value, stiffness and impedance as first-class ideas, abstractions (named learners, loops, feedback), reaching into a running world, and lowering hot paths to fast kernels.
