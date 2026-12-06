import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { ROLE_MEMBERSHIP_SQL, RUNTIME_ROLE_SETTINGS } from '../../src/platform/db/migrate.js';

/**
 * PB-1..PB-6 and PB-3 on real PG16. The bootstrap is run as a NON-superuser owner (SET SESSION AUTHORIZATION, so
 * RESET ROLE returns to the owner, as on Neon). Roles are cluster-wide, so every role name is rewritten to a
 * per-run prefix; the SQL is otherwise byte-identical to the shipped file.
 */
const here = dirname(fileURLToPath(import.meta.url));
const BOOTSTRAP = readFileSync(join(here, '../../db/production-bootstrap.sql'), 'utf8');

/** The shipped plan query, read verbatim from the script (no interpolation, no escapes), so it cannot drift. */
const PLAN_SCRIPT = readFileSync(join(here, '../../scripts/migration-plan.mjs'), 'utf8');
const WRITE_CAPABILITY_SQL =
  /const WRITE_CAPABILITY_SQL = `([\s\S]*?)`;/.exec(PLAN_SCRIPT)?.[1] ?? '';
if (!WRITE_CAPABILITY_SQL.includes('p.prosecdef'))
  throw new Error('could not read WRITE_CAPABILITY_SQL');

const suffix = randomUUID().replace(/-/g, '').slice(0, 10);
const prefix = `pb${suffix}_`;
const rename = (sql: string): string => sql.replaceAll('vproject_', prefix);
const ROLE = (name: string): string => `${prefix}${name}`;
const OWNER = `${prefix}owner`;
const OTHER = `${prefix}other`;
const PLAN = `${prefix}plan`;
const DATABASE = `pb_${suffix}`;

/** psql-free runner: drop the \set line and wrap the file in one transaction, as `psql -1` does. */
const bootstrapBody = rename(BOOTSTRAP.replace(/^\\set ON_ERROR_STOP on\s*$/m, ''));

let container: StartedPostgreSqlContainer | undefined;
let adminUrl: string;
let dbUrl: string;

async function asAdmin<T>(sql: string, fn?: (c: pg.Client) => Promise<T>): Promise<T | undefined> {
  const root = new pg.Client({ connectionString: adminUrl });
  await root.connect();
  try {
    await root.query(sql);
    return fn ? await fn(root) : undefined;
  } finally {
    await root.end();
  }
}

/** Superuser statements that must run inside the test database (schemas, functions). */
async function onDatabase(sql: string): Promise<void> {
  const client = new pg.Client({ connectionString: dbUrl });
  await client.connect();
  try {
    await client.query(sql);
  } finally {
    await client.end();
  }
}

/** Runs `body` on the database as the non-superuser owner. The session is authorized as the owner. */
async function asOwner(sql: string, authorization: string = OWNER): Promise<void> {
  const client = new pg.Client({ connectionString: dbUrl });
  await client.connect();
  try {
    await client.query(`SET SESSION AUTHORIZATION ${authorization}`);
    await client.query(sql);
  } finally {
    await client.end();
  }
}

/** Returns the error message, or null. A failed multi-statement query aborts its transaction; closing the client rolls back. */
async function runBootstrap(): Promise<string | null> {
  try {
    await asOwner(`BEGIN;\n${bootstrapBody}\nCOMMIT;`);
    return null;
  } catch (error) {
    return (error as Error).message;
  }
}

const settingsOf = async (role: string): Promise<string[]> => {
  const result = await asAdmin('SELECT 1', (c) =>
    c.query<{ setconfig: string[] | null }>(
      `SELECT s.setconfig FROM pg_db_role_setting s JOIN pg_roles r ON r.oid = s.setrole
        WHERE s.setdatabase = 0 AND r.rolname = $1`,
      [role],
    ),
  );
  return result?.rows[0]?.setconfig ?? [];
};

const preflight = async (): Promise<string | null> => {
  try {
    await asOwner(`BEGIN READ ONLY;\n${rename(ROLE_MEMBERSHIP_SQL)}\nCOMMIT;`);
    return null;
  } catch (error) {
    return (error as Error).message;
  }
};

beforeAll(async () => {
  const external = process.env['TEST_PG_ADMIN_URL'];
  if (external) {
    adminUrl = external;
  } else {
    container = await new PostgreSqlContainer('postgres:16-alpine').start();
    adminUrl = container.getConnectionUri();
  }
  await asAdmin(
    `CREATE ROLE ${OWNER} LOGIN NOSUPERUSER CREATEROLE NOCREATEDB NOREPLICATION NOBYPASSRLS;
     CREATE ROLE ${PLAN} NOLOGIN;`,
  );
  await asAdmin(`CREATE DATABASE ${DATABASE} OWNER ${OWNER}`);
  const url = new URL(adminUrl);
  url.pathname = `/${DATABASE}`;
  dbUrl = url.toString();
}, 180_000);

afterAll(async () => {
  await asAdmin(`DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`).catch(() => {});
  const runtime = Object.keys(RUNTIME_ROLE_SETTINGS).map((r) => ROLE(r.replace('vproject_', '')));
  for (const role of [OWNER, OTHER, PLAN, ...runtime, ROLE('migrator')]) {
    await asAdmin(`DROP ROLE IF EXISTS ${role}`).catch(() => {});
  }
  await container?.stop();
});

describe('production bootstrap on PG16 as a non-superuser owner (PB-1, PB-2, PB-5, PB-6)', () => {
  it('runs clean as the owner, and a second run is a no-op (idempotent)', async () => {
    expect(await runBootstrap()).toBeNull();
    expect(await runBootstrap()).toBeNull();
  }, 60_000);

  it('a plain grant from another grantor fails the assert and commits nothing (PB-3)', async () => {
    await asAdmin(`CREATE ROLE ${OTHER} NOLOGIN`);
    // OTHER is an admin of the migrator without inheriting from it, so only the owner's row is the mistake.
    await asAdmin(
      `GRANT ${ROLE('migrator')} TO ${OTHER} WITH ADMIN OPTION, INHERIT FALSE, SET TRUE`,
    );
    // The owner's membership is granted by OTHER, with INHERIT: the exact mistake the assert must catch.
    await asOwner(`GRANT ${ROLE('migrator')} TO ${OWNER}`, OTHER);
    // A marker the failed run would have reset to 60s. It must survive, which proves the rollback.
    await asAdmin(`ALTER ROLE ${ROLE('worker')} SET statement_timeout = '999s'`);

    const error = await runBootstrap();
    expect(error).toMatch(/production bootstrap assert failed; nothing was committed/);
    expect(error).toMatch(/membership:/);
    expect(await settingsOf(ROLE('worker'))).toContain('statement_timeout=999s');

    // The DEPLOY_ENV.md remedy: revoke the other grantor's row, then re-run. The bootstrap re-grants correctly.
    await asAdmin(`REVOKE ${ROLE('migrator')} FROM ${OWNER} GRANTED BY ${OTHER}`);
    expect(await runBootstrap()).toBeNull();
    expect(await settingsOf(ROLE('worker'))).toContain('statement_timeout=60s');
    await asAdmin(`REVOKE ${ROLE('migrator')} FROM ${OTHER}`).catch(() => {});
    await asAdmin(`DROP ROLE IF EXISTS ${OTHER}`);
  }, 120_000);

  it('the runtime timeouts match RUNTIME_ROLE_SETTINGS on every role (PB-6)', async () => {
    for (const [role, values] of Object.entries(RUNTIME_ROLE_SETTINGS)) {
      const setconfig = await settingsOf(ROLE(role.replace('vproject_', '')));
      for (const [key, value] of Object.entries(values)) {
        expect(setconfig).toContain(`${key}=${value}`);
      }
    }
  }, 60_000);

  it('the MR-1 preflight passes on the bootstrapped cluster, then fails closed on each violation', async () => {
    expect(await preflight()).toBeNull();

    // PB-2: a runtime-to-runtime membership (identity granted to app), in either direction.
    await asAdmin(`GRANT ${ROLE('identity')} TO ${ROLE('app')}`);
    expect(await preflight()).toMatch(/RUNTIME_GRANTED_TO_|MEMBER_OF_/);
    await asAdmin(`REVOKE ${ROLE('identity')} FROM ${ROLE('app')}`);
    expect(await preflight()).toBeNull();

    // PB-5: PUBLIC may connect or create temp tables. The preflight must refuse.
    await asAdmin(`GRANT CONNECT ON DATABASE ${DATABASE} TO PUBLIC`);
    expect(await preflight()).toMatch(/PUBLIC_DATABASE_PRIVILEGE/);
    await asAdmin(`REVOKE ALL ON DATABASE ${DATABASE} FROM PUBLIC`);
    expect(await preflight()).toBeNull();

    // PB-6: a missing runtime timeout is refused.
    await asAdmin(`ALTER ROLE ${ROLE('app')} RESET statement_timeout`);
    expect(await preflight()).toMatch(/SETTING_MISSING:/);
    await asAdmin(`ALTER ROLE ${ROLE('app')} SET statement_timeout = '15s'`);
    expect(await preflight()).toBeNull();
  }, 120_000);
});

describe('plan capability check covers every non-system schema (N-36-7, C2R-3)', () => {
  it('detects a SECURITY DEFINER function in public, and in a future schema', async () => {
    // Schema objects live in the test database, so run this on dbUrl, not on the admin database.
    await onDatabase(
      `CREATE FUNCTION public.pb_definer_${suffix}() RETURNS int LANGUAGE sql SECURITY DEFINER AS 'SELECT 1'`,
    );
    const query = async (): Promise<{ definer_execute: boolean; sequence_priv: boolean }> => {
      const client = new pg.Client({ connectionString: dbUrl });
      await client.connect();
      try {
        await client.query(`SET SESSION AUTHORIZATION ${PLAN}`);
        return (await client.query(WRITE_CAPABILITY_SQL)).rows[0];
      } finally {
        await client.end();
      }
    };
    expect((await query()).definer_execute).toBe(true);

    await onDatabase(`DROP FUNCTION public.pb_definer_${suffix}()`);
    await onDatabase(`CREATE SCHEMA pb_future_${suffix}`);
    await onDatabase(
      `CREATE FUNCTION pb_future_${suffix}.pb_definer() RETURNS int LANGUAGE sql SECURITY DEFINER AS 'SELECT 1'`,
    );
    expect((await query()).definer_execute).toBe(true);
    await onDatabase(`DROP SCHEMA pb_future_${suffix} CASCADE`);
  }, 120_000);
});
