/**
 * Read-only migration pre-flight. Connects as the read-only plan role (MIGRATION_PLAN_DATABASE_URL),
 * refuses any role that can write, runs the migrate.ts MR-1 preflight, and lists pending migrations.
 * READ ONLY transaction, no DDL/DML. Run with `pnpm db:plan` (it needs `--import tsx`).
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import pg from 'pg';
import { assertPlanPreflight } from '../src/platform/db/migrate.ts';

const ROOT = join(import.meta.dirname, '..');
const MIGRATIONS = join(ROOT, 'db/migrations');
const FORBIDDEN_USERS = new Set([
  'vproject_app',
  'vproject_worker',
  'vproject_identity',
  'vproject_migrator',
]);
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

/** Any true here means the connected role can write, so the plan is not read-only by construction. */
const WRITE_CAPABILITY_SQL = `
SELECT r.rolsuper OR r.rolcreaterole OR r.rolcreatedb OR r.rolbypassrls AS privileged_attr,
       has_database_privilege(current_database(), 'CREATE') AS db_create,
       EXISTS (
         SELECT 1 FROM pg_namespace n
          WHERE left(n.nspname, 3) <> 'pg_' AND n.nspname <> 'information_schema'
            AND has_schema_privilege(current_user, n.oid, 'CREATE')
       ) AS schema_create,
       EXISTS (
         SELECT 1 FROM pg_class c
           JOIN pg_namespace n ON n.oid = c.relnamespace
           CROSS JOIN unnest(ARRAY['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']) AS p(priv)
          WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f')
            AND left(n.nspname, 3) <> 'pg_' AND n.nspname <> 'information_schema'
            AND has_table_privilege(current_user, c.oid, p.priv)
       ) AS table_write,
       EXISTS (
         SELECT 1 FROM pg_class c
           JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f')
            AND left(n.nspname, 3) <> 'pg_' AND n.nspname <> 'information_schema'
            AND NOT (n.nspname = 'drizzle' AND c.relname = '__drizzle_migrations')
            AND has_table_privilege(current_user, c.oid, 'SELECT')
       ) AS table_read,
       COALESCE((SELECT bool_or(pg_has_role(current_user, m.oid, 'MEMBER'))
                   FROM pg_roles m WHERE m.rolname = 'vproject_migrator'), false) AS migrator_member
  FROM pg_roles r
 WHERE r.rolname = current_user`;

function fail(message) {
  process.stderr.write(`migration-plan: ${message}\n`);
  process.exit(1);
}

const url = process.env.MIGRATION_PLAN_DATABASE_URL;
if (!url) fail('MIGRATION_PLAN_DATABASE_URL is required (no fallback to other URLs)');
const FAIL_IF_PENDING = process.argv.includes('--fail-if-pending');

let parsed;
try {
  parsed = new URL(url);
} catch {
  fail('the plan database URL is not a valid URL');
}
if (!/^postgres(ql)?:$/.test(parsed.protocol))
  fail('the plan database URL must be a postgres:// URL');
if (FORBIDDEN_USERS.has(decodeURIComponent(parsed.username))) {
  fail(
    'the plan database URL must be the read-only plan role (not app, worker, identity, or migrator)',
  );
}
const sslmode = parsed.searchParams.get('sslmode') ?? '';
if (
  process.env.NODE_ENV === 'production' &&
  !['require', 'verify-ca', 'verify-full'].includes(sslmode)
) {
  fail('production plan database URL must require TLS (sslmode=require|verify-ca|verify-full)');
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

  const ro = await client.query('SHOW transaction_read_only');
  if (ro.rows[0].transaction_read_only !== 'on') fail('session is not read-only; refusing to plan');

  const who = await client.query('SELECT current_user AS u, current_database() AS d');
  process.stdout.write(`database: ${who.rows[0].d}\nconnected as: ${who.rows[0].u}\n`);

  const caps = await client.query(WRITE_CAPABILITY_SQL);
  const c = caps.rows[0];
  const violations = [];
  if (c.privileged_attr) violations.push('SUPERUSER/CREATEROLE/CREATEDB/BYPASSRLS');
  if (c.db_create) violations.push('CREATE on database');
  if (c.schema_create) violations.push('CREATE on a schema');
  if (c.table_write) violations.push('INSERT/UPDATE/DELETE/TRUNCATE on a table');
  if (c.table_read) violations.push('SELECT on a data table');
  if (c.migrator_member) violations.push('member of vproject_migrator');
  if (violations.length > 0) {
    fail(`plan role must be read-only and read no data but has: ${violations.join(', ')}`);
  }
  process.stdout.write('write/read capability: none (read-only role, no data access)\n');

  // MR-1: the same preflight migrate.ts runs (bypass refusal, role invariants, transitive membership).
  // Any MISSING ROLE or violation throws here, which exits non-zero before anything is reported as OK.
  await assertPlanPreflight(client, url, process.env.NODE_ENV);
  process.stdout.write('role preflight: passed (role invariants, transitive membership, bypass)\n');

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
  if (FAIL_IF_PENDING && pending.length > 0) {
    fail(`${pending.length} migration(s) still pending after apply`);
  }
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
