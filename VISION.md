# BDSL: Vision

> A language for learning and building open-endedly, with **streams** and **feedback** as the only basic ideas. Everything else (loops, learners, clocks, even transformers) is a pattern you build from them, name, and share.

*Status: brainstorm notes, December 2026. Most of this is open to change; see the open questions at the end.*

---

## Why this exists

Modern deep learning is extremely powerful, but we reach it through languages built for imperative code, with differentiability bolted on afterwards. You learn Python first, then you learn to strap gradients onto it.

BDSL turns that around. It is meant to be a **first language for differentiable programming**. You learn to think differentiably from day one, and a transformer is just one thing you can build with it, the way a web server is one thing you can build with Python.

It is for **a curious kid, and for me**. It is not a toy or a demo. It is a platform others can build on: simple at the top, able to grow to very complex systems, with a way to drop down to faster implementations when something gets slow.

## Programming is teaching

In an ordinary language you write instructions: *if the rocket is too low, fire harder.*

In BDSL you write a **learner**, and the **feedback** it gets: *what feedback can I give the rocket so it learns?*

> The rocket just wants to learn.

The programmer has two jobs:

1. **Build the learner.** Decide what it can sense and what it can change.
2. **Design the feedback.** Decide what doing well means.

You learn the craft by trying many kinds of feedback and seeing what each one does: distance to a goal, demonstrations, moving goals, feedback that is itself learned.

## Physics is the intuition, not the engine

Any gradient can be pictured as something physical moving. Training a neural network is a ball rolling down a loss landscape. Physical systems are also where real gradients show up, as differential equations. Good physical analogies make this learnable.

BDSL is **not** a physics engine, though. It is a differentiable programming language that borrows physics for its intuitions.

## The core ideas

### Streams

Everything is a **stream**: a value that changes over time and leaves a **wake** (its history) behind it.

A parameter matrix is a stream: `P₀, P₁, P₂, …`. Learning is just `P` moving.

**Duality:** a matrix of streams *is* a stream of matrices. This means intuition built on one moving number carries all the way up:

1. one stream: a single number sliding toward a goal
2. an array of streams: a rocket's first brain, a few weights
3. a matrix of streams: watch the brain as a heatmap, changing
4. combining matrices: attention, **written out by hand**, so you can change it and see what happens

Nothing important is hidden behind a black box like `attention_stack`.

### Feedback

Feedback is **pressure** flowing backward into the streams that caused something. `<~` wires causes forward. `<=` sends pressure back.

### Clocks: there is no global time

**Each stream has its own clock.** Clocks relate to each other through wiring, not through a shared timeline. A stream can be:

- **synced** to another stream (all the weights in a matrix move together)
- moving **every N ticks** of another stream (the pilot updates every 10 flights)
- moving **on update** of another stream (this is how forward propagation happens)
- **never** moving (frozen)

**Training and inference are the same program with different clock wiring.** Freezing a layer means stopping its clock.

When a fast stream reads a slow one, it sees the slow stream's current value. When a slow stream reads a fast one, it reads the fast stream's **wake**. The pilot learns from the trail of the flight, not from one moment of it.

### Motion: how a stream responds

When a stream's clock ticks, it **responds** to the pressure that has built up since its last tick. The default response is a plain gradient step. The response is programmable per stream: momentum, friction, or a rule of your own. Clock (*when*) and response (*how*) together describe a stream's motion.

### Events are streams too

"Touchdown" is a stream that ticks when the rocket touches the ground. Anything can be wired to tick on it.

### One kind of motion

Acting within an attempt and learning across attempts are the same process, running on different clocks. When the rocket crashes and is put back on the launchpad, that isn't a separate "training loop". It's the programmer's hand, just another force acting on the system.

### No hard branches

Hard `if/else` cuts gradient flow. Routing and gating happen through smooth functions, through feedback, and through events (which are streams).

## Loops: how streams plug into themselves

Interesting behavior comes from how streams loop back into themselves, not from settling into a simple equilibrium. Here is a first attempt at the family of loops:

| Loop | Picture | What it does | Where it shows up |
| :--- | :--- | :--- | :--- |
| **Spring** (`<=>`) | two things pressing until they agree | settles | targets, constraints |
| **River** | output flows around and back into the input | circulates, never settles | rocket physics, a transformer generating tokens |
| **Sediment** | a stream keeps adding to itself | builds up | residual stream, fuel used, integrals |
| **Echo** | a stream reads its own wake | remembers | attention over past tokens, memory |
| **Duplex** | effects flow out, pressure flows back | learns | every learner |

A transformer uses several at once: a river across tokens, sediment across layers, an echo inside attention, and a duplex loop across training.

Loops start as **patterns** built from the primitives. Over time, the language needs a way to **create, share and reuse** abstractions such as loops, learners and kinds of feedback.

Learning BDSL means learning these shapes, and what each one does when you put it into a system.

## Playing

The core loop is **edit the code, run it, watch.** You should be able to see two things:

- **the system acting:** the rocket flying, crashing, flying again
- **the learning itself:** weights moving, pressure flowing, loss falling across attempts

Later: reaching into a running program, for example nudging the rocket mid-flight or adding a constraint and watching the system adjust.

## Performance: dropping down

Everything can be written in BDSL itself, including a transformer, but it will be slow. Hot operations can be **lowered** to fast implementations (C++, GPU kernels) without changing the program's meaning.

## The ladder of systems

- **Easy:** rocket lander, springs, fluids
- **Medium:** PID-style controllers
- **Hard:** real-time control of advanced systems (fusion controllers), deep differentiable networks, transformers

Rocket games grow by adding a second planet, long-term goals, and so on. Long horizons and search matter here: getting somewhere interesting can require behavior that doesn't settle, like a transformer feeding its output back in.

## First milestone

A **rocket lander**, where the player is the programmer. A seed language, a simple compiler, and a visualizer that maps stream values to a picture of the world.

## Open questions

- Which surface syntax should beginners see? We liked readable `learner`/`feedback` blocks layered over plain wiring semantics.
- What replaces `if`, loops and variables in lesson 1? What are lessons 1, 2 and 3?
- Is feedback itself a learner (a learned judge)?
- How are abstractions defined, named and shared? (Units and functions exist now. Units already connect by being handed stream names, which makes them the same stream.)
- Ports, parked on purpose, since several shapes are plausible: `port`/`public stream` to mark a unit's connectable surface; units returning streams; and an `is` keyword (`a is b`) for "these two names are the same stream", decided after construction. Two streams can then relate in exactly three ways: `a <~ b` (follows), `a <=> b` (pulled together), `a is b` (the same).
- **Uniform function call syntax:** `x.softmax(over: kpos)` would mean `softmax(x, over: kpos)`, so pipelines read left to right: `q.dot(k, over: d).softmax(over: kpos)`. Dots already mean "part of a unit" (`ship.height`) and `sim.dt`. Telling them apart by the parentheses (`a.b` is a part, `a.b(...)` is a call) seems workable.
- **Making "which axis" part of the syntax**, since naming an axis is the most common thing array code does. Options so far:
  - an `over` clause on any call: `softmax(scores) over kpos`
  - axis-scoped blocks: `over kpos: ...`
  - named index notation, where axes on the right but not on the left are summed away (like einsum with names). Attention would read like the math:
    `scores[pos, kpos] = q[pos, d] * k[kpos, d]` and `out[pos, d] = weights[pos, kpos] * v[kpos, d]`.
    Prior art: einops, Tensor Comprehensions, Dex.
- **The user's sketch for axes and pipelines:** `q .* v` contracts automatically over the axis they share, because it has the same name on both sides. `q .* v over C |> softmax |> sum over C` says the axis explicitly when it would be ambiguous, and `|>` passes values along.
- **The bigger open question, deliberately not settled yet:** how the different kinds of "argument" fit together. These are ordinary values, the clock a unit runs on, the axis an operation runs over, and stream operations (`<~`, `+<~`, `<=`, `<=>`). They should feel like one coherent design rather than four special cases. Don't commit to a rigid syntax too early: try it in real examples first.
- **Custom infix operators:** value operators as sugar for functions (`infix a ** b like * = ...`), and statement operators as sugar for statements, which would let `<=>` move into a standard library written in BDSL.
- `<=>` now exists: a spring pulls on whatever yields (whatever listens to its pressure) on both sides. Open: should stiffness, impedance and damping be first-class, rather than written as scale factors and response rules?
- How long can a wake be before pressure has to be cut off (truncation, memory)?
- How does lowering to fast kernels work while the semantics stay the same?
