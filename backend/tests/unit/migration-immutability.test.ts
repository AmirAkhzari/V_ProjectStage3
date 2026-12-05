import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const here = dirname(fileURLToPath(import.meta.url));
const migrationsDir = join(here, '../../db/migrations');
const pinned = JSON.parse(
  readFileSync(join(here, '../fixtures/frozen-migrations.json'), 'utf8'),
) as Record<string, string>;

const sha256 = (file: string): string =>
  createHash('sha256')
    .update(readFileSync(join(migrationsDir, file)))
    .digest('hex');

/**
 * MR-1: the fail-open bypass in 0001-0012 is fixed forward by 0030, never by editing history.
 * These hashes make that enforceable in CI: a byte-level change to any applied migration fails
 * here, and the fixture is also the lint exemption list, so the two cannot drift apart.
 */
describe('frozen migrations are byte-identical', () => {
  it('pins every migration up to and including 0029', () => {
    const onDisk = readdirSync(migrationsDir)
      .filter((f) => /^\d{4}_.*\.sql$/.test(f))
      .filter((f) => Number(f.slice(0, 4)) <= 29)
      .sort();
    expect(onDisk).toEqual(Object.keys(pinned).sort());
    expect(onDisk).toHaveLength(30);
  });

  for (const [file, hash] of Object.entries(pinned)) {
    it(`${file} is unchanged`, () => {
      expect(sha256(file)).toBe(hash);
    });
  }

  it('detects a single-byte edit (mutation proof)', () => {
    const file = Object.keys(pinned)[0] as string;
    const original = readFileSync(join(migrationsDir, file));
    const mutated = Buffer.concat([original, Buffer.from('\n')]);
    const mutatedHash = createHash('sha256').update(mutated).digest('hex');
    expect(mutatedHash).not.toBe(pinned[file]);
  });

  it('0030 is the only migration added after the freeze', () => {
    const newer = readdirSync(migrationsDir)
      .filter((f) => /^\d{4}_.*\.sql$/.test(f))
      .filter((f) => Number(f.slice(0, 4)) > 29)
      .sort();
    expect(newer).toEqual(['0030_mr1_role_invariants.sql']);
  });
});
