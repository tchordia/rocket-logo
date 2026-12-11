// Turn a list of shapes (stream values mapped to geometry) into a picture.

import type { Shape } from "../src/runtime.ts";

interface Camera {
  x: number;
  y: number;
  size: number; // world units visible vertically
}

const TRAIL = 240;

export class WorldRenderer {
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private stars: [number, number, number][] = [];
  /** Recent positions of each moving shape: its wake. */
  private trails = new Map<number, [number, number][]>();
  private frame = 0;

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d")!;
    for (let i = 0; i < 140; i++) this.stars.push([Math.random(), Math.random(), Math.random()]);
  }

  reset(): void {
    this.trails.clear();
  }

  render(shapes: Shape[]): void {
    const { canvas, ctx } = this;
    const dpr = window.devicePixelRatio || 1;
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.frame++;

    const camShape = shapes.find((s) => s.shape === "camera");
    const cam: Camera = camShape
      ? { x: camShape.args.x, y: camShape.args.y, size: Math.max(1e-6, camShape.args.size) }
      : { x: 0, y: 0, size: 100 };
    const scale = h / cam.size;
    const sx = (x: number) => w / 2 + (x - cam.x) * scale;
    const sy = (y: number) => h / 2 - (y - cam.y) * scale;

    // sky
    const sky = ctx.createLinearGradient(0, 0, 0, h);
    sky.addColorStop(0, "#07080d");
    sky.addColorStop(1, "#121827");
    ctx.fillStyle = sky;
    ctx.fillRect(0, 0, w, h);
    for (const [px, py, b] of this.stars) {
      ctx.fillStyle = `rgba(220,230,255,${0.15 + 0.5 * b})`;
      ctx.fillRect(px * w, py * h, b > 0.8 ? 2 : 1, b > 0.8 ? 2 : 1);
    }

    shapes.forEach((s, i) => {
      const a = s.args;
      switch (s.shape) {
        case "ground": {
          const gy = sy(a.y);
          if (gy < h) {
            const g = ctx.createLinearGradient(0, gy, 0, h);
            g.addColorStop(0, "#3a3328");
            g.addColorStop(1, "#1c1914");
            ctx.fillStyle = g;
            ctx.fillRect(0, gy, w, h - gy);
            ctx.strokeStyle = "#6b5d47";
            ctx.lineWidth = 1;
            ctx.beginPath();
            ctx.moveTo(0, gy + 0.5);
            ctx.lineTo(w, gy + 0.5);
            ctx.stroke();
          }
          break;
        }
        case "pad": {
          const x0 = sx(a.x - a.width / 2);
          const x1 = sx(a.x + a.width / 2);
          const y = sy(a.y);
          ctx.fillStyle = "#9aa3b5";
          ctx.fillRect(x0, y - 4, x1 - x0, 4);
          const blink = Math.floor(this.frame / 30) % 2 === 0;
          ctx.fillStyle = blink ? "#7ee2a8" : "#2f5a43";
          ctx.fillRect(x0, y - 7, 3, 3);
          ctx.fillRect(x1 - 3, y - 7, 3, 3);
          break;
        }
        case "planet": {
          const r = a.r * scale;
          const g = ctx.createRadialGradient(sx(a.x) - r * 0.3, sy(a.y) - r * 0.3, r * 0.1, sx(a.x), sy(a.y), r);
          g.addColorStop(0, "#6a8fd8");
          g.addColorStop(1, "#1f2e57");
          ctx.fillStyle = g;
          ctx.beginPath();
          ctx.arc(sx(a.x), sy(a.y), Math.max(1, r), 0, Math.PI * 2);
          ctx.fill();
          break;
        }
        case "line": {
          ctx.strokeStyle = "rgba(108,196,255,0.6)";
          ctx.setLineDash([5, 5]);
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.moveTo(sx(a.x1), sy(a.y1));
          ctx.lineTo(sx(a.x2), sy(a.y2));
          ctx.stroke();
          ctx.setLineDash([]);
          break;
        }
        case "spring": {
          // A coil between two points; it glows warmer the harder it pulls.
          const x1 = sx(a.x1), y1 = sy(a.y1), x2 = sx(a.x2), y2 = sy(a.y2);
          const len = Math.hypot(x2 - x1, y2 - y1);
          if (len < 1) break;
          const t = Math.min(1, Math.abs(a.tension));
          const ux = (x2 - x1) / len, uy = (y2 - y1) / len;
          const turns = 14;
          const amp = 7;
          ctx.strokeStyle = `rgb(${Math.round(126 + 129 * t)},${Math.round(226 - 70 * t)},${Math.round(168 - 100 * t)})`;
          ctx.lineWidth = 1.5;
          ctx.beginPath();
          ctx.moveTo(x1, y1);
          for (let k = 1; k < turns * 2; k++) {
            const f = k / (turns * 2);
            const side = k % 2 ? amp : -amp;
            ctx.lineTo(x1 + ux * len * f - uy * side, y1 + uy * len * f + ux * side);
          }
          ctx.lineTo(x2, y2);
          ctx.stroke();
          break;
        }
        case "circle": {
          this.trail(i, a.x, a.y, cam, sx, sy, "108,196,255");
          ctx.fillStyle = "#6cc4ff";
          ctx.beginPath();
          ctx.arc(sx(a.x), sy(a.y), Math.max(2, a.r * scale), 0, Math.PI * 2);
          ctx.fill();
          break;
        }
        case "rocket":
          this.trail(i, a.x, a.y, cam, sx, sy, "255,181,71");
          this.rocket(sx(a.x), sy(a.y), a.angle, a.flame, Math.max(10, a.size * scale));
          break;
      }
    });
  }

  private trail(
    i: number,
    x: number,
    y: number,
    cam: Camera,
    sx: (x: number) => number,
    sy: (y: number) => number,
    rgb: string,
  ): void {
    let t = this.trails.get(i);
    if (!t) this.trails.set(i, (t = []));
    const last = t[t.length - 1];
    // A big jump means the programmer's hand moved it: start a fresh wake.
    if (last && Math.hypot(x - last[0], y - last[1]) > cam.size * 0.15) t.length = 0;
    t.push([x, y]);
    if (t.length > TRAIL) t.shift();
    const ctx = this.ctx;
    for (let k = 1; k < t.length; k++) {
      ctx.strokeStyle = `rgba(${rgb},${(0.35 * k) / t.length})`;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(sx(t[k - 1][0]), sy(t[k - 1][1]));
      ctx.lineTo(sx(t[k][0]), sy(t[k][1]));
      ctx.stroke();
    }
  }

  /** A rocket whose base sits at (x, y), tilted by `angle` radians. */
  private rocket(x: number, y: number, angle: number, flame: number, size: number): void {
    const ctx = this.ctx;
    const s = size;
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(angle);

    const f = Math.max(0, Math.min(1, flame));
    if (f > 0.01) {
      const len = s * (0.3 + 1.4 * f) * (0.85 + 0.3 * Math.random());
      const g = ctx.createLinearGradient(0, 0, 0, len);
      g.addColorStop(0, "rgba(255,240,200,0.95)");
      g.addColorStop(0.4, "rgba(255,160,60,0.8)");
      g.addColorStop(1, "rgba(255,80,40,0)");
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.moveTo(-s * 0.16, 0);
      ctx.quadraticCurveTo(0, len * 1.1, s * 0.16, 0);
      ctx.fill();
    }
    // legs
    ctx.strokeStyle = "#8a93a6";
    ctx.lineWidth = Math.max(1, s * 0.05);
    ctx.beginPath();
    ctx.moveTo(-s * 0.2, -s * 0.3);
    ctx.lineTo(-s * 0.36, 0);
    ctx.moveTo(s * 0.2, -s * 0.3);
    ctx.lineTo(s * 0.36, 0);
    ctx.stroke();
    // body
    ctx.fillStyle = "#e9ecf2";
    ctx.beginPath();
    ctx.moveTo(-s * 0.18, -s * 0.08);
    ctx.lineTo(-s * 0.18, -s * 0.75);
    ctx.quadraticCurveTo(0, -s * 1.25, s * 0.18, -s * 0.75);
    ctx.lineTo(s * 0.18, -s * 0.08);
    ctx.closePath();
    ctx.fill();
    // window
    ctx.fillStyle = "#6cc4ff";
    ctx.beginPath();
    ctx.arc(0, -s * 0.62, s * 0.07, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }
}

/** A small line chart of a watched value. */
export function drawChart(canvas: HTMLCanvasElement, values: readonly number[], maxPoints: number): void {
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }
  const ctx = canvas.getContext("2d")!;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);

  const vs = values.length > maxPoints ? values.slice(values.length - maxPoints) : values;
  const finite = vs.filter(Number.isFinite);
  if (finite.length < 2) return;
  let lo = Math.min(...finite);
  let hi = Math.max(...finite);
  if (hi - lo < 1e-9) {
    lo -= 1;
    hi += 1;
  }
  const pad = 4;
  const X = (i: number) => (i / (vs.length - 1)) * w;
  const Y = (v: number) => pad + (1 - (v - lo) / (hi - lo)) * (h - 2 * pad);

  if (lo < 0 && hi > 0) {
    ctx.strokeStyle = "#2b3242";
    ctx.beginPath();
    ctx.moveTo(0, Y(0));
    ctx.lineTo(w, Y(0));
    ctx.stroke();
  }
  ctx.strokeStyle = "#6cc4ff";
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  // Many points per pixel: draw one min/max column per pixel.
  const perPx = vs.length / w;
  if (perPx > 2) {
    for (let px = 0; px < w; px++) {
      const a = Math.floor(px * perPx);
      const b = Math.min(vs.length, Math.floor((px + 1) * perPx));
      let mn = Infinity;
      let mx = -Infinity;
      for (let k = a; k < b; k++) {
        if (vs[k] < mn) mn = vs[k];
        if (vs[k] > mx) mx = vs[k];
      }
      if (!Number.isFinite(mn)) continue;
      ctx.moveTo(px + 0.5, Y(mx));
      ctx.lineTo(px + 0.5, Y(mn) + 0.5);
    }
  } else {
    vs.forEach((v, i) => (i ? ctx.lineTo(X(i), Y(v)) : ctx.moveTo(X(i), Y(v))));
  }
  ctx.stroke();

  ctx.fillStyle = "#4a5263";
  ctx.font = "10px ui-monospace, monospace";
  ctx.fillText(fmt(hi), 2, 10);
  ctx.fillText(fmt(lo), 2, h - 2);
}

export function fmt(x: number): string {
  if (!Number.isFinite(x)) return String(x);
  const a = Math.abs(x);
  if (a !== 0 && (a >= 1e4 || a < 1e-3)) return x.toExponential(2);
  return x.toFixed(a >= 100 ? 1 : 3);
}
