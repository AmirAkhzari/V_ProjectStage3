import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import {
  attachPgTeardownGuard,
  startPostgresWithRoles,
  type StartedPostgresRoles,
} from '../helpers/containers.js';

const d1 = '02000000-0000-4000-8000-000000000001';
const d2 = '02000000-0000-4000-8000-000000000002';
const p1 = '03000000-0000-4000-8000-000000000001';
const p2 = '03000000-0000-4000-8000-000000000002';
const o1 = '04000000-0000-4000-8000-000000000001';
const o2 = '04000000-0000-4000-8000-000000000002';
const o3 = '04000000-0000-4000-8000-000000000003';

describe('inert managed offer registry', () => {
  let roles: StartedPostgresRoles;
  let owner: pg.Pool;
  let app: pg.Pool;
  let worker: pg.Pool;
  let identity: pg.Pool;
  beforeAll(async () => {
    roles = await startPostgresWithRoles();
    owner = new pg.Pool({ connectionString: roles.ownerUrl });
    app = new pg.Pool({ connectionString: roles.appUrl });
    worker = new pg.Pool({ connectionString: roles.workerUrl });
    identity = new pg.Pool({ connectionString: roles.identityUrl });
    for (const pool of [owner, app, worker, identity]) attachPgTeardownGuard(pool);
    await owner.query(
      "INSERT INTO tenancy.distributors (id, name, status, created_at) VALUES ($1, 'One', 'active', now()), ($2, 'Two', 'active', now())",
      [d1, d2],
    );
    await owner.query(
      `INSERT INTO catalog.products (id, name, brand, sku, category, sub_category, size, image_url, price, units_per_case, min_order_qty)
      VALUES ($1, 'One', 'Brand', 'SKU1', 'C', 'C', 'S', '/x', 1000, 1, 1), ($2, 'Two', 'Brand', 'SKU2', 'C', 'C', 'S', '/x', 1000, 1, 1)`,
      [p1, p2],
    );
    await owner.query(
      `INSERT INTO catalog.distributor_products (id, distributor_id, product_id, name, price_per_case)
      VALUES ($1, $4, $6, 'One', 1000), ($2, $4, $6, 'Legacy duplicate', 1000), ($3, $5, $7, 'Foreign', 1000)`,
      [o1, o2, o3, d1, d2, p1, p2],
    );
  }, 120_000);
  afterAll(async () => {
    await Promise.all([owner?.end(), app?.end(), worker?.end(), identity?.end()]);
    await roles?.postgres.stop();
  });
  it('does not adopt existing offers and denies all runtime roles registry access', async () => {
    expect(
      (await owner.query('SELECT count(*)::int AS n FROM catalog.managed_offers')).rows[0].n,
    ).toBe(0);
    for (const pool of [worker, identity]) {
      await expect(pool.query('SELECT * FROM catalog.managed_offers')).rejects.toMatchObject({
        code: '42501',
      });
      await expect(
        pool.query(
          'INSERT INTO catalog.managed_offers (distributor_id, product_id, offer_id) VALUES ($1, $2, $3)',
          [d1, p1, o1],
        ),
      ).rejects.toMatchObject({ code: '42501' });
    }
    expect((await app.query('SELECT * FROM catalog.managed_offers')).rows).toEqual([]);
  });
  it('enforces a matching tenant/product/offer and at most one managed offer per pair', async () => {
    await expect(
      owner.query(
        'INSERT INTO catalog.managed_offers (distributor_id, product_id, offer_id) VALUES ($1, $2, $3)',
        [d1, p1, o3],
      ),
    ).rejects.toMatchObject({ code: '23503' });
    await owner.query(
      'INSERT INTO catalog.managed_offers (distributor_id, product_id, offer_id) VALUES ($1, $2, $3)',
      [d1, p1, o1],
    );
    await expect(
      owner.query(
        'INSERT INTO catalog.managed_offers (distributor_id, product_id, offer_id) VALUES ($1, $2, $3)',
        [d1, p1, o2],
      ),
    ).rejects.toMatchObject({ code: '23505' });
    await expect(
      owner.query('UPDATE catalog.distributor_products SET distributor_id = $1 WHERE id = $2', [
        d2,
        o1,
      ]),
    ).rejects.toMatchObject({ code: '23503' });
    await expect(
      owner.query('UPDATE catalog.managed_offers SET revision = 0 WHERE offer_id = $1', [o1]),
    ).rejects.toMatchObject({ code: '23514' });
  });
  it('fails closed under RLS even if table privileges are accidentally granted', async () => {
    // Test-only grant proves the policy is independently restrictive; it is revoked afterwards.
    await owner.query('GRANT SELECT, INSERT ON catalog.managed_offers TO vproject_app');
    const client = await app.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        "SELECT set_config('app.subject_type', 'staff', true), set_config('app.is_platform', 'true', true), set_config('app.distributor_id', $1, true)",
        [d2],
      );
      expect((await client.query('SELECT * FROM catalog.managed_offers')).rows).toEqual([]);
      await expect(
        client.query(
          'INSERT INTO catalog.managed_offers (distributor_id, product_id, offer_id) VALUES ($1, $2, $3)',
          [d1, p1, o1],
        ),
      ).rejects.toMatchObject({ code: '42501' });
      await client.query('ROLLBACK');
    } finally {
      client.release();
      await owner.query('REVOKE SELECT, INSERT ON catalog.managed_offers FROM vproject_app');
    }
  });
  it('allows only one simultaneous registry claim for the same distributor and product', async () => {
    const otherOffer = '04000000-0000-4000-8000-000000000004';
    await owner.query(
      `INSERT INTO catalog.distributor_products (id, distributor_id, product_id, name, price_per_case)
       VALUES ($1, $2, $3, 'Concurrent', 1000)`,
      [otherOffer, d2, p2],
    );
    const results = await Promise.allSettled(
      [o3, otherOffer].map((id) =>
        owner.query(
          'INSERT INTO catalog.managed_offers (distributor_id, product_id, offer_id) VALUES ($1, $2, $3)',
          [d2, p2, id],
        ),
      ),
    );
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find((result) => result.status === 'rejected');
    expect(rejected).toMatchObject({ status: 'rejected', reason: { code: '23505' } });
    expect(
      (
        await owner.query(
          'SELECT count(*)::int AS n FROM catalog.managed_offers WHERE distributor_id = $1 AND product_id = $2',
          [d2, p2],
        )
      ).rows[0].n,
    ).toBe(1);
  });
  it('rolls back an offer and its registry record together on transaction failure', async () => {
    const product = '03000000-0000-4000-8000-000000000003';
    const offer = '04000000-0000-4000-8000-000000000005';
    await owner.query(
      `INSERT INTO catalog.products (id, name, brand, sku, category, sub_category, size, image_url, price, units_per_case, min_order_qty)
       VALUES ($1, 'Rollback', 'Brand', 'SKU3', 'C', 'C', 'S', '/x', 1000, 1, 1)`,
      [product],
    );
    const client = await owner.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO catalog.distributor_products (id, distributor_id, product_id, name, price_per_case)
        VALUES ($1, $2, $3, 'Rollback', 1000)`,
        [offer, d1, product],
      );
      await client.query(
        'INSERT INTO catalog.managed_offers (distributor_id, product_id, offer_id) VALUES ($1, $2, $3)',
        [d1, product, offer],
      );
      await expect(
        client.query('UPDATE catalog.managed_offers SET revision = 0 WHERE offer_id = $1', [offer]),
      ).rejects.toMatchObject({ code: '23514' });
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }
    expect(
      (await owner.query('SELECT id FROM catalog.distributor_products WHERE id = $1', [offer]))
        .rows,
    ).toEqual([]);
    expect(
      (
        await owner.query('SELECT offer_id FROM catalog.managed_offers WHERE offer_id = $1', [
          offer,
        ])
      ).rows,
    ).toEqual([]);
  });
});
