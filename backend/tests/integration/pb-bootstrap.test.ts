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

/**
 * psql-free runner: drop the \set line only. The file owns its transaction (BEGIN ... COMMIT), so it is sent raw:
 * this is the no-`-1` path (A-37-2). A failure aborts it, and closing the connection rolls it back.
 */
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
    await asOwner(bootstrapBody);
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

/** Whether PUBLIC holds CONNECT on the test database (checked as a plain client, on that database). */
async function publicHasConnect(): Promise<boolean> {
  const client = new pg.Client({ connectionString: dbUrl });
  await client.connect();
  try {
    const result = await client.query<{ ok: boolean }>(
      `SELECT has_database_privilege('public', current_database(), 'CONNECT') AS ok`,
    );
    return result.rows[0]?.ok === true;
  } finally {
    await client.end();
  }
}

/** The final assert block alone (from `DO $assert$` to `$assert$;`), in a transaction that records its xid. */
const ASSERT_BLOCK = BOOTSTRAP.slice(
  BOOTSTRAP.indexOf('DO $assert$'),
  BOOTSTRAP.indexOf('$assert$;') + '$assert$;'.length,
);
async function runAssertOnly(): Promise<string | null> {
  try {
    await asOwner(
      `BEGIN;\nSELECT set_config('vproject.bootstrap_xid', pg_current_xact_id()::text, true);\n${rename(ASSERT_BLOCK)}\nROLLBACK;`,
    );
    return null;
  } catch (error) {
    return (error as Error).message;
  }
}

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

    // The DEPLOY_ENV.md remedy: revoke every foreign row (the owner's row by its grantor, OTHER's own row), then
    // re-run. The bootstrap re-grants the owner correctly.
    await asAdmin(`REVOKE ${ROLE('migrator')} FROM ${OWNER} GRANTED BY ${OTHER}`);
    await asAdmin(`REVOKE ${ROLE('migrator')} FROM ${OTHER}`);
    expect(await runBootstrap()).toBeNull();
    expect(await settingsOf(ROLE('worker'))).toContain('statement_timeout=60s');
    await asAdmin(`DROP ROLE IF EXISTS ${OTHER}`);
  }, 120_000);

  /**
   * Injects one bad membership row with `inject`, expects the assert to refuse with a membership problem, then
   * removes the row with `cleanup`. The caller re-runs the bootstrap once every foreign row is gone. A grant to the owner by the owner itself cannot
   * stand in for these cases: PostgreSQL refuses ADMIN OPTION back to the grantor, and the bootstrap's own
   * INHERIT FALSE re-grant repairs an owner-granted row. So the foreign rows are granted by OTHER.
   */
  async function expectMembershipRefused(
    inject: () => Promise<void>,
    cleanup: string[],
  ): Promise<void> {
    await asAdmin(`REVOKE ${ROLE('migrator')} FROM ${OWNER} GRANTED BY ${OWNER}`).catch(() => {});
    await inject();
    const error = await runBootstrap();
    expect(error).toMatch(/production bootstrap assert failed; nothing was committed/);
    expect(error).toMatch(/membership:/);
    for (const statement of cleanup) await asAdmin(statement);
  }

  /** OTHER is an ADMIN of the migrator (granted by the superuser), so it may grant the owner a row of its own. */
  async function withOther(run: () => Promise<void>): Promise<void> {
    await asAdmin(`CREATE ROLE ${OTHER} NOLOGIN`);
    await asAdmin(
      `GRANT ${ROLE('migrator')} TO ${OTHER} WITH ADMIN OPTION, INHERIT FALSE, SET TRUE`,
    );
    try {
      await run();
    } finally {
      await asAdmin(`REVOKE ${ROLE('migrator')} FROM ${OWNER} GRANTED BY ${OTHER}`).catch(() => {});
      await asAdmin(`REVOKE ${ROLE('migrator')} FROM ${OTHER}`).catch(() => {});
      await asAdmin(`DROP ROLE IF EXISTS ${OTHER}`);
    }
  }

  it('A-37-1 negative 1: a second member of vproject_migrator is refused (strict allowlist)', async () => {
    const extra = ROLE('extra');
    await asAdmin(`CREATE ROLE ${extra} NOLOGIN`);
    await expectMembershipRefused(
      () => asAdmin(`GRANT ${ROLE('migrator')} TO ${extra} WITH INHERIT FALSE, SET TRUE`),
      [`REVOKE ${ROLE('migrator')} FROM ${extra}`, `DROP ROLE ${extra}`],
    );
    expect(await runBootstrap()).toBeNull();
  }, 120_000);

  it('A-37-1 negative 2: the owner SET-only row granted by another role is refused (grantor must be the owner)', async () => {
    await withOther(async () => {
      await expectMembershipRefused(
        () => asOwner(`GRANT ${ROLE('migrator')} TO ${OWNER} WITH INHERIT FALSE, SET TRUE`, OTHER),
        [`REVOKE ${ROLE('migrator')} FROM ${OWNER} GRANTED BY ${OTHER}`],
      );
    });
    expect(await runBootstrap()).toBeNull();
  }, 120_000);

  it('A-37-1 negative 3: the owner holding ADMIN OPTION from another role is refused', async () => {
    await withOther(async () => {
      await expectMembershipRefused(
        () =>
          asOwner(
            `GRANT ${ROLE('migrator')} TO ${OWNER} WITH ADMIN OPTION, INHERIT FALSE, SET TRUE`,
            OTHER,
          ),
        [`REVOKE ${ROLE('migrator')} FROM ${OWNER} GRANTED BY ${OTHER}`],
      );
    });
    expect(await runBootstrap()).toBeNull();
  }, 120_000);

  it('A-37-2: a failure without -1 commits nothing, including the earlier PUBLIC REVOKE', async () => {
    // The run revokes PUBLIC's CONNECT early, then the assert fails on a foreign membership row. If the file
    // were not atomic, PUBLIC would be left without CONNECT. Restore PUBLIC's CONNECT first, as the baseline.
    await asAdmin(`GRANT CONNECT ON DATABASE ${DATABASE} TO PUBLIC`);
    await asAdmin(`CREATE ROLE ${OTHER} NOLOGIN`);
    await asAdmin(`GRANT ${ROLE('migrator')} TO ${OTHER} WITH INHERIT FALSE, SET TRUE`);
    const error = await runBootstrap();
    expect(error).toMatch(/nothing was committed/);
    expect(await publicHasConnect()).toBe(true);
    await asAdmin(`REVOKE ${ROLE('migrator')} FROM ${OTHER}`);
    await asAdmin(`DROP ROLE ${OTHER}`);
    expect(await runBootstrap()).toBeNull();
    expect(await publicHasConnect()).toBe(false);
  }, 120_000);

  it('C3-1: a per-database override or an extra key on a runtime role is refused', async () => {
    await asAdmin(`ALTER ROLE ${ROLE('app')} SET search_path = public`);
    expect(await runBootstrap()).toMatch(/unexpected setting search_path/);
    await asAdmin(`ALTER ROLE ${ROLE('app')} RESET search_path`);
    expect(await runBootstrap()).toBeNull();

    await asAdmin(`ALTER ROLE ${ROLE('app')} IN DATABASE ${DATABASE} SET statement_timeout = '1h'`);
    expect(await runBootstrap()).toMatch(/database-specific setting/);
    await asAdmin(`ALTER ROLE ${ROLE('app')} IN DATABASE ${DATABASE} RESET statement_timeout`);
    expect(await runBootstrap()).toBeNull();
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

/**
 * N-37-6 / R1-2 / R1-3 / N-37-2 on PG16. Each bad state must fail BOTH the bootstrap's final assert and the MR-1
 * preflight (ROLE_MEMBERSHIP_SQL, the same allowlist text). Every case removes its injected state afterwards.
 */
describe('membership in both directions, preflight settings, schema and validity guards (N-37-6, R1-2, R1-3, N-37-2)', () => {
  /** Refused by both the bootstrap and the preflight, with the given messages. */
  async function refusedByBoth(bootstrapPattern: RegExp, preflightPattern: RegExp): Promise<void> {
    expect(await runBootstrap()).toMatch(bootstrapPattern);
    expect(await preflight()).toMatch(preflightPattern);
  }

  async function withThirdRole(run: (third: string) => Promise<void>): Promise<void> {
    const third = ROLE('third');
    await asAdmin(`CREATE ROLE ${third} NOLOGIN`);
    try {
      await run(third);
    } finally {
      await asAdmin(`DROP ROLE IF EXISTS ${third}`);
    }
  }

  it('(a) a third role with a SET-only membership of the migrator fails both the bootstrap and the preflight', async () => {
    await withThirdRole(async (third) => {
      await asAdmin(`GRANT ${ROLE('migrator')} TO ${third} WITH INHERIT FALSE, SET TRUE`);
      await refusedByBoth(/membership:/, /MEMBERSHIP_NOT_ALLOWED:/);
      await asAdmin(`REVOKE ${ROLE('migrator')} FROM ${third}`);
    });
    expect(await runBootstrap()).toBeNull();
    expect(await preflight()).toBeNull();
  }, 120_000);

  it('(b) a third role that is a member of identity, app or worker fails both the bootstrap and the preflight', async () => {
    for (const runtime of ['identity', 'app', 'worker']) {
      await withThirdRole(async (third) => {
        await asAdmin(`GRANT ${ROLE(runtime)} TO ${third}`);
        await refusedByBoth(/membership:/, /MEMBERSHIP_NOT_ALLOWED:/);
        await asAdmin(`REVOKE ${ROLE(runtime)} FROM ${third}`);
      });
    }
    expect(await runBootstrap()).toBeNull();
    expect(await preflight()).toBeNull();
  }, 180_000);

  it('(c) an owner with an inheriting identity row fails both the bootstrap and the preflight', async () => {
    await asOwner(`GRANT ${ROLE('identity')} TO ${OWNER}`);
    await refusedByBoth(/membership:/, /MEMBERSHIP_NOT_ALLOWED:/);
    await asAdmin(`REVOKE ${ROLE('identity')} FROM ${OWNER} GRANTED BY ${OWNER}`);
    expect(await runBootstrap()).toBeNull();
    expect(await preflight()).toBeNull();
  }, 120_000);

  it('(d) GRANT pg_read_all_data TO the migrator fails both the bootstrap and the preflight', async () => {
    await asAdmin(`GRANT pg_read_all_data TO ${ROLE('migrator')}`);
    await refusedByBoth(/membership:/, /MEMBERSHIP_NOT_ALLOWED:/);
    await asAdmin(`REVOKE pg_read_all_data FROM ${ROLE('migrator')}`);
    expect(await runBootstrap()).toBeNull();
    expect(await preflight()).toBeNull();
  }, 120_000);

  it('R1-3: the preflight refuses a role setting outside the three PB-6 keys, and a per-database row', async () => {
    await asAdmin(`ALTER ROLE ${ROLE('app')} SET search_path = public`);
    expect(await preflight()).toMatch(/SETTING_NOT_ALLOWED:.*search_path/);
    await asAdmin(`ALTER ROLE ${ROLE('app')} RESET search_path`);
    expect(await preflight()).toBeNull();

    await asAdmin(`ALTER ROLE ${ROLE('app')} IN DATABASE ${DATABASE} SET statement_timeout = '1h'`);
    expect(await preflight()).toMatch(/SETTING_DATABASE:/);
    await asAdmin(`ALTER ROLE ${ROLE('app')} IN DATABASE ${DATABASE} RESET statement_timeout`);
    expect(await preflight()).toBeNull();
  }, 120_000);

  it('N-37-2: a hand-added schema the app can use (drizzle) fails the final assert', async () => {
    await onDatabase('CREATE SCHEMA drizzle');
    await onDatabase(`GRANT USAGE ON SCHEMA drizzle TO ${ROLE('app')}`);
    expect(await runBootstrap()).toMatch(/usage: .* has USAGE on drizzle/);
    await onDatabase(`REVOKE USAGE ON SCHEMA drizzle FROM ${ROLE('app')}`);
    await onDatabase('DROP SCHEMA drizzle');
    expect(await runBootstrap()).toBeNull();
  }, 120_000);

  it('N-37-2: USAGE on schema public for PUBLIC fails the final assert (the assert run alone, as the file repairs it)', async () => {
    // The file's own REVOKE ALL ON SCHEMA public FROM PUBLIC (as the migrator) runs before the assert, so a full run
    // repairs the grant. To prove the assert itself refuses it, run the assert block alone, in a transaction that
    // records its xid the way the file does.
    await onDatabase('GRANT USAGE ON SCHEMA public TO PUBLIC');
    expect(await runAssertOnly()).toMatch(/PUBLIC must have no USAGE on schema public/);
    expect(await runBootstrap()).toBeNull();
    await onDatabase('REVOKE USAGE ON SCHEMA public FROM PUBLIC');
    expect(await runAssertOnly()).toBeNull();
  }, 120_000);

  it('N-37-2: a VALID UNTIL in the past fails the final assert; a future or infinite date passes', async () => {
    await asAdmin(`ALTER ROLE ${ROLE('worker')} VALID UNTIL '2001-01-01'`);
    expect(await runBootstrap()).toMatch(/VALID UNTIL in the past/);
    await asAdmin(`ALTER ROLE ${ROLE('worker')} VALID UNTIL 'infinity'`);
    expect(await runBootstrap()).toBeNull();
  }, 120_000);
});

describe('C4-4 and N-38-2: plan role, non-owner ADMIN row, missing owner row, and preflight parity (PG16)', () => {
  it('(e) a third role granted the plan role fails both the bootstrap and the preflight', async () => {
    const third = ROLE('third_plan');
    await asAdmin(`CREATE ROLE ${third} NOLOGIN`);
    try {
      await asAdmin(`GRANT ${PLAN} TO ${third}`);
      expect(await runBootstrap()).toMatch(/membership:/);
      expect(await preflight()).toMatch(new RegExp(`MEMBERSHIP_NOT_ALLOWED:${third}:${PLAN}`));
      await asAdmin(`REVOKE ${PLAN} FROM ${third}`);
    } finally {
      await asAdmin(`DROP ROLE IF EXISTS ${third}`);
    }
    expect(await runBootstrap()).toBeNull();
    expect(await preflight()).toBeNull();
  }, 120_000);

  it('(f) a non-owner holding the ADMIN-only row (granted by a superuser) fails both the bootstrap and the preflight', async () => {
    const third = ROLE('third_admin');
    await asAdmin(`CREATE ROLE ${third} NOLOGIN`);
    try {
      await asAdmin(`GRANT ${ROLE('app')} TO ${third} WITH ADMIN OPTION`);
      expect(await runBootstrap()).toMatch(/membership:/);
      expect(await preflight()).toMatch(
        new RegExp(`MEMBERSHIP_NOT_ALLOWED:${third}:${ROLE('app')}`),
      );
      await asAdmin(`REVOKE ${ROLE('app')} FROM ${third}`);
    } finally {
      await asAdmin(`DROP ROLE IF EXISTS ${third}`);
    }
    expect(await runBootstrap()).toBeNull();
    expect(await preflight()).toBeNull();
  }, 120_000);

  it('(g) a missing owner row fails the final assert (run alone: a full run would re-grant the row first)', async () => {
    await asAdmin(`REVOKE ${ROLE('migrator')} FROM ${OWNER} GRANTED BY ${OWNER}`);
    expect(await runAssertOnly()).toMatch(/membership:/);
    expect(await runBootstrap()).toBeNull();
  }, 120_000);

  it('N-38-2: the preflight refuses a VALID UNTIL in the past, PUBLIC USAGE on public, and a hand-added app schema', async () => {
    await asAdmin(`ALTER ROLE ${ROLE('worker')} VALID UNTIL '2001-01-01'`);
    expect(await preflight()).toMatch(new RegExp(`VALID_UNTIL_PAST:${ROLE('worker')}`));
    await asAdmin(`ALTER ROLE ${ROLE('worker')} VALID UNTIL 'infinity'`);
    expect(await preflight()).toBeNull();

    await onDatabase('GRANT USAGE ON SCHEMA public TO PUBLIC');
    expect(await preflight()).toMatch(/PUBLIC_USAGE:public/);
    await onDatabase('REVOKE USAGE ON SCHEMA public FROM PUBLIC');
    expect(await preflight()).toBeNull();

    await onDatabase('CREATE SCHEMA drizzle');
    await onDatabase(`GRANT USAGE ON SCHEMA drizzle TO ${ROLE('app')}`);
    expect(await preflight()).toMatch(new RegExp(`USAGE_NOT_ALLOWED:${ROLE('app')}:drizzle`));
    await onDatabase(`REVOKE USAGE ON SCHEMA drizzle FROM ${ROLE('app')}`);
    await onDatabase('DROP SCHEMA drizzle');
    expect(await preflight()).toBeNull();
    expect(await runBootstrap()).toBeNull();
  }, 180_000);
});
