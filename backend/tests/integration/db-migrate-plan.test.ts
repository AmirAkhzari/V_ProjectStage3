import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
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

const withUser = (url: string, user: string, password?: string, db?: string): string => {
  const u = new URL(url);
  u.username = user;
  if (password) u.password = password;
  if (db) u.pathname = `/${db}`;
  return u.toString();
};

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
});
