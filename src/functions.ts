// Functions: plain math, with names.
//
//   soft_step(x, width) = sigmoid(x / width)
//
// A call is replaced by the function's body, with each parameter replaced
// by the expression it was given. Functions can use any name in the
// program and call other functions, but not themselves.

import { BdslError, type Expr, type Stmt } from "./ast.ts";

type FunctionDef = Extract<Stmt, { kind: "function" }>;

export const BUILTIN_FUNCTIONS = new Set([
  "exp", "log", "sqrt", "sin", "cos", "tanh", "sigmoid", "softplus", "relu", "abs", "min", "max", "clamp", "pressure", "random",
]);

export function inlineFunctions(stmts: Stmt[]): Stmt[] {
  const fns = new Map<string, FunctionDef>();
  for (const s of stmts) {
    if (s.kind !== "function") continue;
    if (BUILTIN_FUNCTIONS.has(s.name)) throw new BdslError(`'${s.name}' is a built-in function`, s.pos);
    if (fns.has(s.name)) throw new BdslError(`function '${s.name}' is already defined on line ${fns.get(s.name)!.pos.line}`, s.pos);
    const seen = new Set<string>();
    for (const p of s.params) {
      if (seen.has(p.name)) throw new BdslError(`'${p.name}' appears twice in '${s.name}'`, p.pos);
      seen.add(p.name);
    }
    fns.set(s.name, s);
  }
  if (!fns.size) return stmts;

  const inline = (e: Expr, calling: string[]): Expr => {
    switch (e.kind) {
      case "num":
      case "name":
        return e;
      case "neg":
        return { ...e, arg: inline(e.arg, calling) };
      case "binary":
        return { ...e, left: inline(e.left, calling), right: inline(e.right, calling) };
      case "call": {
        const args = e.args.map((a) => inline(a, calling));
        const f = fns.get(e.callee);
        if (!f) return { ...e, args };
        if (calling.includes(f.name)) {
          throw new BdslError(`'${f.name}' calls itself (${[...calling, f.name].join(" → ")}). Use a stream and '<~' for loops`, e.pos);
        }
        if (args.length !== f.params.length) {
          throw new BdslError(`'${f.name}' takes ${f.params.length} argument${f.params.length === 1 ? "" : "s"}, got ${args.length}`, e.pos);
        }
        const bound = new Map(f.params.map((p, i) => [p.name, args[i]]));
        return inline(substitute(f.body, bound), [...calling, f.name]);
      }
    }
  };

  const out: Stmt[] = [];
  for (const s of stmts) {
    const x = (e: Expr) => inline(e, []);
    switch (s.kind) {
      case "function":
        break;
      case "stream":
        out.push({ ...s, init: x(s.init) });
        break;
      case "define":
        out.push({ ...s, expr: x(s.expr) });
        break;
      case "clock":
        out.push(s.trigger.kind === "when" ? { ...s, trigger: { kind: "when", cond: x(s.trigger.cond) } } : s);
        break;
      case "rule":
      case "feedback":
        out.push({ ...s, expr: x(s.expr) });
        break;
      case "spring":
        out.push({ ...s, left: x(s.left), right: x(s.right) });
        break;
      case "watch":
        out.push({ ...s, expr: x(s.expr) });
        break;
      case "draw":
        out.push({ ...s, args: s.args.map((a) => ({ ...a, value: x(a.value) })) });
        break;
      case "unit":
        out.push(s);
        break;
    }
  }
  return out;
}

function substitute(e: Expr, bound: Map<string, Expr>): Expr {
  switch (e.kind) {
    case "num":
      return e;
    case "name":
      return bound.get(e.name) ?? e;
    case "neg":
      return { ...e, arg: substitute(e.arg, bound) };
    case "binary":
      return { ...e, left: substitute(e.left, bound), right: substitute(e.right, bound) };
    case "call":
      return { ...e, args: e.args.map((a) => substitute(a, bound)) };
  }
}
