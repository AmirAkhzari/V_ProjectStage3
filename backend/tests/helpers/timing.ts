export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), a | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
export function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1
    ? (sorted[mid] ?? 0)
    : ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
}
/** Nearest-rank p95: sort ascending, index ceil(0.95 * n) - 1. */
export function p95NearestRank(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.ceil(0.95 * sorted.length) - 1] ?? 0;
}
export const seededOrder = (n: number, prng: () => number): number[] =>
  Array.from({ length: n }, (_, i) => [prng(), i] as const)
    .sort(([x], [y]) => x - y)
    .map(([, i]) => i);
export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
