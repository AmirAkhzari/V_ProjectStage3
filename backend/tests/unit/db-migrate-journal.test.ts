import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  assertNoSessionOptions,
  assertPlanIdentity,
  checkApplied,
  readJournal,
} from '../../scripts/journal-check.mjs';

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

describe('C2: readJournal requires when to strictly increase (A-36-1)', () => {
  const shipped = (): { entries: Array<Record<string, unknown>> } =>
    JSON.parse(
      readFileSync(join(import.meta.dirname, '../../db/migrations/meta/_journal.json'), 'utf8'),
    );
  it('refuses a when that goes backwards: 0030.when < 0029.when (drizzle would skip 0030)', () => {
    const journal = shipped();
    const at = (tag: string) => {
      const e = journal.entries.find((x) => x['tag'] === tag);
      if (!e) throw new Error(`no ${tag} in the shipped journal`);
      return e;
    };
    const m29 = at(
      journal.entries.find((x) => String(x['tag']).startsWith('0029_'))!['tag'] as string,
    );
    const m30 = at(
      journal.entries.find((x) => String(x['tag']).startsWith('0030_'))!['tag'] as string,
    );
    expect(m30['idx']).toBe(30);
    m30['when'] = (m29['when'] as number) - 1;
    expect(() => readJournal(journal)).toThrow(/entry 30 \(0030_.*is not after/);
  });
  it('refuses a when equal to the previous one', () => {
    expect(() =>
      readJournal({
        entries: [
          { idx: 0, tag: '0000_a', when: 5 },
          { idx: 1, tag: '0001_b', when: 5 },
        ],
      }),
    ).toThrow('is not after');
  });
  it('accepts strictly increasing whens', () => {
    expect(
      readJournal({
        entries: [
          { idx: 0, tag: '0000_a', when: 5 },
          { idx: 1, tag: '0001_b', when: 6 },
        ],
      }),
    ).toHaveLength(2);
  });
});

describe('C2-7: readJournal on an empty journal', () => {
  it('refuses a journal with an empty entries array (nothing to compare, so not a valid checkout)', () => {
    expect(() => readJournal({ entries: [] })).toThrow('malformed journal: no entries');
  });
});

describe('C2: assertPlanIdentity in production (A-36-4 / C2-3)', () => {
  const ok = {
    nodeEnv: 'production',
    urlUser: 'vproject_plan',
    sessionUser: 'vproject_plan',
    currentUser: 'vproject_plan',
  };
  it('accepts vproject_plan on all three names', () => {
    expect(() => assertPlanIdentity(ok)).not.toThrow();
  });
  it('refuses a login whose session_user is not the plan role (options -c role=vproject_plan case)', () => {
    expect(() =>
      assertPlanIdentity({
        ...ok,
        urlUser: 'reader',
        sessionUser: 'reader',
        currentUser: 'vproject_plan',
      }),
    ).toThrow(/session_user is reader/);
  });
  it('refuses a current_user that is not the plan role', () => {
    expect(() => assertPlanIdentity({ ...ok, currentUser: 'postgres' })).toThrow(
      /current_user is postgres/,
    );
  });
  it('refuses a URL user that is not the plan role', () => {
    expect(() => assertPlanIdentity({ ...ok, urlUser: 'reader' })).toThrow(/URL user is reader/);
  });
  it('checks every name, so a mismatch is reported with all the differing names', () => {
    expect(() =>
      assertPlanIdentity({
        nodeEnv: 'production',
        urlUser: 'a',
        sessionUser: 'b',
        currentUser: 'c',
      }),
    ).toThrow(/URL user is a, session_user is b, current_user is c/);
  });
  it('does not apply outside production', () => {
    expect(() =>
      assertPlanIdentity({
        nodeEnv: 'test',
        urlUser: 'postgres',
        sessionUser: 'postgres',
        currentUser: 'postgres',
      }),
    ).not.toThrow();
    expect(() =>
      assertPlanIdentity({ nodeEnv: undefined, urlUser: 'x', sessionUser: 'x', currentUser: 'x' }),
    ).not.toThrow();
  });
});

describe('C2: assertNoSessionOptions refuses the options parameter (A-36-4 / C2-3)', () => {
  it('refuses options=-c role=vproject_plan, in any letter case', () => {
    expect(() =>
      assertNoSessionOptions(
        new URL('postgres://reader:x@h/db?sslmode=require&options=-c%20role%3Dvproject_plan'),
      ),
    ).toThrow('must not carry an options parameter');
    expect(() => assertNoSessionOptions(new URL('postgres://r@h/db?OPTIONS=x'))).toThrow(
      'options parameter',
    );
  });
  it('accepts a URL without options', () => {
    expect(() =>
      assertNoSessionOptions(new URL('postgres://r@h/db?sslmode=require')),
    ).not.toThrow();
  });
});
