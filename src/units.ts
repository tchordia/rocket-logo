// Units: reusable bundles of streams, rules and feedback.
//
//   unit rocket(throttle) on c
//     stream height = 100
//     ...
//   end
//
//   left = rocket(0.4) on sim
//
// Using a unit makes an instance: a fresh copy of everything the unit
// declares, named `left.height`, `left.velocity`, ... Inside the unit, its
// parameters stand for whatever it was given, and `c` stands for the clock
// its user chose. Rules, feedback and watches in a unit run on that clock
// unless they say otherwise. Instances are expanded before compiling, so
// the rest of the compiler only ever sees plain statements.

import { BdslError, type Expr, type Pos, type Ref, type Stmt } from "./ast.ts";

type UnitDef = Extract<Stmt, { kind: "unit" }>;

export function expandUnits(stmts: Stmt[]): Stmt[] {
  const units = new Map<string, UnitDef>();
  for (const s of stmts) {
    if (s.kind !== "unit") continue;
    if (units.has(s.name)) throw new BdslError(`unit '${s.name}' is already defined on line ${units.get(s.name)!.pos.line}`, s.pos);
    units.set(s.name, s);
  }
  const out: Stmt[] = [];
  for (const s of stmts) {
    if (s.kind === "unit") continue;
    const unit = s.kind === "define" && s.expr.kind === "call" ? units.get(s.expr.callee) : undefined;
    if (s.kind === "define" && unit && s.expr.kind === "call") {
      out.push(...instantiate(units, unit, s.name, s.expr.args, s.clock, s.pos, 0));
    } else if (s.kind === "define" && s.clock) {
      throw new BdslError("'on' after a definition is only for using a unit: 'left = rocket(...) on sim'", s.clock.pos);
    } else {
      out.push(s);
    }
  }
  return out;
}

function instantiate(
  units: Map<string, UnitDef>,
  unit: UnitDef,
  inst: string,
  args: Expr[],
  clock: Ref | null,
  pos: Pos,
  depth: number,
): Stmt[] {
  if (depth > 16) throw new BdslError(`units are nested too deeply: does '${unit.name}' use itself?`, pos);
  if (args.length !== unit.params.length) {
    throw new BdslError(`'${unit.name}' takes ${unit.params.length} argument${unit.params.length === 1 ? "" : "s"}, got ${args.length}`, pos);
  }
  if (unit.clockParam && !clock) {
    throw new BdslError(`'${unit.name}' runs on a clock: write '${inst} = ${unit.name}(...) on sim' (or another clock)`, pos);
  }
  if (!unit.clockParam && clock) {
    throw new BdslError(`'${unit.name}' doesn't take a clock. Give it one with 'unit ${unit.name}(...) on c'`, clock.pos);
  }

  const params = new Map<string, Expr>();
  unit.params.forEach((p, i) => params.set(p.name, args[i]));
  const locals = new Set<string>();
  for (const s of unit.body) {
    if (s.kind === "stream" || s.kind === "define" || s.kind === "clock") {
      if (params.has(s.name) || s.name === unit.clockParam?.name) {
        throw new BdslError(`'${s.name}' is already a parameter of '${unit.name}'`, s.pos);
      }
      locals.add(s.name);
    }
  }

  /** Rename a (possibly dotted) name from the unit's point of view to the program's. */
  const rename = (name: string, at: Pos): string => {
    const dot = name.indexOf(".");
    const first = dot < 0 ? name : name.slice(0, dot);
    const rest = dot < 0 ? "" : name.slice(dot);
    if (unit.clockParam && first === unit.clockParam.name) return clock!.name + rest;
    const arg = params.get(first);
    if (arg) {
      if (arg.kind !== "name") {
        throw new BdslError(`'${first}' was given a value, not a name, so it can't be used as one here`, at);
      }
      return arg.name + rest;
    }
    if (locals.has(first)) return `${inst}.${name}`;
    return name;
  };
  const ref = (r: Ref): Ref => ({ name: rename(r.name, r.pos), pos: r.pos });
  const expr = (e: Expr): Expr => {
    switch (e.kind) {
      case "num":
        return e;
      case "name": {
        const arg = params.get(e.name);
        // A parameter used as a value becomes whatever expression was given.
        if (arg) return arg;
        return { ...e, name: rename(e.name, e.pos) };
      }
      case "neg":
        return { ...e, arg: expr(e.arg) };
      case "binary":
        return { ...e, left: expr(e.left), right: expr(e.right) };
      case "call":
        return { ...e, args: e.args.map(expr) };
    }
  };
  const onClock = (c: Ref | null, at: Pos): Ref => {
    if (c) return ref(c);
    if (!clock) {
      throw new BdslError(`this needs a clock, but '${unit.name}' has none. Give it one: 'unit ${unit.name}(...) on c'`, at);
    }
    return clock;
  };

  const out: Stmt[] = [];
  for (const s of unit.body) {
    switch (s.kind) {
      case "stream":
        out.push({ ...s, name: `${inst}.${s.name}`, init: expr(s.init) });
        break;
      case "define": {
        const inner = s.expr.kind === "call" ? units.get(s.expr.callee) : undefined;
        if (inner && s.expr.kind === "call") {
          out.push(...instantiate(units, inner, `${inst}.${s.name}`, s.expr.args.map(expr), s.clock ? ref(s.clock) : null, s.pos, depth + 1));
        } else if (s.clock) {
          throw new BdslError("'on' after a definition is only for using a unit", s.clock.pos);
        } else {
          out.push({ ...s, name: `${inst}.${s.name}`, expr: expr(s.expr) });
        }
        break;
      }
      case "clock": {
        const t = s.trigger;
        if (t.kind === "base") throw new BdslError("a unit can't have its own heartbeat: its clock comes from whoever uses it", s.pos);
        out.push({
          ...s,
          name: `${inst}.${s.name}`,
          trigger: t.kind === "every" ? { ...t, parent: ref(t.parent) } : { kind: "when", cond: expr(t.cond) },
        });
        break;
      }
      case "rule":
        out.push({ ...s, targets: s.targets.map(ref), expr: expr(s.expr), clock: onClock(s.clock, s.pos) });
        break;
      case "feedback":
        out.push({ ...s, targets: s.targets.map(ref), expr: expr(s.expr), clock: onClock(s.clock, s.pos) });
        break;
      case "spring":
        out.push({ ...s, left: expr(s.left), right: expr(s.right), clock: onClock(s.clock, s.pos) });
        break;
      case "watch":
        out.push({ ...s, expr: expr(s.expr), clock: onClock(s.clock, s.pos), label: s.label && `${inst}: ${s.label}` });
        break;
      case "draw":
        out.push({ ...s, args: s.args.map((a) => ({ ...a, value: expr(a.value) })) });
        break;
      case "function":
        throw new BdslError("define functions outside units (any unit can use them)", s.pos);
      case "unit":
        throw new BdslError("units can't be defined inside units", s.pos);
    }
  }
  return out;
}
