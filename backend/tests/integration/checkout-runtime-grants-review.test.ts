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

/** Real app-role and FORCE RLS checks after migration 0046; no test-only grants. */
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
      `INSERT INTO catalog.distributor_products
         (id, distributor_id, name, price_per_case, stock_in_cases, available, is_published)
       VALUES ($1, $2, 'B offer', 1000, 5, true, true)`,
      [OFFER_B, DIST_B],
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
});
