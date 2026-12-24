import type { Diff, Rate } from './types.js';

const Z = 1.96; // 95%

export function rate(num: number, den: number): Rate {
  return { value: den === 0 ? null : num / den, num, den };
}

/** Интервал Вильсона для доли x из n. */
function wilson(x: number, n: number): { p: number; low: number; high: number } {
  const p = x / n;
  const scale = 1 + Z ** 2 / n;
  const center = (p + Z ** 2 / (2 * n)) / scale;
  const half = (Z / scale) * Math.sqrt((p * (1 - p)) / n + Z ** 2 / (4 * n ** 2));
  return { p, low: center - half, high: center + half };
}

/** Разница долей x1/n1 - x2/n2 с интервалом Ньюкомба. */
export function diffOfRates(x1: number, n1: number, x2: number, n2: number): Diff {
  if (n1 === 0 || n2 === 0) return null;
  const a = wilson(x1, n1);
  const b = wilson(x2, n2);
  const value = a.p - b.p;
  return {
    value,
    low: value - Math.hypot(a.p - a.low, b.high - b.p),
    high: value + Math.hypot(a.high - a.p, b.p - b.low),
  };
}

/** Разница количеств a - b. */
export function diffOfCounts(a: number, b: number): Diff {
  const value = a - b;
  const half = Z * Math.sqrt(a + b);
  return { value, low: value - half, high: value + half };
}
