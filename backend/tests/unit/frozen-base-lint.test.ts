import { describe, expect, it } from 'vitest';
// @ts-expect-error — plain-JS lint module, no type declarations; exercised behaviourally here.
import { diffFrozen, gatherBase } from '../../scripts/check-frozen-base.mjs';

const MIG = 'backend/db/migrations';
const FIX = 'backend/tests/fixtures/frozen-migrations.json';

const diff = (over: Record<string, unknown> = {}): string[] =>
  diffFrozen({
    basePinned: { '0001_a.sql': 'h1' },
    currentPinned: { '0001_a.sql': 'h1' },
    baseThrough: 29,
    currentThrough: 29,
    changes: [],
    ...over,
  }) as string[];

describe('MR1-5: frozen files and existing fixture entries are immutable', () => {
  it('passes an unchanged tree', () => {
    expect(diff()).toHaveLength(0);
  });

  for (const [status, label] of [
    ['M', 'modified'],
    ['D', 'deleted'],
  ] as const) {
    it(`fails when a frozen migration is ${label}`, () => {
      expect(diff({ changes: [[status, `${MIG}/0001_a.sql`]] })[0]).toContain(
        `frozen migration ${status}`,
      );
    });
  }

  it('fails when a frozen migration is renamed away', () => {
    const changes = [['R100', `${MIG}/0001_a.sql`, `${MIG}/0001_b.sql`]];
    expect(diff({ changes }).length).toBeGreaterThan(0);
  });

  it('allows a newly added migration', () => {
    expect(diff({ changes: [['A', `${MIG}/0031_new.sql`]] })).toHaveLength(0);
  });

  it('fails when an existing fixture hash changes', () => {
    expect(diff({ currentPinned: { '0001_a.sql': 'other' } })[0]).toMatch(/hash changed/);
  });

  it('fails when an existing fixture entry is removed', () => {
    expect(diff({ currentPinned: {} })[0]).toMatch(/entry removed/);
  });

  it('allows adding a fixture entry', () => {
    expect(diff({ currentPinned: { '0001_a.sql': 'h1', '0031_new.sql': 'h2' } })).toHaveLength(0);
  });

  it('fails when the lint exemption boundary is raised', () => {
    expect(diff({ currentThrough: 30 })[0]).toMatch(/lintExemptThrough raised 29 -> 30/);
  });
});

/**
 * MR1-5 must FAIL CLOSED: a missing base or a shallow checkout that cannot be repaired is an error
 * with a clear message, never a skip and never a success exit.
 */
describe('MR1-5: missing base or unrepairable shallow checkout fails closed', () => {
  /** Fake git: stdout per joined args; an absent key throws, as git would. */
  const fakeGit =
    (map: Record<string, string>) =>
    (args: string[]): string => {
      const key = args.join(' ');
      if (!Object.hasOwn(map, key)) throw new Error(`git ${key} failed`);
      return map[key] as string;
    };
  /** A resolvable base, with `over` replacing or removing individual responses. */
  const resolvable = (over: Record<string, string> = {}): Record<string, string> => ({
    'rev-parse --is-shallow-repository': 'false\n',
    'rev-parse --verify --quiet origin/main^{commit}': 'base\n',
    'merge-base base HEAD': 'mb\n',
    [`diff --name-status mb -- ${MIG}`]: '',
    [`show mb:${FIX}`]: JSON.stringify({ pinned: { '0001_a.sql': 'h1' }, lintExemptThrough: 29 }),
    ...over,
  });

  it('throws when the checkout is shallow and cannot be unshallowed', () => {
    const git = fakeGit({ 'rev-parse --is-shallow-repository': 'true\n' });
    expect(() => gatherBase(git, 'origin/main')).toThrow(/shallow/);
  });

  it('repairs a shallow checkout, then proceeds', () => {
    const git = fakeGit(
      resolvable({
        'rev-parse --is-shallow-repository': 'true\n',
        'fetch --unshallow --no-tags origin': '',
      }),
    );
    expect(gatherBase(git, 'origin/main').mergeBase).toBe('mb');
  });

  it('throws when the base ref is missing and cannot be fetched', () => {
    const git = fakeGit({ 'rev-parse --is-shallow-repository': 'false\n' });
    expect(() => gatherBase(git, 'origin/main')).toThrow(/base ref 'origin\/main' is missing/);
  });

  it('throws when there is no merge-base, rather than guessing', () => {
    const map = resolvable();
    delete map['merge-base base HEAD'];
    expect(() => gatherBase(fakeGit(map), 'origin/main')).toThrow(/no merge-base/);
  });

  it('fetches a missing base branch when the remote still has it', () => {
    const map = resolvable({
      'fetch --no-tags origin +refs/heads/main:refs/remotes/origin/main': '',
    });
    delete map['rev-parse --verify --quiet origin/main^{commit}'];
    let fetched = false;
    const inner = fakeGit(map);
    const git = (args: string[]): string => {
      const key = args.join(' ');
      if (key.startsWith('fetch --no-tags origin')) {
        fetched = true;
        return '';
      }
      if (key === 'rev-parse --verify --quiet origin/main^{commit}') {
        if (!fetched) throw new Error('not yet');
        return 'base\n';
      }
      return inner(args);
    };
    expect(gatherBase(git, 'origin/main').mergeBase).toBe('mb');
  });

  /**
   * main may have advanced past this branch. Diffing the base TIP would report migrations someone
   * else added there as deletions, so both the diff and the fixture read must use the merge-base.
   */
  it('reads the diff and fixture at the merge-base, not the base tip', () => {
    const git = fakeGit(
      resolvable({
        'rev-parse --verify --quiet origin/main^{commit}': 'tip\n',
        'merge-base tip HEAD': 'mb\n',
        [`diff --name-status mb -- ${MIG}`]: `M\t${MIG}/0001_a.sql\n`,
      }),
    );
    const result = gatherBase(git, 'origin/main');
    expect(result.mergeBase).toBe('mb');
    expect(result.changes).toEqual([['M', `${MIG}/0001_a.sql`]]);
    expect(result.baseFixture.pinned).toEqual({ '0001_a.sql': 'h1' });
  });

  it('treats a fixture absent in the base as new, not as a failure', () => {
    const map = resolvable();
    delete map[`show mb:${FIX}`];
    expect(gatherBase(fakeGit(map), 'origin/main').baseFixture).toBeNull();
  });
});
