import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { ROLE_MEMBERSHIP_SQL, RUNTIME_ROLE_SETTINGS } from '../../src/platform/db/migrate.js';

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

/** A SQL array literal, for passing role name lists into dynamic DDL. */
const literal = (xs: string[]): string => `ARRAY[${xs.map((x) => `'${x}'`).join(', ')}]`;

/**
 * Create the four roles with the attributes production-bootstrap.sql gives them, plus the PB-6 timeouts and the
 * PB-5 PUBLIC revoke. Without them the preflight (correctly) reports a half-provisioned database.
 */
async function createRoles(): Promise<void> {
  for (const role of ROLES) {
    await admin(
      `CREATE ROLE ${renamed(role)} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`,
    );
  }
  for (const [role, values] of Object.entries(RUNTIME_ROLE_SETTINGS)) {
    for (const [key, value] of Object.entries(values)) {
      await admin(`ALTER ROLE ${renamed(role)} SET ${key} = '${value}'`);
    }
  }
  await admin(`REVOKE ALL ON DATABASE ${database} FROM PUBLIC`);
  // N-38-2: provision like the bootstrap: no PUBLIC USAGE on schema public (it is per database, so run it there).
  const onDb = new pg.Client({ connectionString: ownerUrl });
  await onDb.connect();
  try {
    await onDb.query('REVOKE ALL ON SCHEMA public FROM PUBLIC');
  } finally {
    await onDb.end();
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

// MR1-1: the wider, UNCONDITIONAL preflight. Reuses this file's harness and scoped role names.
const APP_ROLES = ['vproject_app', 'vproject_identity', 'vproject_worker'] as const;
const MIGRATOR = 'vproject_migrator';
const memSql = ROLES.reduce((sql, r) => sql.replaceAll(r, renamed(r)), ROLE_MEMBERSHIP_SQL);
/** Unquoted identifiers fold to lower case. One privileged role per attribute, plus intermediates. */
const pool = (name: string): string => `mr1m_${suffix}_${name}`;
const PRIV = { SUPERUSER: pool('su'), BYPASSRLS: pool('byp'), CREATEROLE: pool('cr') };
const MID = [pool('m1'), pool('m2'), pool('m3')];
const SCRATCH = [...Object.values(PRIV), ...MID];
const BUILTINS = ['pg_read_all_data', 'pg_write_all_data', 'pg_execute_server_program'];

/** Same fresh-session helper as apply(), but returns '' on success or the error message. */
async function memRun(sql: string, guc?: string): Promise<string> {
  try {
    await apply(sql, guc);
    return '';
  } catch (error) {
    return (error as Error).message;
  }
}
/** A-32-3: setup must throw. A swallowed GRANT error would leave a positive case asserting nothing. */
async function mustRun(sql: string): Promise<void> {
  const message = await memRun(sql);
  if (message !== '') throw new Error(`setup failed: ${message}`);
}

/** Undo every grant touching a scratch/scoped role, both directions; DROP OWNED BY misses these. */
async function resetGrants(): Promise<void> {
  const names = [...SCRATCH, ...ROLES.map(renamed)];
  // One statement per grant, generated in SQL so both grant directions are covered.
  await mustRun(`DO $r$
DECLARE s text;
BEGIN
  FOR s IN SELECT format('REVOKE %I FROM %I', r.rolname, m.rolname)
             FROM pg_auth_members a JOIN pg_roles r ON r.oid = a.roleid
             JOIN pg_roles m ON m.oid = a.member
            WHERE r.rolname = ANY(${literal(names)}) OR m.rolname = ANY(${literal(names)})
  LOOP EXECUTE s; END LOOP;
END $r$`);
  const clean = 'NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB';
  for (const role of ROLES) await mustRun(`ALTER ROLE ${renamed(role)} ${clean}`);
}

/** Assert the preflight refuses, naming the offending root and role. */
async function expectMemberRejected(root: string, target: string): Promise<void> {
  const message = await memRun(memSql);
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

    /** No bypass branch exists, so setting the GUC cannot disable the check. */
    it('runs unconditionally: no GUC value bypasses it, not even on', async () => {
      await mustRun(`GRANT ${PRIV.CREATEROLE} TO ${renamed('vproject_app')}`);
      for (const guc of [undefined, '', 'off', 'on', 'ON', 'true']) {
        expect(await memRun(memSql, guc), `GUC ${JSON.stringify(guc)}`).toContain(
          `${renamed('vproject_app')}:MEMBER_OF_${PRIV.CREATEROLE}`,
        );
      }
    });
  });

  describe('MR1-1: each runtime role refuses a directly granted privileged role', () => {
    for (const role of APP_ROLES) {
      const targets: [string, string][] = [
        ...Object.entries(PRIV),
        ...BUILTINS.map((b): [string, string] => [b, b]),
      ];
      for (const [label, target] of targets) {
        it(`${role} may not be a member of ${label}`, async () => {
          await mustRun(`GRANT ${target} TO ${renamed(role)}`);
          await expectMemberRejected(role, target);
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

    /** PG16 forbids cycles; the real reachable-set risk is a diamond, which UNION dedupes. */
    it('deduplicates a diamond of grants and reports the privilege once', async () => {
      await mustRun(
        `GRANT ${PRIV.BYPASSRLS} TO ${MID[0]}; GRANT ${PRIV.BYPASSRLS} TO ${MID[1]};
       GRANT ${MID[0]} TO ${MID[2]}; GRANT ${MID[1]} TO ${MID[2]};
       GRANT ${MID[2]} TO ${renamed('vproject_identity')}`,
      );
      const needle = `${renamed('vproject_identity')}:MEMBER_OF_${PRIV.BYPASSRLS}`;
      const message = await memRun(memSql);
      expect(message).toContain(needle);
      expect(message.split(needle)).toHaveLength(2); // exactly one occurrence
    });

    it('names every offending root when more than one role is affected', async () => {
      const roots = ['vproject_app', 'vproject_worker'] as const;
      for (const role of roots) await mustRun(`GRANT ${PRIV.CREATEROLE} TO ${renamed(role)}`);
      const message = await memRun(memSql);
      for (const role of roots) {
        expect(message).toContain(`${renamed(role)}:MEMBER_OF_${PRIV.CREATEROLE}`);
      }
    });
  });

  describe("MR1-1: each runtime role's OWN attributes are refused", () => {
    for (const role of APP_ROLES) {
      for (const attr of ['SUPERUSER', 'BYPASSRLS', 'CREATEROLE', 'CREATEDB'] as const) {
        it(`${role} must not have ${attr}`, async () => {
          await mustRun(`ALTER ROLE ${renamed(role)} ${attr}`);
          expect(await memRun(memSql)).toContain(`${renamed(role)}:${attr}`);
        });
      }
    }
  });

  describe('MR1-1: owning an RLS table is refused, FORCE or not (A-32-1 / F-2)', () => {
    const table = 'mr1_owned';
    afterEach(async () => {
      await mustRun(`DROP TABLE IF EXISTS ${table}`);
    });
    /** Ownership defeats RLS: the owner can ALTER/DROP the policy, so FORCE never makes it safe. */
    const own = async (owner: string, opts: { rls?: boolean; force?: boolean } = {}) => {
      await mustRun(
        `DROP TABLE IF EXISTS ${table}; CREATE TABLE ${table} (id int);` +
          (opts.rls === false ? '' : ` ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY;`) +
          (opts.force ? ` ALTER TABLE ${table} FORCE ROW LEVEL SECURITY;` : '') +
          ` ALTER TABLE ${table} OWNER TO ${owner}`,
      );
    };
    const owns = (root: string) => `${renamed(root)}:OWNS_RLS_TABLE:public.${table}`;

    it('refuses an RLS table owned by a runtime role, with and without FORCE', async () => {
      await own(renamed('vproject_app'));
      expect(await memRun(memSql)).toContain(owns('vproject_app'));
      await mustRun(`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`);
      expect(await memRun(memSql)).toContain(owns('vproject_app'));
    });

    /** The closure includes roles reached transitively, not just the root's own OID. */
    it('refuses an RLS table owned by a role the runtime role reaches transitively', async () => {
      await own(MID[0]!, { force: true });
      await mustRun(`GRANT ${MID[0]} TO ${renamed('vproject_worker')}`);
      expect(await memRun(memSql)).toContain(owns('vproject_worker'));
    });

    it('ignores a table with RLS disabled, and one owned by the migrator', async () => {
      await own(renamed('vproject_app'), { rls: false });
      expect(await memRun(memSql)).toBe('');
      await own(renamed(MIGRATOR));
      expect(await memRun(memSql)).toBe('');
    });
  });

  describe('MR1-1: a persisted allow_missing_roles is refused', () => {
    // `database` is only assigned in beforeAll, so build this at call time, not collection time.
    const reset = () =>
      // Reset only the bypass GUC: `RESET ALL` would also drop the PB-6 timeouts the preflight requires.
      `ALTER ROLE ${renamed('vproject_app')} RESET ${GUC}; ALTER DATABASE ${database} RESET ALL`;
    afterEach(async () => {
      await mustRun(reset());
    });

    it('refuses a ROLE-level and a DATABASE-level setting', async () => {
      await mustRun(`ALTER ROLE ${renamed('vproject_app')} SET ${GUC} = 'on'`);
      expect(await memRun(memSql)).toContain(
        `PERSISTED_BYPASS:ALL_DATABASES:${renamed('vproject_app')}`,
      );
      await mustRun(`${reset()}; ALTER DATABASE ${database} SET ${GUC} = 'on'`);
      expect(await memRun(memSql)).toContain(`PERSISTED_BYPASS:${database}:ALL_ROLES`);
    });

    /** F-3: a quoted uppercase name is stored verbatim, so the match must be case-insensitive. */
    it('refuses an UPPERCASE persisted name, and even a harmless value', async () => {
      for (const setting of ['"VPROJECT.ALLOW_MISSING_ROLES" = \'on\'', `${GUC} = 'off'`]) {
        await mustRun(`ALTER DATABASE ${database} SET ${setting}`);
        expect(await memRun(memSql), setting).toContain('PERSISTED_BYPASS:');
        await mustRun(`ALTER DATABASE ${database} RESET ALL`);
      }
    });

    it('passes once the setting is reset', async () => {
      await mustRun(`ALTER DATABASE ${database} SET ${GUC} = 'on'`);
      expect(await memRun(memSql)).toContain('PERSISTED_BYPASS:');
      await mustRun(`ALTER DATABASE ${database} RESET ${GUC}`);
      expect(await memRun(memSql)).toBe('');
    });
  });

  describe('MR1-1: the migrator is attribute-checked only', () => {
    for (const attr of ['SUPERUSER', 'BYPASSRLS'] as const) {
      it(`refuses a ${attr} migrator`, async () => {
        await mustRun(`ALTER ROLE ${renamed(MIGRATOR)} ${attr}`);
        expect(await memRun(memSql)).toContain(`${renamed(MIGRATOR)}:${attr}`);
      });
    }

    it('allows a CREATEROLE migrator: only SUPERUSER and BYPASSRLS are checked', async () => {
      await mustRun(`ALTER ROLE ${renamed(MIGRATOR)} CREATEROLE`);
      expect(await memRun(memSql)).toBe('');
    });
  });
});
