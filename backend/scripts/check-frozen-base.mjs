#!/usr/bin/env node
/**
 * MR1-5: diff frozen migrations and the pin fixture against the base.
 *
 * EARLY WARNING ONLY: `pnpm lint:frozen` runs in the PR's own copy of this script, so it is advisory.
 * The REAL guard is the `frozen-guard` job in .github/workflows/frozen-guard.yml, which runs the BASE
 * copy of this script under pull_request_target (`--authoritative`, below) and reads the PR head only
 * as git objects.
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
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = new URL('../..', import.meta.url).pathname;
const MIGRATIONS = 'backend/db/migrations';
const FIXTURE = 'backend/tests/fixtures/frozen-migrations.json';
const WORKFLOWS = '.github/workflows';
const WORKFLOW_FILE = `${WORKFLOWS}/frozen-guard.yml`;
const CHECK_NAME = 'frozen-guard';
const SHA_RE = /^[0-9a-f]{40}$/;
const ZERO_SHA_RE = /^0{40}$/;
/** T-1: a job or check named frozen-guard in any OTHER workflow of the head tree. */
const CHECK_NAME_LINE = /^\s*(?:-\s*)?(?:name\s*:\s*)?["']?frozen-guard["']?\s*:?\s*$/im;
/**
 * T-2: a change to any of these fails outright. check-frozen-base.mjs imports Node builtins only, so
 * it has no in-repo imports to protect.
 */
export const FAIL_ON_CHANGE = [
  WORKFLOW_FILE,
  'backend/scripts/check-frozen-base.mjs',
  FIXTURE,
  `${WORKFLOWS}/backend-ci.yml`,
  'backend/db/migrations/meta/_journal.json',
];
/**
 * A-32-4: these paths are a WARNING TRIPWIRE, not an enforcement boundary. The check that runs is the
 * PR's OWN copy of this script, so a PR that edits the guard can also edit what the guard does — it
 * cannot prevent its own weakening. Touching these paths prints GUARD-CHANGED so a reviewer must look,
 * and combining that with a frozen-set edit fails; neither replaces human review of a guard change.
 */
export const GUARD_FILES = [
  'backend/scripts/check-frozen-base.mjs',
  'backend/scripts/check-sql-guards.mjs',
  'backend/scripts/sql-guard-classify.mjs',
  'backend/scripts/sql-guard-allowlist.json',
  'backend/tests/unit/frozen-base-lint.test.ts',
  'backend/tests/unit/sql-guard-lint.test.ts',
  'backend/tests/unit/migration-immutability.test.ts',
  'backend/vitest.config.ts',
  'backend/db/migrations/meta/_journal.json',
  '.github/workflows/backend-ci.yml',
  FIXTURE,
  'backend/package.json',
  WORKFLOW_FILE,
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
  // L-32-1: on a push to main, HEAD is already on the base branch, so merge-base == HEAD and this
  // diff is legitimately EMPTY. That is not a skip: the base was resolved and compared, and the
  // freeze was enforced on the PR that introduced the change. Only a PR branch produces a delta.
  const changes = git(['diff', '--name-status', mergeBase, '--', MIGRATIONS, ...GUARD_FILES])
    .split('\n')
    .filter(Boolean)
    .map((l) => l.split('\t'));
  const raw = attempt(git, ['show', `${mergeBase}:${FIXTURE}`]);
  return { mergeBase, changes, baseFixture: raw ? JSON.parse(raw) : null };
}

/**
 * L-32-2: read the CURRENT pin fixture, failing closed. A missing or malformed fixture would otherwise
 * compare as "no pinned entries" and pass, silently unfreezing everything.
 * @param {string} root repository root
 */
export function readCurrentFixture(root) {
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(join(root, FIXTURE), 'utf8'));
  } catch (error) {
    throw new Error(`cannot read the pin fixture ${FIXTURE}: ${error.message}`);
  }
  if (!parsed || typeof parsed.pinned !== 'object' || parsed.pinned === null) {
    throw new Error(`pin fixture ${FIXTURE} has no pinned map; refusing to pass`);
  }
  return parsed;
}

/** `git diff --name-status -z --no-renames`: STATUS NUL PATH NUL, parsed as data, never by a shell. */
export function parseNameStatusZ(out) {
  const fields = out.split('\0');
  const rows = [];
  for (let i = 0; i + 1 < fields.length && fields[i] !== ''; i += 2) {
    rows.push([fields[i], fields[i + 1]]);
  }
  return rows;
}

/** `git ls-tree -r -z`: `<mode> <type> <oid>TAB<path>` NUL. Returns Map(path -> entry). */
export function parseLsTreeZ(out) {
  const entries = new Map();
  for (const record of out.split('\0')) {
    if (!record) continue;
    const tab = record.indexOf('\t');
    const [mode, type, oid] = record.slice(0, tab).split(' ');
    entries.set(record.slice(tab + 1), { mode, type, oid });
  }
  return entries;
}

/**
 * Authoritative freeze check. Runs from the BASE tree (frozen-guard job). The PR head is read only as
 * git objects: no checkout, no install, no PR code. Every failure throws (fail closed).
 * @param {{ git: Function, gitBytes: Function, env: object, emit: Function }} io
 */
export function authoritativeCheck({ git, gitBytes, env, emit }) {
  const event = env['GITHUB_EVENT_NAME'];
  const base = env['FG_BASE_SHA'] ?? '';
  const head = env['FG_HEAD_SHA'] ?? '';
  for (const [name, sha] of [
    ['base', base],
    ['head', head],
  ]) {
    if (ZERO_SHA_RE.test(sha)) throw new Error(`${name} sha is the zero sha (new or deleted ref)`);
    if (!SHA_RE.test(sha)) throw new Error(`${name} sha is missing or malformed`);
  }
  if (event === 'pull_request_target') {
    if (env['FG_BASE_REF'] !== 'main') throw new Error('base ref must be main');
  } else if (event !== 'push') {
    throw new Error(`unsupported event '${event}'`);
  }
  if (attempt(git, ['rev-parse', '--is-shallow-repository']) !== 'false') {
    throw new Error('shallow history; the freeze cannot be verified');
  }
  for (const sha of [base, head]) {
    if (!ok(git, ['cat-file', '-e', `${sha}^{commit}`])) {
      throw new Error(`commit ${sha} is not in the object store; the fetch failed`);
    }
  }
  // push: event.before..event.after. pull_request_target: merge-base(base, head)..head.
  const mergeBase =
    event === 'pull_request_target' ? attempt(git, ['merge-base', base, head]) : base;
  if (!mergeBase) throw new Error('no merge-base between base and head');
  emit(`frozen-guard: base sha ${base}`);
  emit(`frozen-guard: merge-base sha ${mergeBase}`);
  emit(
    `frozen-guard: guard script sha256 ${createHash('sha256')
      .update(readFileSync(fileURLToPath(import.meta.url)))
      .digest('hex')}`,
  );

  const problems = [];
  const headTree = parseLsTreeZ(git(['ls-tree', '-r', '-z', '--full-tree', head]));
  for (const [path, entry] of headTree) {
    if (entry.mode === '160000') problems.push(`submodule (gitlink) not permitted: ${path}`);
  }
  // Explicit no-textconv, no-ext-diff, no-renames: nothing from the head's .gitattributes is honoured.
  const changes = parseNameStatusZ(
    git([
      'diff',
      '--name-status',
      '-z',
      '--no-renames',
      '--no-color',
      '--no-textconv',
      '--no-ext-diff',
      mergeBase,
      head,
      '--',
      MIGRATIONS,
      WORKFLOWS,
      ...GUARD_FILES,
    ]),
  );
  for (const [, path] of changes) {
    if (FAIL_ON_CHANGE.includes(path)) problems.push(`protected control changed: ${path}`);
    if (path.startsWith(`${WORKFLOWS}/`) || GUARD_FILES.includes(path)) {
      emit(`GUARD-CHANGED: ${path} (freeze guard modified)`, 'warning');
    }
  }

  // A missing base fixture FAILS; it is never treated as "no pins".
  let baseFixture;
  try {
    baseFixture = JSON.parse(git(['show', `${mergeBase}:${FIXTURE}`]));
  } catch (error) {
    throw new Error(`base pin fixture ${FIXTURE} is missing or unreadable: ${error.message}`);
  }
  if (!baseFixture || typeof baseFixture.pinned !== 'object' || baseFixture.pinned === null) {
    throw new Error('base pin fixture has no pinned map');
  }
  const headFixtureEntry = headTree.get(FIXTURE);
  if (!headFixtureEntry || headFixtureEntry.type !== 'blob') {
    throw new Error(`pin fixture ${FIXTURE} is missing from the head tree`);
  }
  const headFixture = JSON.parse(
    gitBytes(['cat-file', 'blob', headFixtureEntry.oid]).toString('utf8'),
  );

  // T-4: the frozen bytes in the HEAD tree must hash to the base pins, not merely be unchanged in diff.
  for (const [name, hash] of Object.entries(baseFixture.pinned)) {
    const entry = headTree.get(`${MIGRATIONS}/${name}`);
    if (!entry || entry.type !== 'blob') {
      problems.push(`pinned migration missing from the head tree: ${name}`);
    } else if (
      createHash('sha256')
        .update(gitBytes(['cat-file', 'blob', entry.oid]))
        .digest('hex') !== hash
    ) {
      problems.push(`head tree blob does not match the base pin: ${name}`);
    }
  }
  const { frozen } = diffFrozen({
    basePinned: baseFixture.pinned,
    currentPinned: headFixture.pinned,
    baseThrough: baseFixture.lintExemptThrough,
    currentThrough: headFixture.lintExemptThrough,
    changes,
  });
  problems.push(...frozen);

  // T-1: no other workflow in the head tree may define a job or check named frozen-guard.
  for (const [path, entry] of headTree) {
    if (!path.startsWith(`${WORKFLOWS}/`) || path === WORKFLOW_FILE || entry.type !== 'blob')
      continue;
    if (!/\.ya?ml$/.test(path)) continue;
    if (CHECK_NAME_LINE.test(gitBytes(['cat-file', 'blob', entry.oid]).toString('utf8'))) {
      problems.push(`${path} defines a job or check named ${CHECK_NAME}`);
    }
  }

  if (problems.length > 0) {
    throw new Error(`frozen-guard FAILED:\n  - ${problems.join('\n  - ')}`);
  }
  emit(
    `frozen-guard ok (base ${base}, merge-base ${mergeBase}, ${changes.length} changed path(s) compared, ` +
      `${Object.keys(headFixture.pinned).length} pinned, exempt<=${headFixture.lintExemptThrough})`,
  );
  return { mergeBase, changes };
}

const authoritativeMode = process.argv.includes('--authoritative');
if (
  authoritativeMode &&
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const bytes = (args) =>
    execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
      cwd: ROOT,
      stdio: 'pipe',
      maxBuffer: 1 << 28,
    });
  const git = (args) => bytes(args).toString('utf8');
  const emit = (line, level = 'notice') => {
    process.stdout.write(`${line}\n`);
    if (process.env['GITHUB_ACTIONS'] === 'true') {
      process.stdout.write(`::${level} title=frozen-guard::${line}\n`);
    }
  };
  try {
    authoritativeCheck({ git, gitBytes: bytes, env: process.env, emit });
  } catch (error) {
    process.stderr.write(`frozen-guard FAILED: ${error.message}\n`);
    process.exit(1);
  }
}

if (
  !authoritativeMode &&
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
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
    const current = readCurrentFixture(ROOT);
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
