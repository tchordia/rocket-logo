// Reverse-mode differentiation over scalar values.
//
// Every value remembers the values it was computed from and the local
// derivative with respect to each of them. Feedback walks this graph
// backward, from a loss to the streams it should push on.

export class V {
  readonly v: number;
  parents: V[] | null;
  partials: number[] | null;
  /** Index of the stream this value is a tick of, or -1. */
  readonly owner: number;
  /** Base-clock step at which this value was created (for truncation). */
  readonly born: number;
  grad = 0;
  mark = 0;

  constructor(v: number, parents: V[] | null, partials: number[] | null, owner = -1, born = 0) {
    this.v = v;
    this.parents = parents;
    this.partials = partials;
    this.owner = owner;
    this.born = born;
  }
}

export const constant = (x: number) => new V(x, null, null);

const ZERO = constant(0);
export const zero = () => ZERO;

export function add(a: V, b: V): V {
  return new V(a.v + b.v, [a, b], [1, 1]);
}
export function sub(a: V, b: V): V {
  return new V(a.v - b.v, [a, b], [1, -1]);
}
export function mul(a: V, b: V): V {
  return new V(a.v * b.v, [a, b], [b.v, a.v]);
}
export function div(a: V, b: V): V {
  return new V(a.v / b.v, [a, b], [1 / b.v, -a.v / (b.v * b.v)]);
}
export function neg(a: V): V {
  return new V(-a.v, [a], [-1]);
}
export function pow(a: V, b: V): V {
  const out = Math.pow(a.v, b.v);
  // d/da a^b = b a^(b-1); d/db a^b = a^b ln a (only meaningful for a > 0)
  const da = b.v === 0 ? 0 : b.v * Math.pow(a.v, b.v - 1);
  const db = a.v > 0 ? out * Math.log(a.v) : 0;
  return new V(out, [a, b], [da, db]);
}

function unary(a: V, value: number, slope: number): V {
  return new V(value, [a], [slope]);
}

/** Smooth one-argument functions: name -> (value, slope). */
export const SMOOTH: Record<string, (x: number) => [number, number]> = {
  exp: (x) => [Math.exp(x), Math.exp(x)],
  log: (x) => [Math.log(x), 1 / x],
  sqrt: (x) => [Math.sqrt(x), 0.5 / Math.sqrt(x)],
  sin: (x) => [Math.sin(x), Math.cos(x)],
  cos: (x) => [Math.cos(x), -Math.sin(x)],
  tanh: (x) => {
    const t = Math.tanh(x);
    return [t, 1 - t * t];
  },
  sigmoid: (x) => {
    const s = 1 / (1 + Math.exp(-x));
    return [s, s * (1 - s)];
  },
  softplus: (x) => {
    // log(1 + e^x), computed stably
    const v = x > 30 ? x : Math.log1p(Math.exp(x));
    return [v, 1 / (1 + Math.exp(-x))];
  },
  relu: (x) => [Math.max(0, x), x > 0 ? 1 : 0],
  abs: (x) => [Math.abs(x), Math.sign(x)],
};

export function apply1(name: string, a: V): V {
  const [value, slope] = SMOOTH[name](a.v);
  return unary(a, value, slope);
}

export function min(a: V, b: V): V {
  return a.v <= b.v ? new V(a.v, [a], [1]) : new V(b.v, [b], [1]);
}
export function max(a: V, b: V): V {
  return a.v >= b.v ? new V(a.v, [a], [1]) : new V(b.v, [b], [1]);
}

let passCounter = 0;

/**
 * Push pressure backward from `loss`.
 *
 * Values owned by a stream in `targets` collect pressure and stop it there:
 * each tick of a target receives its own direct share, and those shares
 * are summed per stream. Every other value passes pressure through to the
 * values it was computed from.
 *
 * History is only followed back to `cutoff` (a base-clock step): pressure
 * doesn't flow through stream values created before it. A target reached
 * along the way still feels its share, however long ago it last moved.
 *
 * Returns the pressure on each target stream (same order as `targets`).
 */
export function backward(loss: V, targets: readonly number[], cutoff = -Infinity): number[] {
  const pass = ++passCounter;
  const isTarget = new Set(targets);
  const order: V[] = [];

  // Iterative post-order DFS, so long chains of ticks can't overflow the stack.
  const stack: [V, number][] = [[loss, 0]];
  loss.mark = pass;
  while (stack.length) {
    const top = stack[stack.length - 1];
    const [node, idx] = top;
    const tooOld = node.owner >= 0 && node.born < cutoff;
    const ps = isTarget.has(node.owner) || tooOld ? null : node.parents;
    if (ps && idx < ps.length) {
      top[1]++;
      const p = ps[idx];
      if (p.mark !== pass) {
        p.mark = pass;
        stack.push([p, 0]);
      }
    } else {
      node.grad = 0;
      order.push(node);
      stack.pop();
    }
  }

  const out = new Map<number, number>();
  loss.grad = 1;
  for (let k = order.length - 1; k >= 0; k--) {
    const node = order[k];
    if (node.grad === 0) continue;
    if (isTarget.has(node.owner)) {
      out.set(node.owner, (out.get(node.owner) ?? 0) + node.grad);
      continue;
    }
    const ps = node.parents;
    const ds = node.partials;
    if (!ps || !ds) continue;
    for (let j = 0; j < ps.length; j++) ps[j].grad += node.grad * ds[j];
  }
  return targets.map((t) => out.get(t) ?? 0);
}

/**
 * Forget history older than `before`: values created earlier become leaves.
 * This bounds memory for streams that never reset.
 */
export function truncate(roots: readonly V[], before: number): void {
  const pass = ++passCounter;
  const stack = [...roots];
  for (const r of roots) r.mark = pass;
  while (stack.length) {
    const node = stack.pop()!;
    if (node.owner >= 0 && node.born < before) {
      node.parents = null;
      node.partials = null;
      continue;
    }
    for (const p of node.parents ?? []) {
      if (p.mark !== pass) {
        p.mark = pass;
        stack.push(p);
      }
    }
  }
}
