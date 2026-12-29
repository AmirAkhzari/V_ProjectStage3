import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { withTenant, type TenantContext } from '../../src/platform/db/tenant.js';
import {
  attachPgTeardownGuard,
  startPostgresWithRoles,
  type StartedPostgresRoles,
} from '../helpers/containers.js';

const DIST_A = '11111111-1111-4000-8000-000000000001';
const DIST_B = '22222222-2222-4000-8000-000000000002';
const DIST_INACTIVE = '22222222-2222-4000-8000-000000000003';
const SHOP_1 = '33333333-3333-4000-8000-000000000001';
const CAT_1 = '44444444-4444-4000-8000-000000000001';
const OFFER_A_PUB = '55555555-5555-4000-8000-000000000001';
const OFFER_A_UNPUB = '55555555-5555-4000-8000-000000000002';
const OFFER_B_PUB = '55555555-5555-4000-8000-000000000003';
const OFFER_B_UNPUB = '55555555-5555-4000-8000-000000000004';
const OFFER_INACTIVE_PUB = '55555555-5555-4000-8000-000000000005';

describe('A19 catalog schema + FORCE RLS (PG16)', () => {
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
       VALUES ($1, 'Dist A', 'active', now()), ($2, 'Dist B', 'active', now()), ($3, 'Dist Inactive', 'inactive', now())`,
      [DIST_A, DIST_B, DIST_INACTIVE],
    );
    await ownerPool.query(
      `INSERT INTO catalog.categories (id, name, slug, sort)
       VALUES ($1, 'نوشیدنی', 'beverages', 1)`,
      [CAT_1],
    );
    await ownerPool.query(
      `INSERT INTO catalog.distributor_products
         (id, distributor_id, barcode, name, category_id, price_per_case, compare_at_price,
          stock_in_cases, min_order_qty, units_per_case, available, is_published)
       VALUES
         ($1, $6, '6260000000001', 'Published A', $9, 120000, 140000, 10, 1, 24, true, true),
         ($2, $6, '6260000000002', 'Unpublished A', $9, 120000, NULL, 5, 1, 24, true, false),
         ($3, $7, '6260000000001', 'Published B', $9, 130000, NULL, 8, 2, 12, true, true),
         ($4, $7, NULL, 'Unpublished B', $9, 130000, NULL, 0, 1, 12, false, false),
         ($5, $8, '6260000000003', 'Published Inactive', $9, 110000, NULL, 4, 1, 12, true, true)`,
      [
        OFFER_A_PUB,
        OFFER_A_UNPUB,
        OFFER_B_PUB,
        OFFER_B_UNPUB,
        OFFER_INACTIVE_PUB,
        DIST_A,
        DIST_B,
        DIST_INACTIVE,
        CAT_1,
      ],
    );
  }, 120_000);

  afterAll(async () => {
    await appPool?.end();
    await ownerPool?.end();
    await deps?.postgres.stop();
  });

  const readOffersAs = (ctx: TenantContext) =>
    withTenant(appPool, ctx, async (tx) => {
      const cats = await tx.client.query<{ id: string }>(`SELECT id FROM catalog.categories`);
      const offers = await tx.client.query<{ id: string }>(
        `SELECT id FROM catalog.distributor_products ORDER BY id`,
      );
      return {
        categories: cats.rows.map((r) => r.id),
        offers: offers.rows.map((r) => r.id),
      };
    });

  it('fails closed with 0 rows when app.shopkeeper_id is unset or empty', async () => {
    const rawCats = await appPool.query(`SELECT id FROM catalog.categories`);
    const rawOffers = await appPool.query(`SELECT id FROM catalog.distributor_products`);
    expect(rawCats.rows).toEqual([]);
    expect(rawOffers.rows).toEqual([]);

    expect(await readOffersAs({ subjectType: 'shopkeeper', catalogScope: 'all' })).toEqual({
      categories: [],
      offers: [],
    });

    expect(
      await readOffersAs({ subjectType: 'shopkeeper', shopkeeperId: '', catalogScope: 'all' }),
    ).toEqual({ categories: [], offers: [] });
  });

  it('fails closed with 0 offers when app.shopkeeper_id is set but app.catalog_scope is unset', async () => {
    const res = await readOffersAs({ subjectType: 'shopkeeper', shopkeeperId: SHOP_1 });
    expect(res.categories).toEqual([CAT_1]);
    expect(res.offers).toEqual([]);

    const emptyPrimary = await readOffersAs({
      subjectType: 'shopkeeper',
      shopkeeperId: SHOP_1,
      catalogScope: 'primary',
    });
    expect(emptyPrimary.offers).toEqual([]);
  });

  it('scopes primary catalogScope strictly to published offers of app.primary_distributor_id', async () => {
    const res = await readOffersAs({
      subjectType: 'shopkeeper',
      shopkeeperId: SHOP_1,
      catalogScope: 'primary',
      primaryDistributorId: DIST_A,
    });
    expect(res.categories).toEqual([CAT_1]);
    expect(res.offers).toEqual([OFFER_A_PUB]);
  });

  it('shows published offers across distributors under catalogScope=all and hides unpublished', async () => {
    const res = await readOffersAs({
      subjectType: 'shopkeeper',
      shopkeeperId: SHOP_1,
      catalogScope: 'all',
    });
    expect(res.categories).toEqual([CAT_1]);
    expect(res.offers).toEqual([OFFER_A_PUB, OFFER_B_PUB]);
  });

  it('rejects INSERT, UPDATE, and DELETE by vproject_app on both catalog tables', async () => {
    const ctx: TenantContext = {
      subjectType: 'shopkeeper',
      shopkeeperId: SHOP_1,
      catalogScope: 'all',
    };
    const queries = [
      `INSERT INTO catalog.categories (name, slug) VALUES ('x', 'x')`,
      `DELETE FROM catalog.categories WHERE id = '${CAT_1}'`,
      `UPDATE catalog.distributor_products SET is_published = false WHERE id = '${OFFER_A_PUB}'`,
      `DELETE FROM catalog.distributor_products WHERE id = '${OFFER_A_PUB}'`,
    ];
    for (const sql of queries) {
      await expect(withTenant(appPool, ctx, (tx) => tx.client.query(sql))).rejects.toThrow(
        /permission denied/i,
      );
    }
    await expect(
      withTenant(appPool, ctx, (tx) =>
        tx.client.query(
          `INSERT INTO catalog.distributor_products (distributor_id, name, price_per_case) VALUES ('${DIST_A}', 'x', 1000)`,
        ),
      ),
    ).rejects.toThrow(/row-level security/i);
  });

  it('hides published offers of inactive distributors under both all and primary scopes (A-47-1)', async () => {
    const allRes = await readOffersAs({
      subjectType: 'shopkeeper',
      shopkeeperId: SHOP_1,
      catalogScope: 'all',
    });
    expect(allRes.offers).toEqual([OFFER_A_PUB, OFFER_B_PUB]);
    expect(allRes.offers).not.toContain(OFFER_INACTIVE_PUB);

    const primaryInactive = await readOffersAs({
      subjectType: 'shopkeeper',
      shopkeeperId: SHOP_1,
      catalogScope: 'primary',
      primaryDistributorId: DIST_INACTIVE,
    });
    expect(primaryInactive.offers).toEqual([]);

    const primaryActive = await readOffersAs({
      subjectType: 'shopkeeper',
      shopkeeperId: SHOP_1,
      catalogScope: 'primary',
      primaryDistributorId: DIST_A,
    });
    expect(primaryActive.offers).toEqual([OFFER_A_PUB]);
  });

  it('fails closed with 0 offers and no error on invalid/mismatched GUCs (A-47-1 / A19A-3)', async () => {
    const cases: Array<[string, string, string?]> = [
      ['primary', ''],
      ['primary', 'not-a-uuid'],
      ['', DIST_A],
      ['ALL', DIST_A],
      ['x', DIST_A],
      ['primary', DIST_B, DIST_A],
    ];
    for (const [scope, primary, targetDist] of cases) {
      const c = await appPool.connect();
      try {
        await c.query('BEGIN');
        await c.query(
          'SELECT set_config($1, $2, true), set_config($3, $4, true), set_config($5, $6, true)',
          [
            'app.shopkeeper_id',
            SHOP_1,
            'app.catalog_scope',
            scope,
            'app.primary_distributor_id',
            primary,
          ],
        );
        const q = targetDist
          ? await c.query('SELECT id FROM catalog.distributor_products WHERE distributor_id = $1', [
              targetDist,
            ])
          : await c.query('SELECT id FROM catalog.distributor_products');
        expect(q.rows, `${scope}/${primary}`).toEqual([]);
        await c.query('ROLLBACK');
      } finally {
        c.release();
      }
    }
  });

  it('allows multiple NULL barcodes per distributor and rejects duplicate non-NULL barcodes', async () => {
    await expect(
      ownerPool.query(
        `INSERT INTO catalog.distributor_products (distributor_id, barcode, name, price_per_case)
         VALUES ($1, NULL, 'Null Barcode 1', 10000), ($1, NULL, 'Null Barcode 2', 20000)`,
        [DIST_A],
      ),
    ).resolves.toBeDefined();

    await expect(
      ownerPool.query(
        `INSERT INTO catalog.distributor_products (distributor_id, barcode, name, price_per_case)
         VALUES ($1, '6260000000001', 'Duplicate Barcode A', 10000)`,
        [DIST_A],
      ),
    ).rejects.toMatchObject({ code: '23505' });
  });
});
