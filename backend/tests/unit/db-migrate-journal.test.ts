import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { assertPlanRoleName, checkApplied, readJournal } from '../../scripts/journal-check.mjs';

/** C2: the plan's fail-closed journal rules, driven case by case without a database. */
const hash = (n: number): string => n.toString(16).padStart(64, '0');
const entries = [0, 1, 2].map((i) => ({
  idx: i,
  tag: `000${i}_m${i}`,
  when: 1000 + i,
  hash: hash(i),
}));
const row = (i: number, when = 1000 + i) => ({ hash: hash(i), created_at: String(when) });

describe('C2: readJournal refuses a malformed journal', () => {
  it('accepts the shipped journal', () => {
    const shipped = JSON.parse(
      readFileSync(join(import.meta.dirname, '../../db/migrations/meta/_journal.json'), 'utf8'),
    );
    expect(readJournal(shipped)).toHaveLength(shipped.entries.length);
  });
  it('refuses a journal without an entries array', () => {
    expect(() => readJournal({})).toThrow('entries is not an array');
  });
  it('refuses an entry whose idx is out of order', () => {
    expect(() => readJournal({ entries: [{ idx: 1, tag: '0000_a', when: 1 }] })).toThrow(
      'idx is 1, expected 0',
    );
  });
  it('refuses a tag that is not NNNN_name', () => {
    expect(() => readJournal({ entries: [{ idx: 0, tag: 'create', when: 1 }] })).toThrow(
      'tag is not NNNN_name',
    );
  });
  it('refuses a when that is not a positive integer', () => {
    expect(() => readJournal({ entries: [{ idx: 0, tag: '0000_a', when: '1' }] })).toThrow(
      'when is not a positive integer',
    );
  });
  it('refuses a duplicate tag', () => {
    expect(() =>
      readJournal({
        entries: [
          { idx: 0, tag: '0000_a', when: 1 },
          { idx: 1, tag: '0000_a', when: 2 },
        ],
      }),
    ).toThrow('duplicate tag');
  });
});

describe('C2: checkApplied is fail closed', () => {
  it('returns the pending tail for an exact prefix', () => {
    expect(checkApplied(entries, [row(0), row(1)]).map((e) => e.tag)).toEqual(['0002_m2']);
  });
  it('returns nothing pending when everything is applied', () => {
    expect(checkApplied(entries, [row(0), row(1), row(2)])).toEqual([]);
  });
  it('refuses an unknown hash', () => {
    expect(() => checkApplied(entries, [{ hash: hash(9), created_at: '1000' }])).toThrow(
      'unknown applied hash',
    );
  });
  it('refuses a gap, which drizzle would silently skip', () => {
    expect(() => checkApplied(entries, [row(0), row(2)])).toThrow(
      'gap in applied migrations: 0001_m1',
    );
  });
  it('refuses an applied set that is not a prefix', () => {
    expect(() => checkApplied(entries, [row(1), row(2)])).toThrow(
      'gap in applied migrations: 0000_m0',
    );
  });
  it('refuses a malformed hash', () => {
    expect(() => checkApplied(entries, [{ hash: 'nope', created_at: '1000' }])).toThrow(
      'malformed applied row',
    );
  });
  it('refuses a created_at that does not match the journal', () => {
    expect(() => checkApplied(entries, [row(0, 999)])).toThrow(
      'has created_at 999, journal says 1000',
    );
  });
  it('refuses a duplicate applied row', () => {
    expect(() => checkApplied(entries, [row(0), row(0)])).toThrow(
      'duplicate applied row for 0000_m0',
    );
  });
});

describe('C2: assertPlanRoleName in production', () => {
  it('refuses any other role in production', () => {
    expect(() => assertPlanRoleName('postgres', 'production')).toThrow(
      'must connect as vproject_plan',
    );
  });
  it('accepts vproject_plan in production, and any role outside production', () => {
    expect(() => assertPlanRoleName('vproject_plan', 'production')).not.toThrow();
    expect(() => assertPlanRoleName('postgres', 'test')).not.toThrow();
    expect(() => assertPlanRoleName('postgres', undefined)).not.toThrow();
  });
});
