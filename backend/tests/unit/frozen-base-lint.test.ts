import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
// @ts-expect-error — plain-JS lint module, no type declarations; exercised behaviourally here.
import { diffFrozen, gatherBase, readCurrentFixture } from '../../scripts/check-frozen-base.mjs';
// @ts-expect-error — plain-JS lint module, no type declarations; exercised behaviourally here.
import { authoritativeCheck, parseLsTreeZ } from '../../scripts/check-frozen-base.mjs';
// @ts-expect-error — plain-JS lint module, no type declarations; exercised behaviourally here.
import { FAIL_ON_CHANGE, parseNameStatusZ } from '../../scripts/check-frozen-base.mjs';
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
  /** F-4 / L-32-2: everything that can weaken the freeze is a tripwire, including CI and the journal. */
  it('protects the guard, the lint rules, the immutability test, CI config and the journal', () => {
    expect(GUARD_FILES).toEqual(
      expect.arrayContaining([
        SCRIPT,
        'backend/scripts/check-sql-guards.mjs',
        'backend/scripts/sql-guard-classify.mjs',
        'backend/scripts/sql-guard-allowlist.json',
        'backend/tests/unit/frozen-base-lint.test.ts',
        'backend/tests/unit/sql-guard-lint.test.ts',
        'backend/tests/unit/migration-immutability.test.ts',
        'backend/vitest.config.ts',
        'backend/db/migrations/meta/_journal.json',
        '.github/workflows/backend-ci.yml',
        FIX,
        'backend/package.json',
        '.github/workflows/frozen-guard.yml',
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

/** L-32-2: a missing or malformed current fixture must fail closed, never unfreeze the set. */
describe('MR1-5: the current pin fixture is required', () => {
  it('reads a well-formed fixture', async () => {
    const root = await mkdtemp(join(tmpdir(), 'pinfix-'));
    try {
      await mkdir(join(root, 'backend/tests/fixtures'), { recursive: true });
      await writeFile(
        join(root, FIX),
        JSON.stringify({ pinned: { '0000_a.sql': 'h' }, lintExemptThrough: 29 }),
      );
      expect(readCurrentFixture(root).lintExemptThrough).toBe(29);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('refuses a missing fixture rather than treating it as an empty pin set', async () => {
    const root = await mkdtemp(join(tmpdir(), 'pinfix-'));
    try {
      expect(() => readCurrentFixture(root)).toThrow(/cannot read the pin fixture/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('refuses a fixture with no pinned map, and one that is not valid JSON', async () => {
    const root = await mkdtemp(join(tmpdir(), 'pinfix-'));
    try {
      await mkdir(join(root, 'backend/tests/fixtures'), { recursive: true });
      await writeFile(join(root, FIX), '{"lintExemptThrough": 29}');
      expect(() => readCurrentFixture(root)).toThrow(/no pinned map/);
      await writeFile(join(root, FIX), '{ broken');
      expect(() => readCurrentFixture(root)).toThrow(/cannot read the pin fixture/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------------------------
// frozen-guard job: the AUTHORITATIVE check, run from the base copy against real git objects.
// ---------------------------------------------------------------------------------------------
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const SQL0030 = 'select 1;\n';
const CI = 'name: ci\non: push\njobs:\n  test:\n    name: test\n    runs-on: x\n';
const RUNTIME_CI = 'name: other\non: push\njobs:\n  b:\n    runs-on: x\n';

interface Fixture {
  pinned: Record<string, string>;
  lintExemptThrough: number;
}
type Files = Record<string, string | Buffer>;

function git(cwd: string, args: string[]): string {
  return execFileSync(
    'git',
    ['-c', 'core.hooksPath=/dev/null', '-c', 'user.name=t', '-c', 'user.email=t@t', ...args],
    { cwd, encoding: 'utf8', stdio: 'pipe' },
  ).trim();
}

/** A base commit on main, then a PR head commit with `headFiles` applied on top. */
async function repoWith(
  baseFiles: Files,
  headFiles: Files,
  remove: string[] = [],
  extra?: (dir: string) => void,
): Promise<{ dir: string; base: string; head: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'frozen-guard-'));
  dirs.push(dir);
  git(dir, ['init', '-q', '-b', 'main']);
  const write = async (files: Files) => {
    for (const [path, body] of Object.entries(files)) {
      await mkdir(join(dir, path, '..'), { recursive: true });
      await writeFile(join(dir, path), body);
    }
  };
  await write(baseFiles);
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', 'base']);
  const base = git(dir, ['rev-parse', 'HEAD']);
  git(dir, ['checkout', '-q', '-b', 'pr']);
  await write(headFiles);
  for (const path of remove) git(dir, ['rm', '-q', path]);
  git(dir, ['add', '-A']);
  // After `add -A`: a gitlink with no worktree path would otherwise be dropped as a deletion.
  extra?.(dir);
  git(dir, ['commit', '-q', '--allow-empty', '-m', 'head']);
  return { dir, base, head: git(dir, ['rev-parse', 'HEAD']) };
}
const dirs: string[] = [];
afterAll(async () => {
  for (const d of dirs) await rm(d, { recursive: true, force: true });
});

const MIG30 = `${MIG}/0030_x.sql`;
const pinnedFixture = (overrides: Partial<Fixture> = {}, hash = sha(SQL0030)): string =>
  JSON.stringify({ lintExemptThrough: 29, pinned: { '0030_x.sql': hash }, ...overrides }, null, 2);
const BASE: Files = {
  [MIG30]: SQL0030,
  [FIX]: pinnedFixture(),
  '.github/workflows/backend-ci.yml': CI,
  '.github/workflows/db-migrate.yml': RUNTIME_CI,
};

interface Run {
  ok: boolean;
  error: string;
  lines: string[];
}
function run(
  repo: { dir: string; base: string; head: string },
  over: Record<string, string> = {},
  event: 'pull_request_target' | 'push' = 'pull_request_target',
): Run {
  const lines: string[] = [];
  const env = {
    GITHUB_EVENT_NAME: event,
    FG_BASE_REF: 'main',
    FG_BASE_SHA: repo.base,
    FG_HEAD_SHA: repo.head,
    ...over,
  };
  try {
    authoritativeCheck({
      git: (args: string[]) => git(repo.dir, args),
      gitBytes: (args: string[]) =>
        execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
          cwd: repo.dir,
          stdio: 'pipe',
        }),
      env,
      emit: (line: string) => lines.push(line),
    });
    return { ok: true, error: '', lines };
  } catch (error) {
    return { ok: false, error: (error as Error).message, lines };
  }
}

describe('frozen-guard: parsers treat paths as data', () => {
  it('parses a name-status -z record whose path contains spaces', () => {
    expect(parseNameStatusZ('M\0backend/db/migrations/a b.sql\0A\0x.sql\0')).toEqual([
      ['M', 'backend/db/migrations/a b.sql'],
      ['A', 'x.sql'],
    ]);
  });
  it('parses ls-tree -z entries into path -> mode/type/oid', () => {
    const map = parseLsTreeZ('100644 blob abc\tbackend/x y.sql\u0000160000 commit def\tvendor/m\0');
    expect(map.get('backend/x y.sql')).toEqual({ mode: '100644', type: 'blob', oid: 'abc' });
    expect(map.get('vendor/m')?.mode).toBe('160000');
  });
  it('protects the workflow, the checker and the journal', () => {
    expect(FAIL_ON_CHANGE).toEqual(
      expect.arrayContaining([
        '.github/workflows/frozen-guard.yml',
        'backend/scripts/check-frozen-base.mjs',
        FIX,
        '.github/workflows/backend-ci.yml',
        'backend/db/migrations/meta/_journal.json',
      ]),
    );
  });
});

describe('frozen-guard: authoritative base-copy check', () => {
  it('passes a PR that only adds a new migration and touches nothing frozen', async () => {
    const r = run(await repoWith(BASE, { [`${MIG}/0031_new.sql`]: 'select 2;\n' }));
    expect(r.error).toBe('');
    expect(r.ok).toBe(true);
  });

  it('logs the base sha, the merge-base sha and the guard script sha256', async () => {
    const repo = await repoWith(BASE, { [`${MIG}/0031_new.sql`]: 'select 2;\n' });
    const r = run(repo);
    expect(r.lines).toEqual(
      expect.arrayContaining([
        `frozen-guard: base sha ${repo.base}`,
        `frozen-guard: merge-base sha ${repo.base}`,
        expect.stringMatching(/^frozen-guard: guard script sha256 [0-9a-f]{64}$/),
      ]),
    );
  });

  it('fails when a frozen migration is edited, even with the fixture left alone', async () => {
    const r = run(await repoWith(BASE, { [MIG30]: 'select 99;\n' }));
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/frozen migration M|head tree blob does not match/);
  });

  it('fails when a frozen migration is deleted', async () => {
    const r = run(await repoWith(BASE, {}, [MIG30]));
    expect(r.ok).toBe(false);
  });

  it('fails on a re-pin: the fixture hash changes', async () => {
    const r = run(await repoWith(BASE, { [FIX]: pinnedFixture({}, sha('other')) }));
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/protected control changed: .*frozen-migrations\.json/);
  });

  it('fails when the base fixture is missing, rather than skipping the check', async () => {
    const { [FIX]: _dropped, ...rest } = BASE;
    const r = run(await repoWith(rest, { [`${MIG}/0031_new.sql`]: 'x' }));
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/base pin fixture .* is missing or unreadable/);
  });

  it('fails when the base pin does not match the frozen bytes in the head tree (T-4)', async () => {
    const r = run(await repoWith({ ...BASE, [FIX]: pinnedFixture({}, sha('wrong')) }, {}));
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/head tree blob does not match the base pin: 0030_x\.sql/);
  });

  it('fails on a change to the workflow, the checker or backend-ci.yml (T-2)', async () => {
    for (const path of [
      '.github/workflows/frozen-guard.yml',
      'backend/scripts/check-frozen-base.mjs',
      '.github/workflows/backend-ci.yml',
      'backend/db/migrations/meta/_journal.json',
    ]) {
      const r = run(await repoWith(BASE, { [path]: 'changed\n' }));
      expect(r.ok, path).toBe(false);
      expect(r.error, path).toContain(`protected control changed: ${path}`);
    }
  });

  it('only warns (GUARD-CHANGED) for another workflow, and still passes', async () => {
    const r = run(await repoWith(BASE, { '.github/workflows/db-migrate.yml': 'name: changed\n' }));
    expect(r.ok).toBe(true);
    expect(r.lines).toContain(
      'GUARD-CHANGED: .github/workflows/db-migrate.yml (freeze guard modified)',
    );
  });

  it('fails when another workflow defines a job or check named frozen-guard (T-1)', async () => {
    const spoof = 'name: spoof\non: push\njobs:\n  frozen-guard:\n    runs-on: x\n';
    const r = run(await repoWith(BASE, { '.github/workflows/zz.yml': spoof }));
    expect(r.ok).toBe(false);
    expect(r.error).toContain('.github/workflows/zz.yml defines a job or check named frozen-guard');
  });

  it('fails on a submodule anywhere in the head tree (no submodules)', async () => {
    const r = run(
      await repoWith(BASE, {}, [], (dir) =>
        git(dir, ['update-index', '--add', '--cacheinfo', `160000,${'a'.repeat(40)},vendor/m`]),
      ),
    );
    expect(r.ok).toBe(false);
    expect(r.error).toContain('submodule (gitlink) not permitted: vendor/m');
  });

  it('fails for a PR whose base is not main', async () => {
    const repo = await repoWith(BASE, {});
    expect(run(repo, { FG_BASE_REF: 'release' }).error).toBe('base ref must be main');
  });

  it('fails closed on a zero or malformed sha, and on a commit that is not present', async () => {
    const repo = await repoWith(BASE, {});
    expect(run(repo, { FG_BASE_SHA: '0'.repeat(40) }).error).toMatch(/zero sha/);
    expect(run(repo, { FG_HEAD_SHA: 'not-a-sha' }).error).toMatch(/malformed/);
    expect(run(repo, { FG_HEAD_SHA: 'b'.repeat(40) }).error).toMatch(/not in the object store/);
  });

  it('fails on a shallow clone instead of guessing a merge-base', async () => {
    const repo = await repoWith(BASE, { [`${MIG}/0031_new.sql`]: 'x' });
    const clone = await mkdtemp(join(tmpdir(), 'frozen-guard-clone-'));
    dirs.push(clone);
    execFileSync('git', ['clone', '-q', '--depth', '1', `file://${repo.dir}`, clone], {
      stdio: 'pipe',
    });
    const r = run({ dir: clone, base: repo.base, head: repo.head });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/shallow history/);
  });

  it('on push to main compares before..after and needs no merge-base', async () => {
    const repo = await repoWith(BASE, { [MIG30]: 'select 99;\n' });
    const r = run(repo, {}, 'push');
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/frozen-guard FAILED/);
  });

  it('on push to main FAILS on a zero "before" (new or deleted ref)', async () => {
    const repo = await repoWith(BASE, {});
    expect(run(repo, { FG_BASE_SHA: '0'.repeat(40) }, 'push').error).toMatch(/zero sha/);
  });
});
