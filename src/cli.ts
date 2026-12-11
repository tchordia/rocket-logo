// Run a BDSL program without the visualizer.
//
//   node src/cli.ts run examples/rocket.bdsl [--steps N] [--seed N]

import { readFileSync } from "node:fs";
import { BdslError } from "./ast.ts";
import { World } from "./runtime.ts";

function main(argv: string[]): number {
  const [cmd, file, ...rest] = argv;
  if (cmd !== "run" || !file) {
    console.error("usage: bdsl run FILE [--steps N] [--seed N]");
    return 2;
  }
  const opt = (name: string, dflt: number) => {
    const i = rest.indexOf(`--${name}`);
    return i >= 0 ? Number(rest[i + 1]) : dflt;
  };
  const steps = opt("steps", 10000);
  const source = readFileSync(file, "utf8");

  let world: World;
  try {
    world = World.fromSource(source, { seed: opt("seed", 1) });
  } catch (e) {
    if (e instanceof BdslError) {
      console.error(`${file}:${e}`);
      return 1;
    }
    throw e;
  }

  const t0 = performance.now();
  world.run(steps);
  const ms = performance.now() - t0;

  console.log(`ran ${steps} steps in ${ms.toFixed(0)} ms\n`);
  console.log("clocks");
  for (const c of world.clocks()) console.log(`  ${c.name.padEnd(16)} ${c.count}`);
  console.log("\nstreams" + " ".repeat(13) + "value        last pressure");
  for (const s of world.streams()) {
    console.log(`  ${s.name.padEnd(16)} ${fmt(s.value).padEnd(12)} ${s.isTarget ? fmt(s.lastPressure) : ""}`);
  }
  console.log("\nwatches (first → last, averaged in tenths)");
  for (const w of world.watches()) {
    const v = w.values;
    const tenth = Math.max(1, Math.floor(v.length / 10));
    const avgs: string[] = [];
    for (let i = 0; i + tenth <= v.length; i += tenth) avgs.push(fmt(v.slice(i, i + tenth).reduce((a, b) => a + b, 0) / tenth));
    console.log(`  ${w.label}  [${w.total} on ${w.clock}]\n    ${avgs.join("  ")}`);
  }
  return 0;
}

function fmt(x: number): string {
  if (!Number.isFinite(x)) return String(x);
  return Math.abs(x) >= 1000 || (Math.abs(x) < 0.001 && x !== 0) ? x.toExponential(2) : x.toFixed(3);
}

process.exit(main(process.argv.slice(2)));
