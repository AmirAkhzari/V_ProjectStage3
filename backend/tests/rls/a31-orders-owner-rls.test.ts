import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { withTenant, type TenantContext } from '../../src/platform/db/tenant.js';
import {
  attachPgTeardownGuard,
  startPostgresWithRoles,
  type StartedPostgresRoles,
} from '../helpers/containers.js';

const uid = (p: string, t: string) => `${p}-0000-4000-8000-0000000000${t}`;
const [D1, D2] = [uid('11111111', '01'), uid('11111111', '02')];
const [S1, S2] = [uid('a2b2c2d2', '01'), uid('a2b2c2d2', '02')];
const [SHOP_1, SHOP_2] = [uid('33333333', '01'), uid('33333333', '02')];
const [O_S1_D1, O_S1_D2, O_S2_D1, O_NULL_D1] = [
  uid('44444444', '01'),
  uid('44444444', '02'),
  uid('44444444', '03'),
  uid('44444444', '04'),
];
const [I_S1_D1, I_S1_D2, I_S2_D1, I_NULL_D1] = [
  uid('55555555', '01'),
  uid('55555555', '02'),
  uid('55555555', '03'),
  uid('55555555', '04'),
];
const OFF_1 = uid('66666666', '01');

describe('A31/A32 ordering owner schema + SELECT RLS (PG16)', () => {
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
       VALUES ($1, $1, '09120000001', 'Shop 1', $3, 'active', now()),
              ($2, $2, '09120000002', 'Shop 2', $4, 'active', now())`,
      [S1, S2, D1, D2],
    );
    await ownerPool.query(
      `INSERT INTO customers.shops (id, distributor_id, name, address)
       VALUES ($1, $3, 'Stop 1', 'Tehran 1'), ($2, $4, 'Stop 2', 'Tehran 2')`,
      [SHOP_1, SHOP_2, D1, D2],
    );
    await ownerPool.query(
      `INSERT INTO ordering.orders
         (id, distributor_id, shop_id, shopkeeper_id, number, status, delivery_date, delivery_slot,
          created_at, distributor_name, subtotal, discount, delivery_fee, total, address_label)
       VALUES
         ($1, $5, $7, $9,  'ORD-1', 'awaiting_payment', '2026-12-15', '10:00', now(), 'پخش الف', 300000, 50000, 25000, 275000, 'تهران، ولیعصر'),
         ($2, $6, $8, $9,  'ORD-2', 'shipped',          '2026-12-16', '12:00', now(), 'پخش ب', 100000, 0, 0, 100000, 'تهران، ونک'),
         ($3, $5, $7, $10, 'ORD-3', 'pending',          '2026-12-15', '14:00', now(), 'پخش الف', 200000, 0, 0, 200000, 'تهران، آزادی'),
         ($4, $5, $7, NULL,'ORD-L', 'confirmed',        '2026-12-15', '16:00', now(), '', 0, 0, 0, 0, '')`,
      [O_S1_D1, O_S1_D2, O_S2_D1, O_NULL_D1, D1, D2, SHOP_1, SHOP_2, S1, S2],
    );
    await ownerPool.query(
      `INSERT INTO ordering.order_items
         (id, distributor_id, order_id, name, qty, units_per_carton, unit_price, image_url, offer_id, barcode)
       VALUES
         ($1, $5, $7,  'چای',   2, 12, 150000, '/img/tea.png', $11, '6261'),
         ($2, $6, $8,  'قهوه',  1, 6,  100000, NULL, NULL, NULL),
         ($3, $5, $9,  'شیر',   3, 8,  66000,  NULL, NULL, NULL),
         ($4, $5, $10, 'قدیمی', 1, 1,  0,      NULL, NULL, NULL)`,
      [I_S1_D1, I_S1_D2, I_S2_D1, I_NULL_D1, D1, D2, O_S1_D1, O_S1_D2, O_S2_D1, O_NULL_D1, OFF_1],
    );
  }, 120_000);

  afterAll(() => Promise.all([appPool?.end(), ownerPool?.end(), deps?.postgres.stop()]));

  const readAs = (ctx: TenantContext) =>
    withTenant(appPool, ctx, async (tx) => {
      const o = await tx.client.query<{ id: string }>('SELECT id FROM ordering.orders ORDER BY id');
      const i = await tx.client.query<{ id: string }>(
        'SELECT id FROM ordering.order_items ORDER BY id',
      );
      return { orders: o.rows.map((r) => r.id), items: i.rows.map((r) => r.id) };
    });

  it('isolates shopkeeper orders and items across 2x2 distributors and hides NULL-owner rows', async () => {
    expect(await readAs({ subjectType: 'shopkeeper', shopkeeperId: S1 })).toEqual({
      orders: [O_S1_D1, O_S1_D2],
      items: [I_S1_D1, I_S1_D2],
    });
    expect(await readAs({ subjectType: 'shopkeeper', shopkeeperId: S2 })).toEqual({
      orders: [O_S2_D1],
      items: [I_S2_D1],
    });

    const detail = await withTenant(
      appPool,
      { subjectType: 'shopkeeper', shopkeeperId: S1 },
      (tx) =>
        tx.client.query(
          'SELECT status, subtotal, discount, delivery_fee, total, distributor_name, address_label FROM ordering.orders WHERE id = $1',
          [O_S1_D1],
        ),
    );
    expect(detail.rows[0]).toEqual({
      status: 'awaiting_payment',
      subtotal: '300000',
      discount: '50000',
      delivery_fee: '25000',
      total: '275000',
      distributor_name: 'پخش الف',
      address_label: 'تهران، ولیعصر',
    });
  });

  it('fails closed with 0 rows and no error when app.shopkeeper_id is unset, empty, or garbage', async () => {
    expect((await appPool.query('SELECT id FROM ordering.orders')).rows).toEqual([]);
    expect((await appPool.query('SELECT id FROM ordering.order_items')).rows).toEqual([]);

    for (const guc of ['', 'ALL', 'not-a-uuid', "' OR '1'='1", S1.toUpperCase()]) {
      const c = await appPool.connect();
      try {
        await c.query('BEGIN');
        await c.query('SELECT set_config($1, $2, true)', ['app.shopkeeper_id', guc]);
        expect((await c.query('SELECT id FROM ordering.orders')).rows, guc).toEqual([]);
        expect((await c.query('SELECT id FROM ordering.order_items')).rows, guc).toEqual([]);
        await c.query('ROLLBACK');
      } finally {
        c.release();
      }
    }
  });

  it('keeps app.distributor_id unset for shopkeepers (orders_tenant sees nothing) while preserving staff access', async () => {
    const distGuc = await withTenant(
      appPool,
      { subjectType: 'shopkeeper', shopkeeperId: S1 },
      async (tx) => {
        const r = await tx.client.query<{ d: string }>(
          "SELECT COALESCE(current_setting('app.distributor_id', true), '') AS d",
        );
        return r.rows[0]?.d;
      },
    );
    expect(distGuc).toBe('');
    expect(await readAs({ subjectType: 'staff', distributorId: D1 })).toEqual({
      orders: [O_S1_D1, O_S2_D1, O_NULL_D1],
      items: [I_S1_D1, I_S2_D1, I_NULL_D1],
    });
    expect(
      await readAs({ subjectType: 'driver', driverId: uid('77777777', '01'), distributorId: D1 }),
    ).toEqual({
      orders: [O_S1_D1, O_S2_D1, O_NULL_D1],
      items: [I_S1_D1, I_S2_D1, I_NULL_D1],
    });
  });

  it('denies INSERT/UPDATE/DELETE/TRUNCATE as vproject_app under shopkeeper context and enforces constraints', async () => {
    const ctx: TenantContext = { subjectType: 'shopkeeper', shopkeeperId: S1 };
    const denied = [
      `DELETE FROM ordering.orders WHERE id = '${O_S1_D1}'`,
      `TRUNCATE ordering.orders`,
      `DELETE FROM ordering.order_items WHERE id = '${I_S1_D1}'`,
      `UPDATE ordering.orders SET total = 1 WHERE id = '${O_S1_D1}'`,
    ];
    for (const sql of denied) {
      await expect(withTenant(appPool, ctx, (tx) => tx.client.query(sql))).rejects.toThrow(
        /permission denied/i,
      );
    }
    await expect(
      withTenant(appPool, ctx, (tx) =>
        tx.client.query(
          `INSERT INTO ordering.orders (id, distributor_id, shop_id, number, status, delivery_date, delivery_slot, created_at) VALUES (gen_random_uuid(), '${D1}', '${SHOP_1}', 'X', 'pending', '2026-12-20', '10:00', now())`,
        ),
      ),
    ).rejects.toThrow(/row-level security/i);
    await expect(
      withTenant(appPool, ctx, (tx) =>
        tx.client.query(
          `INSERT INTO ordering.order_items (id, distributor_id, order_id, name, qty, units_per_carton) VALUES (gen_random_uuid(), '${D1}', '${O_S2_D1}', 'x', 1, 1)`,
        ),
      ),
    ).rejects.toThrow(/row-level security/i);
    const upd = await withTenant(appPool, ctx, (tx) =>
      tx.client.query("UPDATE ordering.orders SET status = 'cancelled' WHERE id = $1", [O_S1_D1]),
    );
    expect(upd.rowCount).toBe(0);

    await expect(
      ownerPool.query(
        `INSERT INTO ordering.orders (id, distributor_id, shop_id, number, status, delivery_date, delivery_slot, created_at)
         VALUES (gen_random_uuid(), $1, $2, 'BAD-STATUS', 'unknown_status', '2026-12-20', '10:00', now())`,
        [D1, SHOP_1],
      ),
    ).rejects.toMatchObject({ code: '23514' });
    await expect(
      ownerPool.query(
        `INSERT INTO ordering.orders (id, distributor_id, shop_id, number, status, delivery_date, delivery_slot, created_at, subtotal, discount, delivery_fee, total)
         VALUES (gen_random_uuid(), $1, $2, 'BAD-TOTAL', 'pending', '2026-12-20', '10:00', now(), 100, 10, 5, 999)`,
        [D1, SHOP_1],
      ),
    ).rejects.toMatchObject({ code: '23514' });
  });

  it('prevents pooled-connection GUC carry-over (A19B-1) and verifies fail-closed SQL contract for policies', async () => {
    const c = await appPool.connect();
    try {
      await c.query('BEGIN');
      await c.query('SELECT set_config($1, $2, true)', ['app.shopkeeper_id', S1]);
      expect((await c.query('SELECT id FROM ordering.orders')).rows).toHaveLength(2);
      await c.query('COMMIT');
      expect((await c.query('SELECT id FROM ordering.orders')).rows).toEqual([]);
      expect((await c.query('SELECT id FROM ordering.order_items')).rows).toEqual([]);
    } finally {
      c.release();
    }

    const { rows } = await ownerPool.query<{
      tablename: string;
      policyname: string;
      permissive: string;
      cmd: string;
      qual: string;
    }>(
      `SELECT tablename, policyname, permissive, cmd, qual
       FROM pg_policies
       WHERE schemaname = 'ordering' AND policyname IN ('orders_shopkeeper_read', 'order_items_shopkeeper_read')
       ORDER BY policyname`,
    );
    expect(rows).toHaveLength(2);
    for (const p of rows) {
      expect(p.permissive).toBe('PERMISSIVE');
      expect(p.cmd).toBe('SELECT');
      expect(p.qual).toContain("current_setting('app.shopkeeper_id'::text, true) IS DISTINCT FROM");
      expect(p.qual).toContain('shopkeeper_id IS NOT NULL');
      expect(p.qual).not.toMatch(/current_setting\([^)]+\)::uuid/i);
    }
  });

  it('hides NULL-owner rows on a fresh connection where app.shopkeeper_id was never set (returns SQL NULL)', async () => {
    const fresh = new pg.Client({ connectionString: deps.appUrl });
    await fresh.connect();
    try {
      const guc = await fresh.query<{ s: string | null }>(
        "SELECT current_setting('app.shopkeeper_id', true) AS s",
      );
      expect(guc.rows[0]?.s).toBeNull();
      expect((await fresh.query('SELECT id FROM ordering.orders')).rows).toEqual([]);
      expect((await fresh.query('SELECT id FROM ordering.order_items')).rows).toEqual([]);
    } finally {
      await fresh.end();
    }
  });

  it('exposes 0 extra orders/order_items rows under driver context (app.shopkeeper_id unset)', async () => {
    expect(await readAs({ subjectType: 'driver', driverId: uid('77777777', '01') })).toEqual({
      orders: [],
      items: [],
    });
  });
});
