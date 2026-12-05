import { describe, expect, it } from 'vitest';
import argon2 from 'argon2';
import {
  ARGON2ID_OPTIONS,
  Argon2idPasswordHasher,
} from '../../src/modules/identity/infra/crypto/argon2Hasher.js';
import { DUMMY_ARGON2ID_HASH } from '../../src/modules/identity/domain/loginPolicy.js';

type Options = typeof ARGON2ID_OPTIONS;
type Parsed = ReturnType<typeof parseArgon2>;
const ALGORITHMS: Record<number, string> = {
  [argon2.argon2d]: 'argon2d',
  [argon2.argon2i]: 'argon2i',
  [argon2.argon2id]: 'argon2id',
};

/** C-1: one parser for the dummy digest and for a digest produced by the real hasher. */
function parseArgon2(hash: string) {
  const parts = hash.split('$');
  if (parts.length !== 6) throw new Error('unexpected argon2 encoding');
  const [, algorithm = '', versionPart = '', paramsPart = '', salt = '', digest = ''] = parts;
  const num = (key: string): number => {
    const pair = paramsPart.split(',').find((p) => p.startsWith(`${key}=`));
    const value = Number(pair?.split('=')[1]);
    if (!Number.isFinite(value)) throw new Error(`missing argon2 ${key}`);
    return value;
  };
  const version = Number(versionPart.replace(/^v=/, ''));
  if (!Number.isFinite(version)) throw new Error('missing argon2 version');
  return {
    algorithm,
    version,
    m: num('m'),
    t: num('t'),
    p: num('p'),
    saltBytes: Buffer.from(salt, 'base64').length,
    hashBytes: Buffer.from(digest, 'base64').length,
  };
}

/** L-30-1: empty means the dummy hash is indistinguishable from the hasher's own output. */
function parityMismatches(dummy: string, reference: string, options: Options): string[] {
  let actual: Parsed;
  let expected: Parsed;
  try {
    actual = parseArgon2(dummy);
    expected = parseArgon2(reference);
  } catch (error) {
    return [`unparseable: ${(error as Error).message}`];
  }
  const checks: Array<[string, string | number, string | number]> = [
    ['algorithm', actual.algorithm, ALGORITHMS[options.type] ?? 'unknown'],
    ['version', actual.version, expected.version],
    ['m', actual.m, options.memoryCost],
    ['t', actual.t, options.timeCost],
    ['p', actual.p, options.parallelism],
    ['m-ref', actual.m, expected.m],
    ['t-ref', actual.t, expected.t],
    ['p-ref', actual.p, expected.p],
    ['saltBytes', actual.saltBytes, expected.saltBytes],
    ['hashBytes', actual.hashBytes, expected.hashBytes],
  ];
  return checks
    .filter(([, got, want]) => got !== want)
    .map(([name, got, want]) => `${name} ${String(got)} != ${String(want)}`);
}

function editSegment(hash: string, index: number, value: string): string {
  return hash
    .split('$')
    .map((part, i) => (i === index ? value : part))
    .join('$');
}
function setParam(key: 'm' | 't' | 'p', value: number): string {
  const params = DUMMY_ARGON2ID_HASH.split('$')[3] ?? '';
  return editSegment(
    DUMMY_ARGON2ID_HASH,
    3,
    params
      .split(',')
      .map((pair) => (pair.startsWith(`${key}=`) ? `${key}=${value}` : pair))
      .join(','),
  );
}

const O = ARGON2ID_OPTIONS;
const reference = await new Argon2idPasswordHasher().hash('parity-reference-password');
const referenceVersion = parseArgon2(reference).version;
const [rawSalt = '', rawDigest = ''] = DUMMY_ARGON2ID_HASH.split('$').slice(4);

describe('DUMMY_ARGON2ID_HASH parity with the real hasher', () => {
  it('matches algorithm, version, params and salt/hash lengths', () => {
    expect(parityMismatches(DUMMY_ARGON2ID_HASH, reference, O)).toEqual([]);
  });

  it('verifies to false without throwing and needs no rehash', async () => {
    await expect(argon2.verify(DUMMY_ARGON2ID_HASH, 'any-password')).resolves.toBe(false);
    expect(argon2.needsRehash(DUMMY_ARGON2ID_HASH, O)).toBe(false);
  });

  const mutations: Array<[string, () => string]> = [
    ['m', () => setParam('m', O.memoryCost + 1)],
    ['t', () => setParam('t', O.timeCost + 1)],
    ['p', () => setParam('p', O.parallelism + 1)],
    ['algorithm', () => editSegment(DUMMY_ARGON2ID_HASH, 1, 'argon2i')],
    ['version', () => editSegment(DUMMY_ARGON2ID_HASH, 2, `v=${referenceVersion - 1}`)],
    ['truncated digest', () => editSegment(DUMMY_ARGON2ID_HASH, 5, rawDigest.slice(0, 20))],
    ['shortened salt', () => editSegment(DUMMY_ARGON2ID_HASH, 4, rawSalt.slice(0, 10))],
  ];

  for (const [label, mutate] of mutations) {
    it(`detects a mutated ${label}`, () => {
      expect(parityMismatches(mutate(), reference, O)).not.toEqual([]);
    });
  }

  it('detects a corrupted digest via parity failure or a real argon2 throw', async () => {
    const corrupted = editSegment(DUMMY_ARGON2ID_HASH, 5, '!!!not-base64!!!');
    const threw = await argon2.verify(corrupted, 'any-password').then(
      () => false,
      () => true,
    );
    expect(threw || parityMismatches(corrupted, reference, O).length > 0).toBe(true);
  });
});
