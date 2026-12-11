// Syntax highlighting for the editor: source text -> HTML.
//
// Names are colored by what they are in *this* program (stream, clock or
// definition), so the wiring is visible at a glance.

const KEYWORDS = new Set(["clock", "stream", "every", "when", "on", "and", "or", "draw", "watch", "as", "within", "yielding", "unit", "end"]);
const BUILTINS = new Set([
  "sigmoid", "tanh", "exp", "log", "sqrt", "sin", "cos", "softplus", "relu", "abs",
  "min", "max", "clamp", "random", "pressure", "self", "pi", "e",
]);
const SHAPES = new Set(["camera", "ground", "pad", "rocket", "circle", "line", "planet", "spring"]);

const TOKEN = /(\/\/.*)|("[^"\n]*"?)|(\+<~|<~|<=>|<=)|([A-Za-z_][A-Za-z0-9_]*)|((?:[0-9]*\.?[0-9]+|[0-9]+\.)(?:[eE][-+]?[0-9]+)?)|([^A-Za-z0-9_"/<.]+|[/<.])/g;

export function highlight(source: string, errorLine: number | null): string {
  const streams = new Set<string>();
  const yielding = new Set<string>();
  const clocks = new Set<string>();
  const defines = new Set<string>();
  const callables = new Set<string>(); // functions and units
  for (const t of ["milliseconds", "seconds", "minutes", "hours"]) clocks.add(t);
  for (const m of source.matchAll(/^[ \t]*([A-Za-z_]\w*)\([^)]*\)[ \t]*=/gm)) callables.add(m[1]);
  for (const m of source.matchAll(/^[ \t]*unit[ \t]+([A-Za-z_]\w*)(?:\([^)]*\))?(?:[ \t]+on[ \t]+([A-Za-z_]\w*))?/gm)) {
    callables.add(m[1]);
    if (m[2]) clocks.add(m[2]);
  }
  for (const m of source.matchAll(/^[ \t]*(yielding[ \t]+)?stream[ \t]+([A-Za-z_]\w*)/gm)) (m[1] ? yielding : streams).add(m[2]);
  for (const m of source.matchAll(/^[ \t]*clock[ \t]+([A-Za-z_]\w*)/gm)) clocks.add(m[1]);
  for (const m of source.matchAll(/^[ \t]*([A-Za-z_]\w*)[ \t]*=(?![=~])/gm)) defines.add(m[1]);

  const lines = source.split("\n");
  return (
    lines
      .map((line, i) => {
        let out = "";
        let prev = "";
        for (const m of line.matchAll(TOKEN)) {
          const [text, comment, str, arrow, ident, num] = m;
          const t = escape(text);
          if (comment) out += `<span class="c">${t}</span>`;
          else if (str) out += `<span class="s">${t}</span>`;
          else if (arrow) out += `<span class="${text === "<~" || text === "+<~" ? "fwd" : text === "<=>" ? "spr" : "back"}">${t}</span>`;
          else if (num) out += `<span class="n">${t}</span>`;
          else if (ident) {
            const cls = KEYWORDS.has(text)
              ? "k"
              : prev === "draw" && SHAPES.has(text)
                ? "sh"
                : yielding.has(text)
                  ? "yl"
                  : streams.has(text)
                  ? "st"
                  : clocks.has(text)
                    ? "cl"
                    : callables.has(text)
                      ? "fn"
                    : BUILTINS.has(text)
                      ? "b"
                      : defines.has(text)
                        ? "df"
                        : "";
            out += cls ? `<span class="${cls}">${t}</span>` : t;
          } else out += t;
          if (ident) prev = text;
        }
        return i + 1 === errorLine ? `<span class="err-line">${out || " "}</span>` : out;
      })
      .join("\n") + "\n"
  );
}

function escape(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
