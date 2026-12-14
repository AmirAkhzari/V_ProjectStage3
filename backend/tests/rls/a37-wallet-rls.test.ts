import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { withTenant, type TenantContext } from '../../src/platform/db/tenant.js';
import {
  attachPgTeardownGuard,
  startPostgresWithRoles,
  type StartedPostgresRoles,
} from '../helpers/containers.js';

const uid = (p: string, t: string) => `${p}-abcd-4000-8000-0000000000${t}`;
const [D1, D2] = [uid('11111111', '01'), uid('11111111', '02')];
const [S1, S2, S3] = [uid('a1b2c3d4', '01'), uid('a1b2c3d4', '02'), uid('a1b2c3d4', '03')];
const [L1_TOPUP, L1_ORDER, L2_REFUND, L2_ADJ] = [1, 2, 3, 4].map((n) =>
  uid('55555555', `0${n}`),
) as [string, string, string, string];
const PAY_1 = uid('66666666', '01');
const ORD_1 = uid('77777777', '01');
const ACT_1 = uid('88888888', '01');

describe('A37 wallet_accounts + wallet_ledger schema, RLS, and append-only ledger (PG16)', () => {
  let deps: StartedPostgresRoles;
  let ownerPool: pg.Pool;
  let appPool: pg.Pool;

  beforeAll(async () => {
    deps = await startPostgresWithRoles();
    ownerPool = new pg.Pool({ connectionString: deps.ownerUrl, max: 2 });
    appPool = new pg.Pool({ connectionString: deps.appUrl, max: 4 });
    [ownerPool, appPool].forEach(attachPgTeardownGuard);

    await ownerPool.query(
      `INSERT INTO tenancy.distributors (id, name, status, created_at)
       VALUES ($1, 'Dist 1', 'active', now()), ($2, 'Dist 2', 'active', now())`,
      [D1, D2],
    );
    await ownerPool.query(
      `INSERT INTO customers.shopkeepers (id, account_id, phone, name, primary_distributor_id, status, created_at)
       VALUES ($1, $1, '09120000001', 'Shop 1', $4, 'active', now()),
              ($2, $2, '09120000002', 'Shop 2', $5, 'active', now()),
              ($3, $3, '09120000003', 'Shop 3', $4, 'active', now())`,
      [S1, S2, S3, D1, D2],
    );
    await ownerPool.query(
      `INSERT INTO payment.payments (id, shopkeeper_id, kind, amount, status, provider, idempotency_key, paid_at, created_at, updated_at)
       VALUES ($1, $2, 'subscription', 8000000000, 'paid', 'mock', 'payment-seed-key-0001', now(), now(), now())`,
      [PAY_1, S1],
    );
    await ownerPool.query(
      `INSERT INTO payment.wallet_accounts (shopkeeper_id, balance, version)
       VALUES ($1, 5000000000, 2), ($2, 4000000000, 2)`,
      [S1, S2],
    );
    await ownerPool.query(
      `INSERT INTO payment.wallet_ledger
         (id, shopkeeper_id, amount, kind, idempotency_key, payment_id, order_id, note, actor_id, created_at)
       VALUES
         ($1, $5,  8000000000, 'topup',      'topup-seed-key-000001', $7, NULL, 'initial topup', NULL, now() - interval '2 minutes'),
         ($2, $5, -3000000000, 'order',      'order-seed-key-000001', NULL, $8, NULL, NULL, now() - interval '1 minute'),
         ($3, $6,  4500000000, 'refund',     'refund-seed-key-00001', NULL, NULL, 'refund note', NULL, now() - interval '2 minutes'),
         ($4, $6,  -500000000, 'adjustment', 'adjust-seed-key-00001', NULL, NULL, 'staff adj', $9, now() - interval '1 minute')`,
      [L1_TOPUP, L1_ORDER, L2_REFUND, L2_ADJ, S1, S2, PAY_1, ORD_1, ACT_1],
    );
  }, 120_000);

  afterAll(() => Promise.all([appPool?.end(), ownerPool?.end(), deps?.postgres.stop()]));

  const readAs = (ctx: TenantContext) =>
    withTenant(appPool, ctx, async (tx) => {
      const a = await tx.client.query<{ shopkeeper_id: string; balance: string }>(
        'SELECT shopkeeper_id, balance FROM payment.wallet_accounts ORDER BY shopkeeper_id',
      );
      const l = await tx.client.query<{ id: string; amount: string }>(
        'SELECT id, amount FROM payment.wallet_ledger ORDER BY created_at DESC, id DESC',
      );
      return { accounts: a.rows, ledger: l.rows };
    });

  it('isolates accounts and ledger rows per shopkeeper (with >2^31 signed amounts) and hides S3 empty state', async () => {
    expect(await readAs({ subjectType: 'shopkeeper', shopkeeperId: S1 })).toEqual({
      accounts: [{ shopkeeper_id: S1, balance: '5000000000' }],
      ledger: [
        { id: L1_ORDER, amount: '-3000000000' },
        { id: L1_TOPUP, amount: '8000000000' },
      ],
    });
    expect(await readAs({ subjectType: 'shopkeeper', shopkeeperId: S2 })).toEqual({
      accounts: [{ shopkeeper_id: S2, balance: '4000000000' }],
      ledger: [
        { id: L2_ADJ, amount: '-500000000' },
        { id: L2_REFUND, amount: '4500000000' },
      ],
    });
    expect(await readAs({ subjectType: 'shopkeeper', shopkeeperId: S3 })).toEqual({
      accounts: [],
      ledger: [],
    });

    const sums = await ownerPool.query<{ shopkeeper_id: string; balance: string; sum_amt: string }>(
      `SELECT a.shopkeeper_id, a.balance, COALESCE(SUM(l.amount), 0) AS sum_amt
       FROM payment.wallet_accounts a
       LEFT JOIN payment.wallet_ledger l ON l.shopkeeper_id = a.shopkeeper_id
       GROUP BY a.shopkeeper_id, a.balance`,
    );
    for (const row of sums.rows) expect(row.balance).toBe(row.sum_amt);
  });

  it('fails closed (0 rows, no error) for unset, empty, garbage, upper-case, fresh-NULL GUC, and non-shopkeeper contexts', async () => {
    expect((await appPool.query('SELECT shopkeeper_id FROM payment.wallet_accounts')).rows).toEqual(
      [],
    );
    expect((await appPool.query('SELECT id FROM payment.wallet_ledger')).rows).toEqual([]);

    for (const guc of ['', 'ALL', 'not-a-uuid', "' OR '1'='1", S1.toUpperCase()]) {
      const c = await appPool.connect();
      try {
        await c.query('BEGIN');
        await c.query('SELECT set_config($1, $2, true)', ['app.shopkeeper_id', guc]);
        expect(
          (await c.query('SELECT shopkeeper_id FROM payment.wallet_accounts')).rows,
          guc,
        ).toEqual([]);
        expect((await c.query('SELECT id FROM payment.wallet_ledger')).rows, guc).toEqual([]);
        await c.query('ROLLBACK');
      } finally {
        c.release();
      }
    }

    const fresh = new pg.Client({ connectionString: deps.appUrl });
    await fresh.connect();
    try {
      const guc = await fresh.query<{ s: string | null }>(
        "SELECT current_setting('app.shopkeeper_id', true) AS s",
      );
      expect(guc.rows[0]?.s).toBeNull();
      expect((await fresh.query('SELECT shopkeeper_id FROM payment.wallet_accounts')).rows).toEqual(
        [],
      );
      expect((await fresh.query('SELECT id FROM payment.wallet_ledger')).rows).toEqual([]);
    } finally {
      await fresh.end();
    }

    for (const ctx of [
      { subjectType: 'staff', distributorId: D1 },
      { subjectType: 'driver', driverId: uid('99999999', '01'), distributorId: D1 },
      { subjectType: 'system', isPlatform: true },
    ] satisfies TenantContext[]) {
      expect(await readAs(ctx)).toEqual({ accounts: [], ledger: [] });
    }
  });

  it('prevents pooled-connection GUC carry-over (A19B-1)', async () => {
    const c = await appPool.connect();
    try {
      await c.query('BEGIN');
      await c.query('SELECT set_config($1, $2, true)', ['app.shopkeeper_id', S1]);
      expect(
        (await c.query('SELECT shopkeeper_id FROM payment.wallet_accounts')).rows,
      ).toHaveLength(1);
      expect((await c.query('SELECT id FROM payment.wallet_ledger')).rows).toHaveLength(2);
      await c.query('COMMIT');
      expect((await c.query('SELECT shopkeeper_id FROM payment.wallet_accounts')).rows).toEqual([]);
      expect((await c.query('SELECT id FROM payment.wallet_ledger')).rows).toEqual([]);
    } finally {
      c.release();
    }
  });

  it('denies app-role writes (42501), enforces append-only triggers on owner, and checks constraints', async () => {
    const ctx: TenantContext = { subjectType: 'shopkeeper', shopkeeperId: S1 };
    const appDenied = [
      `INSERT INTO payment.wallet_accounts (shopkeeper_id, balance) VALUES ('${S3}', 100)`,
      `UPDATE payment.wallet_accounts SET balance = 1 WHERE shopkeeper_id = '${S1}'`,
      `DELETE FROM payment.wallet_accounts WHERE shopkeeper_id = '${S1}'`,
      `TRUNCATE payment.wallet_accounts`,
      `INSERT INTO payment.wallet_ledger (id, shopkeeper_id, amount, kind, idempotency_key) VALUES (gen_random_uuid(), '${S1}', 100, 'topup', 'denied-app-write-0001')`,
      `UPDATE payment.wallet_ledger SET amount = 1 WHERE id = '${L1_TOPUP}'`,
      `DELETE FROM payment.wallet_ledger WHERE id = '${L1_TOPUP}'`,
      `TRUNCATE payment.wallet_ledger`,
    ];
    for (const sql of appDenied) {
      await expect(withTenant(appPool, ctx, (tx) => tx.client.query(sql))).rejects.toMatchObject({
        code: '42501',
      });
    }

    for (const ownerTrig of [
      `UPDATE payment.wallet_ledger SET amount = 1 WHERE id = '${L1_TOPUP}'`,
      `DELETE FROM payment.wallet_ledger WHERE id = '${L1_TOPUP}'`,
      `TRUNCATE payment.wallet_ledger`,
    ]) {
      await expect(ownerPool.query(ownerTrig)).rejects.toThrow(/append-only/);
    }

    const checks: Array<[string, unknown[], string]> = [
      [
        `INSERT INTO payment.wallet_accounts (shopkeeper_id, balance) VALUES ($1, -1)`,
        [S3],
        '23514',
      ],
      [
        `INSERT INTO payment.wallet_ledger (id, shopkeeper_id, amount, kind, idempotency_key) VALUES (gen_random_uuid(), $1, 0, 'topup', 'valid-key-length-001')`,
        [S1],
        '23514',
      ],
      [
        `INSERT INTO payment.wallet_ledger (id, shopkeeper_id, amount, kind, idempotency_key) VALUES (gen_random_uuid(), $1, 100, 'bad_kind', 'valid-key-length-002')`,
        [S1],
        '23514',
      ],
      [
        `INSERT INTO payment.wallet_ledger (id, shopkeeper_id, amount, kind, idempotency_key) VALUES (gen_random_uuid(), $1, 100, 'topup', 'short')`,
        [S1],
        '23514',
      ],
      [
        `INSERT INTO payment.wallet_ledger (id, shopkeeper_id, amount, kind, idempotency_key) VALUES (gen_random_uuid(), $1, 100, 'topup', 'topup-seed-key-000001')`,
        [S1],
        '23505',
      ],
      [
        `INSERT INTO payment.wallet_ledger (id, shopkeeper_id, amount, kind, idempotency_key) VALUES (gen_random_uuid(), $1, 100, 'topup', 'missing-account-00001')`,
        [S3],
        '23503',
      ],
      [`DELETE FROM customers.shopkeepers WHERE id = $1`, [S1], '23503'],
    ];
    for (const [sql, params, code] of checks) {
      await expect(ownerPool.query(sql, params)).rejects.toMatchObject({ code });
    }
  });

  it('locks pg_policies, FORCE RLS, and append-only pg_trigger contract', async () => {
    const { rows: policies } = await ownerPool.query<{
      policyname: string;
      permissive: string;
      cmd: string;
      qual: string;
    }>(
      `SELECT policyname, permissive, cmd, qual FROM pg_policies
       WHERE schemaname = 'payment' AND policyname IN ('wallet_accounts_shopkeeper_read', 'wallet_ledger_shopkeeper_read')
       ORDER BY policyname`,
    );
    expect(policies).toHaveLength(2);
    for (const p of policies) {
      expect(p.permissive).toBe('PERMISSIVE');
      expect(p.cmd).toBe('SELECT');
      expect(p.qual).toContain("current_setting('app.shopkeeper_id'::text, true) IS DISTINCT FROM");
      expect(p.qual).toContain('shopkeeper_id IS NOT NULL');
      expect(p.qual).not.toMatch(/current_setting\([^)]+\)::uuid|is_platform|distributor_id/i);
    }

    const { rows: triggers } = await ownerPool.query<{ tgname: string }>(
      `SELECT t.tgname FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'payment' AND c.relname = 'wallet_ledger' AND NOT t.tgisinternal
       ORDER BY t.tgname`,
    );
    expect(triggers.map((t) => t.tgname)).toEqual([
      'wallet_ledger_no_truncate',
      'wallet_ledger_no_update_delete',
    ]);

    const { rows: rlsRows } = await ownerPool.query<{
      relname: string;
      relrowsecurity: boolean;
      relforcerowsecurity: boolean;
    }>(
      `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'payment' AND c.relname IN ('wallet_accounts', 'wallet_ledger')
       ORDER BY c.relname`,
    );
    expect(rlsRows).toEqual([
      { relname: 'wallet_accounts', relrowsecurity: true, relforcerowsecurity: true },
      { relname: 'wallet_ledger', relrowsecurity: true, relforcerowsecurity: true },
    ]);
  });
});
