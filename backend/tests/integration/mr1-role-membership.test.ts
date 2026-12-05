import { randomUUID } from 'node:crypto';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { ROLE_MEMBERSHIP_SQL } from '../../src/platform/db/migrate.js';

/**
 * MR1-1 on real PG16. 0030 is frozen and only rejects membership of the DB owner and the migrator;
 * this preflight widens it to ANY privileged role, reached directly or through an intermediate
 * grant. Roles are cluster-wide, so every case uses per-run suffixed names and the shared
 * vproject_* roles are never touched.
 */
const GUC = 'vproject.allow_missing_roles';
const ROLES = [
  'vproject_app',
  'vproject_identity',
  'vproject_worker',
  'vproject_migrator',
] as const;
const APP_ROLES = ['vproject_app', 'vproject_identity', 'vproject_worker'] as const;
const MIGRATOR = 'vproject_migrator';

const suffix = randomUUID().replace(/-/g, '').slice(0, 12);
const renamed = (role: string): string => role.replace('vproject_', `mr1m_${suffix}_`);
const scopedSql = ROLES.reduce((sql, r) => sql.replaceAll(r, renamed(r)), ROLE_MEMBERSHIP_SQL);
/** Unquoted identifiers fold to lower case in Postgres, so keep these names lower case. */
const pool = (name: string): string => `mr1m_${suffix}_${name}`;
/** Privileged role per attribute, plus intermediates for the inherited and diamond cases. */
const PRIV = { SUPERUSER: pool('su'), BYPASSRLS: pool('byp'), CREATEROLE: pool('cr') };
const MID = [pool('m1'), pool('m2'), pool('m3')];
const SCRATCH = [...Object.values(PRIV), ...MID];

let container: StartedPostgreSqlContainer | undefined;
let adminUrl: string;
let database: string;
let ownerUrl: string;

async function run(sql: string, guc?: string): Promise<void> {
  const client = new pg.Client({ connectionString: ownerUrl });
  await client.connect();
  try {
    if (guc !== undefined) await client.query('SELECT set_config($1, $2, false)', [GUC, guc]);
    await client.query(sql);
  } finally {
    await client.end();
  }
}

/** The error a statement raises, or '' when it unexpectedly succeeds. */
async function failure(sql: string, guc?: string): Promise<string> {
  try {
    await run(sql, guc);
    return '';
  } catch (error) {
    return (error as Error).message;
  }
}

/**
 * Cases only GRANT; this undoes every grant touching a scratch or scoped role, in both directions,
 * so nothing leaks between cases. Memberships are not removed by DROP OWNED BY, hence the catalog.
 */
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
  await run(`ALTER ROLE ${renamed(MIGRATOR)} NOSUPERUSER NOBYPASSRLS NOCREATEROLE`);
}

/** Assert the preflight refuses, naming the offending root and role. */
async function expectRejected(root: string, target: string): Promise<void> {
  const message = await failure(scopedSql);
  expect(message, 'expected the membership preflight to fail closed').toMatch(
    /role membership invariants violated/,
  );
  expect(message).toContain(`${renamed(root)}:MEMBER_OF_${target}`);
}

beforeAll(async () => {
  const external = process.env['TEST_PG_MEMBERSHIP_ADMIN_URL'];
  if (external) {
    adminUrl = external;
  } else {
    container = await new PostgreSqlContainer('postgres:16-alpine').start();
    adminUrl = container.getConnectionUri();
  }
  database = `mr1_mem_${suffix}`;
  const root = new pg.Client({ connectionString: adminUrl });
  await root.connect();
  try {
    await root.query(`CREATE DATABASE ${database}`);
  } finally {
    await root.end();
  }
  const url = new URL(adminUrl);
  url.pathname = `/${database}`;
  ownerUrl = url.toString();
  for (const role of ROLES) {
    await run(`CREATE ROLE ${renamed(role)} LOGIN NOSUPERUSER NOCREATEROLE NOBYPASSRLS`);
  }
  for (const [attr, name] of Object.entries(PRIV)) await run(`CREATE ROLE ${name} ${attr}`);
  for (const name of MID) await run(`CREATE ROLE ${name}`);
}, 180_000);

afterAll(async () => {
  await resetGrants().catch(() => {});
  for (const role of [...SCRATCH, ...ROLES.map(renamed)]) {
    await run(`DROP ROLE IF EXISTS ${role}`).catch(() => {});
  }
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

afterEach(resetGrants);

describe('MR1-1: baseline and bypass', () => {
  it('passes when the four roles hold no privileged membership', async () => {
    await run(scopedSql);
  });

  it("only the exact 'on' bypasses the check", async () => {
    await run(`GRANT ${PRIV.CREATEROLE} TO ${renamed('vproject_app')}`);
    await run(scopedSql, 'on');
    // MR1-9: the SQL default differs from 'on', so an unset GUC fails closed too.
    for (const guc of [undefined, '', 'off', 'ON', 'true']) {
      expect(await failure(scopedSql, guc), `GUC ${JSON.stringify(guc)}`).toContain(
        `${renamed('vproject_app')}:MEMBER_OF_${PRIV.CREATEROLE}`,
      );
    }
  });
});

describe('MR1-1: each runtime role refuses a directly granted privileged role', () => {
  for (const role of APP_ROLES) {
    for (const [attr, target] of Object.entries(PRIV)) {
      it(`${role} may not be a member of a ${attr} role`, async () => {
        await run(`GRANT ${target} TO ${renamed(role)}`);
        await expectRejected(role, target);
      });
    }
    for (const builtin of ['pg_read_all_data', 'pg_write_all_data']) {
      it(`${role} may not be a member of ${builtin}`, async () => {
        await run(`GRANT ${builtin} TO ${renamed(role)}`);
        await expectRejected(role, builtin);
      });
    }
  }
});

describe('MR1-1: inherited membership is refused, not just direct grants', () => {
  it('refuses a CREATEROLE role reached through an intermediate role', async () => {
    await run(
      `GRANT ${PRIV.CREATEROLE} TO ${MID[0]}; GRANT ${MID[0]} TO ${renamed('vproject_app')}`,
    );
    await expectRejected('vproject_app', PRIV.CREATEROLE);
  });

  it('refuses pg_write_all_data reached two hops away', async () => {
    await run(
      `GRANT pg_write_all_data TO ${MID[1]}; GRANT ${MID[1]} TO ${MID[0]};
       GRANT ${MID[0]} TO ${renamed('vproject_worker')}`,
    );
    await expectRejected('vproject_worker', 'pg_write_all_data');
  });

  /**
   * PG16 refuses to create a membership cycle ("role X is a member of role Y"), so a cycle cannot be
   * constructed. The reachable-set risk that does exist is a diamond: many paths to one role. UNION
   * deduplicates it, where UNION ALL would multiply rows per level.
   */
  it('deduplicates a diamond of grants and reports the privilege once', async () => {
    await run(
      `GRANT ${PRIV.BYPASSRLS} TO ${MID[0]}; GRANT ${PRIV.BYPASSRLS} TO ${MID[1]};
       GRANT ${MID[0]} TO ${MID[2]}; GRANT ${MID[1]} TO ${MID[2]};
       GRANT ${MID[2]} TO ${renamed('vproject_identity')}`,
    );
    const needle = `${renamed('vproject_identity')}:MEMBER_OF_${PRIV.BYPASSRLS}`;
    const message = await failure(scopedSql);
    expect(message).toContain(needle);
    expect(message.split(needle)).toHaveLength(2); // exactly one occurrence
  });

  it('names every offending root when more than one role is affected', async () => {
    await run(
      `GRANT ${PRIV.CREATEROLE} TO ${renamed('vproject_app')};
       GRANT ${PRIV.CREATEROLE} TO ${renamed('vproject_worker')}`,
    );
    const message = await failure(scopedSql);
    expect(message).toContain(`${renamed('vproject_app')}:MEMBER_OF_${PRIV.CREATEROLE}`);
    expect(message).toContain(`${renamed('vproject_worker')}:MEMBER_OF_${PRIV.CREATEROLE}`);
  });
});

describe('MR1-1: the migrator is attribute-checked only', () => {
  for (const attr of ['SUPERUSER', 'BYPASSRLS'] as const) {
    it(`refuses a ${attr} migrator`, async () => {
      await run(`ALTER ROLE ${renamed(MIGRATOR)} ${attr}`);
      expect(await failure(scopedSql)).toContain(`${renamed(MIGRATOR)}:${attr}`);
    });
  }

  it('allows a CREATEROLE migrator, since only SUPERUSER and BYPASSRLS are checked', async () => {
    await run(`ALTER ROLE ${renamed(MIGRATOR)} CREATEROLE`);
    await run(scopedSql);
  });
});
