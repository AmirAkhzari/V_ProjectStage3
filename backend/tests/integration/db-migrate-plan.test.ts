import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { assertPlanPreflight } from '../../src/platform/db/migrate.js';
import { startPostgresWithRoles, type StartedPostgresRoles } from '../helpers/containers.js';
import {
  GOLDEN_PATH,
  collectSnapshot,
  diffSnapshot,
} from '../../scripts/check-security-golden.mjs';

/** PC: the plan role passes the MR-1 preflight and refuses writers; the PM-2 golden stays strict. */
const BACKEND = join(import.meta.dirname, '../..');
const run = promisify(execFile);
const id = () => randomUUID().replaceAll('-', '').slice(0, 8);
const PW = 'plan-test-only';
/** sha256 of a shipped migration file, as drizzle records it. */
const sha = (tag: string): string =>
  createHash('sha256')
    .update(readFileSync(join(BACKEND, 'db/migrations', `${tag}.sql`), 'utf8'))
    .digest('hex');
type JournalRow = { id: number; hash: string; created_at: string };

const withUser = (url: string, user: string, password?: string, db?: string): string => {
  const u = new URL(url);
  u.username = user;
  if (password) u.password = password;
  if (db) u.pathname = `/${db}`;
  return u.toString();
};

/** N-38-2: provision a fresh database like the bootstrap: no PUBLIC USAGE on schema public (per database). */
async function revokePublicSchema(ownerUrl: string, db: string): Promise<void> {
  const c = new pg.Client({
    connectionString: withUser(ownerUrl, new URL(ownerUrl).username, undefined, db),
  });
  await c.connect();
  try {
    await c.query('REVOKE ALL ON SCHEMA public FROM PUBLIC');
  } finally {
    await c.end();
  }
}

/** Runs the plan script and resolves with its exit code and output, never throws. */
const plan = (url: string, args: string[] = []) =>
  run(process.execPath, ['--import', 'tsx', 'scripts/migration-plan.mjs', ...args], {
    cwd: BACKEND,
    env: { ...process.env, NODE_ENV: 'test', MIGRATION_PLAN_DATABASE_URL: url },
  }).then(
    (r) => ({ code: 0, out: r.stdout + r.stderr }),
    (e: { code?: number; stdout?: string; stderr?: string }) => ({
      code: e.code ?? 1,
      out: (e.stdout ?? '') + (e.stderr ?? ''),
    }),
  );

/** The preflight as the script runs it: inside a READ ONLY transaction, rolled back. */
const preflight = async (url: string): Promise<void> => {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    await client.query('BEGIN TRANSACTION READ ONLY');
    await assertPlanPreflight(client, url, 'test');
    await client.query('ROLLBACK');
  } finally {
    await client.end();
  }
};

describe('PC: db-migrate plan preflight and post-apply golden check', () => {
  let deps: StartedPostgresRoles;
  let owner: pg.Client;
  let roUrl: string;
  // The production name: the golden check's one allowed grant is keyed on it.
  const ro = 'vproject_plan';

  beforeAll(async () => {
    deps = await startPostgresWithRoles();
    owner = new pg.Client({ connectionString: deps.ownerUrl });
    await owner.connect();
    // Exactly the grants DEPLOY_ENV.md documents for vproject_plan, and nothing more.
    const db = new URL(deps.ownerUrl).pathname.slice(1);
    await owner.query(`CREATE ROLE ${ro} LOGIN PASSWORD '${PW}'`);
    await owner.query(`GRANT CONNECT ON DATABASE "${db}" TO ${ro}`);
    await owner.query(`GRANT USAGE ON SCHEMA drizzle TO ${ro}`);
    await owner.query(`GRANT SELECT ON drizzle.__drizzle_migrations TO ${ro}`);
    roUrl = withUser(deps.ownerUrl, ro, PW);
  }, 180_000);

  afterAll(async () => {
    await owner?.query(`DROP OWNED BY ${ro}`).catch(() => {});
    await owner?.query(`DROP ROLE IF EXISTS ${ro}`).catch(() => {});
    await owner?.end().catch(() => {});
    await deps?.postgres.stop();
  }, 180_000);

  it('passes on a migrated cluster; the read-only role reports no write capability', async () => {
    await expect(preflight(deps.ownerUrl)).resolves.toBeUndefined();
    const r = await plan(roUrl);
    expect(r.code).toBe(0);
    expect(r.out).toContain('write/read capability: none (read-only role, no data access)');
    expect(r.out).toContain('plan complete (read-only; nothing was applied)');
  }, 120_000);

  it('has no fallback: a missing MIGRATION_PLAN_DATABASE_URL fails even when MIGRATION_DATABASE_URL is set', async () => {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      NODE_ENV: 'test',
      MIGRATION_DATABASE_URL: deps.ownerUrl,
    };
    delete env['MIGRATION_PLAN_DATABASE_URL'];
    const r = await run(process.execPath, ['--import', 'tsx', 'scripts/migration-plan.mjs'], {
      cwd: BACKEND,
      env,
    }).then(
      () => 0,
      (e: { code?: number; stderr?: string }) => {
        expect(e.stderr).toContain('MIGRATION_PLAN_DATABASE_URL is required');
        return e.code ?? 1;
      },
    );
    expect(r).not.toBe(0);
  }, 120_000);

  it('refuses a plan role that reads data or bypasses RLS', async () => {
    const probe = `plan_probe_${id()}`;
    await owner.query(`CREATE TABLE public.${probe} (id int)`);
    try {
      await owner.query(`GRANT SELECT ON public.${probe} TO ${ro}`);
      const read = await plan(roUrl);
      expect(read.code).not.toBe(0);
      expect(read.out).toContain('SELECT on a data table');
      await owner.query(`REVOKE SELECT ON public.${probe} FROM ${ro}`);
      await owner.query(`ALTER ROLE ${ro} BYPASSRLS`);
      try {
        const bypass = await plan(roUrl);
        expect(bypass.code).not.toBe(0);
        expect(bypass.out).toContain('BYPASSRLS');
      } finally {
        await owner.query(`ALTER ROLE ${ro} NOBYPASSRLS`);
      }
    } finally {
      await owner.query(`DROP TABLE IF EXISTS public.${probe}`);
    }
  }, 120_000);

  it('--fail-if-pending exits non-zero while a migration is pending, and zero once none is', async () => {
    const ok = await plan(roUrl, ['--fail-if-pending']);
    expect(ok.code).toBe(0);
    const { rows } = await owner.query<{ hash: string; created_at: string }>(
      'SELECT hash, created_at FROM drizzle.__drizzle_migrations ORDER BY created_at DESC LIMIT 1',
    );
    const last = rows[0];
    if (!last) throw new Error('no applied migration to un-apply');
    await owner.query('DELETE FROM drizzle.__drizzle_migrations WHERE hash = $1', [last.hash]);
    try {
      const pending = await plan(roUrl, ['--fail-if-pending']);
      expect(pending.code).not.toBe(0);
      expect(pending.out).toContain('still pending after apply');
    } finally {
      await owner.query(
        'INSERT INTO drizzle.__drizzle_migrations (hash, created_at) VALUES ($1, $2)',
        [last.hash, last.created_at],
      );
    }
  }, 120_000);

  it('refuses the owner, the migrator and runtime roles as plan roles', async () => {
    const owned = await plan(deps.ownerUrl);
    expect(owned.code).not.toBe(0);
    expect(owned.out).toContain('plan role must be read-only');
    for (const name of ['vproject_migrator', 'vproject_app']) {
      const r = await plan(withUser(deps.ownerUrl, name));
      expect(r.code).not.toBe(0);
      expect(r.out).toContain('read-only plan role');
    }
  }, 120_000);

  it('refuses a URL options parameter before connecting; the same login without it reaches the data-read check', async () => {
    const reader = `plan_reader_${id()}`;
    const db = new URL(deps.ownerUrl).pathname.slice(1);
    await owner.query(`CREATE ROLE ${reader} LOGIN PASSWORD '${PW}'`);
    try {
      await owner.query(`GRANT pg_read_all_data TO ${reader}`);
      await owner.query(`GRANT CONNECT ON DATABASE "${db}" TO ${reader}`);
      // Control: without options, this login connects and is refused for reading data, not for the URL.
      const control = await plan(withUser(deps.ownerUrl, reader, PW));
      expect(control.code).not.toBe(0);
      expect(control.out).toContain('plan role must be read-only');
      // The reviewer's bypass: options=-c role=vproject_plan must be refused before any connection.
      const u = new URL(withUser(deps.ownerUrl, reader, PW));
      u.searchParams.set('options', '-c role=vproject_plan');
      const r = await plan(u.toString());
      expect(r.code).not.toBe(0);
      expect(r.out).toContain('must not carry an options parameter');
      expect(r.out).not.toContain('connected as');
    } finally {
      await owner.query(`DROP OWNED BY ${reader}`).catch(() => {});
      await owner.query(`DROP ROLE IF EXISTS ${reader}`).catch(() => {});
    }
  }, 120_000);

  it('refuses EXECUTE on a SECURITY DEFINER function in an app schema, and any privilege on a sequence there', async () => {
    const fn = `plan_definer_${id()}`;
    const seq = `plan_seq_${id()}`;
    await owner.query(
      `CREATE FUNCTION platform.${fn}() RETURNS int LANGUAGE sql SECURITY DEFINER AS 'SELECT 1'`,
    );
    try {
      await owner.query(`REVOKE EXECUTE ON FUNCTION platform.${fn}() FROM PUBLIC`);
      await owner.query(`GRANT EXECUTE ON FUNCTION platform.${fn}() TO ${ro}`);
      const fnCase = await plan(roUrl);
      expect(fnCase.code).not.toBe(0);
      expect(fnCase.out).toContain('EXECUTE on a SECURITY DEFINER function in an app schema');
      await owner.query(`REVOKE EXECUTE ON FUNCTION platform.${fn}() FROM ${ro}`);
      expect((await plan(roUrl)).code).toBe(0);
    } finally {
      await owner.query(`DROP FUNCTION IF EXISTS platform.${fn}()`);
    }
    await owner.query(`CREATE SEQUENCE platform.${seq}`);
    try {
      await owner.query(`GRANT USAGE ON SEQUENCE platform.${seq} TO ${ro}`);
      const seqCase = await plan(roUrl);
      expect(seqCase.code).not.toBe(0);
      expect(seqCase.out).toContain('a privilege on a sequence in an app schema');
      await owner.query(`REVOKE USAGE ON SEQUENCE platform.${seq} FROM ${ro}`);
      expect((await plan(roUrl)).code).toBe(0);
    } finally {
      await owner.query(`DROP SEQUENCE IF EXISTS platform.${seq}`);
    }
  }, 180_000);

  it('migrate --preflight-only applies nothing (journal rows unchanged, pending included) and throws on a violation', async () => {
    const migrateCli = (args: string[]) =>
      run(process.execPath, ['--import', 'tsx', 'src/platform/db/migrate.ts', ...args], {
        cwd: BACKEND,
        env: { ...process.env, NODE_ENV: 'test', MIGRATION_DATABASE_URL: deps.ownerUrl },
      }).then(
        (r) => ({ code: 0, out: r.stdout + r.stderr }),
        (e: { code?: number; stdout?: string; stderr?: string }) => ({
          code: e.code ?? 1,
          out: (e.stdout ?? '') + (e.stderr ?? ''),
        }),
      );
    const saved = await journalRows();
    const last = saved[saved.length - 1];
    if (!last) throw new Error('no journal rows');
    // Make one migration pending: a real apply would re-run it, the preflight must not.
    await owner.query('DELETE FROM drizzle.__drizzle_migrations WHERE id = $1', [last.id]);
    try {
      const before = await journalRows();
      expect(before).toHaveLength(saved.length - 1);
      const ok = await migrateCli(['--preflight-only']);
      expect(ok.code).toBe(0);
      expect(ok.out).toContain('MR-1 preflight passed; nothing applied');
      expect(ok.out).not.toContain('migrations applied');
      expect(await journalRows()).toEqual(before);
    } finally {
      await restoreJournal(saved);
    }
    const probe = `plan_probe_${id()}`;
    await owner.query(`CREATE ROLE ${probe} NOLOGIN`);
    try {
      await owner.query(`GRANT pg_read_all_data TO ${probe}`);
      await owner.query(`GRANT ${probe} TO vproject_app`);
      const before = await journalRows();
      const bad = await migrateCli(['--preflight-only']);
      expect(bad.code).not.toBe(0);
      expect(bad.out).toContain('MEMBER_OF_pg_read_all_data');
      expect(bad.out).not.toContain('nothing applied');
      expect(await journalRows()).toEqual(before);
    } finally {
      await owner.query(`REVOKE ${probe} FROM vproject_app`).catch(() => {});
      await owner.query(`DROP ROLE IF EXISTS ${probe}`).catch(() => {});
    }
  }, 300_000);

  it('fails on a membership violation: a runtime role reaches pg_read_all_data', async () => {
    const probe = `plan_probe_${id()}`;
    await owner.query(`CREATE ROLE ${probe} NOLOGIN`);
    try {
      await owner.query(`GRANT pg_read_all_data TO ${probe}`);
      await owner.query(`GRANT ${probe} TO vproject_app`);
      await expect(preflight(deps.ownerUrl)).rejects.toThrow(/MEMBER_OF_pg_read_all_data/);
    } finally {
      await owner.query(`REVOKE ${probe} FROM vproject_app`).catch(() => {});
      await owner.query(`DROP ROLE IF EXISTS ${probe}`).catch(() => {});
    }
    await expect(preflight(deps.ownerUrl)).resolves.toBeUndefined();
  }, 120_000);

  it('fails with MISSING ROLE on a cluster that has no vproject roles', async () => {
    const external = process.env['TEST_PG_PLAN_ROLELESS_ADMIN_URL'];
    const container = external
      ? undefined
      : await new PostgreSqlContainer('postgres:16-alpine').start();
    const base = external ?? container!.getConnectionUri();
    const admin = new pg.Client({ connectionString: base });
    await admin.connect();
    const db = `plan_roleless_${id()}`;
    const nr = `plan_nr_${id()}`;
    try {
      // Roles are cluster-wide, so this must be a cluster with none yet.
      const existing = await admin.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM pg_roles WHERE rolname LIKE 'vproject\\_%'`,
      );
      if (existing.rows[0]?.n !== 0) throw new Error('roleless cluster already has vproject roles');
      await admin.query(`CREATE DATABASE ${db}`);
      await admin.query(`CREATE ROLE ${nr} LOGIN PASSWORD '${PW}'`);
      await admin.query(`GRANT CONNECT ON DATABASE ${db} TO ${nr}`);
      const url = withUser(base, nr, PW, db);
      await expect(preflight(url)).rejects.toThrow(/required database roles are missing/);
      const r = await plan(url);
      expect(r.code).not.toBe(0);
      expect(r.out).toContain('required database roles are missing');
    } finally {
      await admin.query(`DROP DATABASE IF EXISTS ${db} WITH (FORCE)`).catch(() => {});
      await admin.query(`DROP ROLE IF EXISTS ${nr}`).catch(() => {});
      await admin.end();
      await container?.stop();
    }
  }, 300_000);

  it('reproduces the committed golden exactly with the plan role grant in place, and reports drift when a policy, RLS table or grant appears', async () => {
    const golden = JSON.parse(readFileSync(GOLDEN_PATH, 'utf8'));
    // The one allowed extra grant (vproject_plan reads the migration bookkeeping table) stays in place.
    const { rows } = await owner.query<{ ok: boolean }>(
      `SELECT has_table_privilege('${ro}', 'drizzle.__drizzle_migrations', 'SELECT') AS ok`,
    );
    expect(rows[0]?.ok).toBe(true);
    expect(await collectSnapshot(owner)).toEqual(golden);
    const probe = `drift_probe_${id()}`;
    await owner.query(`CREATE TABLE public.${probe} (id int)`);
    try {
      await owner.query(`ALTER TABLE public.${probe} ENABLE ROW LEVEL SECURITY`);
      await owner.query(`CREATE POLICY open_all ON public.${probe} USING (true)`);
      await owner.query(`GRANT SELECT ON public.${probe} TO vproject_app`);
      const drift = diffSnapshot(golden, await collectSnapshot(owner));
      expect(drift.some((d) => d.startsWith('policies: UNEXPECTED'))).toBe(true);
      expect(drift.some((d) => d.startsWith('rls: UNEXPECTED'))).toBe(true);
      expect(drift.some((d) => d.startsWith('tableGrants: UNEXPECTED'))).toBe(true);
    } finally {
      await owner.query(`DROP TABLE IF EXISTS public.${probe}`);
    }
  }, 120_000);

  it('reports drift when a golden policy is missing', () => {
    const golden = JSON.parse(readFileSync(GOLDEN_PATH, 'utf8'));
    const live = { ...golden, policies: golden.policies.slice(1) };
    expect(diffSnapshot(golden, live)).toEqual([`policies: MISSING ${golden.policies[0]}`]);
  });
  // C2: the recorded journal must be exactly a prefix of this checkout. Each case edits the rows and restores them.
  const journalRows = async (): Promise<JournalRow[]> =>
    (
      await owner.query<JournalRow>(
        'SELECT id, hash, created_at FROM drizzle.__drizzle_migrations ORDER BY id',
      )
    ).rows;
  const restoreJournal = async (rows: JournalRow[]): Promise<void> => {
    await owner.query('DELETE FROM drizzle.__drizzle_migrations');
    for (const r of rows) {
      await owner.query(
        'INSERT INTO drizzle.__drizzle_migrations (id, hash, created_at) VALUES ($1, $2, $3)',
        [r.id, r.hash, r.created_at],
      );
    }
  };
  const journalCase = async (mutate: string, expected: string): Promise<void> => {
    const saved = await journalRows();
    try {
      await owner.query(mutate);
      const r = await plan(roUrl);
      expect(r.code).not.toBe(0);
      expect(r.out).toContain(expected);
    } finally {
      await restoreJournal(saved);
    }
  };
  const del = (tag: string) =>
    `DELETE FROM drizzle.__drizzle_migrations WHERE hash = '${sha(tag)}'`;

  it('fails on an unknown applied hash', async () => {
    await journalCase(
      `INSERT INTO drizzle.__drizzle_migrations (hash, created_at) VALUES ('${'f'.repeat(64)}', 9999999999999)`,
      'unknown applied hash',
    );
  }, 120_000);

  it('fails on the 0015 gap that drizzle would silently skip', async () => {
    await journalCase(
      del('0015_s12_b35_retailer_status'),
      'gap in applied migrations: 0015_s12_b35_retailer_status',
    );
  }, 120_000);

  it('fails when the applied set is not a prefix of the journal (first migration missing)', async () => {
    await journalCase(del('0000_create_schemas'), 'gap in applied migrations: 0000_create_schemas');
  }, 120_000);

  it('fails on a malformed applied row (hash is not a sha256)', async () => {
    await journalCase(
      `UPDATE drizzle.__drizzle_migrations SET hash = 'not-a-sha256' WHERE hash = '${sha('0030_mr1_role_invariants')}'`,
      'malformed applied row',
    );
  }, 120_000);

  it('fails when an applied row created_at does not match the journal', async () => {
    await journalCase(
      `UPDATE drizzle.__drizzle_migrations SET created_at = created_at + 1 WHERE hash = '${sha('0030_mr1_role_invariants')}'`,
      'has created_at',
    );
  }, 120_000);

  it('fails when vproject_app holds USAGE on schema identity', async () => {
    await owner.query('GRANT USAGE ON SCHEMA identity TO vproject_app');
    try {
      const r = await plan(roUrl);
      expect(r.code).not.toBe(0);
      // N-38-2: the shared USAGE rule (ROLE_MEMBERSHIP_SQL) can report this first; either message is the refusal.
      expect(r.out).toMatch(
        /must NOT have USAGE on schema identity|USAGE_NOT_ALLOWED:vproject_app:identity/,
      );
    } finally {
      await owner.query('REVOKE USAGE ON SCHEMA identity FROM vproject_app');
    }
  }, 120_000);

  it('refuses a plan role with a column-level SELECT (column grants count)', async () => {
    const probe = `plan_col_${id()}`;
    await owner.query(`CREATE TABLE public.${probe} (id int, secret text)`);
    try {
      await owner.query(`GRANT SELECT (secret) ON public.${probe} TO ${ro}`);
      const r = await plan(roUrl);
      expect(r.code).not.toBe(0);
      expect(r.out).toContain('SELECT on a data table');
    } finally {
      await owner.query(`REVOKE SELECT (secret) ON public.${probe} FROM ${ro}`);
      await owner.query(`DROP TABLE IF EXISTS public.${probe}`);
    }
  }, 120_000);

  it('refuses a plan role that is a member of any role (NOINHERIT and SET ROLE do not hide it)', async () => {
    await owner.query(`GRANT pg_monitor TO ${ro}`);
    try {
      const r = await plan(roUrl);
      expect(r.code).not.toBe(0);
      expect(r.out).toContain('member of another role');
    } finally {
      await owner.query(`REVOKE pg_monitor FROM ${ro}`);
    }
  }, 120_000);

  it('a fresh database plans as nothing applied, not as "schema does not exist"', async () => {
    const db = `fresh_${id()}`;
    await owner.query(`CREATE DATABASE ${db}`);
    // PB-5: provision like the bootstrap (no PUBLIC CONNECT); roles already exist cluster-wide here.
    await owner.query(`REVOKE ALL ON DATABASE ${db} FROM PUBLIC`);
    await revokePublicSchema(deps.ownerUrl, db);
    await owner.query(`GRANT CONNECT ON DATABASE ${db} TO ${ro}`);
    try {
      const r = await plan(withUser(deps.ownerUrl, ro, PW, db));
      expect(r.code).toBe(0);
      expect(r.out).toContain('no migrations recorded yet');
      expect(r.out).toContain('0 applied,');
      expect(r.out).toContain('PENDING 0000_create_schemas');
      expect(r.out).not.toContain('does not exist');
    } finally {
      await owner.query(`DROP DATABASE IF EXISTS ${db} WITH (FORCE)`);
    }
  }, 120_000);

  it('fails when the journal records migrations but app schemas are missing', async () => {
    const db = `partial_${id()}`;
    await owner.query(`CREATE DATABASE ${db}`);
    // PB-5: provision like the bootstrap (no PUBLIC CONNECT); roles already exist cluster-wide here.
    await owner.query(`REVOKE ALL ON DATABASE ${db} FROM PUBLIC`);
    await revokePublicSchema(deps.ownerUrl, db);
    await owner.query(`GRANT CONNECT ON DATABASE ${db} TO ${ro}`);
    const dbOwner = new pg.Client({
      connectionString: withUser(deps.ownerUrl, new URL(deps.ownerUrl).username, undefined, db),
    });
    await dbOwner.connect();
    try {
      await dbOwner.query('CREATE SCHEMA drizzle');
      await dbOwner.query(
        'CREATE TABLE drizzle.__drizzle_migrations (id serial primary key, hash text not null, created_at bigint)',
      );
      await dbOwner.query(
        'INSERT INTO drizzle.__drizzle_migrations (hash, created_at) VALUES ($1, $2)',
        [sha('0000_create_schemas'), '1760520000000'],
      );
      await dbOwner.query(`GRANT USAGE ON SCHEMA drizzle TO ${ro}`);
      await dbOwner.query(`GRANT SELECT ON drizzle.__drizzle_migrations TO ${ro}`);
      const r = await plan(withUser(deps.ownerUrl, ro, PW, db));
      expect(r.code).not.toBe(0);
      expect(r.out).toContain('app schema(s) missing');
    } finally {
      await dbOwner.end();
      await owner.query(`DROP DATABASE IF EXISTS ${db} WITH (FORCE)`);
    }
  }, 120_000);
});
