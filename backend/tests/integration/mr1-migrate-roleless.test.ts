import { randomUUID } from 'node:crypto';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { applyRoles, runMigrations } from '../../src/platform/db/migrate.js';

/**
 * MR1-3: the real runMigrations() on a fresh database where ONLY the migrator exists — the exact
 * MR-1 window, since a cluster with no roles at all fails earlier for a different reason. The
 * refusal must leave no bookkeeping and no 0025+ table; then the same database must apply cleanly
 * once the roles exist, and a re-run must be a no-op.
 *
 * Needs the REAL vproject_* names, so it must OWN its cluster (TEST_PG_ROLELESS_ADMIN_URL, else its
 * own container) and never share it. nodeEnv is development: allowMissingRoles() bypasses on test.
 */
const MIGRATOR = 'vproject_migrator';
const MISSING = ['vproject_app', 'vproject_identity', 'vproject_worker'] as const;
const NODE_ENV = 'development';
const id = randomUUID().replace(/-/g, '').slice(0, 12);
const database = `mr1_roleless_${id}`;
const PASSWORD = 'roleless-test';

/** Tables created by 0025 and later — none may exist after a refused run. */
const LATE_TABLES = [
  'notification.driver_notifications',
  'customers.shops',
  'ordering.orders',
  'ordering.order_items',
  'delivery.assignments',
] as const;

/** 0029's two RESTRICTIVE policies, which a clean apply must leave behind. */
const RESTRICTIVE = [
  { schema: 'delivery', table: 'assignments', policy: 'assignments_driver_no_decision' },
  { schema: 'ordering', table: 'orders', policy: 'orders_staff_update' },
] as const;

let container: StartedPostgreSqlContainer | undefined;
let adminUrl: string;
let url: string;

async function admin(query: string): Promise<void> {
  const client = new pg.Client({ connectionString: adminUrl });
  await client.connect();
  try {
    await client.query(query);
  } finally {
    await client.end();
  }
}

/** Run a statement on the test database as the cluster admin. */
async function adminOnDb(query: string): Promise<pg.QueryResult> {
  const client = new pg.Client({ connectionString: adminUrl.replace(/\/[^/]*$/, `/${database}`) });
  await client.connect();
  try {
    return await client.query(query);
  } finally {
    await client.end();
  }
}

const inspect = async <T>(query: string): Promise<T[]> => (await adminOnDb(query)).rows as T[];

/** A refused run may leave the journal table absent entirely, which is zero rows. */
async function journalRows(): Promise<number> {
  try {
    const rows = await inspect<{ n: string }>(
      'SELECT count(*)::text AS n FROM drizzle.__drizzle_migrations',
    );
    return Number(rows[0]?.n);
  } catch (error) {
    if ((error as { code?: string }).code === '42P01') return 0;
    throw error;
  }
}

const lateTables = async (): Promise<string[]> => {
  const rows = await inspect<{ t: string }>(
    `SELECT table_schema || '.' || table_name AS t FROM information_schema.tables
      WHERE table_schema || '.' || table_name IN (${LATE_TABLES.map((t) => `'${t}'`).join(', ')})
      ORDER BY 1`,
  );
  return rows.map((r) => r.t);
};

beforeAll(async () => {
  const external = process.env['TEST_PG_ROLELESS_ADMIN_URL'];
  if (external) {
    adminUrl = external;
  } else {
    container = await new PostgreSqlContainer('postgres:16-alpine').start();
    adminUrl = container.getConnectionUri();
  }
  await admin(`CREATE DATABASE ${database}`);
  // Establish the window exactly rather than inheriting state: this suite owns its cluster.
  for (const role of [...MISSING, MIGRATOR]) await admin(`DROP ROLE IF EXISTS ${role}`);
  await admin(
    `CREATE ROLE ${MIGRATOR} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '${PASSWORD}'`,
  );
  // 0001 revokes ALL ON DATABASE from PUBLIC, which only the owner may do, so the migrator owns
  // the database and public schema, as production-bootstrap.sql sets up.
  await admin(`ALTER DATABASE ${database} OWNER TO ${MIGRATOR}`);
  await adminOnDb(`ALTER SCHEMA public OWNER TO ${MIGRATOR}`);
  const scoped = new URL(adminUrl);
  scoped.pathname = `/${database}`;
  scoped.username = MIGRATOR;
  scoped.password = PASSWORD;
  url = scoped.toString();
}, 300_000);

afterAll(async () => {
  if (adminUrl) {
    await admin(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`).catch(() => {});
    for (const role of [MIGRATOR, ...MISSING]) {
      await admin(`DROP ROLE IF EXISTS ${role}`).catch(() => {});
    }
  }
  await container?.stop();
}, 300_000);

describe('MR1-3: a migrator-only database refuses the chain and applies nothing', () => {
  it('refuses, names every missing role, and leaves no journal rows or 0025+ tables', async () => {
    let message = '';
    try {
      await runMigrations(url, { nodeEnv: NODE_ENV });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message, 'expected runMigrations to fail closed').toMatch(
      /required database roles are missing/,
    );
    for (const role of MISSING) expect(message).toContain(role);
    expect(await journalRows()).toBe(0);
    expect(await lateTables()).toEqual([]);
    // A repeat attempt is refused identically and still applies nothing.
    await expect(runMigrations(url, { nodeEnv: NODE_ENV })).rejects.toThrow(
      /required database roles are missing/,
    );
    expect(await journalRows()).toBe(0);
    expect(await lateTables()).toEqual([]);
  });
});

describe('MR1-3: the same database applies cleanly once the roles exist', () => {
  let applied = 0;

  it('applies the whole chain and leaves 0029 RESTRICTIVE policies in pg_policies', async () => {
    // Provisioning is the owner's job (roles.sql does CREATE/ALTER ROLE); the migrate itself then
    // runs as the migrator, exactly as production does.
    const owner = new pg.Client({ connectionString: adminUrl.replace(/\/[^/]*$/, `/${database}`) });
    await owner.connect();
    try {
      await applyRoles(owner);
    } finally {
      await owner.end();
    }
    await runMigrations(url, { nodeEnv: NODE_ENV });
    applied = await journalRows();
    expect(applied).toBeGreaterThan(0);
    expect((await lateTables()).sort()).toEqual([...LATE_TABLES].sort());

    const rows = await inspect<{ polname: string; permissive: string; cmd: string }>(
      `SELECT policyname, permissive, cmd FROM pg_policies
        WHERE schemaname || '.' || tablename || '.' || policyname IN (${RESTRICTIVE.map(
          (p) => `'${p.schema}.${p.table}.${p.policy}'`,
        ).join(', ')})`,
    );
    expect(rows).toHaveLength(RESTRICTIVE.length);
    for (const row of rows) {
      expect(row.permissive).toBe('RESTRICTIVE');
      expect(row.cmd).toBe('UPDATE');
    }
  });

  it('a re-run is a clean no-op: same journal count, policies intact', async () => {
    await runMigrations(url, { nodeEnv: NODE_ENV });
    await runMigrations(url, { nodeEnv: NODE_ENV });
    expect(await journalRows()).toBe(applied);
    const rows = await inspect<{ n: string }>(
      `SELECT count(*)::text AS n FROM pg_policies WHERE permissive = 'RESTRICTIVE'`,
    );
    expect(Number(rows[0]?.n)).toBe(RESTRICTIVE.length);
  });
});
