import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { withTenant } from '../../src/platform/db/tenant.js';
import {
  attachPgTeardownGuard,
  startPostgresWithRoles,
  type StartedPostgresRoles,
} from '../helpers/containers.js';

const DIST_A = 'b1000000-0000-4000-8000-000000000001';
const DIST_B = 'b1000000-0000-4000-8000-000000000002';
const SHOP = 'b2000000-0000-4000-8000-000000000001';
const OFFER_B = 'b3000000-0000-4000-8000-000000000002';
const STOP = 'b4000000-0000-4000-8000-000000000001';
const ORDER = 'b5000000-0000-4000-8000-000000000001';
const PAYMENT = 'b6000000-0000-4000-8000-000000000001';
const OTHER_SHOP = 'b2000000-0000-4000-8000-000000000002';

/** Real app-role and FORCE RLS checks after migration 0048; no test-only grants. */
describe('checkout runtime grants: customer write containment (PG16)', () => {
  let deps: StartedPostgresRoles;
  let owner: pg.Pool;
  let app: pg.Pool;

  beforeAll(async () => {
    deps = await startPostgresWithRoles();
    owner = new pg.Pool({ connectionString: deps.ownerUrl });
    app = new pg.Pool({ connectionString: deps.appUrl, max: 1 });
    attachPgTeardownGuard(owner);
    attachPgTeardownGuard(app);
    await owner.query(
      `INSERT INTO tenancy.distributors (id, name, status, created_at)
       VALUES ($1, 'A', 'active', now()), ($2, 'B', 'active', now())`,
      [DIST_A, DIST_B],
    );
    await owner.query(
      `INSERT INTO customers.shopkeepers (id, account_id, phone, name, primary_distributor_id, status, created_at)
       VALUES ($1, $1, '09120000001', 'Shop', $3, 'active', now()),
              ($2, $2, '09120000002', 'Other', $3, 'active', now())`,
      [SHOP, OTHER_SHOP, DIST_A],
    );
    await owner.query(
      `INSERT INTO customers.shops (id, distributor_id, name, address)
       VALUES ($1, $2, 'Stop', 'Test address')`,
      [STOP, DIST_A],
    );
    await owner.query(
      `INSERT INTO ordering.orders
       (id, distributor_id, shop_id, shopkeeper_id, number, status, delivery_date, delivery_slot, created_at)
       VALUES ($1, $2, $3, $4, 'TEST-ORDER', 'awaiting_payment', '2030-01-01', '09:45', now())`,
      [ORDER, DIST_A, STOP, SHOP],
    );
    await owner.query(
      `INSERT INTO payment.payments
       (id, shopkeeper_id, kind, order_id, amount, status, provider, idempotency_key, created_at, updated_at)
       VALUES ($1, $2, 'order', $3, 1000, 'pending', 'mock', 'security-fixture-key-0001', now(), now())`,
      [PAYMENT, SHOP, ORDER],
    );
    await owner.query(
      `INSERT INTO catalog.distributor_products
         (id, distributor_id, name, price_per_case, stock_in_cases, available, is_published)
       VALUES ($1, $2, 'B offer', 1000, 5, true, true)`,
      [OFFER_B, DIST_B],
    );
    await owner.query(
      `INSERT INTO delivery.slot_configs (distributor_id, days, capacity_per_slot, holidays)
       VALUES ($1, '{"0":["09:45"]}'::jsonb, 8, '[]'::jsonb)`,
      [DIST_B],
    );
    await owner.query(
      `INSERT INTO delivery.slot_reservations (distributor_id, delivery_date, delivery_slot, reserved_count)
       VALUES ($1, '2030-01-01', '09:45', 2)`,
      [DIST_B],
    );
  }, 120_000);

  afterAll(async () => {
    await Promise.all([app?.end(), owner?.end()]);
    await deps?.postgres.stop();
  });

  it('denies customer offer changes in both marketplace and primary scopes', async () => {
    for (const scope of [
      { subjectType: 'shopkeeper', shopkeeperId: SHOP, catalogScope: 'all' } as const,
      {
        subjectType: 'shopkeeper',
        shopkeeperId: SHOP,
        catalogScope: 'primary',
        primaryDistributorId: DIST_B,
      } as const,
    ]) {
      const affected = await withTenant(app, scope, async ({ client }) => {
        // The existing SELECT policy must still permit entitled reads.
        expect(
          (await client.query('SELECT id FROM catalog.distributor_products WHERE id=$1', [OFFER_B]))
            .rowCount,
        ).toBe(1);
        const result = await client.query(
          'UPDATE catalog.distributor_products SET price_per_case=1 WHERE id=$1 RETURNING id',
          [OFFER_B],
        );
        return result.rowCount;
      });
      expect(affected).toBe(0);
    }
    const row = await owner.query<{ price: number }>(
      'SELECT price_per_case::int AS price FROM catalog.distributor_products WHERE id = $1',
      [OFFER_B],
    );
    expect(row.rows[0]?.price).toBe(1000);
  });

  it('keeps scoped staff offer writes isolated across distributors', async () => {
    await withTenant(
      app,
      { subjectType: 'staff', distributorId: DIST_A, isPlatform: false },
      async ({ client }) => {
        expect(
          (
            await client.query(
              'UPDATE catalog.distributor_products SET price_per_case=1 WHERE id=$1 RETURNING id',
              [OFFER_B],
            )
          ).rowCount,
        ).toBe(0);
      },
    );
    const rollback = new Error('roll back staff fixture');
    await expect(
      withTenant(
        app,
        { subjectType: 'staff', distributorId: DIST_B, isPlatform: false },
        async ({ client }) => {
          expect(
            (
              await client.query(
                'UPDATE catalog.distributor_products SET price_per_case=1200 WHERE id=$1 RETURNING id',
                [OFFER_B],
              )
            ).rowCount,
          ).toBe(1);
          throw rollback;
        },
      ),
    ).rejects.toBe(rollback);
  });

  it('denies customer slot data reads for all scopes and preserves staff isolation', async () => {
    for (const context of [
      { subjectType: 'shopkeeper' } as const,
      { subjectType: 'shopkeeper', shopkeeperId: SHOP } as const,
      { subjectType: 'shopkeeper', shopkeeperId: SHOP, catalogScope: 'all' } as const,
      {
        subjectType: 'shopkeeper',
        shopkeeperId: SHOP,
        catalogScope: 'primary',
        primaryDistributorId: DIST_A,
      } as const,
      {
        subjectType: 'shopkeeper',
        shopkeeperId: SHOP,
        catalogScope: 'primary',
        primaryDistributorId: DIST_B,
      } as const,
    ]) {
      await withTenant(app, context, async ({ client }) => {
        expect(
          (
            await client.query(
              'SELECT distributor_id FROM delivery.slot_configs WHERE distributor_id=$1',
              [DIST_B],
            )
          ).rowCount,
        ).toBe(0);
        expect(
          (
            await client.query(
              'SELECT distributor_id FROM delivery.slot_reservations WHERE distributor_id=$1',
              [DIST_B],
            )
          ).rowCount,
        ).toBe(0);
      });
    }
    await withTenant(app, { subjectType: 'staff', distributorId: DIST_A }, async ({ client }) => {
      expect(
        (
          await client.query(
            'SELECT distributor_id FROM delivery.slot_configs WHERE distributor_id=$1',
            [DIST_B],
          )
        ).rowCount,
      ).toBe(0);
      expect(
        (
          await client.query(
            'SELECT distributor_id FROM delivery.slot_reservations WHERE distributor_id=$1',
            [DIST_B],
          )
        ).rowCount,
      ).toBe(0);
    });
    const rollback = new Error('roll back slot staff fixture');
    await expect(
      withTenant(app, { subjectType: 'staff', distributorId: DIST_B }, async ({ client }) => {
        expect(
          (
            await client.query(
              'SELECT distributor_id FROM delivery.slot_configs WHERE distributor_id=$1',
              [DIST_B],
            )
          ).rowCount,
        ).toBe(1);
        expect(
          (
            await client.query(
              'SELECT distributor_id FROM delivery.slot_reservations WHERE distributor_id=$1',
              [DIST_B],
            )
          ).rowCount,
        ).toBe(1);
        expect(
          (
            await client.query(
              'UPDATE delivery.slot_configs SET capacity_per_slot=9 WHERE distributor_id=$1 RETURNING distributor_id',
              [DIST_B],
            )
          ).rowCount,
        ).toBe(1);
        throw rollback;
      }),
    ).rejects.toBe(rollback);
  });

  it('revokes customer slot writes, including inserts and updates for any distributor', async () => {
    const tenant = {
      subjectType: 'shopkeeper',
      shopkeeperId: SHOP,
      catalogScope: 'primary',
      primaryDistributorId: DIST_A,
    } as const;
    for (const distributor of [DIST_A, DIST_B]) {
      await expect(
        withTenant(app, tenant, ({ client }) =>
          client.query(
            `INSERT INTO delivery.slot_reservations (distributor_id, delivery_date, delivery_slot, reserved_count) VALUES ($1, '2030-01-02', '09:45', 1)`,
            [distributor],
          ),
        ),
      ).rejects.toMatchObject({ code: '42501' });
      await expect(
        withTenant(app, tenant, ({ client }) =>
          client.query(
            `UPDATE delivery.slot_reservations SET reserved_count=0 WHERE distributor_id=$1 AND delivery_date='2030-01-01'`,
            [distributor],
          ),
        ),
      ).rejects.toMatchObject({ code: '42501' });
    }
    const row = await owner.query<{ reserved_count: number }>(
      'SELECT reserved_count FROM delivery.slot_reservations WHERE distributor_id=$1',
      [DIST_B],
    );
    expect(row.rows[0]?.reserved_count).toBe(2);
  });
  it('restricts customer order status writes while allowing scoped staff transitions', async () => {
    const shop = { subjectType: 'shopkeeper', shopkeeperId: SHOP } as const;
    await withTenant(app, shop, async ({ client }) => {
      expect(
        (await client.query('SELECT id FROM ordering.orders WHERE id=$1', [ORDER])).rowCount,
      ).toBe(1);
      for (const status of ['delivered', 'confirmed', 'cancelled']) {
        expect(
          (
            await client.query('UPDATE ordering.orders SET status=$2 WHERE id=$1 RETURNING id', [
              ORDER,
              status,
            ])
          ).rowCount,
        ).toBe(0);
      }
    });
    await withTenant(app, { subjectType: 'staff', distributorId: DIST_B }, async ({ client }) => {
      expect(
        (
          await client.query(
            "UPDATE ordering.orders SET status='confirmed' WHERE id=$1 RETURNING id",
            [ORDER],
          )
        ).rowCount,
      ).toBe(0);
    });
    const rollback = new Error('roll back staff order fixture');
    await expect(
      withTenant(app, { subjectType: 'staff', distributorId: DIST_A }, async ({ client }) => {
        expect(
          (
            await client.query(
              "UPDATE ordering.orders SET status='confirmed' WHERE id=$1 RETURNING id",
              [ORDER],
            )
          ).rowCount,
        ).toBe(1);
        throw rollback;
      }),
    ).rejects.toBe(rollback);
    const state = await owner.query<{ status: string }>(
      'SELECT status FROM ordering.orders WHERE id=$1',
      [ORDER],
    );
    expect(state.rows[0]?.status).toBe('awaiting_payment');
  });

  it('denies customer payment settlement, amount and provider-reference writes', async () => {
    const shop = { subjectType: 'shopkeeper', shopkeeperId: SHOP } as const;
    await withTenant(app, shop, async ({ client }) => {
      expect(
        (await client.query('SELECT id FROM payment.payments WHERE id=$1', [PAYMENT])).rowCount,
      ).toBe(1);
    });
    for (const statement of [
      "UPDATE payment.payments SET status='paid', paid_at=now() WHERE id=$1",
      'UPDATE payment.payments SET amount=1 WHERE id=$1',
      'UPDATE payment.payments SET paid_at=now() WHERE id=$1',
    ]) {
      await expect(
        withTenant(app, shop, ({ client }) => client.query(statement, [PAYMENT])),
      ).rejects.toMatchObject({ code: '42501' });
    }
    for (const column of ['authority', 'redirect_url', 'updated_at']) {
      const statement = `UPDATE payment.payments SET ${column} = ${column} WHERE id=$1`;
      for (const shopkeeperId of [SHOP, OTHER_SHOP]) {
        await expect(
          withTenant(app, { subjectType: 'shopkeeper', shopkeeperId }, ({ client }) =>
            client.query(statement, [PAYMENT]),
          ),
        ).rejects.toMatchObject({ code: '42501' });
      }
    }
    await withTenant(
      app,
      { subjectType: 'shopkeeper', shopkeeperId: OTHER_SHOP },
      async ({ client }) => {
        expect(
          (await client.query('SELECT id FROM payment.payments WHERE id=$1', [PAYMENT])).rowCount,
        ).toBe(0);
      },
    );
    const state = await owner.query<{ status: string; amount: string; authority: string | null }>(
      'SELECT status, amount::text, authority FROM payment.payments WHERE id=$1',
      [PAYMENT],
    );
    expect(state.rows[0]).toEqual({ status: 'pending', amount: '1000', authority: null });
  });
});
