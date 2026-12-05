/**
 * Read-only migration pre-flight for a hosted database. Answers three questions before anything
 * writes: which migrations are pending, which role we are connected as, and whether the production
 * bootstrap (db/production-bootstrap.sql) has been applied.
 *
 * Runs inside a READ ONLY transaction and issues no DDL/DML, so it is safe against production.
 * `db:migrate` remains the only thing that applies migrations; this never does.
 *
 * Usage: MIGRATION_DATABASE_URL=... NODE_ENV=production node scripts/migration-plan.mjs
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import pg from 'pg';

const ROOT = join(import.meta.dirname, '..');
const MIGRATIONS = join(ROOT, 'db/migrations');
const FORBIDDEN_USERS = new Set(['vproject_app', 'vproject_worker', 'vproject_identity']);
const APP_SCHEMAS = [
  'tenancy',
  'customers',
  'catalog',
  'ordering',
  'delivery',
  'payment',
  'membership',
  'marketing',
  'notification',
  'reporting',
  'platform',
];

function fail(message) {
  process.stderr.write(`migration-plan: ${message}\n`);
  process.exit(1);
}

const url = process.env.MIGRATION_DATABASE_URL;
if (!url) fail('MIGRATION_DATABASE_URL is required');

let parsed;
try {
  parsed = new URL(url);
} catch {
  fail('MIGRATION_DATABASE_URL is not a valid URL');
}
if (!/^postgres(ql)?:$/.test(parsed.protocol))
  fail('MIGRATION_DATABASE_URL must be a postgres:// URL');
if (FORBIDDEN_USERS.has(decodeURIComponent(parsed.username))) {
  fail('MIGRATION_DATABASE_URL must not use the app, worker, or identity role');
}
const sslmode = parsed.searchParams.get('sslmode') ?? '';
if (
  process.env.NODE_ENV === 'production' &&
  !['require', 'verify-ca', 'verify-full'].includes(sslmode)
) {
  fail(
    'production MIGRATION_DATABASE_URL must require TLS (sslmode=require|verify-ca|verify-full)',
  );
}

const journal = JSON.parse(readFileSync(join(MIGRATIONS, 'meta/_journal.json'), 'utf8'));
const entries = journal.entries.map((entry) => ({
  tag: entry.tag,
  hash: createHash('sha256')
    .update(readFileSync(join(MIGRATIONS, `${entry.tag}.sql`), 'utf8'))
    .digest('hex'),
}));

const client = new pg.Client({ connectionString: url });
try {
  await client.connect();
  await client.query('BEGIN TRANSACTION READ ONLY');

  const who = await client.query('SELECT current_user AS u, current_database() AS d');
  const user = who.rows[0].u;
  process.stdout.write(`database: ${who.rows[0].d}\nconnected as: ${user}\n`);
  if (process.env.NODE_ENV === 'production' && user !== 'vproject_migrator') {
    // db:migrate enforces this too; surface it here so the operator sees it before applying.
    process.stdout.write('WARNING: production migrate must connect as vproject_migrator\n');
  }

  const table = await client.query(
    `SELECT to_regclass('drizzle.__drizzle_migrations') IS NOT NULL AS present`,
  );
  let applied = new Set();
  if (table.rows[0].present) {
    const rows = await client.query('SELECT hash FROM drizzle.__drizzle_migrations');
    applied = new Set(rows.rows.map((r) => r.hash));
  } else {
    process.stdout.write('no drizzle bookkeeping table yet (fresh database)\n');
  }

  const pending = entries.filter((entry) => !applied.has(entry.hash));
  process.stdout.write(
    `\nmigrations: ${entries.length} in journal, ${applied.size} applied, ${pending.length} pending\n`,
  );
  for (const entry of pending) process.stdout.write(`  PENDING ${entry.tag}\n`);
  // A hash we cannot account for means an applied migration no longer matches the repo.
  const known = new Set(entries.map((e) => e.hash));
  const unknown = [...applied].filter((h) => !known.has(h));
  if (unknown.length > 0) {
    process.stdout.write(
      `\nWARNING: ${unknown.length} applied migration(s) match no file in this checkout\n`,
    );
  }

  const roles = await client.query(
    `SELECT rolname FROM pg_roles WHERE rolname LIKE 'vproject\\_%' ORDER BY rolname`,
  );
  const present = roles.rows.map((r) => r.rolname);
  process.stdout.write(
    `\nroles present: ${present.length === 0 ? '(none)' : present.join(', ')}\n`,
  );
  for (const required of [
    'vproject_app',
    'vproject_identity',
    'vproject_worker',
    'vproject_migrator',
  ]) {
    if (!present.includes(required)) process.stdout.write(`  MISSING ROLE ${required}\n`);
  }

  if (present.includes('vproject_app')) {
    const usage = await client.query(
      `SELECT s AS schema, has_schema_privilege('vproject_app', s, 'USAGE') AS ok
         FROM unnest($1::text[]) AS s ORDER BY s`,
      [APP_SCHEMAS],
    );
    const missing = usage.rows.filter((r) => !r.ok).map((r) => r.schema);
    if (missing.length > 0) {
      process.stdout.write(
        `\nWARNING: vproject_app has no USAGE on: ${missing.join(', ')}\n` +
          '  Run db/production-bootstrap.sql as the owner after migrating, or the API will fail\n' +
          '  with "permission denied for schema ..." even though the migrations succeeded.\n',
      );
    } else {
      process.stdout.write('\nvproject_app USAGE: all application schemas granted\n');
    }
    const identity = await client.query(
      `SELECT has_schema_privilege('vproject_app', 'identity', 'USAGE') AS ok`,
    );
    if (identity.rows[0].ok) {
      process.stdout.write('WARNING: vproject_app must NOT have USAGE on schema identity\n');
    }
  }

  await client.query('ROLLBACK');
  process.stdout.write('\nplan complete (read-only; nothing was applied)\n');
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
} finally {
  await client.end().catch(() => {});
}
