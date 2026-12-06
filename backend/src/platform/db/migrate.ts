import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import pg from 'pg';
import { ConfigError, postgresRequiresTls } from '../config.js';
import { allowMissingRoles, assertLocalRolesTarget } from './localRoles.js';
import { provisionLocalRolePasswords } from './roles.js';

export const MIGRATIONS_FOLDER = fileURLToPath(new URL('../../../db/migrations', import.meta.url));
export const ROLES_SQL_PATH = fileURLToPath(new URL('../../../db/roles.sql', import.meta.url));
export const LOCAL_GRANTS_SQL_PATH = fileURLToPath(
  new URL('../../../db/local-grants.sql', import.meta.url),
);

async function execSqlFile(client: pg.Client, path: string): Promise<void> {
  const sql = await readFile(path, 'utf8');
  await client.query(sql);
}

export async function applyRoles(
  client: pg.Client,
  rolesSqlPath: string = ROLES_SQL_PATH,
): Promise<void> {
  await execSqlFile(client, rolesSqlPath);
}

const FORBIDDEN_MIGRATE_USERS = new Set(['vproject_app', 'vproject_worker', 'vproject_identity']);

/**
 * C3-6 / R1-4: TLS must be stated exactly once, by sslmode. `postgresRequiresTls` reads one sslmode, but a driver
 * may use another, so a duplicate is refused. Keys are compared decoded and lower-cased (`SSLMODE`, `%73slmode`).
 * Parameters that can change which server or certificate is trusted are refused outright. Returns the problem,
 * or null when the URL is unambiguous. `field` names the variable in the message (plan and migrate differ).
 */
export const REFUSED_TLS_PARAMS = [
  'ssl',
  'sslrootcert',
  'sslcert',
  'sslkey',
  'uselibpqcompat',
] as const;
export function tlsAmbiguityIssue(url: string, field = 'MIGRATION_DATABASE_URL'): string | null {
  const parsed = new URL(url);
  const keys = [...parsed.searchParams.keys()].map((k) => k.trim().toLowerCase());
  if (keys.filter((k) => k === 'sslmode').length > 1) {
    return `production ${field} must state sslmode exactly once`;
  }
  const refused = keys.find((k) => (REFUSED_TLS_PARAMS as readonly string[]).includes(k));
  if (refused !== undefined) {
    return `production ${field} must not use the ${refused} parameter; use sslmode=require|verify-ca|verify-full`;
  }
  return null;
}

export function loadMigrateDatabaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  const url = env['MIGRATION_DATABASE_URL'];
  if (!url) {
    throw new ConfigError([
      { field: 'MIGRATION_DATABASE_URL', message: 'MIGRATION_DATABASE_URL is required' },
    ]);
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new ConfigError([{ field: 'MIGRATION_DATABASE_URL', message: 'must be a valid URL' }]);
  }
  if (!/^postgres(ql)?:$/.test(parsed.protocol)) {
    throw new ConfigError([
      { field: 'MIGRATION_DATABASE_URL', message: 'must be a postgres:// URL' },
    ]);
  }
  const user = decodeURIComponent(parsed.username);
  if (FORBIDDEN_MIGRATE_USERS.has(user)) {
    throw new ConfigError([
      {
        field: 'MIGRATION_DATABASE_URL',
        message: 'must not use the app, worker, or identity role',
      },
    ]);
  }
  const tlsProblem = tlsAmbiguityIssue(url, 'MIGRATION_DATABASE_URL');
  if (env['NODE_ENV'] === 'production' && tlsProblem) {
    throw new ConfigError([{ field: 'MIGRATION_DATABASE_URL', message: tlsProblem }]);
  }
  if (env['NODE_ENV'] === 'production' && !postgresRequiresTls(url)) {
    throw new ConfigError([
      {
        field: 'MIGRATION_DATABASE_URL',
        message:
          'production MIGRATION_DATABASE_URL must require TLS (sslmode=require|verify-ca|verify-full)',
      },
    ]);
  }
  return url;
}

/** The only bypass 0030 honours. Named here so the preflight and the SQL cannot drift apart. */
export const MISSING_ROLES_GUC = 'vproject.allow_missing_roles';

/**
 * MR1-9: the one bare COALESCE read the lint allowlist permits. A plain literal, not interpolated, so
 * the allowlist pins the full normalized statement, setting and count (a unit test asserts they match).
 */
export const PREFLIGHT_SETTING_SQL =
  "SELECT COALESCE(current_setting('vproject.allow_missing_roles', true), '') AS setting";

/** Minimal shape so the preflight is unit-testable without a live cluster. */
export interface SettingReader {
  query(sql: string): Promise<{ rows: { setting: string | null }[] }>;
}

/**
 * MR-1 preflight, fail closed. The bypass exists for role-less local/Testcontainers clusters only,
 * so refuse it when NODE_ENV=production or the host is not loopback/private — and refuse a merely
 * *present* flag there, since a persisted ALTER DATABASE ... SET would disable the invariants on
 * every later run.
 */
export async function assertMissingRolesPreflight(
  client: SettingReader,
  databaseUrl: string,
  nodeEnv: string | undefined = process.env['NODE_ENV'],
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  try {
    new URL(databaseUrl);
  } catch {
    throw new ConfigError([{ field: 'MIGRATION_DATABASE_URL', message: 'must be a valid URL' }]);
  }
  // A-32-2 / F-1: the ONLY permissive context is the one allowMissingRoles admits (NODE_ENV=test on
  // loopback/socket). So development, staging, unset env and every non-local target refuse the flag.
  const restricted = !allowMissingRoles(databaseUrl, nodeEnv, env);

  const result = await client.query(PREFLIGHT_SETTING_SQL);
  const setting = result.rows[0]?.setting ?? null;
  const present = setting !== null && setting !== '';

  // MR1-7: the old `restricted && allowMissingRoles(...)` branch is now unreachable by construction.
  if (restricted && present) {
    throw new ConfigError([
      {
        field: MISSING_ROLES_GUC,
        message:
          'must not be set for production or non-local migrate targets (MR-1 role invariants are fail closed)',
      },
    ]);
  }
}

/** MR1-9: only the exact string 'on' enables the bypass — not 'ON', 'true', '1' or any truthy value. */
export function isMissingRolesBypass(setting: string | null | undefined): boolean {
  return setting === 'on';
}

/** The forward migration whose assertions the preflight re-runs on every migrate (A-29-1). */
const ROLE_INVARIANTS_TAG = '0030_mr1_role_invariants';

/**
 * A-29-1: drizzle skips an applied migration, so role drift after the first migrate (e.g. BYPASSRLS
 * granted to vproject_app) would never be re-checked. Re-run the shipped assertions on EVERY
 * migrate. The SQL is read from the migration file, not duplicated, so the two cannot drift; it is
 * catalog-read-only and safe to repeat. assertMissingRolesPreflight has already refused the bypass
 * for production/non-local targets by the time this runs.
 */
export async function assertRoleInvariants(client: SettingReader): Promise<void> {
  const sql = await readFile(join(MIGRATIONS_FOLDER, `${ROLE_INVARIANTS_TAG}.sql`), 'utf8');
  await client.query(sql);
}

/**
 * PB-6: the ALTER ROLE ... SET values production-bootstrap.sql applies. The bootstrap, db/roles.sql and the
 * preflight all read this one table, and a unit test pins the two SQL files to it.
 */
export const RUNTIME_ROLE_SETTINGS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  vproject_app: {
    statement_timeout: '15s',
    lock_timeout: '5s',
    idle_in_transaction_session_timeout: '30s',
  },
  vproject_identity: {
    statement_timeout: '15s',
    lock_timeout: '5s',
    idle_in_transaction_session_timeout: '30s',
  },
  vproject_worker: {
    statement_timeout: '60s',
    lock_timeout: '5s',
    idle_in_transaction_session_timeout: '30s',
  },
  vproject_migrator: {
    statement_timeout: '15min',
    lock_timeout: '10s',
    idle_in_transaction_session_timeout: '60s',
  },
};

/** The three runtime roles the preflight checks (PB-6 and PB-2). The migrator is checked by the bootstrap. */
export const RUNTIME_ROLES = ['vproject_app', 'vproject_identity', 'vproject_worker'] as const;

/** PB-5 / C2R-4: session env that would silently retarget a plan or migrate away from the URL it was given. */
export const FORBIDDEN_SESSION_ENV = [
  'PGOPTIONS',
  'PGUSER',
  'PGHOST',
  'PGHOSTADDR',
  'PGPORT',
  'PGDATABASE',
  'PGSERVICE',
  'PGSERVICEFILE',
  'PGSSLMODE',
  'PGSSLROOTCERT',
  'PGSSLCERT',
  'PGSSLKEY',
] as const;

/** C2R-4: refuse before any connection is opened. Throws so both the plan and migrate entrypoints fail closed. */
export function assertNoSessionEnv(env: NodeJS.ProcessEnv = process.env): void {
  const set = FORBIDDEN_SESSION_ENV.filter((name) => {
    const value = env[name];
    return value !== undefined && value !== '';
  });
  if (set.length > 0) {
    throw new ConfigError([
      {
        field: set.join(','),
        message:
          'must not be set in the process environment (it can retarget or re-role the connection); unset it and pass the full URL',
      },
    ]);
  }
}

/** MR1-1: wider than the frozen 0030 and UNCONDITIONAL — there is no bypass branch, so setting the GUC
 * cannot switch it off. Absent roles yield no rows, so local test runs still pass. Catalog reads only.
 * Refuses: a runtime role's own SUPERUSER/BYPASSRLS/CREATEROLE/CREATEDB; transitively reachable
 * privileged roles and pg_read_all_data/pg_write_all_data/pg_execute_server_program (UNION dedupes);
 * an RLS table owned by a runtime role OR anything in its transitive closure — A-32-1/F-2, FORCE is
 * irrelevant because an owner can drop the policy; a SUPERUSER/BYPASSRLS migrator; and any persisted
 * allow_missing_roles, matched with lower() so a quoted uppercase name is caught (F-3).
 */
const RUNTIME_ARRAY_SQL = `ARRAY[${RUNTIME_ROLES.map((r) => `'${r}'`).join(', ')}]`;
const RUNTIME_SETTINGS_VALUES_SQL = Object.entries(RUNTIME_ROLE_SETTINGS)
  .filter(([role]) => (RUNTIME_ROLES as readonly string[]).includes(role))
  .flatMap(([role, settings]) =>
    Object.entries(settings).map(([key, value]) => `('${role}', '${key}=${value}')`),
  )
  .join(', ');

/** R1-2 / N-37-6: every vproject role whose memberships are checked, in BOTH directions (granted to it, or to it). */
export const MEMBERSHIP_ROLES = [
  'vproject_migrator',
  'vproject_app',
  'vproject_worker',
  'vproject_identity',
  'vproject_plan',
] as const;
/** R1-3: the only role settings allowed on the four bootstrap roles (the PB-6 keys). */
export const RUNTIME_SETTING_KEYS = [
  'statement_timeout',
  'lock_timeout',
  'idle_in_transaction_session_timeout',
] as const;
const MEMBERSHIP_ROLES_SQL = `ARRAY[${MEMBERSHIP_ROLES.map((r) => `'${r}'`).join(', ')}]`;
const BOOTSTRAP_ROLES_SQL = `ARRAY[${Object.keys(RUNTIME_ROLE_SETTINGS)
  .map((r) => `'${r}'`)
  .join(', ')}]`;
const SETTING_KEYS_SQL = `ARRAY[${RUNTIME_SETTING_KEYS.map((k) => `'${k}'`).join(', ')}]`;

/**
 * A-38-1 / N-38-2: the schemas each runtime role may hold USAGE on, and nothing else. APP_SCHEMAS is the app and
 * worker list (the bootstrap's app_schemas). vproject_identity holds identity plus platform, because frozen
 * 0002:232 and 0011:13 grant it USAGE on platform (audit log, outbox, idempotency). The bootstrap and the preflight
 * both read these constants, and a unit test pins the bootstrap text to them.
 */
export const APP_SCHEMAS = [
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
] as const;
export const IDENTITY_USAGE_SCHEMAS = ['identity', 'platform'] as const;
const APP_SCHEMAS_SQL = `ARRAY[${APP_SCHEMAS.map((s) => `'${s}'`).join(', ')}]`;
const IDENTITY_USAGE_SQL = `ARRAY[${IDENTITY_USAGE_SCHEMAS.map((s) => `'${s}'`).join(', ')}]`;

/**
 * N-37-6: the one allowlist predicate for pg_auth_members rows that touch a vproject role. Aliases: a = the
 * membership row, r = roleid's role, m = member's role, g = grantor's role. Allowed are (1) the creator's
 * ADMIN-only row on a vproject role, granted by a superuser (PostgreSQL records it when the owner creates the
 * role), and (2) the owner's SET-only row on vproject_migrator, granted by the owner. "The owner" is the database
 * owner (pg_database.datdba), which both this preflight and the bootstrap can read. The bootstrap file carries
 * this exact text; a unit test pins the two together.
 */
export const MEMBERSHIP_ALLOWED_SQL = `((a.admin_option AND NOT a.inherit_option AND NOT a.set_option AND g.rolsuper AND r.rolname = ANY(${MEMBERSHIP_ROLES_SQL}) AND NOT m.rolname = ANY(${MEMBERSHIP_ROLES_SQL}) AND a.member = (SELECT datdba FROM pg_database WHERE datname = current_database())) OR (r.rolname = 'vproject_migrator' AND a.set_option AND NOT a.inherit_option AND NOT a.admin_option AND a.grantor = a.member AND NOT m.rolname = ANY(${MEMBERSHIP_ROLES_SQL}) AND a.member = (SELECT datdba FROM pg_database WHERE datname = current_database())))`;

export const ROLE_MEMBERSHIP_SQL = `
DO $mr1mem$
DECLARE
  hits text;
BEGIN
  WITH RECURSIVE reachable(root, roleid) AS (
    SELECT r.rolname, m.roleid
      FROM pg_roles r JOIN pg_auth_members m ON m.member = r.oid
     WHERE r.rolname = ANY(${RUNTIME_ARRAY_SQL})
    UNION
    SELECT g.root, m.roleid
      FROM pg_auth_members m JOIN reachable g ON m.member = g.roleid
  ), closure(root, roleid) AS (
    SELECT rolname, oid FROM pg_roles
     WHERE rolname = ANY(${RUNTIME_ARRAY_SQL})
    UNION
    SELECT root, roleid FROM reachable
  ), findings AS (
    SELECT DISTINCT g.root || ':MEMBER_OF_' || p.rolname AS v
      FROM reachable g JOIN pg_roles p ON p.oid = g.roleid
     WHERE p.rolsuper OR p.rolbypassrls OR p.rolcreaterole
        OR p.rolname IN ('pg_read_all_data', 'pg_write_all_data', 'pg_execute_server_program')
        OR p.rolname = ANY(${RUNTIME_ARRAY_SQL})
    UNION ALL
    SELECT rm.rolname || ':RUNTIME_GRANTED_TO_' || rr.rolname
      FROM pg_auth_members m JOIN pg_roles rm ON rm.oid = m.member JOIN pg_roles rr ON rr.oid = m.roleid
     WHERE rm.rolname = ANY(${RUNTIME_ARRAY_SQL}) AND rr.rolname = ANY(${RUNTIME_ARRAY_SQL})
    UNION ALL
    SELECT 'MEMBERSHIP_NOT_ALLOWED:' || m.rolname || ':' || r.rolname
      FROM pg_auth_members a
      JOIN pg_roles r ON r.oid = a.roleid JOIN pg_roles m ON m.oid = a.member JOIN pg_roles g ON g.oid = a.grantor
     WHERE (r.rolname = ANY(${MEMBERSHIP_ROLES_SQL}) OR m.rolname = ANY(${MEMBERSHIP_ROLES_SQL}))
       AND NOT ${MEMBERSHIP_ALLOWED_SQL}
    UNION ALL
    SELECT 'SETTING_DATABASE:' || r.rolname || ':' || s.setdatabase
      FROM pg_db_role_setting s JOIN pg_roles r ON r.oid = s.setrole
     WHERE r.rolname = ANY(${BOOTSTRAP_ROLES_SQL}) AND s.setdatabase <> 0
    UNION ALL
    SELECT 'SETTING_NOT_ALLOWED:' || r.rolname || ':' || split_part(c, '=', 1)
      FROM pg_db_role_setting s JOIN pg_roles r ON r.oid = s.setrole
           CROSS JOIN LATERAL unnest(COALESCE(s.setconfig, ARRAY[]::text[])) AS c
     WHERE r.rolname = ANY(${BOOTSTRAP_ROLES_SQL}) AND s.setdatabase = 0
       AND split_part(c, '=', 1) <> ALL(${SETTING_KEYS_SQL})
    UNION ALL
    SELECT 'PUBLIC_DATABASE_PRIVILEGE:' || current_database()
      FROM (SELECT 1) one
     WHERE EXISTS (SELECT 1 FROM pg_roles WHERE rolname = ANY(${RUNTIME_ARRAY_SQL}))
       AND (has_database_privilege('public', current_database(), 'CONNECT')
         OR has_database_privilege('public', current_database(), 'TEMP'))
    UNION ALL
    SELECT 'SETTING_MISSING:' || e.role_name || ':' || e.setting
      FROM (VALUES ${RUNTIME_SETTINGS_VALUES_SQL}) AS e(role_name, setting)
     WHERE EXISTS (SELECT 1 FROM pg_roles WHERE rolname = ANY(${RUNTIME_ARRAY_SQL}))
       AND NOT EXISTS (
         SELECT 1 FROM pg_db_role_setting s JOIN pg_roles p ON p.oid = s.setrole
          WHERE s.setdatabase = 0 AND p.rolname = e.role_name AND e.setting = ANY(s.setconfig))
    UNION ALL
    -- N-38-2: the same USAGE rule the bootstrap's final assert enforces (A-38-1 for identity/platform).
    SELECT 'USAGE_NOT_ALLOWED:' || r.rolname || ':' || n.nspname
      FROM pg_roles r CROSS JOIN pg_namespace n
     WHERE r.rolname = ANY(${RUNTIME_ARRAY_SQL})
       AND left(n.nspname, 3) <> 'pg_' AND n.nspname <> 'information_schema'
       AND has_schema_privilege(r.rolname, n.nspname, 'USAGE')
       AND NOT n.nspname = ANY(CASE WHEN r.rolname = 'vproject_identity'
                                    THEN ${IDENTITY_USAGE_SQL} ELSE ${APP_SCHEMAS_SQL} END)
    UNION ALL
    -- N-38-2: PUBLIC must have no USAGE on schema public (an inherited USAGE would reach it too).
    SELECT 'PUBLIC_USAGE:public'
      FROM (SELECT 1) one
     WHERE EXISTS (SELECT 1 FROM pg_roles WHERE rolname = ANY(${RUNTIME_ARRAY_SQL}))
       AND EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'public')
       AND has_schema_privilege('public', 'public', 'USAGE')
    UNION ALL
    -- N-38-2: a password validity date in the past makes a bootstrap role unusable without anyone noticing.
    SELECT 'VALID_UNTIL_PAST:' || rolname
      FROM pg_roles
     WHERE rolname = ANY(${BOOTSTRAP_ROLES_SQL}) AND rolvaliduntil < now()
    UNION ALL
    SELECT rolname || ':' || a.attr FROM pg_roles r
      CROSS JOIN LATERAL (VALUES ('SUPERUSER', r.rolsuper), ('BYPASSRLS', r.rolbypassrls),
                                 ('CREATEROLE', r.rolcreaterole), ('CREATEDB', r.rolcreatedb)) AS a(attr, flag)
     WHERE r.rolname = ANY(${RUNTIME_ARRAY_SQL}) AND a.flag
    UNION ALL
    SELECT DISTINCT cl.root || ':OWNS_RLS_TABLE:' || n.nspname || '.' || t.relname
      FROM closure cl JOIN pg_class t ON t.relowner = cl.roleid
      JOIN pg_namespace n ON n.oid = t.relnamespace
     WHERE t.relrowsecurity AND t.relkind IN ('r', 'p')
    UNION ALL
    SELECT rolname || ':SUPERUSER' FROM pg_roles WHERE rolname = 'vproject_migrator' AND rolsuper
    UNION ALL
    SELECT rolname || ':BYPASSRLS' FROM pg_roles WHERE rolname = 'vproject_migrator' AND rolbypassrls
    UNION ALL
    SELECT 'PERSISTED_BYPASS:' || COALESCE(d.datname, 'ALL_DATABASES')
           || ':' || COALESCE(r.rolname, 'ALL_ROLES')
      FROM pg_db_role_setting s
      LEFT JOIN pg_database d ON d.oid = s.setdatabase
      LEFT JOIN pg_roles r ON r.oid = s.setrole
     WHERE EXISTS (SELECT 1 FROM unnest(s.setconfig) c WHERE lower(c) LIKE '${MISSING_ROLES_GUC}=%')
  )
  SELECT string_agg(v, ' ' ORDER BY v) INTO hits FROM findings;

  IF hits IS NOT NULL THEN
    RAISE EXCEPTION 'MR-1: role membership invariants violated: %', hits USING ERRCODE = '42501';
  END IF;
END
$mr1mem$;
`;

/** MR1-1: run alongside the frozen 0030 assertions on every migrate, with no bypass. */
export async function assertRoleMembership(client: SettingReader): Promise<void> {
  await client.query(ROLE_MEMBERSHIP_SQL);
}

/**
 * PM-C: read-only pre-flight for the db-migrate plan job. Runs the same checks migrate.ts runs before
 * it applies anything (bypass refusal, role invariants, transitive membership) and nothing else. The
 * caller is expected to hold a READ ONLY transaction, so a failing check cannot leave a write behind.
 */
export async function assertPlanPreflight(
  client: SettingReader,
  databaseUrl: string,
  nodeEnv: string | undefined = process.env['NODE_ENV'],
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  await assertMissingRolesPreflight(client, databaseUrl, nodeEnv, env);
  await assertRoleInvariants(client);
  await assertRoleMembership(client);
}

/**
 * PM-C: the migrate session waits at most this long for a lock. A migration that needs ACCESS
 * EXCLUSIVE on a busy table fails fast and the run is retried, instead of queueing behind live traffic.
 */
export const MIGRATE_LOCK_TIMEOUT = '5s';

export async function runMigrations(
  databaseUrl: string,
  options?: {
    applyRoles?: boolean;
    nodeEnv?: string;
    rolePassword?: string;
    preflightOnly?: boolean;
  },
): Promise<void> {
  const nodeEnv = options?.nodeEnv ?? process.env['NODE_ENV'];
  assertNoSessionEnv();
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    await assertMissingRolesPreflight(client, databaseUrl, nodeEnv);
    await client.query(`SET lock_timeout = '${MIGRATE_LOCK_TIMEOUT}'`);
    if (options?.applyRoles === true) {
      assertLocalRolesTarget(databaseUrl, nodeEnv);
      await applyRoles(client);
      if (options.rolePassword) {
        await provisionLocalRolePasswords(client, options.rolePassword);
      }
    }
    if (allowMissingRoles(databaseUrl, nodeEnv)) {
      await client.query(`SELECT set_config('vproject.allow_missing_roles', 'on', false)`);
    }
    if (nodeEnv === 'production') {
      const who = await client.query<{ current_user: string }>(`SELECT current_user`);
      if (who.rows[0]?.current_user !== 'vproject_migrator') {
        throw new Error('production migrate must connect as vproject_migrator');
      }
    }
    // A-29-1: re-assert role existence and attributes on every run, even when 0030 is already
    // applied and drizzle would skip it. Runs after the bypass GUC is set so local/test clusters
    // take the same branch 0030 would.
    await assertRoleInvariants(client);
    await assertRoleMembership(client);
    // C2: apply runs this first and logs the result; nothing is applied in this mode.
    if (options?.preflightOnly === true) return;
    await migrate(drizzle({ client }), { migrationsFolder: MIGRATIONS_FOLDER });
    // L-32-5: a migration could itself grant a privilege or hand over an RLS table.
    await assertRoleMembership(client);
    if (options?.applyRoles === true) {
      await execSqlFile(client, LOCAL_GRANTS_SQL_PATH);
    }
  } finally {
    await client.end();
  }
}

const isEntrypoint = process.argv[1] === fileURLToPath(import.meta.url);

if (isEntrypoint) {
  const applyRolesFlag = process.argv.includes('--apply-roles');
  const preflightOnly = process.argv.includes('--preflight-only');
  try {
    assertNoSessionEnv();
    const url = loadMigrateDatabaseUrl();
    const rolePassword = applyRolesFlag ? process.env['LOCAL_ROLE_PASSWORD'] : undefined;
    await runMigrations(url, {
      applyRoles: applyRolesFlag,
      preflightOnly,
      ...(rolePassword ? { rolePassword } : {}),
    });
    process.stdout.write(
      preflightOnly
        ? 'MR-1 preflight passed; nothing applied\n'
        : applyRolesFlag
          ? 'migrations + local roles applied\n'
          : 'migrations applied\n',
    );
  } catch (error) {
    if (error instanceof ConfigError) {
      process.stderr.write(`${error.message}\n`);
      process.exit(1);
    }
    throw error;
  }
}
