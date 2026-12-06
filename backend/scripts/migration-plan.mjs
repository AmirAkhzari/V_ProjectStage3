/**
 * Read-only migration pre-flight, fail closed. Connects as the read-only plan role (MIGRATION_PLAN_DATABASE_URL),
 * refuses any role that can write, read data, or hold another role; runs the migrate.ts MR-1 preflight; checks the
 * drizzle journal against this checkout; lists pending migrations. One READ ONLY transaction, rolled back.
 * Usage: pnpm db:plan [--fail-if-pending]
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import pg from 'pg';
import {
  assertNoSessionEnv,
  assertPlanPreflight,
  tlsAmbiguityIssue,
} from '../src/platform/db/migrate.ts';
import {
  assertNoSessionOptions,
  assertPlanIdentity,
  checkApplied,
  readJournal,
} from './journal-check.mjs';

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

/** Any true here means the connected role can write, read data, or hold another role: not a plan role. */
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
            AND has_any_column_privilege(current_user, c.oid, 'SELECT')
       ) AS table_read,
       EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.member = r.oid) AS member_of_any,
       EXISTS (
         SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE p.prosecdef AND left(n.nspname, 3) <> 'pg_' AND n.nspname <> 'information_schema'
            AND has_function_privilege(current_user, p.oid, 'EXECUTE')
       ) AS definer_execute,
       EXISTS (
         SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE c.relkind = 'S' AND left(n.nspname, 3) <> 'pg_' AND n.nspname <> 'information_schema'
            AND (has_sequence_privilege(current_user, c.oid, 'USAGE')
              OR has_sequence_privilege(current_user, c.oid, 'SELECT')
              OR has_sequence_privilege(current_user, c.oid, 'UPDATE'))
       ) AS sequence_priv
  FROM pg_roles r
 WHERE r.rolname = current_user`;

function fail(message) {
  process.stderr.write(`migration-plan: ${message}\n`);
  process.exit(1);
}

try {
  assertNoSessionEnv();
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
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
try {
  assertNoSessionOptions(parsed);
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
}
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
// C3-6: a duplicate sslmode or an ssl parameter is refused in production (see tlsAmbiguityIssue).
const tlsProblem = tlsAmbiguityIssue(url, 'MIGRATION_PLAN_DATABASE_URL');
if (process.env.NODE_ENV === 'production' && tlsProblem) fail(tlsProblem);

/** The journal, validated, with each entry's sha256 from its file. A missing or malformed file fails. */
function loadEntries() {
  const entries = readJournal(
    JSON.parse(readFileSync(join(MIGRATIONS, 'meta/_journal.json'), 'utf8')),
  );
  return entries.map((entry) => ({
    ...entry,
    hash: createHash('sha256')
      .update(readFileSync(join(MIGRATIONS, `${entry.tag}.sql`), 'utf8'))
      .digest('hex'),
  }));
}

const client = new pg.Client({ connectionString: url });
try {
  const entries = loadEntries();
  await client.connect();
  await client.query('BEGIN TRANSACTION READ ONLY');

  const ro = await client.query('SHOW transaction_read_only');
  if (ro.rows[0].transaction_read_only !== 'on') fail('session is not read-only; refusing to plan');

  const who = await client.query(
    'SELECT current_user AS u, session_user AS s, current_database() AS d',
  );
  const identity = who.rows[0];
  assertPlanIdentity({
    nodeEnv: process.env.NODE_ENV,
    urlUser: decodeURIComponent(parsed.username),
    sessionUser: identity.s,
    currentUser: identity.u,
  });
  process.stdout.write(
    `database: ${identity.d}\nconnected as: ${identity.u} (session ${identity.s})\n`,
  );

  const c = (await client.query(WRITE_CAPABILITY_SQL)).rows[0];
  const violations = [];
  if (c.privileged_attr) violations.push('SUPERUSER/CREATEROLE/CREATEDB/BYPASSRLS');
  if (c.db_create) violations.push('CREATE on database');
  if (c.schema_create) violations.push('CREATE on a schema');
  if (c.table_write) violations.push('INSERT/UPDATE/DELETE/TRUNCATE on a table');
  if (c.table_read) violations.push('SELECT on a data table (column grants count)');
  if (c.member_of_any)
    violations.push('member of another role (NOINHERIT and SET ROLE do not hide it)');
  if (c.definer_execute) violations.push('EXECUTE on a SECURITY DEFINER function in an app schema');
  if (c.sequence_priv) violations.push('a privilege on a sequence in an app schema');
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
  const rows = table.rows[0].present
    ? (await client.query('SELECT hash, created_at FROM drizzle.__drizzle_migrations')).rows
    : [];

  const existing = new Set(
    (
      await client.query('SELECT nspname FROM pg_namespace WHERE nspname = ANY($1::text[])', [
        APP_SCHEMAS,
      ])
    ).rows.map((r) => r.nspname),
  );
  const missingSchemas = APP_SCHEMAS.filter((s) => !existing.has(s));
  // Missing app schemas mean "nothing applied yet" only when the journal is empty too.
  if (rows.length > 0 && missingSchemas.length > 0) {
    fail(
      `${rows.length} migration(s) recorded but app schema(s) missing: ${missingSchemas.join(', ')}`,
    );
  }
  if (rows.length === 0) process.stdout.write('no migrations recorded yet (fresh database)\n');

  // Fail closed on any journal mismatch: unknown hash, malformed row, created_at drift, or any gap.
  const pending = checkApplied(entries, rows);
  process.stdout.write(
    `\nmigrations: ${entries.length} in journal, ${rows.length} applied, ${pending.length} pending\n`,
  );
  for (const entry of pending) process.stdout.write(`  PENDING ${entry.tag}\n`);
  if (FAIL_IF_PENDING && pending.length > 0) {
    fail(`${pending.length} migration(s) still pending after apply`);
  }

  const roles = await client.query(
    `SELECT rolname FROM pg_roles WHERE left(rolname, 9) = 'vproject_' ORDER BY rolname`,
  );
  const present = roles.rows.map((r) => r.rolname);
  process.stdout.write(
    `\nroles present: ${present.length === 0 ? '(none)' : present.join(', ')}\n`,
  );

  if (present.includes('vproject_app')) {
    const usage = await client.query(
      `SELECT s AS schema, has_schema_privilege('vproject_app', s, 'USAGE') AS ok
         FROM unnest($1::text[]) AS s ORDER BY s`,
      [APP_SCHEMAS.filter((s) => existing.has(s))],
    );
    const lacking = usage.rows.filter((r) => !r.ok).map((r) => r.schema);
    if (lacking.length > 0) {
      process.stdout.write(
        `\nWARNING: vproject_app has no USAGE on: ${lacking.join(', ')}\n` +
          '  Run db/production-bootstrap.sql as the owner after migrating, or the API will fail\n' +
          '  with "permission denied for schema ..." even though the migrations succeeded.\n',
      );
    } else {
      process.stdout.write('\nvproject_app USAGE: all existing application schemas granted\n');
    }
  }
  // C2: the identity schema is reachable by vproject_identity only. The app and worker roles must not have it.
  const identityUsage = await client.query(
    `SELECT r.rolname FROM pg_roles r
      WHERE r.rolname = ANY($1::text[])
        AND CASE WHEN EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'identity')
                 THEN has_schema_privilege(r.rolname, 'identity', 'USAGE') ELSE false END`,
    [['vproject_app', 'vproject_worker']],
  );
  if (identityUsage.rows.length > 0) {
    fail(
      `${identityUsage.rows.map((r) => r.rolname).join(', ')} must NOT have USAGE on schema identity`,
    );
  }

  await client.query('ROLLBACK');
  process.stdout.write('\nplan complete (read-only; nothing was applied)\n');
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
} finally {
  await client.end().catch(() => {});
}
