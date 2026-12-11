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
| `x <~ EXPR [on C]` | A **rule**: when clock `C` ticks, `x` becomes `EXPR`. All rules on one clock move together, computed from the old values. Without `on`, it runs on the heartbeat. |
| `a, b <= EXPR [on C] [within N]` | **Feedback**: when `C` ticks, `EXPR` is a loss, and pressure flows backward through everything that produced it into the yielding streams `a` and `b`. |
| `<= EXPR` | Feedback with no names: pushes on **every yielding stream upstream** of `EXPR`. |
| `a <=> b` | A **spring**. Exactly `<= (a - b)^2 / 2`: it pulls on whatever yields behind either end, every heartbeat. |
| `within N` / `within 2 seconds` | How far back pressure reaches, in heartbeats or seconds. Keeps continuous feedback cheap, and sets how far back the springs "feel". |
| `pressure(x)` | The pressure built up on `x` since it last moved: how much the feedback would rise if `x` were a little bigger. Reading it is how a stream *responds*; gradient descent is `x <~ x - rate * pressure(x)`. |
| `a, b <~ self - 0.1 * pressure(self)` | `self` means each target in turn: shorthand for one rule per stream. |
| `clock sim every 0.02 seconds` | The **heartbeat**, and how long each tick lasts. Rules read it as `sim.dt`. There's one heartbeat; with none declared, it's called `tick`. |
| `clock think every 10 sim` | Ticks once every 10 ticks of `sim`; `think.dt` is 10 × `sim.dt`. |
| `clock landed when h < 0 or t > 30` | An **event** is a clock too: it ticks whenever its condition holds. Comparisons are only allowed here, so everything else stays smooth. |
| `landed` (in an expression) | A clock reads as its tick count. |
| *(events are exact)* | Events happen **between** heartbeats. While `landed` ticks, every stream reads as its value at the exact moment `height` crossed 0. That moment is smooth in what caused it, so feedback can push on *when* something happened: `w <= time on landed` teaches the rocket to land sooner. |
| `draw rocket(x: 0, y: h, flame: f)` | Map values to the picture. Shapes: `camera`, `ground`, `pad`, `rocket`, `circle`, `line`, `spring`, `planet`. |
| `watch EXPR [on C] [as "label"]` | Chart a value every time `C` ticks. Watch on an event clock to see learning across attempts. |

Built-ins: `sigmoid tanh exp log sqrt sin cos softplus relu abs min max clamp random pi e`.

### Training vs. inference is clock wiring

There's no training mode. In `examples/rocket.bdsl` the pilot's weights move `on landed`. Delete that rule and the pilot is frozen: same program, inference only. Add `clock batch every 5 landed` and move the weights `on batch`, and the pilot learns from five attempts' worth of pressure at once. (That pressure is summed, so divide the rate by 5 or it overshoots. Batching in the rocket also learns more slowly, which is a good thing to explore.)

## How it works

- `src/lexer.ts`, `src/parser.ts`: source to AST.
- `src/compiler.ts`: resolves names, checks the program, and compiles each expression into a closure. It also works out which streams sit between feedback and its targets (only those keep history).
- `src/diff.ts`: reverse-mode differentiation over scalars. Each value remembers its parents. Feedback walks backward and stops at the target streams' ticks, summing the pressure on each.
- `src/runtime.ts`: clocks tick, feedback becomes pressure, rules move streams. History older than a horizon is truncated so long-running worlds keep bounded memory.
- `web/`: the playground. Editor, world view, watch charts, and an inspector showing each stream's value and pressure.

## Not yet

From the vision, still to come: arrays and matrices of streams (the ladder up to attention), `.wake` as a value, stiffness and impedance as first-class ideas, abstractions (named learners, loops, feedback), reaching into a running world, and lowering hot paths to fast kernels.
