import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const here = dirname(fileURLToPath(import.meta.url));
const migrationsDir = join(here, '../../db/migrations');
const fixture = JSON.parse(
  readFileSync(join(here, '../fixtures/frozen-migrations.json'), 'utf8'),
) as { pinned: Record<string, string>; lintExemptThrough: number };
const pinned = fixture.pinned;

const onDisk = (): string[] =>
  readdirSync(migrationsDir)
    .filter((f) => /^\d{4}_.*\.sql$/.test(f))
    .sort();

const sha256 = (file: string): string =>
  createHash('sha256')
    .update(readFileSync(join(migrationsDir, file)))
    .digest('hex');

/**
 * MR-1: the fail-open bypass in 0001-0012 is fixed forward by a later migration, never by editing
 * history. These hashes make that enforceable in CI: a byte-level change to any pinned migration
 * fails here.
 *
 * L-29-3: nothing here hard-codes a migration number or filename. The fixture is the source of
 * truth, and every file on disk must be pinned — so adding a migration without pinning it fails,
 * and the newest fix (0030 today) is hash-pinned like the rest.
 */
describe('migrations are byte-identical to their pinned hashes', () => {
  it('every migration on disk is pinned, and every pin exists on disk', () => {
    expect(onDisk()).toEqual(Object.keys(pinned).sort());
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
    expect(createHash('sha256').update(mutated).digest('hex')).not.toBe(pinned[file]);
  });

  it('an unpinned migration would fail the coverage check', () => {
    const withExtra = [...onDisk(), '9999_unpinned.sql'].sort();
    expect(withExtra).not.toEqual(Object.keys(pinned).sort());
  });
});

describe('the lint exemption boundary', () => {
  /**
   * L-29-R2 / MR1-10: hard-pinned. Raising this field in the fixture would silently exempt newer
   * migrations from the GUC lint, so editing it must fail here rather than widen the exemption.
   */
  it('lintExemptThrough is exactly 29', () => {
    expect(fixture.lintExemptThrough).toBe(29);
  });

  it('every exempt file is pinned, so exemption cannot outlive the freeze', () => {
    const exempt = onDisk().filter((f) => Number(f.slice(0, 4)) <= fixture.lintExemptThrough);
    expect(exempt.length).toBeGreaterThan(0);
    for (const file of exempt) expect(pinned[file]).toBeDefined();
  });

  it('the newest migration is pinned but NOT lint-exempt (the fix must itself be linted)', () => {
    const newest = onDisk().at(-1) as string;
    expect(pinned[newest]).toBeDefined();
    expect(Number(newest.slice(0, 4))).toBeGreaterThan(fixture.lintExemptThrough);
  });
});
