import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import {
  attachPgTeardownGuard,
  startPostgresWithRoles,
  type StartedPostgresRoles,
} from '../helpers/containers.js';

const DIST = 'aa000000-0000-4000-8000-000000000001';
const OTHER_DIST = 'aa000000-0000-4000-8000-000000000002';
const SHOP = 'aa000000-0000-4000-8000-000000000003';
const ORDER = 'aa000000-0000-4000-8000-000000000004';
const DELIVERY = 'aa000000-0000-4000-8000-000000000005';
const DRIVER = 'aa000000-0000-4000-8000-000000000006';

/**
 * Characterizes the current B10 row-then-advisory and B69 advisory-then-row
 * sequences with the real app role and RLS. This is a controlled SQL interleaving,
 * not an HTTP exploit or proof of a production incident or complete lock ordering.
 */
describe('delivery lock-order characterization (PG16, app role)', () => {
  let deps: StartedPostgresRoles;
  let owner: pg.Pool;
  let app: pg.Pool;

  beforeAll(async () => {
    deps = await startPostgresWithRoles();
    owner = new pg.Pool({ connectionString: deps.ownerUrl });
    app = new pg.Pool({ connectionString: deps.appUrl, max: 4 });
    attachPgTeardownGuard(owner);
    attachPgTeardownGuard(app);
    await owner.query(
      "INSERT INTO tenancy.distributors (id, name, status, created_at) VALUES ($1, 'One', 'active', now()), ($2, 'Two', 'active', now())",
      [DIST, OTHER_DIST],
    );
    await owner.query(
      "INSERT INTO customers.shops (id, distributor_id, name, address) VALUES ($1, $2, 'Shop', 'Address')",
      [SHOP, DIST],
    );
    await owner.query(
      `INSERT INTO ordering.orders
       (id, distributor_id, shop_id, number, status, delivery_date, delivery_slot, created_at)
       VALUES ($1, $2, $3, 'ORDER-1', 'shipped', '2030-01-01', 'morning', now())`,
      [ORDER, DIST, SHOP],
    );
    await owner.query(
      `INSERT INTO delivery.assignments
       (id, distributor_id, order_id, driver_id, sequence, status, assigned_at, updated_at)
       VALUES ($1, $2, $3, $4, 1, 'awaiting_confirmation', now(), now())`,
      [DELIVERY, DIST, ORDER, DRIVER],
    );
  }, 120_000);

  afterAll(async () => {
    await Promise.all([app?.end(), owner?.end()]);
    await deps?.postgres.stop();
  });

  it('shows the opposing lock sequence can block without changing the assignment', async () => {
    const rowFirst = await app.connect();
    const advisoryFirst = await app.connect();
    try {
      for (const client of [rowFirst, advisoryFirst]) {
        await client.query('BEGIN');
        await client.query("SET LOCAL statement_timeout = '5s'");
        await client.query("SELECT set_config('app.subject_type', 'staff', true)");
        await client.query("SELECT set_config('app.distributor_id', $1, true)", [DIST]);
        await client.query("SELECT set_config('app.is_platform', 'false', true)");
      }
      await rowFirst.query("SET LOCAL lock_timeout = '3s'");
      await advisoryFirst.query("SET LOCAL lock_timeout = '300ms'");
      expect(
        (
          await rowFirst.query(
            `SELECT id FROM delivery.assignments
             WHERE order_id = $1 AND status IN ('assigned', 'awaiting_confirmation') FOR UPDATE`,
            [ORDER],
          )
        ).rowCount,
      ).toBe(1);
      await advisoryFirst.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
        `delivery:${DELIVERY}`,
      ]);
      // B69-like transaction holds advisory lock but cannot update the row held by B10-like path.
      await expect(
        advisoryFirst.query("UPDATE delivery.assignments SET status = 'confirmed' WHERE id = $1", [
          DELIVERY,
        ]),
      ).rejects.toMatchObject({ code: '55P03' });
      await advisoryFirst.query('ROLLBACK');
      // After rollback the B10-like path can acquire the delivery advisory lock.
      await rowFirst.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
        `delivery:${DELIVERY}`,
      ]);
      await rowFirst.query('ROLLBACK');

      await rowFirst.query('BEGIN');
      await rowFirst.query("SELECT set_config('app.subject_type', 'staff', true)");
      await rowFirst.query("SELECT set_config('app.distributor_id', $1, true)", [DIST]);
      await rowFirst.query("SELECT set_config('app.is_platform', 'false', true)");
      const visible = await rowFirst.query<{ status: string }>(
        'SELECT status FROM delivery.assignments WHERE id = $1',
        [DELIVERY],
      );
      expect(visible.rows).toEqual([{ status: 'awaiting_confirmation' }]);
      await rowFirst.query("SELECT set_config('app.distributor_id', $1, true)", [OTHER_DIST]);
      expect(
        (await rowFirst.query('SELECT id FROM delivery.assignments WHERE id = $1', [DELIVERY]))
          .rowCount,
      ).toBe(0);
      await rowFirst.query('ROLLBACK');
    } finally {
      await rowFirst.query('ROLLBACK').catch(() => {});
      await advisoryFirst.query('ROLLBACK').catch(() => {});
      rowFirst.release();
      advisoryFirst.release();
    }
  });
});
