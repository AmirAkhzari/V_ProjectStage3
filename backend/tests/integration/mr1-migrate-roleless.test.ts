import { randomUUID } from 'node:crypto';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { applyRoles, runMigrations } from '../../src/platform/db/migrate.js';

/**
 * MR1-3: the real runMigrations() on a fresh database where ONLY the migrator exists — the exact
 * MR-1 window, since a cluster with no roles at all fails earlier for a different reason. The refusal
 * must leave no bookkeeping and no 0025+ table; then the same database must apply cleanly once the
 * roles exist, and a re-run must be a no-op.
 *
 * Needs the REAL vproject_* names, so it must OWN its cluster (TEST_PG_ROLELESS_ADMIN_URL, else its
 * own container). nodeEnv is development: allowMissingRoles() would bypass on test.
 *
 * L-32-6 / L-29-R4 — CLUSTER OWNERSHIP WARNING: to establish the migrator-only window this suite
 * issues `DROP ROLE IF EXISTS` for vproject_app/identity/worker/migrator and recreates the migrator.
 * Roles are CLUSTER-WIDE, so TEST_PG_ROLELESS_ADMIN_URL must NEVER point at a shared cluster (in
 * particular never the same URL as TEST_PG_ADMIN_URL): doing so destroys the roles other suites are
 * using mid-run. Give it a dedicated cluster or leave it unset so Testcontainers provides one. The
 * same applies to TEST_PG_DRIFT_ADMIN_URL, which alters the real roles' attributes.
 */
const MIGRATOR = 'vproject_migrator';
const MISSING = ['vproject_app', 'vproject_identity', 'vproject_worker'] as const;
const NODE_ENV = 'development';
const database = `mr1_roleless_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
const PASSWORD = 'roleless-test';
/** Tables created by 0025+ — none may exist after a refused run. */
const LATE_TABLES = [
  'notification.driver_notifications',
  'customers.shops',
  'ordering.orders',
  'ordering.order_items',
  'delivery.assignments',
];
/** 0029's two RESTRICTIVE policies, which a clean apply must leave behind. */
const RESTRICTIVE = [
  'delivery.assignments.assignments_driver_no_decision',
  'ordering.orders.orders_staff_update',
];

let container: StartedPostgreSqlContainer | undefined;
let adminUrl: string;
let url: string;

/** Run a statement as the cluster admin, on the cluster or on the test database. */
async function admin(query: string, onDb = false): Promise<pg.QueryResult> {
  const connectionString = onDb ? adminUrl.replace(/\/[^/]*$/, `/${database}`) : adminUrl;
  const client = new pg.Client({ connectionString });
  await client.connect();
  try {
    return await client.query(query);
  } finally {
    await client.end();
  }
}
const rows = async <T>(query: string): Promise<T[]> => (await admin(query, true)).rows as T[];
const inList = (xs: string[]): string => xs.map((x) => `'${x}'`).join(', ');

/** A refused run may leave the journal table absent entirely, which is zero rows. */
async function journalRows(): Promise<number> {
  try {
    const r = await rows<{ n: string }>(
      'SELECT count(*)::text AS n FROM drizzle.__drizzle_migrations',
    );
    return Number(r[0]?.n);
  } catch (error) {
    if ((error as { code?: string }).code === '42P01') return 0;
    throw error;
  }
}
const lateTables = async (): Promise<string[]> =>
  (
    await rows<{ t: string }>(
      `SELECT table_schema || '.' || table_name AS t FROM information_schema.tables
        WHERE table_schema || '.' || table_name IN (${inList(LATE_TABLES)}) ORDER BY 1`,
    )
  ).map((r) => r.t);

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
  // 0001 revokes ALL ON DATABASE from PUBLIC, which only the owner may do, so the migrator owns the
  // database and public schema, as production-bootstrap.sql sets up.
  await admin(`ALTER DATABASE ${database} OWNER TO ${MIGRATOR}`);
  await admin(`ALTER SCHEMA public OWNER TO ${MIGRATOR}`, true);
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

    const found = await rows<{ permissive: string; cmd: string }>(
      `SELECT permissive, cmd FROM pg_policies
        WHERE schemaname || '.' || tablename || '.' || policyname IN (${inList(RESTRICTIVE)})`,
    );
    expect(found).toHaveLength(RESTRICTIVE.length);
    for (const p of found) {
      expect(p.permissive).toBe('RESTRICTIVE');
      expect(p.cmd).toBe('UPDATE');
    }
  });

  it('a re-run is a clean no-op: same journal count, policies intact', async () => {
    await runMigrations(url, { nodeEnv: NODE_ENV });
    await runMigrations(url, { nodeEnv: NODE_ENV });
    expect(await journalRows()).toBe(applied);
    const r = await rows<{ n: string }>(
      `SELECT count(*)::text AS n FROM pg_policies WHERE permissive = 'RESTRICTIVE'`,
    );
    expect(Number(r[0]?.n)).toBe(RESTRICTIVE.length);
  });
});
