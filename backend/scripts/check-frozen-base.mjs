#!/usr/bin/env node
/**
 * MR1-5: diff frozen migrations and the pin fixture against the PR base, inside `pnpm lint` so it
 * runs in the existing typecheck-lint-test job (no workflow edit, no new job).
 *
 * FAIL CLOSED: a missing base ref, an unrepairable shallow checkout or an absent merge-base is an
 * ERROR, never a skip — a checkout that cannot prove the freeze is intact must not report success.
 * Adding a migration or fixture entry is allowed; modifying, deleting or renaming one is not, and
 * lintExemptThrough may not rise.
 *
 * Usage: node scripts/check-frozen-base.mjs [--base <ref>]
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = new URL('../..', import.meta.url).pathname; // repo root
const MIGRATIONS = 'backend/db/migrations';
const FIXTURE = 'backend/tests/fixtures/frozen-migrations.json';

/** Pure comparison, unit-testable without a repository. */
export function diffFrozen({ basePinned, currentPinned, baseThrough, currentThrough, changes }) {
  const problems = [];
  for (const [status, ...paths] of changes) {
    if (status.startsWith('A')) continue; // a rename removes the old path, so it is not an add
    for (const p of paths) {
      if (p.endsWith('.sql')) problems.push(`frozen migration ${status} ${p}`);
    }
  }
  for (const [name, hash] of Object.entries(basePinned ?? {})) {
    if (!Object.hasOwn(currentPinned ?? {}, name)) problems.push(`fixture entry removed: ${name}`);
    else if (currentPinned[name] !== hash) problems.push(`fixture hash changed: ${name}`);
  }
  if (baseThrough !== undefined && currentThrough > baseThrough) {
    problems.push(`lintExemptThrough raised ${baseThrough} -> ${currentThrough}`);
  }
  return problems;
}

const attempt = (git, args) => {
  try {
    return git(args).trim();
  } catch {
    return '';
  }
};

/** Success is "did not throw" — a fetch writes to stderr and leaves stdout empty. */
const succeeds = (git, args) => {
  try {
    git(args);
    return true;
  } catch {
    return false;
  }
};

/**
 * Resolve the base, or throw. actions/checkout defaults to fetch-depth 1, so CI is shallow and
 * `origin/main` is absent: repair the checkout (unshallow, then fetch the base) before giving up.
 * The merge-base, not the base tip, is the comparison point — main may have advanced.
 */
export function gatherBase(git, baseRef) {
  if (attempt(git, ['rev-parse', '--is-shallow-repository']) === 'true') {
    if (!succeeds(git, ['fetch', '--unshallow', '--no-tags', 'origin'])) {
      throw new Error(
        'checkout is shallow and could not be unshallowed, so the freeze cannot be verified against the base',
      );
    }
  }
  let baseSha = attempt(git, ['rev-parse', '--verify', '--quiet', `${baseRef}^{commit}`]);
  if (!baseSha) {
    const branch = baseRef.replace(/^origin\//, '');
    succeeds(git, [
      'fetch',
      '--no-tags',
      'origin',
      `+refs/heads/${branch}:refs/remotes/origin/${branch}`,
    ]);
    baseSha = attempt(git, ['rev-parse', '--verify', '--quiet', `${baseRef}^{commit}`]);
  }
  if (!baseSha) {
    throw new Error(
      `base ref '${baseRef}' is missing and could not be fetched; pass --base <ref> or set FROZEN_BASE_REF`,
    );
  }
  const mergeBase = attempt(git, ['merge-base', baseSha, 'HEAD']);
  if (!mergeBase) {
    throw new Error(`no merge-base between '${baseRef}' and HEAD; refusing to guess`);
  }
  const changes = git(['diff', '--name-status', mergeBase, '--', MIGRATIONS])
    .split('\n')
    .filter(Boolean)
    .map((l) => l.split('\t'));
  const raw = attempt(git, ['show', `${mergeBase}:${FIXTURE}`]);
  const baseFixture = raw ? JSON.parse(raw) : null; // absent in base: this PR introduces it
  return { mergeBase, changes, baseFixture };
}

function resolveBaseRef(argv) {
  const i = argv.indexOf('--base');
  if (i !== -1 && argv[i + 1]) return argv[i + 1];
  if (process.env['FROZEN_BASE_REF']) return process.env['FROZEN_BASE_REF'];
  // GitHub sets GITHUB_BASE_REF to the target branch name on pull_request events.
  if (process.env['GITHUB_BASE_REF']) return `origin/${process.env['GITHUB_BASE_REF']}`;
  return 'origin/main';
}

if (process.argv[1] && import.meta.url === `file://${process.argv[1]}`) {
  const git = (args) => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' });
  const baseRef = resolveBaseRef(process.argv.slice(2));
  try {
    const { mergeBase, changes, baseFixture } = gatherBase(git, baseRef);
    const current = JSON.parse(readFileSync(join(ROOT, FIXTURE), 'utf8'));
    const problems = diffFrozen({
      basePinned: baseFixture?.pinned,
      currentPinned: current.pinned,
      baseThrough: baseFixture?.lintExemptThrough,
      currentThrough: current.lintExemptThrough,
      changes,
    });
    if (problems.length > 0) {
      throw new Error(
        'frozen migrations and existing fixture entries are immutable:\n' +
          problems.map((p) => `  - ${p}`).join('\n'),
      );
    }
    process.stdout.write(`frozen base check ok (base ${baseRef} @ ${mergeBase.slice(0, 7)})\n`);
  } catch (error) {
    process.stderr.write(`frozen base check FAILED: ${error.message}\n`);
    process.exit(1);
  }
}
