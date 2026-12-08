import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { runMigrations } from '../../src/platform/db/migrate.js';

/**
 * A-38-1: the REAL migrations, the REAL role names, the shipped bootstrap, and the shipped `--preflight-only` CLI, in
 * the production order from DEPLOY_ENV.md: bootstrap (creates the roles), migrate as vproject_migrator, bootstrap
 * again (the step that always exited 3 before this fix), then the preflight. Every step must pass, and the negative
 * cases must still fail.
 *
 * Roles are cluster-wide with real names, so this file owns its cluster: TEST_PB_REAL_ADMIN_URL, else its own
 * container. TEST_PB_REAL_ADMIN_URL must point to a THROWAWAY cluster only: the run creates and then drops
 * vproject_* roles there, and it refuses (throws) if any vproject_* role already exists (R2-1). Never share it with another suite. The migrator's password is generated here, set on the role, and
 * passed only in the child environment; it is never written to a file.
 */
const here = dirname(fileURLToPath(import.meta.url));
const BOOTSTRAP_BODY = readFileSync(
  join(here, '../../db/production-bootstrap.sql'),
  'utf8',
).replace(/^\\set ON_ERROR_STOP on\s*$/m, '');
const BACKEND_ROOT = join(here, '../..');

const id = randomUUID().replace(/-/g, '').slice(0, 12);
const OWNER = `pbreal_owner_${id}`;
const DATABASE = `pbreal_${id}`;
const MIGRATOR_PASSWORD = randomUUID();
const THIRD = `pbreal_third_${id}`;
const THIRD2 = `pbreal_third2_${id}`;
const OTHER2 = `pbreal_other2_${id}`;

let container: StartedPostgreSqlContainer | undefined;
let adminUrl: string;
let dbUrl: string;
let migratorUrl: string;

async function asAdmin(sql: string): Promise<void> {
  const root = new pg.Client({ connectionString: adminUrl });
  await root.connect();
  try {
    await root.query(sql);
  } finally {
    await root.end();
  }
}

async function onDatabase(sql: string): Promise<void> {
  const client = new pg.Client({ connectionString: dbUrl });
  await client.connect();
  try {
    await client.query(sql);
  } finally {
    await client.end();
  }
}

/** The shipped bootstrap, as the owner. Returns the error message, or null. The file owns its BEGIN/COMMIT. */
async function runBootstrap(): Promise<string | null> {
  const client = new pg.Client({ connectionString: dbUrl });
  await client.connect();
  try {
    await client.query(`SET SESSION AUTHORIZATION ${OWNER}`);
    await client.query(BOOTSTRAP_BODY);
    return null;
  } catch (error) {
    return (error as Error).message;
  } finally {
    await client.end();
  }
}

/** The shipped `--preflight-only` entrypoint, run as a child process with the migrator's URL in its environment. */
function runPreflightCli(): { status: number | null; output: string } {
  const result = spawnSync(
    process.execPath,
    ['--import', 'tsx', 'src/platform/db/migrate.ts', '--preflight-only'],
    {
      cwd: BACKEND_ROOT,
      encoding: 'utf8',
      env: {
        PATH: process.env['PATH'] ?? '',
        HOME: process.env['HOME'] ?? '',
        NODE_ENV: 'development',
        MIGRATION_DATABASE_URL: migratorUrl,
      },
    },
  );
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

/** True only when this run created the cluster's roles, so teardown may drop them (R2-1). */
let ownsRoles = false;

beforeAll(async () => {
  const external = process.env['TEST_PB_REAL_ADMIN_URL'];
  if (external) {
    adminUrl = external;
  } else {
    container = await new PostgreSqlContainer('postgres:16-alpine').start();
    adminUrl = container.getConnectionUri();
  }
  // R2-1: refuse a cluster that already holds any vproject_ role. Roles are cluster-wide, so reusing such a cluster
  // would test against another suite's state, and teardown would drop it. Throw, never skip.
  const probe = new pg.Client({ connectionString: adminUrl });
  await probe.connect();
  let existing: string[];
  try {
    const r = await probe.query<{ rolname: string }>(
      `SELECT rolname FROM pg_roles WHERE left(rolname, 9) = 'vproject_' ORDER BY rolname`,
    );
    existing = r.rows.map((row) => row.rolname);
  } finally {
    await probe.end();
  }
  if (existing.length > 0) {
    throw new Error(
      `pb-bootstrap-real: the target cluster already has vproject_ roles (${existing.join(', ')}). ` +
        'TEST_PB_REAL_ADMIN_URL must point to a throwaway cluster only; refusing to run.',
    );
  }
  ownsRoles = true;
  await asAdmin(
    `CREATE ROLE ${OWNER} LOGIN NOSUPERUSER CREATEROLE NOCREATEDB NOREPLICATION NOBYPASSRLS`,
  );
  await asAdmin(`CREATE DATABASE ${DATABASE} OWNER ${OWNER}`);
  const db = new URL(adminUrl);
  db.pathname = `/${DATABASE}`;
  dbUrl = db.toString();
  const migrator = new URL(dbUrl);
  migrator.username = 'vproject_migrator';
  migrator.password = MIGRATOR_PASSWORD;
  migratorUrl = migrator.toString();
}, 300_000);

afterAll(async () => {
  if (adminUrl && ownsRoles) {
    await asAdmin(`DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`).catch(() => {});
    for (const role of [
      OWNER,
      THIRD,
      THIRD2,
      OTHER2,
      'vproject_migrator',
      'vproject_app',
      'vproject_worker',
      'vproject_identity',
    ]) {
      await asAdmin(`DROP ROLE IF EXISTS ${role}`).catch(() => {});
    }
  }
  await container?.stop();
}, 300_000);

describe('A-38-1: the real migrations, bootstrap, and --preflight-only all pass together (PG16)', () => {
  it('bootstrap, migrate as vproject_migrator, bootstrap again, then --preflight-only: every step passes', async () => {
    // 1. Bootstrap: creates the four roles, the owner's migrator row, the grants, and the final assert.
    expect(await runBootstrap()).toBeNull();

    // 2. Migrate as the real migrator, through the real chain (0002 grants identity USAGE on platform).
    await asAdmin(`ALTER ROLE vproject_migrator PASSWORD '${MIGRATOR_PASSWORD}'`);
    await runMigrations(migratorUrl, { nodeEnv: 'development' });

    // 3. The second bootstrap run, after db:migrate. It must exit 0 (A-38-1).
    expect(await runBootstrap()).toBeNull();
    expect(await runBootstrap()).toBeNull();

    // 4. The shipped preflight entrypoint, on the migrated cluster.
    const preflight = runPreflightCli();
    expect(preflight.output).toMatch(/MR-1 preflight passed; nothing applied/);
    expect(preflight.status).toBe(0);
  }, 600_000);

  it('the real migrations gave identity USAGE on platform, and the allowlist still refuses identity USAGE on ordering', async () => {
    const check = await new pg.Client({ connectionString: dbUrl });
    await check.connect();
    try {
      const r = await check.query<{ platform: boolean; ordering: boolean }>(
        `SELECT has_schema_privilege('vproject_identity', 'platform', 'USAGE') AS platform,
                has_schema_privilege('vproject_identity', 'ordering', 'USAGE') AS ordering`,
      );
      expect(r.rows[0]).toEqual({ platform: true, ordering: false });
    } finally {
      await check.end();
    }

    // Negative: identity USAGE on a schema outside the allowlist is refused by the bootstrap AND the preflight.
    await onDatabase('GRANT USAGE ON SCHEMA ordering TO vproject_identity');
    try {
      expect(await runBootstrap()).toMatch(/usage: vproject_identity has USAGE on ordering/);
      expect(runPreflightCli().output).toMatch(/USAGE_NOT_ALLOWED:vproject_identity:ordering/);
    } finally {
      await onDatabase('REVOKE USAGE ON SCHEMA ordering FROM vproject_identity');
    }
    // Restored: both pass again.
    expect(await runBootstrap()).toBeNull();
    expect(runPreflightCli().status).toBe(0);
  }, 600_000);

  it('the preflight refuses a non-owner ADMIN-only row on a vproject role, and passes once it is removed (C4-4)', async () => {
    await asAdmin(`CREATE ROLE ${THIRD} NOLOGIN`);
    try {
      await asAdmin(`GRANT vproject_app TO ${THIRD} WITH ADMIN OPTION`);
      expect(runPreflightCli().output).toMatch(
        new RegExp(`MEMBERSHIP_NOT_ALLOWED:${THIRD}:vproject_app`),
      );
      expect(await runBootstrap()).toMatch(/membership:/);
    } finally {
      await asAdmin(`REVOKE vproject_app FROM ${THIRD}`);
    }
    expect(runPreflightCli().status).toBe(0);
    expect(await runBootstrap()).toBeNull();
  }, 600_000);

  it('C4-4: a non-superuser grantor (the owner grants a runtime role to a third role) fails the bootstrap and --preflight-only', async () => {
    await asAdmin(`CREATE ROLE ${THIRD2} NOLOGIN`);
    // The owner holds ADMIN on the roles it created, so it can grant. The grantor here is the owner, not a superuser.
    const grantor = new pg.Client({ connectionString: adminUrl });
    await grantor.connect();
    try {
      await grantor.query(`SET SESSION AUTHORIZATION ${OWNER}`);
      await grantor.query(`GRANT vproject_app TO ${THIRD2}`);
    } finally {
      await grantor.end();
    }
    try {
      expect(await runBootstrap()).toMatch(/membership:/);
      const preflight = runPreflightCli();
      expect(preflight.status).not.toBe(0);
      expect(preflight.output).toMatch(new RegExp(`MEMBERSHIP_NOT_ALLOWED:${THIRD2}:vproject_app`));
    } finally {
      await asAdmin(`REVOKE vproject_app FROM ${THIRD2} GRANTED BY ${OWNER}`);
      await asAdmin(`DROP ROLE IF EXISTS ${THIRD2}`);
    }
    expect(await runBootstrap()).toBeNull();
    expect(runPreflightCli().status).toBe(0);
  }, 600_000);

  it('C4-4: a duplicated owner row (a second grantor adds a SET-only row for the owner) fails the bootstrap and --preflight-only', async () => {
    // PostgreSQL keys a membership row on (role, member, grantor). A superuser's GRANT would merge into the creator's
    // ADMIN row, so the second row comes from a distinct grantor: an admin role OTHER2 that is not the owner.
    await asAdmin(`CREATE ROLE ${OTHER2} NOLOGIN`);
    await asAdmin(
      `GRANT vproject_migrator TO ${OTHER2} WITH ADMIN OPTION, INHERIT FALSE, SET TRUE`,
    );
    const grantor = new pg.Client({ connectionString: adminUrl });
    await grantor.connect();
    try {
      await grantor.query(`SET SESSION AUTHORIZATION ${OTHER2}`);
      await grantor.query(`GRANT vproject_migrator TO ${OWNER} WITH INHERIT FALSE, SET TRUE`);
    } finally {
      await grantor.end();
    }
    try {
      expect(await runBootstrap()).toMatch(/membership:/);
      const preflight = runPreflightCli();
      expect(preflight.status).not.toBe(0);
      expect(preflight.output).toMatch(
        new RegExp(`MEMBERSHIP_NOT_ALLOWED:${OWNER}:vproject_migrator`),
      );
    } finally {
      // Remove exactly the row OTHER2 granted, then OTHER2's own admin row. The owner's own row is untouched.
      await asAdmin(`REVOKE vproject_migrator FROM ${OWNER} GRANTED BY ${OTHER2}`);
      await asAdmin(`REVOKE vproject_migrator FROM ${OTHER2}`);
      await asAdmin(`DROP ROLE IF EXISTS ${OTHER2}`);
    }
    expect(await runBootstrap()).toBeNull();
    expect(runPreflightCli().status).toBe(0);
  }, 600_000);
});
