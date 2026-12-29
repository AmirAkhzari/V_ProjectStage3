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

/**
 * Characterizes current migrations 0044/0045, not approved security behavior. The requests below
 * are direct SQL under the app role, not HTTP endpoints or evidence of an exploitable API. Any
 * successful writes are deliberately rolled back; do not copy this fixture into production.
 */
describe('checkout runtime grants: current least-privilege gaps (PG16)', () => {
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

  it('currently permits a shopkeeper with all-catalog scope to change a visible offer price', async () => {
    const rollback = new Error('rollback review transaction');
    await expect(
      withTenant(
        app,
        { subjectType: 'shopkeeper', shopkeeperId: SHOP, catalogScope: 'all' },
        async ({ client }) => {
          const result = await client.query(
            `UPDATE catalog.distributor_products SET price_per_case = 1 WHERE id = $1 RETURNING id`,
            [OFFER_B],
          );
          expect(result.rowCount).toBe(1);
          throw rollback;
        },
      ),
    ).rejects.toBe(rollback);
    const row = await owner.query<{ price: number }>(
      `SELECT price_per_case::int AS price FROM catalog.distributor_products WHERE id = $1`,
      [OFFER_B],
    );
    expect(row.rows[0]?.price).toBe(1000);
  });

  it('currently permits a shopkeeper to modify another distributor slot counter', async () => {
    const rollback = new Error('rollback review transaction');
    await expect(
      withTenant(
        app,
        {
          subjectType: 'shopkeeper',
          shopkeeperId: SHOP,
          catalogScope: 'primary',
          primaryDistributorId: DIST_A,
        },
        async ({ client }) => {
          const result = await client.query(
            `UPDATE delivery.slot_reservations SET reserved_count = 0
             WHERE distributor_id = $1 AND delivery_date = '2030-01-01' AND delivery_slot = '09:45'
             RETURNING reserved_count`,
            [DIST_B],
          );
          expect(result.rowCount).toBe(1);
          throw rollback;
        },
      ),
    ).rejects.toBe(rollback);
    const row = await owner.query<{ reserved_count: number }>(
      `SELECT reserved_count FROM delivery.slot_reservations WHERE distributor_id = $1`,
      [DIST_B],
    );
    expect(row.rows[0]?.reserved_count).toBe(2);
  });
});
