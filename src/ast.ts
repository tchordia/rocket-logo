// The shape of a BDSL program after parsing.

export interface Pos {
  line: number;
  col: number;
}

export class BdslError extends Error {
  readonly line: number;
  readonly col: number;
  constructor(message: string, pos: Pos) {
    super(message);
    this.line = pos.line;
    this.col = pos.col;
  }
  toString(): string {
    return `${this.line}:${this.col}: ${this.message}`;
  }
}

export type BinaryOp = "+" | "-" | "*" | "/" | "^" | "<" | ">" | "and" | "or";

export type Expr =
  | { kind: "num"; value: number; pos: Pos }
  | { kind: "name"; name: string; pos: Pos }
  | { kind: "neg"; arg: Expr; pos: Pos }
  | { kind: "binary"; op: BinaryOp; left: Expr; right: Expr; pos: Pos }
  | { kind: "call"; callee: string; args: Expr[]; pos: Pos }
  | { kind: "member"; object: Ref; field: string; pos: Pos };

export interface Ref {
  name: string;
  pos: Pos;
}

export type ClockTrigger =
  | { kind: "base"; dt: number | null } // the heartbeat; dt in seconds if given
  | { kind: "every"; n: number; parent: Ref } // every n ticks of another clock
  | { kind: "when"; cond: Expr }; // an event: ticks whenever cond holds

/** How far back pressure reaches: heartbeats, or seconds of the heartbeat. */
export interface Within {
  amount: number;
  seconds: boolean;
  pos: Pos;
}

export interface NamedArg {
  name: string;
  value: Expr;
  pos: Pos;
}

export type Stmt =
  | { kind: "clock"; name: string; trigger: ClockTrigger; pos: Pos }
  | { kind: "stream"; name: string; init: Expr; yields: boolean; pos: Pos }
  | { kind: "define"; name: string; expr: Expr; pos: Pos }
  | { kind: "rule"; targets: Ref[]; expr: Expr; clock: Ref | null; pos: Pos }
  | { kind: "feedback"; targets: Ref[]; expr: Expr; clock: Ref | null; within: Within | null; pos: Pos }
  | { kind: "spring"; left: Expr; right: Expr; clock: Ref | null; within: Within | null; pos: Pos }
  | { kind: "draw"; shape: string; args: NamedArg[]; pos: Pos }
  | { kind: "watch"; expr: Expr; clock: Ref | null; label: string | null; pos: Pos };
