// The playground: edit a program, run it, watch it act and learn.
//
// Each tab is a program with its own running world. Switching tabs pauses
// one world and resumes the other where it left off, so two wirings of the
// same idea can be compared side by side.

import { BdslError } from "../src/ast.ts";
import { compile } from "../src/compiler.ts";
import { World } from "../src/runtime.ts";
import { highlight } from "./highlight.ts";
import { drawChart, fmt, WorldRenderer } from "./render.ts";
import oneStream from "../examples/one-stream.bdsl";
import rocketAdaptive from "../examples/rocket-adaptive.bdsl";
import twoRockets from "../examples/two-rockets.bdsl";
import pluggedIn from "../examples/plugged-in.bdsl";
import rocketSolver from "../examples/rocket-solver.bdsl";
import rocketSpring from "../examples/rocket-spring.bdsl";
import rocket from "../examples/rocket.bdsl";

const EXAMPLES: { id: string; title: string; source: string }[] = [
  { id: "rocket", title: "rocket · learner", source: rocket },
  { id: "rocket-springs", title: "rocket · spring", source: rocketSpring },
  { id: "rocket-adaptive", title: "rocket · reflex + pilot", source: rocketAdaptive },
  { id: "rocket-solver", title: "rocket · solver", source: rocketSolver },
  { id: "two-rockets", title: "two rockets (units)", source: twoRockets },
  { id: "plugged-in", title: "plug-in controllers", source: pluggedIn },
  { id: "one-stream", title: "one stream", source: oneStream },
];

interface Doc {
  id: string;
  title: string;
  source: string;
  /** The example this tab started from, if any (it can be reset to it). */
  example?: string;
  /** That example's source when this tab was made: tells edits apart from updates. */
  original?: string;
}

/** Hashes of example versions shipped before tabs recorded `original`. */
const SHIPPED = new Set(["r09oub", "1aestac", "1gd03dc", "1ei95ch", "hpkp6r", "10mdn60", "qt0jnh"]);
const fnv = (s: string): string => {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193) >>> 0;
  return h.toString(36);
};

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const source = $<HTMLTextAreaElement>("source");
const hl = $<HTMLPreElement>("highlight");
const gutter = $<HTMLDivElement>("gutter");
const tabsEl = $<HTMLElement>("tabs");
const errorBox = $<HTMLDivElement>("error");
const speed = $<HTMLInputElement>("speed");
const speedOut = $<HTMLOutputElement>("speedOut");
const pauseBtn = $<HTMLButtonElement>("pause");
const status = $<HTMLDivElement>("status");
const watchesEl = $<HTMLDivElement>("watches");
const streamsEl = $<HTMLTableElement>("streams");
const clocksEl = $<HTMLTableElement>("clocks");
const renderer = new WorldRenderer($<HTMLCanvasElement>("world"));

// ── storage (per-viewer convenience; everything works without it) ───────

const store = {
  get(key: string): string | null {
    try {
      return localStorage.getItem(key);
    } catch {
      return null;
    }
  },
  set(key: string, value: string): void {
    try {
      localStorage.setItem(key, value);
    } catch {
      /* private mode etc. */
    }
  },
};

// ── tabs ────────────────────────────────────────────────────────────────

let docs: Doc[] = loadDocs();
let activeId = store.get("bdsl:active") ?? docs[0].id;
if (!docs.some((d) => d.id === activeId)) activeId = docs[0].id;
/** Running worlds, by tab. Not persisted: a reload starts fresh. */
const worlds = new Map<string, { world: World; paused: boolean }>();
let errorLine: number | null = null;
let renaming: string | null = null;

function loadDocs(): Doc[] {
  try {
    const saved = JSON.parse(store.get("bdsl:docs") ?? "null");
    if (Array.isArray(saved) && saved.length && saved.every((d) => typeof d?.id === "string" && typeof d?.source === "string")) {
      // A tab whose example no longer exists becomes a plain tab, marked old.
      for (const d of saved as Doc[]) {
        if (d.example && !EXAMPLES.some((e) => e.id === d.example)) {
          delete d.example;
          d.title += " (old)";
        }
      }
      // Examples that changed since the last visit: untouched tabs update;
      // edited ones keep the edits in a tab of their own.
      const docs: Doc[] = [];
      for (const d of saved as Doc[]) {
        docs.push(d);
        const ex = EXAMPLES.find((e) => e.id === d.example);
        if (!ex || d.source === ex.source) {
          if (ex) d.original = ex.source;
          continue;
        }
        const untouched = d.original !== undefined ? d.source === d.original : SHIPPED.has(fnv(d.source));
        if (!untouched && d.original === ex.source) continue; // edited, example unchanged
        if (!untouched) docs.push({ id: `doc-${fnv(d.id + d.source)}`, title: `${d.title} (your edits)`, source: d.source });
        d.source = ex.source;
        d.original = ex.source;
      }
      // Examples added since the last visit get their own tabs.
      const missing = EXAMPLES.filter((e) => !docs.some((d) => d.example === e.id));
      return [...docs, ...missing.map(exampleDoc)];
    }
  } catch {
    /* fall through */
  }
  return EXAMPLES.map(exampleDoc);
}
function exampleDoc(e: (typeof EXAMPLES)[number]): Doc {
  return { id: e.id, title: e.title, source: e.source, example: e.id, original: e.source };
}
function saveDocs(): void {
  store.set("bdsl:docs", JSON.stringify(docs));
  store.set("bdsl:active", activeId);
}
const active = (): Doc => docs.find((d) => d.id === activeId)!;
const current = () => worlds.get(activeId) ?? null;

function renderTabs(): void {
  tabsEl.replaceChildren();
  for (const doc of docs) {
    const tab = document.createElement("div");
    tab.className = "tab" + (doc.id === activeId ? " active" : "");
    tab.setAttribute("role", "tab");
    tab.title = "Double-click to rename";
    if (renaming === doc.id) {
      const input = document.createElement("input");
      input.value = doc.title;
      const done = () => {
        doc.title = input.value.trim() || doc.title;
        renaming = null;
        saveDocs();
        renderTabs();
      };
      input.addEventListener("keydown", (e) => {
        if (e.key === "Enter") done();
        if (e.key === "Escape") {
          renaming = null;
          renderTabs();
        }
      });
      input.addEventListener("blur", done);
      tab.append(input);
      queueMicrotask(() => input.select());
    } else {
      tab.append(doc.title);
    }
    if (docs.length > 1) {
      const x = document.createElement("span");
      x.className = "x";
      x.textContent = "×";
      x.title = "Close tab";
      x.addEventListener("click", (e) => {
        e.stopPropagation();
        closeTab(doc.id);
      });
      tab.append(x);
    }
    tab.addEventListener("click", () => switchTo(doc.id));
    tab.addEventListener("dblclick", () => {
      renaming = doc.id;
      renderTabs();
    });
    tabsEl.append(tab);
  }

  const actions = document.createElement("div");
  actions.className = "tab-actions";
  const dup = document.createElement("button");
  dup.textContent = "+ duplicate";
  dup.title = "Copy this program into a new tab, to try a different wiring";
  dup.addEventListener("click", duplicate);
  actions.append(dup);
  const ex = active().example ? EXAMPLES.find((e) => e.id === active().example) : null;
  if (ex && ex.source !== active().source) {
    const reset = document.createElement("button");
    reset.textContent = "↺ reset";
    reset.title = `Restore the original ${ex.title}`;
    reset.addEventListener("click", () => {
      active().source = ex.source;
      saveDocs();
      showSource();
      run();
    });
    actions.append(reset);
  }
  // Closed examples can be reopened.
  for (const e of EXAMPLES.filter((e) => !docs.some((d) => d.example === e.id))) {
    const open = document.createElement("button");
    open.textContent = `+ ${e.title}`;
    open.addEventListener("click", () => {
      docs.push(exampleDoc(e));
      switchTo(e.id);
    });
    actions.append(open);
  }
  tabsEl.append(actions);
}

function switchTo(id: string): void {
  if (id === activeId && current()) return;
  activeId = id;
  saveDocs();
  errorBox.textContent = "";
  errorLine = null;
  showSource();
  renderTabs();
  renderer.reset();
  if (current()) {
    buildCharts();
    syncPauseButton();
    draw(true);
  } else {
    run();
  }
}

function duplicate(): void {
  const src = active();
  const base = src.title.replace(/ \d+$/, "");
  let n = 2;
  while (docs.some((d) => d.title === `${base} ${n}`)) n++;
  const doc: Doc = { id: `doc-${Date.now().toString(36)}`, title: `${base} ${n}`, source: source.value };
  docs.splice(docs.indexOf(src) + 1, 0, doc);
  switchTo(doc.id);
}

function closeTab(id: string): void {
  const i = docs.findIndex((d) => d.id === id);
  docs.splice(i, 1);
  worlds.delete(id);
  if (id === activeId) switchTo(docs[Math.max(0, i - 1)].id);
  else {
    saveDocs();
    renderTabs();
  }
}

// ── editor ───────────────────────────────────────────────────────────────

function showSource(): void {
  source.value = active().source;
  source.scrollTop = 0;
  source.scrollLeft = 0;
  refreshEditor();
}

function refreshEditor(): void {
  hl.innerHTML = highlight(source.value, errorLine);
  const n = source.value.split("\n").length;
  gutter.textContent = Array.from({ length: n }, (_, i) => i + 1).join("\n") + "\n";
  syncScroll();
}

function syncScroll(): void {
  hl.scrollTop = source.scrollTop;
  hl.scrollLeft = source.scrollLeft;
  gutter.scrollTop = source.scrollTop;
}

source.addEventListener("input", () => {
  active().source = source.value;
  saveDocs();
  refreshEditor();
  renderTabs();
});
source.addEventListener("scroll", syncScroll);
source.addEventListener("keydown", (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
    e.preventDefault();
    run();
  } else if (e.key === "Tab") {
    e.preventDefault();
    source.setRangeText("  ", source.selectionStart, source.selectionEnd, "end");
    source.dispatchEvent(new Event("input"));
  }
});

function showError(e: unknown): void {
  if (e instanceof BdslError) {
    errorBox.textContent = `line ${e.line}, col ${e.col}: ${e.message}`;
    errorLine = e.line;
    refreshEditor();
    // Put the cursor where the problem is.
    const lines = source.value.split("\n");
    const offset = lines.slice(0, e.line - 1).reduce((a, l) => a + l.length + 1, 0) + e.col - 1;
    source.focus();
    source.setSelectionRange(offset, offset);
  } else {
    errorBox.textContent = String(e);
  }
}

// ── controls ─────────────────────────────────────────────────────────────

$("run").addEventListener("click", run);
pauseBtn.addEventListener("click", () => {
  const c = current();
  if (c) c.paused = !c.paused;
  syncPauseButton();
});
$("step").addEventListener("click", () => {
  const c = current();
  if (!c) return;
  c.paused = true;
  syncPauseButton();
  c.world.run(1);
  draw(true);
});
speed.value = store.get("bdsl:speed") ?? speed.value;
speed.addEventListener("input", () => {
  store.set("bdsl:speed", speed.value);
  showSpeed();
});
showSpeed();

function stepsPerFrame(): number {
  return Math.max(1, Math.round(10 ** ((Number(speed.value) / 100) * 3.7)));
}
function showSpeed(): void {
  speedOut.textContent = `${stepsPerFrame()}/frame`;
}
function syncPauseButton(): void {
  pauseBtn.textContent = current()?.paused ? "Resume" : "Pause";
}

function run(): void {
  errorBox.textContent = "";
  errorLine = null;
  refreshEditor();
  try {
    const program = compile(source.value);
    worlds.set(activeId, { world: new World(program, { seed: (Math.random() * 2 ** 31) | 0 }), paused: false });
  } catch (e) {
    showError(e);
    return;
  }
  renderer.reset();
  buildCharts();
  syncPauseButton();
  draw(true);
}

let charts: { canvas: HTMLCanvasElement; value: HTMLElement; base: boolean }[] = [];

function buildCharts(): void {
  watchesEl.replaceChildren();
  const world = current()?.world;
  charts = (world?.watches() ?? []).map((w) => {
    const box = document.createElement("div");
    box.className = "chart";
    const head = document.createElement("div");
    head.className = "head";
    const label = document.createElement("b");
    label.textContent = w.label;
    label.title = `${w.label} — recorded on clock '${w.clock}'`;
    const value = document.createElement("span");
    head.append(label, value);
    const canvas = document.createElement("canvas");
    box.append(head, canvas);
    watchesEl.append(box);
    const base = world!.program.clocks.find((c) => c.name === w.clock)?.kind === "base";
    return { canvas, value, base };
  });
}

// ── the loop ─────────────────────────────────────────────────────────────

let frame = 0;

function loop(): void {
  const c = current();
  if (c && !c.paused) {
    const budget = performance.now() + 14;
    let left = stepsPerFrame();
    try {
      while (left > 0 && performance.now() < budget) {
        const n = Math.min(left, 50);
        c.world.run(n);
        left -= n;
      }
    } catch (e) {
      c.paused = true;
      syncPauseButton();
      showError(e);
    }
  }
  draw(false);
  requestAnimationFrame(loop);
}

function draw(force: boolean): void {
  const world = current()?.world;
  if (!world) return;
  frame++;
  renderer.render(world.draw());

  // Charts are the expensive part: redraw them every few frames.
  if (force || frame % 3 === 0) {
    world.watches().forEach((w, i) => {
      const c = charts[i];
      if (!c) return;
      // Heartbeat watches show the recent past; event watches show all of it.
      drawChart(c.canvas, w.values, c.base ? 600 : 2000);
      c.value.textContent = w.values.length ? fmt(w.values[w.values.length - 1]) : "";
    });
  }

  const streams = world.streams();
  const maxP = Math.max(1e-12, ...streams.map((s) => Math.abs(s.lastPressure)));
  streamsEl.innerHTML = streams
    .map((s) => {
      const p = s.yields ? s.lastPressure : 0;
      const width = Math.round((Math.abs(p) / maxP) * 40);
      const color = p > 0 ? "var(--bad)" : "var(--good)";
      const bar = s.yields ? `<span class="bar" style="width:${width}px;background:${color}"></span>` : "";
      return `<tr class="${s.yields ? "target" : ""}"><td>${s.name}</td><td class="num">${fmt(s.value)}</td><td>${bar}</td></tr>`;
    })
    .join("");
  clocksEl.innerHTML = world
    .clocks()
    .map((c) => `<tr><td>${c.name}</td><td class="num">${c.count.toLocaleString()}</td></tr>`)
    .join("");
  status.textContent = `step ${world.step.toLocaleString()}`;
}

renderTabs();
showSource();
run();
requestAnimationFrame(loop);
