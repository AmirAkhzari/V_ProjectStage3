import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { ROLE_MEMBERSHIP_SQL } from '../../src/platform/db/migrate.js';

/**
 * MR-1 behavioural proof on real PG16, no skips, in the required typecheck-lint-test check.
 * Roles are cluster-wide, so negative cases run a copy of 0030 with the four role names rewritten
 * to a per-run suffix: the SQL is otherwise byte-identical and the shared vproject_* roles are never
 * touched. Positive cases run the verbatim file.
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

/** A fresh session per call, so the GUC starts genuinely unset unless the caller sets it. */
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

/** Role/table DDL needs no GUC, so it is the same session helper. */
const admin = (sql: string): Promise<void> => apply(sql);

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
  const migrator = renamed('vproject_migrator');

  // One row per bad attribute: role, attribute, expected violation code.
  const attributeCases: [string, string, string][] = [
    ['vproject_app', 'SUPERUSER', 'SUPERUSER'],
    ['vproject_app', 'BYPASSRLS', 'BYPASSRLS'],
    ['vproject_app', 'CREATEROLE', 'CREATEROLE'],
    ['vproject_identity', 'SUPERUSER', 'SUPERUSER'],
    ['vproject_worker', 'BYPASSRLS', 'BYPASSRLS'],
    ['vproject_migrator', 'SUPERUSER', 'SUPERUSER'],
  ];
  for (const [role, attribute, code] of attributeCases) {
    const target = renamed(role);
    const negate = attribute === 'SUPERUSER' ? 'NOSUPERUSER' : `NO${attribute}`;
    badAttribute(
      `a ${attribute} ${role}`,
      `ALTER ROLE ${target} ${attribute}`,
      `ALTER ROLE ${target} ${negate}`,
      `${target}:${code}`,
    );
  }
  badAttribute(
    'an app role that is a member of the migrator',
    `GRANT ${migrator} TO ${app}`,
    `REVOKE ${migrator} FROM ${app}`,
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
    await admin(`CREATE ROLE ${mid} NOLOGIN; GRANT ${migrator} TO ${mid}; GRANT ${mid} TO ${app}`);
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

// ---------------------------------------------------------------------------
// MR1-1: the wider, UNCONDITIONAL preflight. Reuses this file's harness and scoped role names.
const APP_ROLES = ['vproject_app', 'vproject_identity', 'vproject_worker'] as const;
const MIGRATOR = 'vproject_migrator';
const memSql = ROLES.reduce((sql, r) => sql.replaceAll(r, renamed(r)), ROLE_MEMBERSHIP_SQL);
/** Unquoted identifiers fold to lower case. One privileged role per attribute, plus intermediates. */
const pool = (name: string): string => `mr1m_${suffix}_${name}`;
const PRIV = { SUPERUSER: pool('su'), BYPASSRLS: pool('byp'), CREATEROLE: pool('cr') };
const MID = [pool('m1'), pool('m2'), pool('m3')];
const SCRATCH = [...Object.values(PRIV), ...MID];

/** Run SQL in a fresh session; returns '' on success or the error message. */
async function memRun(sql: string, guc?: string): Promise<string> {
  const client = new pg.Client({ connectionString: ownerUrl });
  await client.connect();
  try {
    if (guc !== undefined) await client.query('SELECT set_config($1, $2, false)', [GUC, guc]);
    await client.query(sql);
    return '';
  } catch (error) {
    return (error as Error).message;
  } finally {
    await client.end();
  }
}
const memFail = memRun;

/**
 * A-32-3: setup must not swallow errors. memRun returns the message so assertions can inspect it,
 * which made it unsafe for DDL — a failed GRANT would leave the positive case asserting nothing.
 */
async function mustRun(sql: string): Promise<void> {
  const message = await memRun(sql);
  if (message !== '') throw new Error(`setup failed: ${message}`);
}

/** Undo every grant touching a scratch/scoped role, both directions; DROP OWNED BY misses these. */
async function resetGrants(): Promise<void> {
  const names = [...SCRATCH, ...ROLES.map(renamed)];
  const client = new pg.Client({ connectionString: ownerUrl });
  await client.connect();
  try {
    const { rows } = await client.query<{ stmt: string }>(
      `SELECT format('REVOKE %I FROM %I', r.rolname, m.rolname) AS stmt
         FROM pg_auth_members a JOIN pg_roles r ON r.oid = a.roleid
         JOIN pg_roles m ON m.oid = a.member
        WHERE r.rolname = ANY($1) OR m.rolname = ANY($1)`,
      [names],
    );
    for (const row of rows) await client.query(row.stmt);
  } finally {
    await client.end();
  }
  await mustRun(`ALTER ROLE ${renamed(MIGRATOR)} NOSUPERUSER NOBYPASSRLS NOCREATEROLE`);
}

/** Assert the preflight refuses, naming the offending root and role. */
async function expectMemberRejected(root: string, target: string): Promise<void> {
  const message = await memFail(memSql);
  expect(message, 'expected the preflight to fail closed').toMatch(/invariants violated/);
  expect(message).toContain(`${renamed(root)}:MEMBER_OF_${target}`);
}

describe('MR1-1: the unconditional membership preflight', () => {
  beforeAll(async () => {
    await createRoles();
    for (const [attr, name] of Object.entries(PRIV)) await admin(`CREATE ROLE ${name} ${attr}`);
    for (const name of MID) await admin(`CREATE ROLE ${name}`);
  }, 180_000);

  afterAll(async () => {
    await resetGrants().catch(() => {});
    for (const name of SCRATCH) await admin(`DROP ROLE IF EXISTS ${name}`).catch(() => {});
    await dropRoles().catch(() => {});
  }, 180_000);

  afterEach(resetGrants);

  describe('MR1-1: baseline and bypass', () => {
    it('passes when the four roles hold no privileged membership', async () => {
      expect(await memRun(memSql)).toBe('');
    });

    /** No bypass branch exists, so allowMissingRoles() setting the GUC cannot disable the check. */
    it('runs unconditionally: no GUC value bypasses it, not even on', async () => {
      await mustRun(`GRANT ${PRIV.CREATEROLE} TO ${renamed('vproject_app')}`);
      for (const guc of [undefined, '', 'off', 'on', 'ON', 'true']) {
        expect(await memFail(memSql, guc), `GUC ${JSON.stringify(guc)}`).toContain(
          `${renamed('vproject_app')}:MEMBER_OF_${PRIV.CREATEROLE}`,
        );
      }
    });
  });

  describe('MR1-1: each runtime role refuses a directly granted privileged role', () => {
    for (const role of APP_ROLES) {
      for (const [attr, target] of Object.entries(PRIV)) {
        it(`${role} may not be a member of a ${attr} role`, async () => {
          await mustRun(`GRANT ${target} TO ${renamed(role)}`);
          await expectMemberRejected(role, target);
        });
      }
      for (const builtin of [
        'pg_read_all_data',
        'pg_write_all_data',
        'pg_execute_server_program',
      ]) {
        it(`${role} may not be a member of ${builtin}`, async () => {
          await mustRun(`GRANT ${builtin} TO ${renamed(role)}`);
          await expectMemberRejected(role, builtin);
        });
      }
    }
  });

  describe('MR1-1: inherited membership is refused, not just direct grants', () => {
    it('refuses a CREATEROLE role reached through an intermediate role', async () => {
      await mustRun(
        `GRANT ${PRIV.CREATEROLE} TO ${MID[0]}; GRANT ${MID[0]} TO ${renamed('vproject_app')}`,
      );
      await expectMemberRejected('vproject_app', PRIV.CREATEROLE);
    });

    it('refuses pg_write_all_data reached two hops away', async () => {
      await mustRun(
        `GRANT pg_write_all_data TO ${MID[1]}; GRANT ${MID[1]} TO ${MID[0]};
       GRANT ${MID[0]} TO ${renamed('vproject_worker')}`,
      );
      await expectMemberRejected('vproject_worker', 'pg_write_all_data');
    });

    /** PG16 forbids cycles outright; the real reachable-set risk is a diamond, which UNION dedupes. */
    it('deduplicates a diamond of grants and reports the privilege once', async () => {
      await mustRun(
        `GRANT ${PRIV.BYPASSRLS} TO ${MID[0]}; GRANT ${PRIV.BYPASSRLS} TO ${MID[1]};
       GRANT ${MID[0]} TO ${MID[2]}; GRANT ${MID[1]} TO ${MID[2]};
       GRANT ${MID[2]} TO ${renamed('vproject_identity')}`,
      );
      const needle = `${renamed('vproject_identity')}:MEMBER_OF_${PRIV.BYPASSRLS}`;
      const message = await memFail(memSql);
      expect(message).toContain(needle);
      expect(message.split(needle)).toHaveLength(2); // exactly one occurrence
    });

    it('names every offending root when more than one role is affected', async () => {
      await mustRun(
        `GRANT ${PRIV.CREATEROLE} TO ${renamed('vproject_app')};
       GRANT ${PRIV.CREATEROLE} TO ${renamed('vproject_worker')}`,
      );
      const message = await memFail(memSql);
      expect(message).toContain(`${renamed('vproject_app')}:MEMBER_OF_${PRIV.CREATEROLE}`);
      expect(message).toContain(`${renamed('vproject_worker')}:MEMBER_OF_${PRIV.CREATEROLE}`);
    });
  });

  describe("MR1-1: each runtime role's OWN attributes are refused", () => {
    for (const role of APP_ROLES) {
      for (const attr of ['SUPERUSER', 'BYPASSRLS', 'CREATEROLE', 'CREATEDB'] as const) {
        it(`${role} must not have ${attr}`, async () => {
          await mustRun(`ALTER ROLE ${renamed(role)} ${attr}`);
          try {
            expect(await memFail(memSql)).toContain(`${renamed(role)}:${attr}`);
          } finally {
            await mustRun(`ALTER ROLE ${renamed(role)} NO${attr}`);
          }
        });
      }
    }
  });

  describe('MR1-1: owning an RLS table is refused, FORCE or not (A-32-1 / F-2)', () => {
    const table = 'mr1_owned';
    afterEach(async () => {
      await mustRun(`DROP TABLE IF EXISTS ${table}`);
    });

    it('refuses an RLS table owned by a runtime role when FORCE is not set', async () => {
      await mustRun(
        `CREATE TABLE ${table} (id int); ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY;
       ALTER TABLE ${table} OWNER TO ${renamed('vproject_app')}`,
      );
      expect(await memFail(memSql)).toContain(
        `${renamed('vproject_app')}:OWNS_RLS_TABLE:public.${table}`,
      );
    });

    /** Ownership defeats RLS: the owner can ALTER/DROP the policy, so FORCE does not make it safe. */
    it('refuses the same table even with FORCE ROW LEVEL SECURITY set', async () => {
      await mustRun(
        `CREATE TABLE ${table} (id int); ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY;
       ALTER TABLE ${table} FORCE ROW LEVEL SECURITY;
       ALTER TABLE ${table} OWNER TO ${renamed('vproject_app')}`,
      );
      expect(await memFail(memSql)).toContain(
        `${renamed('vproject_app')}:OWNS_RLS_TABLE:public.${table}`,
      );
    });

    /** The closure includes roles reached transitively, not just the root's own OID. */
    it('refuses an RLS table owned by a role the runtime role reaches transitively', async () => {
      await mustRun(
        `CREATE TABLE ${table} (id int); ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY;
       ALTER TABLE ${table} FORCE ROW LEVEL SECURITY;
       ALTER TABLE ${table} OWNER TO ${MID[0]};
       GRANT ${MID[0]} TO ${renamed('vproject_worker')}`,
      );
      expect(await memFail(memSql)).toContain(
        `${renamed('vproject_worker')}:OWNS_RLS_TABLE:public.${table}`,
      );
    });

    it('ignores a table with RLS disabled, and one owned by the migrator', async () => {
      await mustRun(
        `CREATE TABLE ${table} (id int); ALTER TABLE ${table} OWNER TO ${renamed('vproject_app')}`,
      );
      expect(await memRun(memSql)).toBe('');
      await mustRun(
        `ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY;
       ALTER TABLE ${table} OWNER TO ${renamed(MIGRATOR)}`,
      );
      expect(await memRun(memSql)).toBe('');
    });
  });

  describe('MR1-1: a persisted allow_missing_roles is refused', () => {
    afterEach(async () => {
      await mustRun(`ALTER ROLE ${renamed('vproject_app')} RESET ALL`);
      await mustRun(`ALTER DATABASE ${database} RESET ALL`);
    });

    it('refuses a ROLE-level setting', async () => {
      await mustRun(`ALTER ROLE ${renamed('vproject_app')} SET ${GUC} = 'on'`);
      expect(await memFail(memSql)).toContain(
        `PERSISTED_BYPASS:ALL_DATABASES:${renamed('vproject_app')}`,
      );
    });

    it('refuses a DATABASE-level setting', async () => {
      await mustRun(`ALTER DATABASE ${database} SET ${GUC} = 'on'`);
      expect(await memFail(memSql)).toContain(`PERSISTED_BYPASS:${database}:ALL_ROLES`);
    });

    /** F-3: a quoted uppercase name is stored verbatim, so the match must be case-insensitive. */
    it('refuses an UPPERCASE persisted name', async () => {
      await mustRun(`ALTER DATABASE ${database} SET "VPROJECT.ALLOW_MISSING_ROLES" = 'on'`);
      expect(await memFail(memSql)).toContain('PERSISTED_BYPASS:');
    });

    it('refuses even a harmless value, since the setting must not exist at all', async () => {
      await mustRun(`ALTER DATABASE ${database} SET ${GUC} = 'off'`);
      expect(await memFail(memSql)).toContain('PERSISTED_BYPASS:');
    });

    it('passes once the setting is reset', async () => {
      await mustRun(`ALTER DATABASE ${database} SET ${GUC} = 'on'`);
      expect(await memFail(memSql)).toContain('PERSISTED_BYPASS:');
      await mustRun(`ALTER DATABASE ${database} RESET ${GUC}`);
      expect(await memRun(memSql)).toBe('');
    });
  });

  describe('MR1-1: the migrator is attribute-checked only', () => {
    for (const attr of ['SUPERUSER', 'BYPASSRLS'] as const) {
      it(`refuses a ${attr} migrator`, async () => {
        await mustRun(`ALTER ROLE ${renamed(MIGRATOR)} ${attr}`);
        expect(await memFail(memSql)).toContain(`${renamed(MIGRATOR)}:${attr}`);
      });
    }

    it('allows a CREATEROLE migrator, since only SUPERUSER and BYPASSRLS are checked', async () => {
      await mustRun(`ALTER ROLE ${renamed(MIGRATOR)} CREATEROLE`);
      expect(await memRun(memSql)).toBe('');
    });
  });
});
