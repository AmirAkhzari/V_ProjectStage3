#!/usr/bin/env node
/**
 * MR-1 lint: a nullable GUC read must not drive a boolean decision.
 *
 * `current_setting(name, true)` returns NULL when the setting is absent. `NULL = 'on'` is NULL,
 * and `IF NOT NULL` does not raise — so a guard written that way fails OPEN. The safe forms are
 * COALESCE(...), NULLIF(...) and IS [NOT] DISTINCT FROM, all of which yield a non-NULL boolean.
 *
 * Frozen migrations (0000-0029) are exempt because they are byte-pinned by
 * tests/unit/migration-immutability.test.ts and may not be edited; 0030 is the forward fix.
 * The exemption list is that same fixture, so the two cannot drift apart.
 *
 * Usage: node scripts/check-sql-guards.mjs [--audit]
 */
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';

const ROOT = new URL('..', import.meta.url).pathname;
const frozen = JSON.parse(
  await readFile(join(ROOT, 'tests/fixtures/frozen-migrations.json'), 'utf8'),
);
const AUDIT = process.argv.includes('--audit');

const GUC_RE = /current_setting\(\s*'([^']+)'\s*,\s*true\s*\)/g;
const SAFE_BEFORE = /\b(?:COALESCE|NULLIF)\(\s*$/i;
const SAFE_AFTER = /^\s*IS\s+(?:NOT\s+)?DISTINCT\s+FROM\b/i;
/** The operators that turn a NULL into a silently skipped decision. */
const DECISION_AFTER = /^\s*(?:=|<>|!=|(?:NOT\s+)?IN\s*\()/i;
const BOOL_ASSIGN_BEFORE = /\bboolean\s*:=\s*$/i;
const DECISION_BEFORE = /\b(?:IF|ELSIF|NOT|AND|OR|WHERE|WHEN)\s*$/i;

/** Blank out comments, keeping offsets and line numbers, so a quoted example is not a finding. */
function stripComments(text) {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/--[^"\n]*$/gm, (m) => ' '.repeat(m.length))
    .replace(/(^|[^:\w])\/\/[^\n]*/g, (m) => ' '.repeat(m.length));
}

function classify(text) {
  const found = [];
  const lines = stripComments(text).split('\n');
  lines.forEach((line, index) => {
    for (const match of line.matchAll(GUC_RE)) {
      const before = line.slice(0, match.index);
      const after = line.slice(match.index + match[0].length);
      if (SAFE_BEFORE.test(before)) {
        found.push({ line: index + 1, guc: match[1], category: 'safe:coalesce-or-nullif' });
      } else if (SAFE_AFTER.test(after)) {
        found.push({ line: index + 1, guc: match[1], category: 'safe:is-distinct-from' });
      } else if (BOOL_ASSIGN_BEFORE.test(before)) {
        found.push({ line: index + 1, guc: match[1], category: 'UNSAFE:boolean-assign' });
      } else if (DECISION_AFTER.test(after) || DECISION_BEFORE.test(before)) {
        found.push({ line: index + 1, guc: match[1], category: 'UNSAFE:bare-comparison' });
      } else {
        found.push({ line: index + 1, guc: match[1], category: 'review:other' });
      }
    }
  });
  return found;
}

async function sqlFiles(dir, prefix) {
  const names = (await readdir(dir)).filter((n) => n.endsWith('.sql')).sort();
  return names.map((n) => ({ path: join(dir, n), label: `${prefix}${n}`, frozen: n in frozen }));
}

async function tsFiles(dir, prefix) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await tsFiles(path, `${prefix}${entry.name}/`)));
    else if (entry.name.endsWith('.ts'))
      out.push({ path, label: `${prefix}${entry.name}`, frozen: false });
  }
  return out;
}

const targets = [
  ...(await sqlFiles(join(ROOT, 'db/migrations'), 'db/migrations/')),
  ...(await sqlFiles(join(ROOT, 'db'), 'db/')),
  ...(await tsFiles(join(ROOT, 'src'), 'src/')),
];

const violations = [];
const audit = [];
for (const target of targets) {
  const found = classify(await readFile(target.path, 'utf8'));
  if (found.length === 0) continue;
  audit.push({ ...target, found });
  if (target.frozen) continue;
  for (const item of found) {
    if (item.category.startsWith('UNSAFE')) {
      violations.push(`${target.label}:${item.line} ${item.category} (${item.guc})`);
    }
  }
}

if (AUDIT) {
  const totals = new Map();
  for (const file of audit) {
    for (const item of file.found) {
      const key = `${file.frozen ? 'frozen' : 'live'} ${item.category}`;
      totals.set(key, (totals.get(key) ?? 0) + 1);
    }
  }
  process.stdout.write('current_setting(..., true) classified audit\n');
  for (const [key, count] of [...totals].sort()) {
    process.stdout.write(`  ${key.padEnd(38)} ${count}\n`);
  }
  for (const file of audit) {
    const kinds = [...new Set(file.found.map((f) => f.category))].join(', ');
    process.stdout.write(
      `  ${file.frozen ? '[frozen]' : '[live]  '} ${file.label} (${file.found.length}) ${kinds}\n`,
    );
  }
}

if (violations.length > 0) {
  process.stderr.write(
    `SQL guard check failed: a nullable GUC read drives a boolean decision.\n` +
      `Wrap it in COALESCE(current_setting(name, true), 'off') or use IS DISTINCT FROM.\n` +
      violations.map((v) => `  - ${v}`).join('\n') +
      '\n',
  );
  process.exit(1);
}

process.stdout.write(
  `SQL guard check ok (${targets.length} file(s) scanned, ${Object.keys(frozen).length} frozen migrations exempt)\n`,
);
