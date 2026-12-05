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

/** Driver p95 path-delta limit (ms). Shared by the assert, dump gate and outcome. */
export const DRIVER_P95_DELTA_MS = 50;
/** OTP median/p95 ratio limit. Shared by the assert, dump gate and outcome. */
export const OTP_RATIO_LIMIT = 4;

const PATH_LABEL = /^[a-z-]+$/;
const RUN_ID = /^\d+$/;
const SLOW_MEDIAN_FACTOR = 2;

const runPart = (env: NodeJS.ProcessEnv, key: string): string => {
  const value = env[key];
  return value !== undefined && RUN_ID.test(value) ? value : 'local';
};

const formatMs = (value: number): string => value.toFixed(2);

/** Indices (collection order) of samples strictly above 2x the path median. */
const slowField = (samples: number[]): string => {
  const cutoff = median(samples) * SLOW_MEDIAN_FACTOR;
  return samples
    .flatMap((value, idx) => (value > cutoff ? [`${idx}:${formatMs(value)}`] : []))
    .join(',');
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
      const ms = samples.map(formatMs).join(',');
      return `[timing-dump] path=${label} n=${samples.length} seed=${meta.seed} run=${run} argon2=m${meta.m},t${meta.t},p${meta.p} ms=[${ms}] slow=[${slowField(samples)}]`;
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
