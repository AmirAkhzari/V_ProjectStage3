#!/usr/bin/env node
/**
 * MR-1 lint: a nullable GUC read must not drive a boolean decision. Rules live in
 * sql-guard-classify.mjs — only COALESCE and IS [NOT] DISTINCT FROM are safe; NULLIF is not, and
 * anything unclassified is unsafe. Scans db/ recursively, src/ recursively and scripts/*.mjs.
 * Migrations at or below the fixture freeze boundary are exempt (byte-pinned, may not be edited);
 * anything newer is pinned AND linted. Usage: node scripts/check-sql-guards.mjs [--audit]
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { buildTargets, classify } from './sql-guard-classify.mjs';

const ROOT = new URL('..', import.meta.url).pathname;
const fixture = JSON.parse(
  await readFile(join(ROOT, 'tests/fixtures/frozen-migrations.json'), 'utf8'),
);
const AUDIT = process.argv.includes('--audit');
const targets = await buildTargets(ROOT, fixture);

const violations = [];
const audit = [];
for (const target of targets) {
  const found = classify(await readFile(target.path, 'utf8'), target.label);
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
