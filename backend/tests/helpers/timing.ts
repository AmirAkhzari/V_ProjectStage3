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

const PATH_LABEL = /^[a-z-]+$/;
const RUN_ID = /^\d+$/;

const runPart = (env: NodeJS.ProcessEnv, key: string): string => {
  const value = env[key];
  return value !== undefined && RUN_ID.test(value) ? value : 'local';
};

/** Diagnostics for a failing timing assertion: numbers only, one line per path. */
export function formatTimingDump(
  series: Record<string, number[]>,
  meta: { seed: number; m: number; t: number; p: number; env?: NodeJS.ProcessEnv },
): string {
  const env = meta.env ?? process.env;
  const run = `${runPart(env, 'GITHUB_RUN_ID')}/${runPart(env, 'GITHUB_RUN_ATTEMPT')}`;
  return Object.entries(series)
    .map(([label, samples]) => {
      if (!PATH_LABEL.test(label)) throw new Error(`invalid timing path label: ${label}`);
      const ms = [...samples]
        .sort((a, b) => a - b)
        .map((v) => v.toFixed(1))
        .join(',');
      return `[timing-dump] path=${label} n=${samples.length} seed=${meta.seed} run=${run} argon2=m${meta.m},t${meta.t},p${meta.p} ms=[${ms}]`;
    })
    .join('\n');
}

/** Unique synthetic phones from a seeded prng: prefix + 7 digits. */
export function seededPhoneFactory(prng: () => number, prefix = '+98915'): () => string {
  const used = new Set<string>();
  return () => {
    for (;;) {
      const phone = `${prefix}${String(Math.floor(prng() * 9e6) + 1e6)}`;
      if (!used.has(phone)) {
        used.add(phone);
        return phone;
      }
    }
  };
}
