#!/usr/bin/env node
/**
 * MR-1 lint: a nullable GUC read must not drive a boolean decision. Rules live in
 * sql-guard-classify.mjs — only COALESCE and IS [NOT] DISTINCT FROM are safe; NULLIF is not, and
 * anything unclassified is unsafe. Scans db/ recursively, src/ recursively and scripts/*.mjs.
 * Migrations at or below the fixture freeze boundary are exempt (byte-pinned, may not be edited);
 * anything newer is pinned AND linted. Usage: node scripts/check-sql-guards.mjs [--audit]
 */
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { classify } from './sql-guard-classify.mjs';

const ROOT = new URL('..', import.meta.url).pathname;
const fixture = JSON.parse(
  await readFile(join(ROOT, 'tests/fixtures/frozen-migrations.json'), 'utf8'),
);
/**
 * L-29-R2 / MR1-10: exemption is narrow. A file is exempt only if it is a pinned migration under
 * db/migrations/ at or below the freeze boundary — never a src/ or scripts/ file that happens to
 * start with a low number, and never an unpinned file. Anything else is linted.
 */
const isExempt = (label, name) =>
  label.startsWith('db/migrations/') &&
  Object.hasOwn(fixture.pinned, name) &&
  Number(name.slice(0, 4)) <= fixture.lintExemptThrough;
const AUDIT = process.argv.includes('--audit');

/** Recursively collect files under `dir` whose name passes `accept`. */
async function walk(dir, prefix, accept) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    const label = `${prefix}${entry.name}`;
    if (entry.isDirectory()) out.push(...(await walk(path, `${label}/`, accept)));
    else if (accept(entry.name)) out.push({ path, label, exempt: isExempt(label, entry.name) });
  }
  return out;
}

const targets = [
  ...(await walk(join(ROOT, 'db'), 'db/', (n) => n.endsWith('.sql'))),
  ...(await walk(join(ROOT, 'src'), 'src/', (n) => n.endsWith('.ts'))),
  ...(await walk(join(ROOT, 'scripts'), 'scripts/', (n) => n.endsWith('.mjs'))),
].sort((a, b) => a.label.localeCompare(b.label));

const violations = [];
const audit = [];
for (const target of targets) {
  const found = classify(await readFile(target.path, 'utf8'));
  if (found.length === 0) continue;
  audit.push({ ...target, found });
  if (target.exempt) continue;
  for (const item of found) {
    if (!item.safe) violations.push(`${target.label}:${item.line} ${item.category} (${item.guc})`);
  }
}

if (AUDIT) {
  const totals = new Map();
  for (const file of audit) {
    for (const item of file.found) {
      const key = `${file.exempt ? 'exempt' : 'live'} ${item.category}`;
      totals.set(key, (totals.get(key) ?? 0) + 1);
    }
  }
  process.stdout.write('current_setting(..., true) classified audit\n');
  for (const [key, count] of [...totals].sort()) {
    process.stdout.write(`  ${key.padEnd(40)} ${count}\n`);
  }
  for (const file of audit) {
    const kinds = [...new Set(file.found.map((f) => f.category))].join(', ');
    process.stdout.write(
      `  ${file.exempt ? '[exempt]' : '[live]  '} ${file.label} (${file.found.length}) ${kinds}\n`,
    );
  }
}

if (violations.length > 0) {
  process.stderr.write(
    `SQL guard check failed: a nullable GUC read drives a boolean decision.\n` +
      `Wrap it in COALESCE(current_setting(name, true), 'off') or use IS DISTINCT FROM.\n` +
      `NULLIF is not a fix: NULLIF(NULL, 'off') is still NULL.\n` +
      violations.map((v) => `  - ${v}`).join('\n') +
      '\n',
  );
  process.exit(1);
}

process.stdout.write(
  `SQL guard check ok (${targets.length} file(s) scanned, ${fixture.lintExemptThrough + 1} frozen migrations exempt)\n`,
);
