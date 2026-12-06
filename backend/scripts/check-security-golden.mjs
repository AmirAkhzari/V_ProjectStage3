/**
 * PM-2: post-apply drift check. Compares policies, grants, triggers, RLS flags and the guard function
 * with tests/fixtures/security-golden-0024.json, the snapshot the `security golden` integration test
 * pins on PostgreSQL 16. Read-only: one READ ONLY transaction of SELECTs. Any difference fails.
 * The SQL matches tests/rls/security-golden.test.ts; the integration test asserts this reproduces the
 * committed fixture exactly. Usage: MIGRATION_PLAN_DATABASE_URL=... node scripts/check-security-golden.mjs
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import pg from 'pg';

export const GOLDEN_PATH = join(
  import.meta.dirname,
  '..',
  'tests/fixtures/security-golden-0024.json',
);
const SYS = `('pg_catalog', 'information_schema')`;
const GRANTEE = `CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END`;
const PRIV = `string_agg(a.privilege_type || CASE WHEN a.is_grantable THEN '*' ELSE '' END, ',' ORDER BY a.privilege_type)`;

// Column order in each SELECT is the field order the test's line() uses.
const QUERIES = {
  policies: `SELECT schemaname, tablename, policyname, permissive, array_to_string(roles, ',') AS roles, cmd, qual, with_check
    FROM pg_policies WHERE schemaname NOT IN ${SYS} ORDER BY schemaname, tablename, policyname`,
  tableGrants: `SELECT n.nspname, c.relname, ${GRANTEE} AS grantee, ${PRIV} AS privileges
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace CROSS JOIN LATERAL aclexplode(c.relacl) a
    WHERE n.nspname NOT IN ${SYS} AND c.relkind IN ('r', 'p', 'v', 'm', 'f') AND a.grantee <> c.relowner
    GROUP BY n.nspname, c.relname, grantee ORDER BY 1, 2, 3`,
  columnGrants: `SELECT n.nspname, c.relname, att.attname, ${GRANTEE} AS grantee, ${PRIV} AS privileges
    FROM pg_attribute att JOIN pg_class c ON c.oid = att.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
    CROSS JOIN LATERAL aclexplode(att.attacl) a
    WHERE n.nspname NOT IN ${SYS} AND c.relkind = 'r' AND att.attnum > 0 AND NOT att.attisdropped AND a.grantee <> c.relowner
    GROUP BY n.nspname, c.relname, att.attname, grantee ORDER BY 1, 2, 3, 4`,
  triggers: `SELECT n.nspname, c.relname, t.tgname, t.tgenabled, t.tgqual, p.proname, p.prosecdef,
      pg_get_userbyid(p.proowner), array_to_string(p.proconfig, ',')
    FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_proc p ON p.oid = t.tgfoid
    WHERE NOT t.tgisinternal AND n.nspname NOT IN ${SYS} ORDER BY n.nspname, c.relname, t.tgname`,
  rls: `SELECT n.nspname, c.relname, c.relrowsecurity, c.relforcerowsecurity
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname NOT IN ${SYS} AND n.nspname NOT LIKE 'pg\\_%' AND c.relkind IN ('r', 'p')
    ORDER BY n.nspname, c.relname`,
  guardFunction: `SELECT n.nspname, p.proname, p.prosecdef, pg_get_userbyid(p.proowner),
      array_to_string(p.proconfig, ','), p.prokind, md5(p.prosrc), p.prosrc
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'customers' AND p.proname = 'shopkeepers_guard_self_write'`,
};

/** The one grant the golden allows beyond the fixture: the plan role reads the migration bookkeeping table. */
const PLAN_GRANT = 'drizzle|__drizzle_migrations|vproject_plan|SELECT';

/** One pipe-joined line per row, in SELECT column order (the test's line() order). */
export async function collectSnapshot(client) {
  const snapshot = {};
  for (const [key, sql] of Object.entries(QUERIES)) {
    const { rows } = await client.query(sql);
    snapshot[key] = rows.map((row) =>
      Object.values(row)
        .map((v) => v ?? '')
        .join('|'),
    );
  }
  snapshot.tableGrants = snapshot.tableGrants.filter((line) => line !== PLAN_GRANT);
  return snapshot;
}

/** Section-by-section comparison. Returns drift lines; an empty array means no drift. */
export function diffSnapshot(golden, live) {
  const drift = [];
  for (const key of Object.keys(golden)) {
    const want = new Set(golden[key]);
    const got = new Set(live[key] ?? []);
    for (const entry of want) if (!got.has(entry)) drift.push(`${key}: MISSING ${entry}`);
    for (const entry of got) if (!want.has(entry)) drift.push(`${key}: UNEXPECTED ${entry}`);
  }
  return drift;
}

async function main() {
  const url = process.env.MIGRATION_PLAN_DATABASE_URL;
  if (!url) {
    process.stderr.write(
      'check-security-golden: MIGRATION_PLAN_DATABASE_URL is required (no fallback)\n',
    );
    process.exit(1);
  }
  const golden = JSON.parse(readFileSync(GOLDEN_PATH, 'utf8'));
  const client = new pg.Client({ connectionString: url });
  try {
    await client.connect();
    await client.query('BEGIN TRANSACTION READ ONLY');
    const drift = diffSnapshot(golden, await collectSnapshot(client));
    await client.query('ROLLBACK');
    if (drift.length > 0) {
      process.stderr.write(`security golden: DRIFT (${drift.length})\n`);
      for (const entry of drift.slice(0, 50)) process.stderr.write(`  ${entry}\n`);
      process.exit(1);
    }
    process.stdout.write(
      'security golden: no drift (policies, grants, triggers, guard function)\n',
    );
  } catch (error) {
    process.stderr.write(`security golden: ${error instanceof Error ? error.message : error}\n`);
    process.exit(1);
  } finally {
    await client.end().catch(() => {});
  }
}

if (process.argv[1] === import.meta.filename) await main();
