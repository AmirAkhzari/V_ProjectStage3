import { randomUUID } from 'node:crypto';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { runMigrations } from '../../src/platform/db/migrate.js';

/**
 * A-29-1: 0030 runs once, so drizzle skips it on later migrates and post-apply role drift would go
 * unchecked. Each case drifts a role AFTER the full chain is applied, then expects a refusal.
 * Removing `await assertRoleInvariants(client)` from runMigrations makes every refusal case pass
 * silently — that is the mutation proof.
 *
 * Needs the REAL vproject_* names (it calls runMigrations) and roles are cluster-wide, so it must
 * own its cluster: TEST_PG_DRIFT_ADMIN_URL, else its own container. Never share it with other suites.
 * nodeEnv is development, not test: allowMissingRoles() bypasses on test+loopback and would mask
 * the drift asserted here.
 */
const ROLES = [
  'vproject_app',
  'vproject_identity',
  'vproject_worker',
  'vproject_migrator',
] as const;
const NODE_ENV = 'development';
const id = randomUUID().replace(/-/g, '').slice(0, 12);

let container: StartedPostgreSqlContainer | undefined;
let adminUrl: string;
let url: string;
const database = `mr1_drift_${id}`;

async function exec(sql: string): Promise<void> {
  const client = new pg.Client({ connectionString: adminUrl });
  await client.connect();
  try {
    await client.query(sql);
  } finally {
    await client.end();
  }
}

const migrate = (): Promise<void> => runMigrations(url, { nodeEnv: NODE_ENV });

async function expectRefused(): Promise<string> {
  try {
    await migrate();
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error('expected migrate to refuse drifted roles, but it succeeded');
}

async function countApplied(): Promise<number> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    const r = await client.query<{ n: string }>(
      'SELECT count(*)::text AS n FROM drizzle.__drizzle_migrations',
    );
    return Number(r.rows[0]?.n);
  } finally {
    await client.end();
  }
}

beforeAll(async () => {
  const external = process.env['TEST_PG_DRIFT_ADMIN_URL'];
  if (external) {
    adminUrl = external;
  } else {
    container = await new PostgreSqlContainer('postgres:16-alpine').start();
    adminUrl = container.getConnectionUri();
  }
  await exec(`CREATE DATABASE ${database}`);
  const parsed = new URL(adminUrl);
  parsed.pathname = `/${database}`;
  url = parsed.toString();
  // First migrate provisions the real roles and applies the whole chain, including 0030.
  await runMigrations(url, { applyRoles: true, nodeEnv: NODE_ENV, rolePassword: 'drift-test' });
}, 300_000);

afterAll(async () => {
  if (adminUrl) {
    for (const role of ROLES) {
      await exec(`ALTER ROLE ${role} NOSUPERUSER NOBYPASSRLS NOCREATEROLE`).catch(() => {});
    }
    await exec(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`).catch(() => {});
  }
  await container?.stop();
}, 300_000);

describe('A-29-1: role drift after 0030 is applied is still refused', () => {
  it('the baseline re-migrate is clean and idempotent', async () => {
    await migrate();
    await migrate();
  });

  const drift = (label: string, setup: string, undo: string, code: string): void => {
    it(`refuses ${label}`, async () => {
      const before = await countApplied();
      await exec(setup);
      try {
        expect(await expectRefused()).toContain(code);
      } finally {
        await exec(undo);
      }
      // A refused run applied nothing, and the restored state migrates cleanly again.
      expect(await countApplied()).toBe(before);
      await migrate();
    });
  };

  drift(
    'BYPASSRLS granted to vproject_app after the fact',
    'ALTER ROLE vproject_app BYPASSRLS',
    'ALTER ROLE vproject_app NOBYPASSRLS',
    'vproject_app:BYPASSRLS',
  );
  drift(
    'SUPERUSER granted to vproject_identity after the fact',
    'ALTER ROLE vproject_identity SUPERUSER',
    'ALTER ROLE vproject_identity NOSUPERUSER',
    'vproject_identity:SUPERUSER',
  );
  drift(
    'CREATEROLE granted to vproject_worker after the fact',
    'ALTER ROLE vproject_worker CREATEROLE',
    'ALTER ROLE vproject_worker NOCREATEROLE',
    'vproject_worker:CREATEROLE',
  );
  drift(
    'SUPERUSER on the migrator itself',
    'ALTER ROLE vproject_migrator SUPERUSER',
    'ALTER ROLE vproject_migrator NOSUPERUSER',
    'vproject_migrator:SUPERUSER',
  );
  drift(
    'membership of the migrator granted after the fact',
    'GRANT vproject_migrator TO vproject_app',
    'REVOKE vproject_migrator FROM vproject_app',
    'MEMBER_OF_OWNER_OR_MIGRATOR',
  );

  /**
   * MR1-1 wiring proof. 0030 is frozen and only covers membership of the owner and the migrator, so
   * these two cases are refused by assertRoleMembership alone: removing that call from runMigrations
   * makes them pass silently. The unit suite tests the SQL directly and cannot catch the wiring.
   */
  drift(
    'membership of an unrelated CREATEROLE role granted after the fact',
    `CREATE ROLE mr1_priv_${id} CREATEROLE; GRANT mr1_priv_${id} TO vproject_app`,
    `REVOKE mr1_priv_${id} FROM vproject_app; DROP ROLE mr1_priv_${id}`,
    `vproject_app:MEMBER_OF_mr1_priv_${id}`,
  );
  drift(
    'pg_read_all_data granted to a runtime role after the fact',
    'GRANT pg_read_all_data TO vproject_identity',
    'REVOKE pg_read_all_data FROM vproject_identity',
    'vproject_identity:MEMBER_OF_pg_read_all_data',
  );
  drift(
    'BYPASSRLS on the migrator, which the frozen 0030 does not check',
    'ALTER ROLE vproject_migrator BYPASSRLS',
    'ALTER ROLE vproject_migrator NOBYPASSRLS',
    'vproject_migrator:BYPASSRLS',
  );

  /**
   * A-29-R1: a flag persisted with ALTER DATABASE ... SET is present in every later session, so it
   * would disable 0030's assertions for good. Only assertMissingRolesPreflight refuses it — the role
   * assertions themselves honour the bypass. Deleting that call let this case pass; now it fails.
   */
  it('refuses a database-level bypass on a production migrate', async () => {
    const migrator = new URL(url);
    migrator.username = 'vproject_migrator';
    migrator.password = 'drift-test';
    await exec(`ALTER DATABASE ${database} SET vproject.allow_missing_roles = 'on'`);
    await exec('ALTER ROLE vproject_app BYPASSRLS');
    try {
      const message = await runMigrations(migrator.toString(), { nodeEnv: 'production' }).then(
        () => {
          throw new Error('expected the persisted bypass to be refused, but migrate succeeded');
        },
        (error: Error) => error.message,
      );
      expect(message).toMatch(/must not be set/);
    } finally {
      await exec(`ALTER DATABASE ${database} RESET vproject.allow_missing_roles`);
      await exec('ALTER ROLE vproject_app NOBYPASSRLS');
    }
    await migrate();
  });

  it('refuses a role that no longer exists after the fact', async () => {
    // RENAME, not DROP: the chain's grants depend on the role, so Postgres refuses DROP. Renaming
    // makes the NAME absent, which is what 0030 asserts, and keeps the grants for the restore.
    const hidden = `mr1_hidden_${id}`;
    await exec(`ALTER ROLE vproject_worker RENAME TO ${hidden}`);
    try {
      const message = await expectRefused();
      expect(message).toContain('required database roles are missing');
      expect(message).toContain('vproject_worker');
    } finally {
      await exec(`ALTER ROLE ${hidden} RENAME TO vproject_worker`);
    }
    await migrate();
  });
});
