import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { withTenant } from '../../src/platform/db/tenant.js';
import {
  attachPgTeardownGuard,
  ignoreAdminTerminate,
  startPostgresWithRoles,
  type StartedPostgresRoles,
} from '../helpers/containers.js';

const T1 = '11111111-1111-1111-1111-111111111111',
  T2 = '22222222-2222-2222-2222-222222222222';
const SK_NULL = 'aa111111-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  SK_SET = 'bb222222-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const read = (name: string) =>
  readFileSync(new URL(`../../db/migrations/${name}`, import.meta.url), 'utf8');
const migration0024 = read('0024_fix_guard_fail_closed.sql');
const migration0023 = read('0023_fix_pr1_containment.sql');
// The exact post-0022 state 0023 installs: its guard, revoke, owner, trigger and comment.
const tail0023 = migration0023.slice(migration0023.indexOf('-- 3. AppSec PH-4'));

const FN = `SELECT md5(p.prosrc) AS prosrc_md5, array_to_string(p.proconfig, ',') AS proconfig, p.prosecdef, pg_get_userbyid(p.proowner) AS owner, p.proacl::text AS proacl, obj_description(p.oid, 'pg_proc') AS comment FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'customers' AND p.proname = 'shopkeepers_guard_self_write'`;
const TRIGGER = `SELECT pg_get_triggerdef(t.oid) AS def FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'customers' AND c.relname = 'shopkeepers' AND t.tgname = 'shopkeepers_guard_self_write' AND NOT t.tgisinternal`;
const TRIGGER_COUNT = `SELECT count(*)::int AS n FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'customers' AND c.relname = 'shopkeepers' AND t.tgname = 'shopkeepers_guard_self_write' AND NOT t.tgisinternal`;

type Row = Record<string, unknown>;
const subjects: (string | undefined)[] = [undefined, '', 'system', 'shopkeeper', 'staff'];
const platforms: (string | undefined)[] = [undefined, 'true'];
const T = 'customers.shopkeepers';
const changes = [
  ['status', SK_SET, `UPDATE ${T} SET status = 'blocked' WHERE id = $1`, undefined],
  ['fromNull', SK_NULL, `UPDATE ${T} SET primary_distributor_id = $2 WHERE id = $1`, T1],
  ['move', SK_SET, `UPDATE ${T} SET primary_distributor_id = $2 WHERE id = $1`, T2],
  ['clear', SK_SET, `UPDATE ${T} SET primary_distributor_id = NULL WHERE id = $1`, undefined],
] as const;
const cases = subjects.flatMap((subject) =>
  platforms.flatMap((platform) =>
    changes.map(([change, row, sql, param]) => ({
      subject,
      platform,
      change,
      row,
      sql,
      params: param === undefined ? [] : [param],
      allow:
        platform === 'true' ||
        subject === 'staff' ||
        (subject === 'shopkeeper' && change === 'fromNull'),
    })),
  ),
);
type Case = (typeof cases)[number];

describe('FIX 0024 guard fails closed (Findings A and B)', () => {
  let deps: StartedPostgresRoles, ownerPool: pg.Pool, appPool: pg.Pool;
  const label = (c: Case) =>
    `subject=${c.subject === undefined ? '(unset)' : JSON.stringify(c.subject)} platform=${c.platform ?? '(unset)'} change=${c.change}`;
  const newAppClient = async (): Promise<pg.Client> => {
    const client = new pg.Client({ connectionString: deps.appUrl });
    client.on('error', ignoreAdminTerminate);
    await client.connect();
    return client;
  };
  const runCase = async (client: pg.Client, c: Case): Promise<void> => {
    await client.query('BEGIN');
    try {
      await client.query(`SELECT set_config('app.shopkeeper_id', $1, true)`, [c.row]);
      if (c.subject !== undefined)
        await client.query(`SELECT set_config('app.subject_type', $1, true)`, [c.subject]);
      if (c.platform !== undefined)
        await client.query(`SELECT set_config('app.is_platform', $1, true)`, [c.platform]);
      // Prove RLS admits the row, so a 0-row update can never look like a denial.
      const seen = await client.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM customers.shopkeepers WHERE id = $1`,
        [c.row],
      );
      expect(seen.rows[0]?.n, `row visible: ${label(c)}`).toBe(1);
      if (c.allow) {
        const done = await client.query(c.sql, [c.row, ...c.params]);
        expect(done.rowCount, `allowed: ${label(c)}`).toBe(1);
      } else {
        await expect(
          client.query(c.sql, [c.row, ...c.params]),
          `denied: ${label(c)}`,
        ).rejects.toMatchObject({ code: '42501' });
      }
    } finally {
      await client.query('ROLLBACK');
    }
  };
  const denyUnsetSubject = async (): Promise<void> => {
    const client = await newAppClient();
    try {
      await client.query('BEGIN');
      await client.query(`SELECT set_config('app.shopkeeper_id', $1, true)`, [SK_NULL]);
      await expect(
        client.query(`UPDATE customers.shopkeepers SET primary_distributor_id = $2 WHERE id = $1`, [
          SK_NULL,
          T1,
        ]),
      ).rejects.toMatchObject({ code: '42501' });
    } finally {
      await client.query('ROLLBACK').catch(() => {});
      await client.end();
    }
  };

  beforeAll(async () => {
    deps = await startPostgresWithRoles();
    ownerPool = new pg.Pool({ connectionString: deps.ownerUrl });
    appPool = new pg.Pool({ connectionString: deps.appUrl });
    for (const pool of [ownerPool, appPool]) attachPgTeardownGuard(pool);
    await ownerPool.query(
      `INSERT INTO customers.shopkeepers (id, account_id, phone, primary_distributor_id, status, created_at) VALUES ($1, gen_random_uuid(), '09120000241a', NULL, 'active', now()), ($2, gen_random_uuid(), '09120000241b', $3, 'active', now())`,
      [SK_NULL, SK_SET, T1],
    );
  }, 120_000);
  afterAll(async () => {
    await appPool?.end();
    await ownerPool?.end();
    await deps?.postgres.stop();
  });

  it('1: raw app truth table — only shopkeeper from NULL and staff/platform pass', async () => {
    // After any transaction sets a GUC, ROLLBACK leaves it as '' rather than NULL on that backend.
    // Each never-set case therefore needs its own fresh connection, asserted before any BEGIN.
    for (const c of cases.filter((x) => x.subject === undefined)) {
      const client = await newAppClient();
      try {
        const fresh = await client.query<{ subject: string | null; platform: string | null }>(
          `SELECT current_setting('app.subject_type', true) AS subject, current_setting('app.is_platform', true) AS platform`,
        );
        expect(fresh.rows[0], `fresh backend: ${label(c)}`).toEqual({
          subject: null,
          platform: null,
        });
        await runCase(client, c);
      } finally {
        await client.end();
      }
    }
    const client = await newAppClient();
    try {
      for (const c of cases.filter((x) => x.subject !== undefined)) await runCase(client, c);
    } finally {
      await client.end();
    }
  });

  it('2: a pooled backend does not carry a previous tenant subject', async () => {
    const pool = new pg.Pool({ connectionString: deps.appUrl, max: 1 });
    attachPgTeardownGuard(pool);
    try {
      await withTenant(pool, { subjectType: 'shopkeeper', shopkeeperId: SK_NULL }, async (tx) => {
        const inside = await tx.client.query<{ v: string }>(
          `SELECT current_setting('app.subject_type', true) AS v`,
        );
        expect(inside.rows[0]?.v).toBe('shopkeeper');
      });
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(`SELECT set_config('app.shopkeeper_id', $1, true)`, [SK_NULL]);
        const after = await client.query<{ v: string | null }>(
          `SELECT current_setting('app.subject_type', true) AS v`,
        );
        expect(after.rows[0]?.v).toBe('');
        await expect(
          client.query(
            `UPDATE customers.shopkeepers SET primary_distributor_id = $2 WHERE id = $1`,
            [SK_NULL, T1],
          ),
        ).rejects.toMatchObject({ code: '42501' });
      } finally {
        await client.query('ROLLBACK').catch(() => {});
        client.release();
      }
    } finally {
      await pool.end();
    }
  });

  it('3: 0024 re-applies twice, keeps one trigger, and still fails closed', async () => {
    await ownerPool.query(migration0024);
    await ownerPool.query(migration0024);
    expect((await ownerPool.query<{ n: number }>(TRIGGER_COUNT)).rows[0]?.n).toBe(1);
    await denyUnsetSubject();
  });

  it('4: a fresh install equals an upgrade from the 0023 state', async () => {
    // Same database, sequentially: this install (through 0024) is the fresh reference.
    const freshFn = await ownerPool.query<Row>(FN);
    const freshTrigger = await ownerPool.query<{ def: string }>(TRIGGER);
    let before: Row | undefined,
      upgradedFn: Row | undefined,
      upgradedTrigger: { def: string } | undefined;
    try {
      await ownerPool.query(
        `DROP TRIGGER IF EXISTS shopkeepers_guard_self_write ON customers.shopkeepers;`,
      );
      await ownerPool.query(tail0023);
      before = (await ownerPool.query<Row>(FN)).rows[0];
      await ownerPool.query(migration0024);
      upgradedFn = (await ownerPool.query<Row>(FN)).rows[0];
      upgradedTrigger = (await ownerPool.query<{ def: string }>(TRIGGER)).rows[0];
    } finally {
      // Whatever threw, leave the database in the 0024 state.
      await ownerPool.query(migration0024);
    }
    expect(upgradedFn).toEqual(freshFn.rows[0]);
    expect(upgradedTrigger).toEqual(freshTrigger.rows[0]);
    expect(before?.['prosrc_md5']).not.toBe(upgradedFn?.['prosrc_md5']);
    expect(upgradedFn?.['prosecdef']).toBe(false);
    expect(upgradedFn?.['proacl']).not.toBeNull();
    expect(freshFn.rows[0]?.['proacl']).not.toBeNull();
    const acl = await ownerPool.query<{ acl: string[] }>(`
      SELECT COALESCE(ARRAY(SELECT unnest(p.proacl)::text), '{}') AS acl FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'customers' AND p.proname = 'shopkeepers_guard_self_write'`);
    expect((acl.rows[0]?.acl ?? []).filter((entry) => entry.startsWith('='))).toEqual([]);
    expect((await ownerPool.query<{ n: number }>(TRIGGER_COUNT)).rows[0]?.n).toBe(1);
    await denyUnsetSubject();
  });
});
