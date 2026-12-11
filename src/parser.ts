import { BdslError, type BinaryOp, type ClockTrigger, type Expr, type NamedArg, type Ref, type Stmt, type Within } from "./ast.ts";
import { lex, type Token, type TokenKind } from "./lexer.ts";

// Grammar (one statement per line):
//
//   clock NAME                          the heartbeat, with no length
//   clock NAME every N OTHER            ticks once every N ticks of OTHER;
//                                       `every 0.02 seconds` is the heartbeat
//                                       (time units are built-in clocks)
//   clock NAME when COND                an event: ticks whenever COND holds
//   [yielding] stream NAME = EXPR       a stream and its starting value;
//                                       yielding streams give way to pressure
//   NAME = EXPR                         a definition, recomputed when read
//   NAME(A, B) = EXPR                   a function (plain math)
//   A, B <~ EXPR [on CLOCK]             how streams move when CLOCK ticks
//   A, B +<~ EXPR [on CLOCK]            a nudge: added to the stream's move
//   [A, B] <= EXPR [on C] [within N]    feedback: pressure into A and B, or
//                                       (no names) into whatever yields upstream
//   EXPR <=> EXPR [on C] [within N]     a spring: <= (left - right)^2 / 2
//                                       (N is heartbeats, or "N seconds")
//   draw SHAPE(arg: EXPR, ...)          map stream values to the picture
//   watch EXPR [on CLOCK] [as "label"]  chart a value over time
//
//   unit NAME(A, B) [on C]              a reusable bundle of streams, rules
//     ...statements...                  and feedback; C is the clock it runs
//   end                                 on, chosen by whoever uses it:
//   NAME = UNIT(ARGS) [on CLOCK]        an instance; its parts are NAME.part

const KEYWORDS = new Set([
  "clock", "stream", "every", "when", "on", "and", "or", "draw", "watch", "as", "within", "yielding", "unit", "end",
]);

export function parse(source: string): Stmt[] {
  return new Parser(lex(source)).program();
}

class Parser {
  private i = 0;
  private readonly tokens: Token[];
  constructor(tokens: Token[]) {
    this.tokens = tokens;
  }

  private peek(offset = 0): Token {
    return this.tokens[Math.min(this.i + offset, this.tokens.length - 1)];
  }
  private next(): Token {
    return this.tokens[this.i++];
  }
  private at(kind: TokenKind, text?: string): boolean {
    const t = this.peek();
    return t.kind === kind && (text === undefined || t.text === text);
  }
  private atKeyword(word: string): boolean {
    return this.at("ident", word);
  }
  private expect(kind: TokenKind, what?: string): Token {
    const t = this.peek();
    if (t.kind !== kind) throw new BdslError(`expected ${what ?? `'${kind}'`} but found ${describe(t)}`, t.pos);
    return this.next();
  }
  /** A plain name. */
  private name(what: string): Ref {
    const t = this.expect("ident", what);
    if (KEYWORDS.has(t.text)) throw new BdslError(`'${t.text}' is a keyword and can't be used as ${what}`, t.pos);
    return { name: t.text, pos: t.pos };
  }
  /** A name that may reach into a unit: `left.height`, `sim.dt`. */
  private dotted(what: string): Ref {
    const first = this.name(what);
    let name = first.name;
    while (this.at(".") && this.peek(1).kind === "ident") {
      this.next();
      name += "." + this.next().text;
    }
    return { name, pos: first.pos };
  }
  private endOfStatement(): void {
    if (this.at("eof")) return;
    if (this.at("<") || this.at(">")) {
      throw new BdslError("comparisons are only allowed in event conditions: 'clock NAME when ...'", this.peek().pos);
    }
    this.expect("newline", "end of line");
  }

  program(): Stmt[] {
    const out = this.statements(false);
    if (!this.at("eof")) throw new BdslError("'end' without a 'unit' to close", this.peek().pos);
    return out;
  }

  /** Statements up to the end of the program, or up to `end` inside a unit. */
  private statements(inUnit: boolean): Stmt[] {
    const out: Stmt[] = [];
    while (!this.at("eof") && !this.atKeyword("end")) {
      if (this.at("newline")) {
        this.next();
        continue;
      }
      out.push(this.statement(inUnit));
      this.endOfStatement();
    }
    return out;
  }

  private statement(inUnit: boolean): Stmt {
    const t = this.peek();
    if (this.lineHas("<=>")) {
      const left = this.expr(false);
      this.expect("<=>", "'<=>'");
      const right = this.expr(false);
      const { clock, within } = this.feedbackOptions();
      return { kind: "spring", left, right, clock, within, pos: t.pos };
    }
    if (this.atKeyword("unit")) {
      if (inUnit) throw new BdslError("units can't be defined inside units (but can be used there)", t.pos);
      return this.unitDecl();
    }
    if (this.atKeyword("clock")) return this.clockDecl();
    if (this.atKeyword("stream") || this.atKeyword("yielding")) {
      const yields = this.atKeyword("yielding");
      if (yields) {
        this.next();
        if (!this.atKeyword("stream")) throw new BdslError("expected 'stream' after 'yielding'", this.peek().pos);
      }
      this.next();
      const name = this.name("a stream name");
      this.expect("=", "'=' and a starting value");
      return { kind: "stream", name: name.name, init: this.expr(false), yields, pos: t.pos };
    }
    if (t.kind === "<=") {
      // Feedback with no names: push on whatever yields upstream.
      this.next();
      const expr = this.expr(false);
      const { clock, within } = this.feedbackOptions();
      return { kind: "feedback", targets: [], expr, clock, within, pos: t.pos };
    }
    if (this.atKeyword("draw")) return this.drawStmt();
    if (this.atKeyword("watch")) {
      this.next();
      const expr = this.expr(false);
      const clock = this.onClock();
      let label: string | null = null;
      if (this.atKeyword("as")) {
        this.next();
        label = this.expect("string", "a label in quotes").text;
      }
      return { kind: "watch", expr, clock, label, pos: t.pos };
    }
    if (t.kind === "ident") {
      if (this.peek(1).kind === "=") {
        const name = this.name("a name");
        this.next();
        const expr = this.expr(false);
        return { kind: "define", name: name.name, expr, clock: this.onClock(), pos: t.pos };
      }
      if (this.peek(1).kind === "(") return this.functionDecl();
      const targets = [this.dotted("a stream name")];
      while (this.at(",")) {
        this.next();
        targets.push(this.dotted("a stream name"));
      }
      const op = this.peek();
      if (op.kind === "<~" || op.kind === "+<~" || op.kind === "<=") {
        this.next();
        const expr = this.expr(false);
        if (op.kind !== "<=") return { kind: "rule", targets, expr, clock: this.onClock(), nudge: op.kind === "+<~", pos: t.pos };
        const { clock, within } = this.feedbackOptions();
        return { kind: "feedback", targets, expr, clock, within, pos: t.pos };
      }
      throw new BdslError(
        `expected '<~' (a rule), '+<~' (a nudge), '<=' (feedback) or '=' (a definition) after '${targets.map((r) => r.name).join(", ")}', found ${describe(op)}`,
        op.pos,
      );
    }
    throw new BdslError(`unexpected ${describe(t)} at start of statement`, t.pos);
  }

  private params(): Ref[] {
    this.expect("(", "'('");
    const out: Ref[] = [];
    while (!this.at(")")) {
      out.push(this.name("a parameter name"));
      if (!this.at(")")) this.expect(",", "',' or ')'");
    }
    this.next();
    return out;
  }

  private functionDecl(): Stmt {
    const name = this.name("a function name");
    const params = this.params();
    if (!this.at("=")) {
      throw new BdslError(`a line can't start with a call. To define a function, write '${name.name}(${params.map((p) => p.name).join(", ")}) = ...'`, this.peek().pos);
    }
    this.next();
    return { kind: "function", name: name.name, params, body: this.expr(false), pos: name.pos };
  }

  private unitDecl(): Stmt {
    const start = this.next();
    const name = this.name("a unit name");
    const params = this.params();
    let clockParam: Ref | null = null;
    if (this.atKeyword("on")) {
      this.next();
      clockParam = this.name("a name for the unit's clock");
    }
    const body = this.statements(true);
    if (!this.atKeyword("end")) throw new BdslError(`unit '${name.name}' needs an 'end'`, start.pos);
    this.next();
    return { kind: "unit", name: name.name, params, clockParam, body, pos: start.pos };
  }

  private clockDecl(): Stmt {
    const start = this.next();
    const name = this.name("a clock name");
    let trigger: ClockTrigger = { kind: "base" };
    if (this.atKeyword("every")) {
      this.next();
      const n = this.expect("num", "a number of ticks");
      const count = Number(n.text);
      if (!(count > 0)) throw new BdslError("'every' needs a number above 0", n.pos);
      trigger = { kind: "every", n: count, parent: this.name("a clock, or a time unit like 'seconds'") };
    } else if (this.atKeyword("when")) {
      this.next();
      trigger = { kind: "when", cond: this.expr(true) };
    }
    return { kind: "clock", name: name.name, trigger, pos: start.pos };
  }

  private drawStmt(): Stmt {
    const start = this.next();
    const shape = this.name("a shape");
    this.expect("(", "'('");
    const args: NamedArg[] = [];
    while (!this.at(")")) {
      const arg = this.name("an argument name");
      this.expect(":", "':'");
      args.push({ name: arg.name, value: this.expr(false), pos: arg.pos });
      if (!this.at(")")) this.expect(",", "',' or ')'");
    }
    this.next();
    return { kind: "draw", shape: shape.name, args, pos: start.pos };
  }

  /** Does this line contain the given token (outside nothing: lines are flat)? */
  private lineHas(kind: TokenKind): boolean {
    for (let k = this.i; k < this.tokens.length; k++) {
      const t = this.tokens[k].kind;
      if (t === kind) return true;
      if (t === "newline" || t === "eof") return false;
    }
    return false;
  }

  /** `[on CLOCK] [within N [unit]]`, in either order. */
  private feedbackOptions(): { clock: Ref | null; within: Within | null } {
    let clock: Ref | null = null;
    let within: Within | null = null;
    for (;;) {
      if (!clock && this.atKeyword("on")) clock = this.onClock();
      else if (within === null && this.atKeyword("within")) {
        this.next();
        const n = this.expect("num", "a number of heartbeats, or of seconds");
        const amount = Number(n.text);
        let unit: string | null = null;
        if (this.at("ident") && !KEYWORDS.has(this.peek().text)) unit = this.next().text;
        if (!(amount > 0) || (unit === null && !Number.isInteger(amount))) {
          throw new BdslError("'within' needs a whole number of heartbeats, or an amount of time like '2 seconds'", n.pos);
        }
        within = { amount, unit, pos: n.pos };
      } else return { clock, within };
    }
  }

  private onClock(): Ref | null {
    if (!this.atKeyword("on")) return null;
    this.next();
    return this.dotted("a clock name");
  }

  // Expressions. Comparisons and and/or are only allowed in event conditions
  // (`clock x when ...`): everywhere else values must stay smooth.
  private expr(cond: boolean): Expr {
    return cond ? this.orExpr() : this.additive(false);
  }
  private orExpr(): Expr {
    let left = this.andExpr();
    while (this.atKeyword("or")) {
      const t = this.next();
      left = { kind: "binary", op: "or", left, right: this.andExpr(), pos: t.pos };
    }
    return left;
  }
  private andExpr(): Expr {
    let left = this.comparison();
    while (this.atKeyword("and")) {
      const t = this.next();
      left = { kind: "binary", op: "and", left, right: this.comparison(), pos: t.pos };
    }
    return left;
  }
  private comparison(): Expr {
    const left = this.additive(true);
    if (this.at("<") || this.at(">")) {
      const t = this.next();
      return { kind: "binary", op: t.kind as BinaryOp, left, right: this.additive(true), pos: t.pos };
    }
    if (this.at("<=")) {
      throw new BdslError("use '<' or '>' in conditions ('<=' means feedback)", this.peek().pos);
    }
    return left;
  }
  private additive(cond: boolean): Expr {
    let left = this.multiplicative(cond);
    while (this.at("+") || this.at("-")) {
      const t = this.next();
      left = { kind: "binary", op: t.kind as BinaryOp, left, right: this.multiplicative(cond), pos: t.pos };
    }
    return left;
  }
  private multiplicative(cond: boolean): Expr {
    let left = this.unary(cond);
    while (this.at("*") || this.at("/")) {
      const t = this.next();
      left = { kind: "binary", op: t.kind as BinaryOp, left, right: this.unary(cond), pos: t.pos };
    }
    return left;
  }
  private unary(cond: boolean): Expr {
    if (this.at("-")) {
      const t = this.next();
      return { kind: "neg", arg: this.unary(cond), pos: t.pos };
    }
    return this.power(cond);
  }
  private power(cond: boolean): Expr {
    const base = this.atom(cond);
    if (this.at("^")) {
      const t = this.next();
      return { kind: "binary", op: "^", left: base, right: this.unary(cond), pos: t.pos };
    }
    return base;
  }
  private atom(cond: boolean): Expr {
    const t = this.peek();
    if (t.kind === "num") {
      this.next();
      return { kind: "num", value: Number(t.text), pos: t.pos };
    }
    if (t.kind === "(") {
      this.next();
      const inner = this.expr(cond);
      this.expect(")", "')'");
      return inner;
    }
    if (t.kind === "ident") {
      const ref = this.dotted("a value");
      if (this.at("(")) {
        this.next();
        const args: Expr[] = [];
        while (!this.at(")")) {
          args.push(this.expr(cond));
          if (!this.at(")")) this.expect(",", "',' or ')'");
        }
        this.next();
        return { kind: "call", callee: ref.name, args, pos: ref.pos };
      }
      return { kind: "name", name: ref.name, pos: ref.pos };
    }
    if (t.kind === "<" || t.kind === ">") {
      throw new BdslError("comparisons are only allowed in event conditions: 'clock NAME when ...'", t.pos);
    }
    throw new BdslError(`expected a value but found ${describe(t)}`, t.pos);
  }
}

function describe(t: Token): string {
  if (t.kind === "eof") return "end of program";
  if (t.kind === "newline") return "end of line";
  if (t.kind === "string") return `"${t.text}"`;
  return `'${t.text}'`;
}
