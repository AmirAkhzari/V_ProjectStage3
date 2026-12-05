import { describe, expect, it } from 'vitest';
// @ts-expect-error — plain-JS lint module, no type declarations; exercised behaviourally here.
import { diffFrozen, gatherBase } from '../../scripts/check-frozen-base.mjs';
// @ts-expect-error — plain-JS lint module, no type declarations; exercised behaviourally here.
import { GUARD_FILES, resolveBaseRef } from '../../scripts/check-frozen-base.mjs';

const MIG = 'backend/db/migrations';
const FIX = 'backend/tests/fixtures/frozen-migrations.json';
const SCRIPT = 'backend/scripts/check-frozen-base.mjs';
const REFSPEC = '+refs/heads/main:refs/remotes/origin/main';

interface Diff {
  frozen: string[];
  guards: string[];
  conflict: boolean;
}
const diff = (over: Record<string, unknown> = {}): Diff =>
  diffFrozen({
    basePinned: { '0001_a.sql': 'h1' },
    currentPinned: { '0001_a.sql': 'h1' },
    baseThrough: 29,
    currentThrough: 29,
    changes: [],
    ...over,
  }) as Diff;

describe('MR1-5: frozen files and existing fixture entries are immutable', () => {
  it('passes an unchanged tree', () => {
    expect(diff().frozen).toHaveLength(0);
  });

  for (const status of ['M', 'D', 'R100'] as const) {
    it(`fails when a frozen migration is ${status}`, () => {
      expect(diff({ changes: [[status, `${MIG}/0001_a.sql`]] }).frozen.length).toBeGreaterThan(0);
    });
  }

  it('allows a newly added migration', () => {
    expect(diff({ changes: [['A', `${MIG}/0031_new.sql`]] }).frozen).toHaveLength(0);
  });

  it('fails when an existing fixture hash changes', () => {
    expect(diff({ currentPinned: { '0001_a.sql': 'other' } }).frozen[0]).toMatch(/hash changed/);
  });

  it('fails when an existing fixture entry is removed', () => {
    expect(diff({ currentPinned: {} }).frozen[0]).toMatch(/entry removed/);
  });

  it('allows adding a fixture entry', () => {
    const currentPinned = { '0001_a.sql': 'h1', '0031_new.sql': 'h2' };
    expect(diff({ currentPinned }).frozen).toHaveLength(0);
  });

  it('fails when the lint exemption boundary is raised', () => {
    expect(diff({ currentThrough: 30 }).frozen[0]).toMatch(/lintExemptThrough raised 29 -> 30/);
  });
});

/** The guard protects itself: a change is loud, and fatal if the frozen set changed too. */
describe('MR1-5: the freeze guard is itself protected', () => {
  it('protects the checker, its test, its fixture, the allowlist and package.json', () => {
    expect(GUARD_FILES).toEqual(
      expect.arrayContaining([
        SCRIPT,
        'backend/tests/unit/frozen-base-lint.test.ts',
        FIX,
        'backend/package.json',
        'backend/scripts/sql-guard-allowlist.json',
      ]),
    );
  });

  for (const file of GUARD_FILES as string[]) {
    it(`reports GUARD-CHANGED for ${file}, allowed on its own`, () => {
      const r = diff({ changes: [['M', file]] });
      expect(r.guards).toEqual([file]);
      expect(r.frozen).toHaveLength(0);
      expect(r.conflict).toBe(false);
    });
  }

  it('fails when the guard changes in the same diff as a frozen migration', () => {
    const r = diff({
      changes: [
        ['M', SCRIPT],
        ['M', `${MIG}/0001_a.sql`],
      ],
    });
    expect(r.guards).toEqual([SCRIPT]);
    expect(r.conflict).toBe(true);
  });

  it('fails when the guard changes alongside a re-pin', () => {
    const r = diff({
      changes: [['M', 'backend/package.json']],
      currentPinned: { '0001_a.sql': 're-pinned' },
    });
    expect(r.conflict).toBe(true);
  });

  it('does not treat an unrelated source file as a guard change', () => {
    expect(diff({ changes: [['M', 'backend/src/platform/db/migrate.ts']] }).guards).toHaveLength(0);
  });
});

describe('MR1-5: base is GITHUB_BASE_REF on PRs, origin/main on push', () => {
  const resolve = (env: Record<string, string>, argv: string[] = []) =>
    resolveBaseRef(argv, env) as { ref: string; optOut: boolean };

  it('uses origin/<GITHUB_BASE_REF> on a pull_request', () => {
    const env = { CI: 'true', GITHUB_EVENT_NAME: 'pull_request', GITHUB_BASE_REF: 'release' };
    expect(resolve(env)).toEqual({ ref: 'origin/release', optOut: false });
  });

  it('uses origin/main on a push, ignoring GITHUB_BASE_REF', () => {
    expect(resolve({ CI: 'true', GITHUB_EVENT_NAME: 'push', GITHUB_BASE_REF: 'evil' }).ref).toBe(
      'origin/main',
    );
  });

  it('FAILS on a pull_request with no GITHUB_BASE_REF', () => {
    expect(() => resolve({ CI: 'true', GITHUB_EVENT_NAME: 'pull_request' })).toThrow(
      /GITHUB_BASE_REF is missing/,
    );
  });

  for (const [label, argv, env] of [
    ['--base', ['--base', 'origin/evil'], {}],
    ['FROZEN_BASE_REF', [], { FROZEN_BASE_REF: 'origin/evil' }],
  ] as [string, string[], Record<string, string>][]) {
    it(`refuses the ${label} opt-out when CI=true, allows it locally flagged`, () => {
      expect(() => resolve({ CI: 'true', GITHUB_EVENT_NAME: 'push', ...env }, argv)).toThrow(
        /opt-out is refused when CI=true/,
      );
      expect(resolve(env, argv)).toEqual({ ref: 'origin/evil', optOut: true });
    });
  }
});

/** FAIL CLOSED: no skip on a missing base, a failed fetch, or history that stays too shallow. */
describe('MR1-5: fetch and depth handling fail closed', () => {
  /** Prefix-matched fake git; an override of '' makes that command report nothing (i.e. fail). */
  const fakeGit = (over: Record<string, string> = {}, calls?: string[]) => {
    const table: Record<string, string> = {
      'rev-parse --is-shallow-repository': 'false',
      'rev-parse --verify': 'base',
      'merge-base': 'mb',
      'diff --name-status': '',
      [`show mb:${FIX}`]: '{"pinned":{"0001_a.sql":"h1"},"lintExemptThrough":29}',
      ...over,
    };
    return (args: string[]): string => {
      const key = args.join(' ');
      calls?.push(key);
      for (const [prefix, value] of Object.entries(table)) {
        if (key.startsWith(prefix)) {
          if (value === '' && !prefix.startsWith('diff')) throw new Error(`git ${key} failed`);
          return `${value}\n`;
        }
      }
      throw new Error(`git ${key} failed`);
    };
  };

  it('does not fetch when history is already complete', () => {
    const calls: string[] = [];
    expect(gatherBase(fakeGit({}, calls), 'origin/main').mergeBase).toBe('mb');
    expect(calls.filter((c) => c.startsWith('fetch'))).toHaveLength(0);
  });

  it('fetches the base by explicit refspec and deepens HEAD on a shallow checkout', () => {
    const calls: string[] = [];
    const git = fakeGit(
      {
        'rev-parse --is-shallow-repository': 'true',
        [`fetch --no-tags --depth=64 origin ${REFSPEC}`]: 'ok',
        'fetch --no-tags --deepen=64': 'ok',
      },
      calls,
    );
    expect(gatherBase(git, 'origin/main').mergeBase).toBe('mb');
    expect(calls).toContain(`fetch --no-tags --depth=64 origin ${REFSPEC}`);
    expect(calls).toContain('fetch --no-tags --deepen=64');
  });

  it('FAILS when the fetch fails, so the base never resolves', () => {
    const git = fakeGit({ 'rev-parse --is-shallow-repository': 'true', 'rev-parse --verify': '' });
    expect(() => gatherBase(git, 'origin/main')).toThrow(/fetching base .* failed/);
  });

  it('FAILS when history stays too shallow to find a merge-base', () => {
    const over: Record<string, string> = {
      'rev-parse --is-shallow-repository': 'true',
      'merge-base': '',
    };
    for (const d of [64, 256, 1024]) {
      over[`fetch --no-tags --depth=${d} origin ${REFSPEC}`] = 'ok';
      over[`fetch --no-tags --deepen=${d}`] = 'ok';
    }
    expect(() => gatherBase(fakeGit(over), 'origin/main')).toThrow(/history too shallow/);
  });

  it('FAILS on a complete checkout whose base ref is absent', () => {
    expect(() => gatherBase(fakeGit({ 'rev-parse --verify': '' }), 'origin/main')).toThrow(
      /history too shallow/,
    );
  });

  /** main may have advanced; diffing the tip would report its new migrations as deletions here. */
  it('reads the diff and fixture at the merge-base, not the base tip', () => {
    const git = fakeGit({
      'rev-parse --verify': 'tip',
      'merge-base tip HEAD': 'mb',
      'diff --name-status': `M\t${MIG}/0001_a.sql`,
    });
    const r = gatherBase(git, 'origin/main');
    expect(r.mergeBase).toBe('mb');
    expect(r.changes).toEqual([['M', `${MIG}/0001_a.sql`]]);
    expect(r.baseFixture.pinned).toEqual({ '0001_a.sql': 'h1' });
  });

  it('treats a fixture absent in the base as new, not as a failure', () => {
    const git = fakeGit({ [`show mb:${FIX}`]: '' });
    expect(gatherBase(git, 'origin/main').baseFixture).toBeNull();
  });
});
