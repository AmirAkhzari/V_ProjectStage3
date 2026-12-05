import { describe, expect, it } from 'vitest';
import { ARGON2ID_OPTIONS } from '../../src/modules/identity/infra/crypto/argon2Hasher.js';
import { formatTimingDump, mulberry32, seededPhoneFactory } from '../helpers/timing.js';

const LINE =
  /^\[timing-dump\] path=[a-z-]+ n=\d+ seed=\d+ run=(\d+|local)\/(\d+|local) argon2=m\d+,t\d+,p\d+ ms=\[\d+\.\d(,\d+\.\d)*\]$/;
const meta = {
  seed: 20261130,
  m: ARGON2ID_OPTIONS.memoryCost,
  t: ARGON2ID_OPTIONS.timeCost,
  p: ARGON2ID_OPTIONS.parallelism,
};
const series = { unknown: [1234.44, 5.06], wrong: [7], inactive: [9.99, 8.01, 10.5] };
const dump = (s: Record<string, number[]> = series, env: NodeJS.ProcessEnv = {}) =>
  formatTimingDump(s, { ...meta, env });

describe('formatTimingDump', () => {
  it('emits one numbers-only allowlisted line per path', () => {
    const lines = dump().split('\n');
    expect(lines).toHaveLength(3);
    for (const line of lines) expect(line).toMatch(LINE);
  });

  it('sorts samples ascending and reports n', () => {
    const line = dump({ unknown: [3, 1, 2.04, 2.06] });
    expect(line).toContain('path=unknown n=4 ');
    expect(line).toContain('ms=[1.0,2.0,2.1,3.0]');
  });

  it('falls back to local for hostile or missing run ids', () => {
    const hostile = dump(series, {
      GITHUB_RUN_ID: 'abc +989121234567',
      GITHUB_RUN_ATTEMPT: 'x; rm -rf /',
    });
    expect(hostile).toContain('run=local/local');
    expect(dump(series, { GITHUB_RUN_ID: '1234', GITHUB_RUN_ATTEMPT: '7' })).toContain(
      'run=1234/7',
    );
  });

  it('throws on labels that are not lowercase words', () => {
    expect(() => dump({ 'user@x': [1] })).toThrow(/invalid timing path label/);
    expect(() => dump({ 'otp unknown': [1] })).toThrow();
  });

  it('never contains phones, hashes or addresses', () => {
    expect(dump()).not.toMatch(/\+98\d{10}|\$argon2|@/);
  });

  it('reports the argon2 options from ARGON2ID_OPTIONS', () => {
    const match = /argon2=m(\d+),t(\d+),p(\d+) /.exec(dump());
    expect(Number(match?.[1])).toBe(ARGON2ID_OPTIONS.memoryCost);
    expect(Number(match?.[2])).toBe(ARGON2ID_OPTIONS.timeCost);
    expect(Number(match?.[3])).toBe(ARGON2ID_OPTIONS.parallelism);
  });
});

describe('seededPhoneFactory', () => {
  const draw = (seed: number, prefix: string, n: number) => {
    const next = seededPhoneFactory(mulberry32(seed), prefix);
    return Array.from({ length: n }, () => next());
  };

  it('produces unique synthetic phones matching the anchored shape', () => {
    const phones = draw(20261130, '+98912', 500);
    for (const phone of phones) expect(phone).toMatch(/^\+98\d{10}$/);
    expect(new Set(phones).size).toBe(phones.length);
  });

  it('is deterministic for the same seed and prefix', () => {
    expect(draw(20261130, '+98915', 25)).toEqual(draw(20261130, '+98915', 25));
  });
});
