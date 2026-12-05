import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';

/**
 * MR-1 behavioural proof on real PostgreSQL 16. No skips: every case runs in the required
 * `typecheck-lint-test` check (`pnpm test` -> vitest integration project).
 *
 * Roles are cluster-wide, so the negative cases run against a copy of 0030 whose four role names
 * are rewritten to a per-run suffix. That keeps the SQL under test byte-identical apart from those
 * identifiers, and never creates, alters or drops the shared `vproject_*` roles another suite is
 * using. The positive cases run the verbatim file.
 */
const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), '../../db/migrations');
const REAL_SQL = readFileSync(join(migrationsDir, '0030_mr1_role_invariants.sql'), 'utf8');
const GUC = 'vproject.allow_missing_roles';
const ROLES = [
  'vproject_app',
  'vproject_identity',
  'vproject_worker',
  'vproject_migrator',
] as const;

const suffix = randomUUID().replace(/-/g, '').slice(0, 12);
const renamed = (role: string): string => role.replace('vproject_', `mr1_${suffix}_`);
const scopedSql = ROLES.reduce((sql, role) => sql.replaceAll(role, renamed(role)), REAL_SQL);

let container: StartedPostgreSqlContainer | undefined;
let adminUrl: string;
let database: string;
let ownerUrl: string;
let ownerRole: string;

/** A fresh session per case, so the GUC starts genuinely unset unless the case sets it. */
async function apply(sql: string, guc?: string): Promise<void> {
  const client = new pg.Client({ connectionString: ownerUrl });
  await client.connect();
  try {
    if (guc !== undefined) await client.query('SELECT set_config($1, $2, false)', [GUC, guc]);
    await client.query(sql);
  } finally {
    await client.end();
  }
}

async function admin(sql: string): Promise<void> {
  const client = new pg.Client({ connectionString: ownerUrl });
  await client.connect();
  try {
    await client.query(sql);
  } finally {
    await client.end();
  }
}

/** Create the four roles with the attributes production-bootstrap.sql gives them. */
async function createRoles(): Promise<void> {
  for (const role of ROLES) {
    await admin(
      `CREATE ROLE ${renamed(role)} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`,
    );
  }
}

async function dropRoles(): Promise<void> {
  for (const role of ROLES) {
    await admin(`DROP ROLE IF EXISTS ${renamed(role)}`);
  }
}

const expectRejected = async (sql: string, guc?: string): Promise<string> => {
  try {
    await apply(sql, guc);
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error('expected the migration to fail closed, but it applied');
};

beforeAll(async () => {
  const external = process.env['TEST_PG_ADMIN_URL'];
  if (external) {
    adminUrl = external;
  } else {
    container = await new PostgreSqlContainer('postgres:16-alpine').start();
    adminUrl = container.getConnectionUri();
  }
  database = `mr1_test_${suffix}`;
  const root = new pg.Client({ connectionString: adminUrl });
  await root.connect();
  try {
    await root.query(`CREATE DATABASE ${database}`);
    ownerRole = (await root.query<{ current_user: string }>('SELECT current_user')).rows[0]
      ?.current_user as string;
  } finally {
    await root.end();
  }
  const url = new URL(adminUrl);
  url.pathname = `/${database}`;
  ownerUrl = url.toString();
}, 180_000);

afterAll(async () => {
  await dropRoles().catch(() => {});
  if (ownerUrl) {
    const root = new pg.Client({ connectionString: adminUrl });
    await root.connect();
    try {
      await root.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
    } finally {
      await root.end();
    }
  }
  await container?.stop();
}, 180_000);

describe('MR-1: the bypass GUC is fail closed', () => {
  it('an unset GUC does not bypass the role requirement', async () => {
    expect(await expectRejected(scopedSql)).toMatch(/required database roles are missing/);
  });

  it("an empty GUC ('') does not bypass", async () => {
    expect(await expectRejected(scopedSql, '')).toMatch(/required database roles are missing/);
  });

  it("an explicit 'off' does not bypass", async () => {
    expect(await expectRejected(scopedSql, 'off')).toMatch(/required database roles are missing/);
  });

  it("only 'on' bypasses", async () => {
    await apply(scopedSql, 'on');
  });

  it('names every missing role, not just the first', async () => {
    const message = await expectRejected(scopedSql);
    for (const role of ROLES) expect(message).toContain(renamed(role));
  });

  it('fails when only the migrator is missing', async () => {
    await createRoles();
    try {
      await admin(`DROP ROLE ${renamed('vproject_migrator')}`);
      expect(await expectRejected(scopedSql)).toContain(renamed('vproject_migrator'));
    } finally {
      await dropRoles();
    }
  });

  /** The shape 0001-0012 use: a bare read, then a negated guard. */
  const historicalGuard = (read: string): string => `
DO $t$
DECLARE allow_missing boolean := ${read} = 'on';
BEGIN
  IF 'vproject_app ' <> '' AND NOT allow_missing THEN
    RAISE EXCEPTION 'MR-1 guard fired';
  END IF;
END $t$;`;

  it('mutation proof: the historical NOT-guard fails open on an unset GUC', async () => {
    // This is the MR-1 finding, reproduced: NULL makes `IF ... AND NOT allow_missing` skip the raise.
    await apply(historicalGuard("current_setting('vproject.allow_missing_roles', true)"));
    // Adding COALESCE is what makes that same shape fail closed.
    expect(
      await expectRejected(
        historicalGuard("COALESCE(current_setting('vproject.allow_missing_roles', true), 'off')"),
      ),
    ).toMatch(/MR-1 guard fired/);
  });

  it('the shipped guard still fails closed with COALESCE removed (defence in depth)', async () => {
    const mutated = scopedSql.replace(
      /COALESCE\(current_setting\('vproject\.allow_missing_roles', true\), 'off'\)/,
      "current_setting('vproject.allow_missing_roles', true)",
    );
    expect(mutated).not.toBe(scopedSql);
    // 0030 tests the bypass positively (`IF bypass THEN RETURN`), so a NULL bypass does not skip
    // the checks. COALESCE documents intent; the fail-closed behaviour does not depend on it.
    expect(await expectRejected(mutated)).toMatch(/required database roles are missing/);
  });
});

describe('MR-1: role attributes are asserted', () => {
  beforeAll(createRoles, 180_000);
  afterAll(dropRoles, 180_000);

  const badAttribute = (label: string, setup: string, teardown: string, code: string): void => {
    it(`rejects ${label}`, async () => {
      await admin(setup);
      try {
        expect(await expectRejected(scopedSql)).toContain(code);
      } finally {
        await admin(teardown);
      }
    });
  };

  const app = renamed('vproject_app');
  badAttribute(
    'a SUPERUSER app role',
    `ALTER ROLE ${app} SUPERUSER`,
    `ALTER ROLE ${app} NOSUPERUSER`,
    `${app}:SUPERUSER`,
  );
  badAttribute(
    'a BYPASSRLS app role',
    `ALTER ROLE ${app} BYPASSRLS`,
    `ALTER ROLE ${app} NOBYPASSRLS`,
    `${app}:BYPASSRLS`,
  );
  badAttribute(
    'a CREATEROLE app role',
    `ALTER ROLE ${app} CREATEROLE`,
    `ALTER ROLE ${app} NOCREATEROLE`,
    `${app}:CREATEROLE`,
  );
  badAttribute(
    'a SUPERUSER identity role',
    `ALTER ROLE ${renamed('vproject_identity')} SUPERUSER`,
    `ALTER ROLE ${renamed('vproject_identity')} NOSUPERUSER`,
    `${renamed('vproject_identity')}:SUPERUSER`,
  );
  badAttribute(
    'a BYPASSRLS worker role',
    `ALTER ROLE ${renamed('vproject_worker')} BYPASSRLS`,
    `ALTER ROLE ${renamed('vproject_worker')} NOBYPASSRLS`,
    `${renamed('vproject_worker')}:BYPASSRLS`,
  );
  badAttribute(
    'a SUPERUSER migrator',
    `ALTER ROLE ${renamed('vproject_migrator')} SUPERUSER`,
    `ALTER ROLE ${renamed('vproject_migrator')} NOSUPERUSER`,
    `${renamed('vproject_migrator')}:SUPERUSER`,
  );
  badAttribute(
    'an app role that is a member of the migrator',
    `GRANT ${renamed('vproject_migrator')} TO ${app}`,
    `REVOKE ${renamed('vproject_migrator')} FROM ${app}`,
    `${app}:MEMBER_OF_OWNER_OR_MIGRATOR`,
  );
  // ownerRole is only known after beforeAll, so this case resolves it at run time.
  it('rejects an app role that is a member of the database owner', async () => {
    await admin(`GRANT ${ownerRole} TO ${app}`);
    try {
      expect(await expectRejected(scopedSql)).toContain(`${app}:MEMBER_OF_OWNER_OR_MIGRATOR`);
    } finally {
      await admin(`REVOKE ${ownerRole} FROM ${app}`);
    }
  });
  badAttribute(
    'an app role that owns an RLS table',
    `CREATE TABLE mr1_owned (id bigint); ALTER TABLE mr1_owned ENABLE ROW LEVEL SECURITY; ALTER TABLE mr1_owned OWNER TO ${app}`,
    'DROP TABLE mr1_owned',
    `${app}:OWNS_RLS_TABLE`,
  );

  it('rejects transitive membership through an intermediate role', async () => {
    const mid = `mr1_mid_${suffix}`;
    await admin(
      `CREATE ROLE ${mid} NOLOGIN; GRANT ${renamed('vproject_migrator')} TO ${mid}; GRANT ${mid} TO ${app}`,
    );
    try {
      expect(await expectRejected(scopedSql)).toContain(`${app}:MEMBER_OF_OWNER_OR_MIGRATOR`);
    } finally {
      await admin(`REVOKE ${mid} FROM ${app}; DROP ROLE ${mid}`);
    }
  });

  it('accepts correctly provisioned roles and is clean on a second apply', async () => {
    await apply(scopedSql);
    await apply(scopedSql);
  });
});

describe('MR-1: the shipped file', () => {
  it('runs verbatim and is idempotent with the bypass on', async () => {
    await apply(REAL_SQL, 'on');
    await apply(REAL_SQL, 'on');
  });

  it('reads the bypass through COALESCE, never bare', () => {
    expect(REAL_SQL).toContain(
      "COALESCE(current_setting('vproject.allow_missing_roles', true), 'off') = 'on'",
    );
  });
});
