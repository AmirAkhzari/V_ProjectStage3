#!/usr/bin/env node
/**
 * MR1-5: diff frozen migrations and the pin fixture against the base, inside `pnpm lint` so it runs
 * in the existing typecheck-lint-test job (no workflow edit, no new job).
 *
 * Base: GITHUB_BASE_REF on a pull_request, origin/main on push. `--base` / FROZEN_BASE_REF is an
 * explicit LOCAL opt-out, refused when CI=true.
 *
 * Depth-1: actions/checkout defaults to fetch-depth 1, so the base ref is absent AND HEAD has no
 * visible ancestry. The script fetches the base by explicit refspec at increasing depth and deepens
 * HEAD, then compares against the MERGE-BASE (main may have advanced). A missing env var, a failed
 * fetch, or history still too shallow FAILS — never a skip, never exit 0.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = new URL('../..', import.meta.url).pathname;
const MIGRATIONS = 'backend/db/migrations';
const FIXTURE = 'backend/tests/fixtures/frozen-migrations.json';
/** The guard protects itself: changing it is loud, and fatal alongside a frozen-set edit. */
export const GUARD_FILES = [
  'backend/scripts/check-frozen-base.mjs',
  'backend/scripts/sql-guard-allowlist.json',
  'backend/tests/unit/frozen-base-lint.test.ts',
  FIXTURE,
  'backend/package.json',
];
const DEPTHS = [64, 256, 1024];

/** Pure comparison, unit-testable without a repository. */
export function diffFrozen({ basePinned, currentPinned, baseThrough, currentThrough, changes }) {
  const frozen = [];
  for (const [status, ...paths] of changes) {
    if (status.startsWith('A')) continue; // a rename removes the old path, so it is not an add
    for (const p of paths) if (p.endsWith('.sql')) frozen.push(`frozen migration ${status} ${p}`);
  }
  for (const [name, hash] of Object.entries(basePinned ?? {})) {
    if (!Object.hasOwn(currentPinned ?? {}, name)) frozen.push(`fixture entry removed: ${name}`);
    else if (currentPinned[name] !== hash) frozen.push(`fixture hash changed: ${name}`);
  }
  if (baseThrough !== undefined && currentThrough > baseThrough) {
    frozen.push(`lintExemptThrough raised ${baseThrough} -> ${currentThrough}`);
  }
  const guards = [
    ...new Set(changes.flatMap(([, ...p]) => p).filter((p) => GUARD_FILES.includes(p))),
  ];
  return { frozen, guards, conflict: guards.length > 0 && frozen.length > 0 };
}

/** Base selection. Throws rather than guessing; opt-outs are refused in CI. */
export function resolveBaseRef(argv, env) {
  const i = argv.indexOf('--base');
  const optOut = (i !== -1 && argv[i + 1]) || env['FROZEN_BASE_REF'] || '';
  if (env['CI'] === 'true') {
    if (optOut) throw new Error('a local base opt-out is refused when CI=true');
    if (env['GITHUB_EVENT_NAME'] !== 'pull_request') return { ref: 'origin/main', optOut: false };
    if (!env['GITHUB_BASE_REF']) {
      throw new Error(
        'GITHUB_BASE_REF is missing on a pull_request event; cannot determine the base',
      );
    }
    return { ref: `origin/${env['GITHUB_BASE_REF']}`, optOut: false };
  }
  if (optOut) return { ref: optOut, optOut: true };
  const ref = env['GITHUB_BASE_REF'] ? `origin/${env['GITHUB_BASE_REF']}` : 'origin/main';
  return { ref, optOut: false };
}

const attempt = (git, args) => {
  try {
    return git(args).trim();
  } catch {
    return '';
  }
};
/** Success is "did not throw": a fetch writes to stderr and leaves stdout empty. */
const ok = (git, args) => {
  try {
    git(args);
    return true;
  } catch {
    return false;
  }
};

/** Fetch the base and HEAD's ancestry until a merge-base is visible, or fail. */
export function gatherBase(git, baseRef) {
  const branch = baseRef.replace(/^origin\//, '');
  const shallow = attempt(git, ['rev-parse', '--is-shallow-repository']) === 'true';
  let fetched = false;
  let mergeBase = '';
  for (const depth of shallow ? DEPTHS : [0]) {
    if (depth > 0) {
      // An explicit refspec is required: a single-branch checkout has no refs/remotes/origin/<base>,
      // and a bare `fetch origin <branch>` only writes FETCH_HEAD.
      fetched =
        ok(git, [
          'fetch',
          '--no-tags',
          `--depth=${depth}`,
          'origin',
          `+refs/heads/${branch}:refs/remotes/origin/${branch}`,
        ]) || fetched;
      // HEAD's own ancestry is depth 1 too, so the merge-base stays invisible until it is deepened.
      attempt(git, ['fetch', '--no-tags', `--deepen=${depth}`]);
    }
    const sha = attempt(git, ['rev-parse', '--verify', '--quiet', `${baseRef}^{commit}`]);
    if (sha) mergeBase = attempt(git, ['merge-base', sha, 'HEAD']);
    if (mergeBase) break;
  }
  if (!mergeBase) {
    throw new Error(
      shallow && !fetched
        ? `fetching base '${baseRef}' failed; the freeze cannot be verified`
        : `history too shallow to find a merge-base with '${baseRef}' after depth ${DEPTHS.join('/')}; refusing to skip`,
    );
  }
  const changes = git(['diff', '--name-status', mergeBase, '--', MIGRATIONS, ...GUARD_FILES])
    .split('\n')
    .filter(Boolean)
    .map((l) => l.split('\t'));
  const raw = attempt(git, ['show', `${mergeBase}:${FIXTURE}`]);
  return { mergeBase, changes, baseFixture: raw ? JSON.parse(raw) : null };
}

if (process.argv[1] && import.meta.url === `file://${process.argv[1]}`) {
  const git = (args) => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', stdio: 'pipe' });
  const env = process.env;
  // Echo to stdout and, in CI, as a check-run annotation so the line is readable from the PR run.
  const emit = (line, level = 'notice') => {
    process.stdout.write(`${line}\n`);
    if (env['GITHUB_ACTIONS'] === 'true') {
      process.stdout.write(`::${level} title=frozen-base::${line}\n`);
    }
  };
  try {
    const { ref, optOut } = resolveBaseRef(process.argv.slice(2), env);
    if (optOut) emit(`LOCAL-OPT-OUT: base overridden to ${ref}; not permitted in CI`, 'warning');
    const { mergeBase, changes, baseFixture } = gatherBase(git, ref);
    const current = JSON.parse(readFileSync(join(ROOT, FIXTURE), 'utf8'));
    const { frozen, guards, conflict } = diffFrozen({
      basePinned: baseFixture?.pinned,
      currentPinned: current.pinned,
      baseThrough: baseFixture?.lintExemptThrough,
      currentThrough: current.lintExemptThrough,
      changes,
    });
    for (const g of guards) emit(`GUARD-CHANGED: ${g} (freeze guard modified)`, 'warning');
    if (frozen.length > 0) {
      throw new Error(
        (conflict
          ? 'the freeze guard changed in the same diff as the frozen set'
          : 'frozen migrations and existing fixture entries are immutable') +
          `:\n  - ${frozen.join('\n  - ')}`,
      );
    }
    const files = changes.map((c) => c[c.length - 1]);
    emit(
      `frozen base check ok (base ${ref} @ ${mergeBase}, ${files.length} file(s) compared: ` +
        `${files.join(', ') || 'none'}, ${Object.keys(current.pinned).length} pinned, exempt<=${current.lintExemptThrough})`,
    );
  } catch (error) {
    process.stderr.write(`frozen base check FAILED: ${error.message}\n`);
    process.exit(1);
  }
}
