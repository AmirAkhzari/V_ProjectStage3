import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import pg from 'pg';
import { ConfigError, postgresRequiresTls } from '../config.js';
import {
  allowMissingRoles,
  assertLocalRolesTarget,
  isPrivateOrLoopbackHost,
} from './localRoles.js';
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
): Promise<void> {
  let host: string;
  try {
    host = new URL(databaseUrl).hostname;
  } catch {
    throw new ConfigError([{ field: 'MIGRATION_DATABASE_URL', message: 'must be a valid URL' }]);
  }
  const localTarget = isPrivateOrLoopbackHost(host);
  const restricted = nodeEnv === 'production' || !localTarget;

  const result = await client.query(
    `SELECT COALESCE(current_setting('${MISSING_ROLES_GUC}', true), '') AS setting`,
  );
  const setting = result.rows[0]?.setting ?? null;
  const present = setting !== null && setting !== '';

  if (restricted && present) {
    throw new ConfigError([
      {
        field: MISSING_ROLES_GUC,
        message:
          'must not be set for production or non-local migrate targets (MR-1 role invariants are fail closed)',
      },
    ]);
  }
  if (restricted && allowMissingRoles(databaseUrl, nodeEnv)) {
    throw new ConfigError([
      {
        field: MISSING_ROLES_GUC,
        message: 'the missing-roles bypass is refused for production or non-local targets',
      },
    ]);
  }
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

export async function runMigrations(
  databaseUrl: string,
  options?: { applyRoles?: boolean; nodeEnv?: string; rolePassword?: string },
): Promise<void> {
  const nodeEnv = options?.nodeEnv ?? process.env['NODE_ENV'];
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    await assertMissingRolesPreflight(client, databaseUrl, nodeEnv);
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
    await migrate(drizzle({ client }), { migrationsFolder: MIGRATIONS_FOLDER });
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
  try {
    const url = loadMigrateDatabaseUrl();
    const rolePassword = applyRolesFlag ? process.env['LOCAL_ROLE_PASSWORD'] : undefined;
    await runMigrations(url, {
      applyRoles: applyRolesFlag,
      ...(rolePassword ? { rolePassword } : {}),
    });
    process.stdout.write(
      applyRolesFlag ? 'migrations + local roles applied\n' : 'migrations applied\n',
    );
  } catch (error) {
    if (error instanceof ConfigError) {
      process.stderr.write(`${error.message}\n`);
      process.exit(1);
    }
    throw error;
  }
}
