import { randomUUID } from 'node:crypto';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { applyRoles, runMigrations } from '../../src/platform/db/migrate.js';

/**
 * MR1-3: the real runMigrations() where ONLY the migrator exists — the exact MR-1 window (a cluster
 * with no roles at all fails earlier, for a different reason). The refusal must leave no journal rows
 * and no 0025+ table; then the same database applies cleanly once the roles exist, and a re-run is a
 * no-op. REAL vproject_* names, nodeEnv=development (test would bypass).
 *
 * L-32-6 / L-29-R4 — CLUSTER OWNERSHIP: this suite issues DROP ROLE IF EXISTS for the four vproject_*
 * roles and recreates the migrator. Roles are CLUSTER-WIDE, so TEST_PG_ROLELESS_ADMIN_URL must NEVER
 * be a shared cluster — in particular never the same URL as TEST_PG_ADMIN_URL — or it destroys roles
 * other suites are using mid-run. Give it its own cluster, or leave it unset for Testcontainers. The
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
const COUNT_JOURNAL = 'SELECT count(*)::text AS n FROM drizzle.__drizzle_migrations';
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
  const client = new pg.Client({ connectionString: onDb ? dbUrl(adminUrl) : adminUrl });
  await client.connect();
  try {
    return await client.query(query);
  } finally {
    await client.end();
  }
}
const dbUrl = (base: string): string => base.replace(/\/[^/]*$/, `/${database}`);
const rows = async <T>(query: string): Promise<T[]> => (await admin(query, true)).rows as T[];
const inList = (xs: string[]): string => xs.map((x) => `'${x}'`).join(', ');

/** A refused run may leave the journal table absent entirely, which is zero rows. */
async function journalRows(): Promise<number> {
  try {
    return Number((await rows<{ n: string }>(COUNT_JOURNAL))[0]?.n);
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

  const scoped = new URL(dbUrl(adminUrl));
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

describe('MR1-3: refuse the migrator-only window, then apply cleanly once the roles exist', () => {
  const nothingApplied = async (): Promise<void> => {
    expect(await journalRows()).toBe(0);
    expect(await lateTables()).toEqual([]);
  };

  it('refuses twice, names every missing role, and leaves no journal rows or 0025+ tables', async () => {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const message = await runMigrations(url, { nodeEnv: NODE_ENV }).then(
        () => '',
        (error: Error) => error.message,
      );
      expect(message, 'expected runMigrations to fail closed').toMatch(
        /required database roles are missing/,
      );
      for (const role of MISSING) expect(message).toContain(role);
      await nothingApplied();
    }
  });

  it('applies the whole chain, leaves 0029 RESTRICTIVE policies, and re-runs as a no-op', async () => {
    // Provisioning is the owner's job (roles.sql does CREATE/ALTER ROLE); the migrate itself then
    // runs as the migrator, exactly as production does.
    const owner = new pg.Client({ connectionString: dbUrl(adminUrl) });
    await owner.connect();
    try {
      await applyRoles(owner);
    } finally {
      await owner.end();
    }
    await runMigrations(url, { nodeEnv: NODE_ENV });
    const applied = await journalRows();
    expect(applied).toBeGreaterThan(0);
    expect((await lateTables()).sort()).toEqual([...LATE_TABLES].sort());

    const found = await rows<{ permissive: string; cmd: string }>(
      `SELECT permissive, cmd FROM pg_policies
        WHERE schemaname || '.' || tablename || '.' || policyname IN (${inList(RESTRICTIVE)})`,
    );
    expect(found).toHaveLength(RESTRICTIVE.length);
    for (const p of found) expect([p.permissive, p.cmd]).toEqual(['RESTRICTIVE', 'UPDATE']);

    await runMigrations(url, { nodeEnv: NODE_ENV });
    expect(await journalRows()).toBe(applied);
    expect(await lateTables()).toHaveLength(LATE_TABLES.length);
  });
});
