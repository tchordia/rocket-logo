import { BdslError, type Pos } from "./ast.ts";

export type TokenKind =
  | "num"
  | "ident"
  | "string"
  | "newline"
  | "eof"
  // punctuation and operators
  | "("
  | ")"
  | ","
  | ":"
  | "="
  | "<~"
  | "+<~"
  | "<=>"
  | "<="
  | "."
  | "<"
  | ">"
  | "+"
  | "-"
  | "*"
  | "/"
  | "^";

export interface Token {
  kind: TokenKind;
  text: string;
  pos: Pos;
}

const SYMBOLS: TokenKind[] = ["<~", "+<~", "<=>", "<=", "(", ")", ",", ":", "=", ".", "<", ">", "+", "-", "*", "/", "^"];

// After one of these, a line break does not end the statement, so long
// expressions can be split across lines.
const CONTINUES = new Set<TokenKind>([",", "=", "<~", "+<~", "<=>", "<=", "<", ">", "+", "-", "*", "/", "^", ":", "("]);

export function lex(source: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  let line = 1;
  let col = 1;
  let depth = 0;

  const push = (kind: TokenKind, text: string, pos: Pos) => tokens.push({ kind, text, pos });
  const advance = (n: number) => {
    for (let k = 0; k < n; k++) {
      if (source[i] === "\n") {
        line++;
        col = 1;
      } else {
        col++;
      }
      i++;
    }
  };

  while (i < source.length) {
    const ch = source[i];
    const pos = { line, col };

    if (ch === "\n") {
      const prev = tokens[tokens.length - 1];
      if (depth === 0 && prev && prev.kind !== "newline" && !CONTINUES.has(prev.kind)) {
        push("newline", "\n", pos);
      }
      advance(1);
      continue;
    }
    if (ch === " " || ch === "\t" || ch === "\r") {
      advance(1);
      continue;
    }
    if (ch === "/" && source[i + 1] === "/") {
      while (i < source.length && source[i] !== "\n") advance(1);
      continue;
    }
    if (/[0-9]/.test(ch) || (ch === "." && /[0-9]/.test(source[i + 1] ?? ""))) {
      const m = /^(?:[0-9]*\.?[0-9]+|[0-9]+\.)(?:[eE][-+]?[0-9]+)?/.exec(source.slice(i))!;
      push("num", m[0], pos);
      advance(m[0].length);
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(source.slice(i))!;
      push("ident", m[0], pos);
      advance(m[0].length);
      continue;
    }
    if (ch === '"') {
      const end = source.indexOf('"', i + 1);
      const nl = source.indexOf("\n", i + 1);
      if (end < 0 || (nl >= 0 && nl < end)) throw new BdslError("unterminated string", pos);
      push("string", source.slice(i + 1, end), pos);
      advance(end - i + 1);
      continue;
    }
    const sym = SYMBOLS.find((s) => source.startsWith(s, i));
    if (sym) {
      if (sym === "(") depth++;
      if (sym === ")") depth = Math.max(0, depth - 1);
      push(sym, sym, pos);
      advance(sym.length);
      continue;
    }
    throw new BdslError(`unexpected character '${ch}'`, pos);
  }
  if (tokens.length && tokens[tokens.length - 1].kind !== "newline") {
    push("newline", "\n", { line, col });
  }
  push("eof", "", { line, col });
  return tokens;
}
