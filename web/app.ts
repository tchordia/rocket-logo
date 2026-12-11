// The playground: edit a program, run it, watch it act and learn.

import { BdslError } from "../src/ast.ts";
import { compile } from "../src/compiler.ts";
import { World } from "../src/runtime.ts";
import { drawChart, fmt, WorldRenderer } from "./render.ts";
import oneStream from "../examples/one-stream.bdsl";
import rocket from "../examples/rocket.bdsl";

const EXAMPLES: Record<string, string> = {
  "rocket.bdsl": rocket,
  "one-stream.bdsl": oneStream,
};

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const source = $<HTMLTextAreaElement>("source");
const gutter = $<HTMLDivElement>("gutter");
const errorBox = $<HTMLDivElement>("error");
const exampleSelect = $<HTMLSelectElement>("example");
const speed = $<HTMLInputElement>("speed");
const speedOut = $<HTMLOutputElement>("speedOut");
const pauseBtn = $<HTMLButtonElement>("pause");
const status = $<HTMLDivElement>("status");
const watchesEl = $<HTMLDivElement>("watches");
const streamsEl = $<HTMLTableElement>("streams");
const clocksEl = $<HTMLTableElement>("clocks");
const renderer = new WorldRenderer($<HTMLCanvasElement>("world"));

let world: World | null = null;
let paused = false;
let charts: { canvas: HTMLCanvasElement; value: HTMLElement; base: boolean }[] = [];
let frame = 0;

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

// ── editor ───────────────────────────────────────────────────────────────

for (const name of Object.keys(EXAMPLES)) exampleSelect.add(new Option(name, name));
exampleSelect.value = store.get("bdsl:example") ?? "rocket.bdsl";
if (!(exampleSelect.value in EXAMPLES)) exampleSelect.value = "rocket.bdsl";
loadExample(exampleSelect.value);

function loadExample(name: string): void {
  source.value = store.get(`bdsl:src:${name}`) ?? EXAMPLES[name];
  updateGutter();
}

exampleSelect.addEventListener("change", () => {
  store.set("bdsl:example", exampleSelect.value);
  loadExample(exampleSelect.value);
  run();
});

source.addEventListener("input", () => {
  store.set(`bdsl:src:${exampleSelect.value}`, source.value);
  updateGutter();
});
source.addEventListener("scroll", () => (gutter.scrollTop = source.scrollTop));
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

function updateGutter(): void {
  const n = source.value.split("\n").length;
  gutter.textContent = Array.from({ length: n }, (_, i) => i + 1).join("\n") + "\n";
}

function showError(e: unknown): void {
  if (e instanceof BdslError) {
    errorBox.textContent = `line ${e.line}, col ${e.col}: ${e.message}`;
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
pauseBtn.addEventListener("click", () => setPaused(!paused));
$("step").addEventListener("click", () => {
  setPaused(true);
  world?.run(1);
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
function setPaused(p: boolean): void {
  paused = p;
  pauseBtn.textContent = p ? "Resume" : "Pause";
}

function run(): void {
  errorBox.textContent = "";
  try {
    const program = compile(source.value);
    world = new World(program, { seed: (Math.random() * 2 ** 31) | 0 });
  } catch (e) {
    showError(e);
    return;
  }
  renderer.reset();
  buildCharts();
  setPaused(false);
  draw(true);
}

function buildCharts(): void {
  watchesEl.replaceChildren();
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

function loop(): void {
  if (world && !paused) {
    const budget = performance.now() + 14;
    let left = stepsPerFrame();
    try {
      while (left > 0 && performance.now() < budget) {
        const n = Math.min(left, 50);
        world.run(n);
        left -= n;
      }
    } catch (e) {
      setPaused(true);
      showError(e);
    }
  }
  draw(false);
  requestAnimationFrame(loop);
}

function draw(force: boolean): void {
  if (!world) return;
  frame++;
  renderer.render(world.draw());
  if (!force && frame % 4 !== 0) return;

  const ws = world.watches();
  ws.forEach((w, i) => {
    const c = charts[i];
    if (!c) return;
    // Heartbeat watches show the recent past; event watches show all of it.
    drawChart(c.canvas, w.values, c.base ? 600 : 2000);
    c.value.textContent = w.values.length ? fmt(w.values[w.values.length - 1]) : "";
  });

  const streams = world.streams();
  const maxP = Math.max(1e-12, ...streams.map((s) => Math.abs(s.lastPressure)));
  streamsEl.innerHTML = streams
    .map((s) => {
      const p = s.isTarget ? s.lastPressure : 0;
      const width = Math.round((Math.abs(p) / maxP) * 40);
      const color = p > 0 ? "var(--bad)" : "var(--good)";
      const bar = s.isTarget ? `<span class="bar" style="width:${width}px;background:${color}"></span>` : "";
      return `<tr class="${s.isTarget ? "target" : ""}"><td>${s.name}</td><td class="num">${fmt(s.value)}</td><td>${bar}</td></tr>`;
    })
    .join("");
  clocksEl.innerHTML = world
    .clocks()
    .map((c) => `<tr><td>${c.name}</td><td class="num">${c.count.toLocaleString()}</td></tr>`)
    .join("");
  status.textContent = `step ${world.step.toLocaleString()}`;
}

run();
requestAnimationFrame(loop);
