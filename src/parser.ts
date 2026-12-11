import { BdslError, type BinaryOp, type ClockTrigger, type Expr, type NamedArg, type Ref, type Stmt } from "./ast.ts";
import { lex, type Token, type TokenKind } from "./lexer.ts";

// Grammar (one statement per line):
//
//   clock NAME                          a base clock (the heartbeat)
//   clock NAME every N OTHER            ticks once every N ticks of OTHER
//   clock NAME when COND                an event: ticks whenever COND holds
//   stream NAME = EXPR                  a stream and its starting value
//   NAME = EXPR                         a definition, recomputed when read
//   A, B <~ EXPR [on CLOCK]             how streams move when CLOCK ticks
//   A, B <= EXPR [on CLOCK] [within N]  feedback: pressure into A and B
//   EXPR <=> EXPR [on CLOCK] [within N] a spring: pressure into every
//                                       stream upstream that listens for it
//   draw SHAPE(arg: EXPR, ...)          map stream values to the picture
//   watch EXPR [on CLOCK] [as "label"]  chart a value over time

const KEYWORDS = new Set(["clock", "stream", "every", "when", "on", "and", "or", "draw", "watch", "as", "within"]);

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
  private name(what: string): Ref {
    const t = this.expect("ident", what);
    if (KEYWORDS.has(t.text)) throw new BdslError(`'${t.text}' is a keyword and can't be used as ${what}`, t.pos);
    return { name: t.text, pos: t.pos };
  }
  private endOfStatement(): void {
    if (this.at("eof")) return;
    if (this.at("<") || this.at(">")) {
      throw new BdslError("comparisons are only allowed in event conditions: 'clock NAME when ...'", this.peek().pos);
    }
    this.expect("newline", "end of line");
  }

  program(): Stmt[] {
    const out: Stmt[] = [];
    while (!this.at("eof")) {
      if (this.at("newline")) {
        this.next();
        continue;
      }
      out.push(this.statement());
      this.endOfStatement();
    }
    return out;
  }

  private statement(): Stmt {
    const t = this.peek();
    if (this.springAhead()) {
      const left = this.expr(false);
      this.expect("<=>", "'<=>'");
      const right = this.expr(false);
      const { clock, within } = this.feedbackOptions();
      return { kind: "spring", left, right, clock, within, pos: t.pos };
    }
    if (this.atKeyword("clock")) return this.clockDecl();
    if (this.atKeyword("stream")) {
      this.next();
      const name = this.name("a stream name");
      this.expect("=", "'=' and a starting value");
      return { kind: "stream", name: name.name, init: this.expr(false), pos: t.pos };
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
        return { kind: "define", name: name.name, expr: this.expr(false), pos: t.pos };
      }
      const targets = [this.name("a stream name")];
      while (this.at(",")) {
        this.next();
        targets.push(this.name("a stream name"));
      }
      const op = this.peek();
      if (op.kind === "<~" || op.kind === "<=") {
        this.next();
        const expr = this.expr(false);
        if (op.kind === "<~") return { kind: "rule", targets, expr, clock: this.onClock(), pos: t.pos };
        const { clock, within } = this.feedbackOptions();
        return { kind: "feedback", targets, expr, clock, within, pos: t.pos };
      }
      throw new BdslError(
        `expected '<~' (a rule), '<=' (feedback) or '=' (a definition) after '${targets.map((r) => r.name).join(", ")}', found ${describe(op)}`,
        op.pos,
      );
    }
    throw new BdslError(`unexpected ${describe(t)} at start of statement`, t.pos);
  }

  private clockDecl(): Stmt {
    const start = this.next();
    const name = this.name("a clock name");
    let trigger: ClockTrigger = { kind: "base" };
    if (this.atKeyword("every")) {
      this.next();
      const n = this.expect("num", "a number of ticks");
      const count = Number(n.text);
      if (!Number.isInteger(count) || count < 1) throw new BdslError("'every' needs a whole number of at least 1", n.pos);
      trigger = { kind: "every", n: count, parent: this.name("a clock name") };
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

  /** Is there a `<=>` before the end of this line? */
  private springAhead(): boolean {
    for (let k = this.i; k < this.tokens.length; k++) {
      const kind = this.tokens[k].kind;
      if (kind === "<=>") return true;
      if (kind === "newline" || kind === "eof") return false;
    }
    return false;
  }

  /** `[on CLOCK] [within N]`, in either order. */
  private feedbackOptions(): { clock: Ref | null; within: number | null } {
    let clock: Ref | null = null;
    let within: number | null = null;
    for (;;) {
      if (!clock && this.atKeyword("on")) clock = this.onClock();
      else if (within === null && this.atKeyword("within")) {
        this.next();
        const n = this.expect("num", "a number of heartbeats");
        within = Number(n.text);
        if (!Number.isInteger(within) || within < 1) throw new BdslError("'within' needs a whole number of at least 1", n.pos);
      } else return { clock, within };
    }
  }

  private onClock(): Ref | null {
    if (!this.atKeyword("on")) return null;
    this.next();
    return this.name("a clock name");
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
      const ref = this.name("a value");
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
