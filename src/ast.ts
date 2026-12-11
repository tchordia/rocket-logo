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
  // A name may be dotted: `left.height` (a stream of a unit), `sim.dt`.
  | { kind: "name"; name: string; pos: Pos }
  | { kind: "neg"; arg: Expr; pos: Pos }
  | { kind: "binary"; op: BinaryOp; left: Expr; right: Expr; pos: Pos }
  | { kind: "call"; callee: string; args: Expr[]; pos: Pos };

export interface Ref {
  name: string;
  pos: Pos;
}

export type ClockTrigger =
  | { kind: "base" } // the heartbeat, with no length
  // every n ticks of another clock. Time units (`seconds`, ...) are
  // built-in clocks, so `every 0.02 seconds` is the heartbeat with a length.
  | { kind: "every"; n: number; parent: Ref }
  | { kind: "when"; cond: Expr }; // an event: ticks whenever cond holds

/** How far back pressure reaches: heartbeats, or seconds of the heartbeat. */
export interface Within {
  amount: number;
  /** A time unit (`seconds`, ...), or null for heartbeats. */
  unit: string | null;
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
  // `clock` is only for using a unit: `left = rocket(0.5) on sim`.
  | { kind: "define"; name: string; expr: Expr; clock: Ref | null; pos: Pos }
  | { kind: "function"; name: string; params: Ref[]; body: Expr; pos: Pos }
  | { kind: "unit"; name: string; params: Ref[]; clockParam: Ref | null; body: Stmt[]; pos: Pos }
  // `<~` (becomes) or `+<~` (nudge: added to whatever else happens this tick).
  | { kind: "rule"; targets: Ref[]; expr: Expr; clock: Ref | null; nudge: boolean; pos: Pos }
  | { kind: "feedback"; targets: Ref[]; expr: Expr; clock: Ref | null; within: Within | null; pos: Pos }
  | { kind: "spring"; left: Expr; right: Expr; clock: Ref | null; within: Within | null; pos: Pos }
  | { kind: "draw"; shape: string; args: NamedArg[]; pos: Pos }
  | { kind: "watch"; expr: Expr; clock: Ref | null; label: string | null; pos: Pos };
