import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { buildApp, type App } from '../../src/app.js';
import type { AccessTokenVerifier } from '../../src/platform/auth/jwt.js';
import type { SessionAuthority } from '../../src/platform/auth/sessionAuthority.js';
import { testConfig } from '../helpers/config.js';
import { allowAllSessionAuthority } from '../helpers/sessionAuthority.js';
import {
  attachPgTeardownGuard,
  startPostgresWithRoles,
  type StartedPostgresRoles,
} from '../helpers/containers.js';

const uuid = (prefix: string, tail: string) => `${prefix}-0000-4000-8000-0000000000${tail}`;
const [DIST_1, DIST_2, DIST_OFF, DIST_EMPTY, DIST_UNKNOWN] = ['01', 'b2', '03', '04', 'ff'].map(
  (t) => uuid('01000000', t),
) as [string, string, string, string, string];
const [SHOP_A, SHOP_B, SHOP_NULL, SHOP_D, SHOP_PRO, SHOP_LAPSED, SHOP_MISSING] = [
  '0a',
  '0b',
  '0c',
  '0d',
  '0e',
  '0f',
  'ff',
].map((t) => uuid('02000000', t)) as [string, string, string, string, string, string, string];
const [CAT_DRINKS, CAT_TEA] = [uuid('03000000', '01'), uuid('03000000', '02')];
const [OFF_TEA, OFF_ZERO, OFF_UNPUB, OFF_D1, OFF_DOFF] = ['01', '02', '03', '04', '05'].map((t) =>
  uuid('04000000', t),
) as [string, string, string, string, string];
const [PERIOD_PRO, PERIOD_LAPSED] = [uuid('05000000', '01'), uuid('05000000', '02')];

const PRINCIPALS: Record<
  string,
  [string, string, 'active' | 'inactive', ('shopkeeper' | 'staff')?]
> = {
  'tok-a': ['sid-a', SHOP_A, 'active'],
  'tok-b': ['sid-b', SHOP_B, 'active'],
  'tok-null': ['sid-null', SHOP_NULL, 'active'],
  'tok-d': ['sid-d', SHOP_D, 'active'],
  'tok-pro': ['sid-pro', SHOP_PRO, 'active'],
  'tok-lapsed': ['sid-lapsed', SHOP_LAPSED, 'active'],
  'tok-missing': ['sid-missing', SHOP_MISSING, 'active'],
  'tok-inactive': ['sid-inactive', SHOP_A, 'inactive'],
  'tok-staff': ['sid-staff', SHOP_A, 'active', 'staff'],
  'tok-admin-draft': ['sid-admin-draft', SHOP_A, 'active', 'staff'],
};

const verifier: AccessTokenVerifier = {
  verify: async (token) => {
    const p = PRINCIPALS[token];
    if (!p) throw new Error('unknown token');
    return { sub: p[1], typ: p[3] ?? 'shopkeeper', sid: p[0], sv: 0 };
  },
};

const authority: SessionAuthority = {
  ...allowAllSessionAuthority(),
  check: async (sid) => {
    for (const [pSid, accountId, accountStatus, typ] of Object.values(PRINCIPALS)) {
      if (pSid !== sid) continue;
      const base = await allowAllSessionAuthority(typ ?? 'shopkeeper', {
        accountId,
        ...(pSid === 'sid-admin-draft'
          ? { permissions: ['products.manage'], distributorId: DIST_EMPTY }
          : {}),
      }).check(sid);
      if (base.status === 'active') {
        return {
          status: accountStatus,
          row: { ...base.row, familyId: `family-${pSid}`, accountStatus },
        };
      }
    }
    return { status: 'revoked' as const, reason: 'missing' };
  },
};

function expectRes(
  res: { statusCode: number; body: string; headers: Record<string, unknown> },
  status: number,
) {
  expect(res.statusCode, res.body).toBe(status);
  expect(res.headers['cache-control']).toBe('private, no-store');
  expect(res.headers['x-content-type-options']).toBe('nosniff');
  expect(Boolean(res.headers['x-request-id'])).toBe(true);
}

describe('A19 GET /v1/app/distributors/{id}/catalog', () => {
  let pgRoles: StartedPostgresRoles;
  let appPool: pg.Pool;
  let ownerPool: pg.Pool;
  let app: App;

  beforeAll(async () => {
    pgRoles = await startPostgresWithRoles();
    appPool = new pg.Pool({ connectionString: pgRoles.appUrl, max: 4 });
    ownerPool = new pg.Pool({ connectionString: pgRoles.ownerUrl, max: 2 });
    attachPgTeardownGuard(appPool);
    attachPgTeardownGuard(ownerPool);

    await ownerPool.query(
      `INSERT INTO tenancy.distributors (id, name, status, created_at)
       VALUES ($1, 'Apex', 'active', now()), ($2, 'Boron', 'active', now()),
              ($3, 'Closed', 'inactive', now()), ($4, 'EmptyDist', 'active', now())`,
      [DIST_1, DIST_2, DIST_OFF, DIST_EMPTY],
    );
    await ownerPool.query(
      `INSERT INTO customers.shopkeepers
         (id, account_id, phone, name, primary_distributor_id, status, created_at)
       VALUES ($1, $1, '09120000001', 'Shop A', $4, 'active', now()),
              ($2, $2, '09120000002', 'Shop B', $5, 'active', now()),
              ($3, $3, '09120000003', 'Shop Null', NULL, 'active', now()),
              ($6, $6, '09120000004', 'Shop D', $4, 'blocked', now()),
              ($7, $7, '09120000005', 'Shop Pro', $4, 'active', now()),
              ($8, $8, '09120000006', 'Shop Lapsed', $4, 'active', now())`,
      [SHOP_A, SHOP_B, SHOP_NULL, DIST_2, DIST_OFF, SHOP_D, SHOP_PRO, SHOP_LAPSED],
    );
    await ownerPool.query(
      `INSERT INTO membership.subscriptions
         (id, shopkeeper_id, plan, amount, starts_at, expires_at, created_at)
       VALUES ($1, $3, 'pro', 1490000, now() - interval '1 day', now() + interval '29 days', now()),
              ($2, $4, 'pro', 1490000, now() - interval '60 days', now() - interval '30 days', now() - interval '60 days')`,
      [PERIOD_PRO, PERIOD_LAPSED, SHOP_PRO, SHOP_LAPSED],
    );
    await ownerPool.query(
      `INSERT INTO catalog.categories (id, name, slug, sort) VALUES ($1, 'نوشیدنی', 'drinks', 1), ($2, 'چای و دمنوش', 'tea', 2)`,
      [CAT_DRINKS, CAT_TEA],
    );
    await ownerPool.query(
      `INSERT INTO catalog.distributor_products
         (id, distributor_id, product_id, barcode, name, brand, size, category_id, sub_category,
          sku, image_url, price_per_case, compare_at_price, stock_in_cases, min_order_qty,
          units_per_case, available, is_published)
       VALUES
         ($1, $6, gen_random_uuid(), '111', 'چای سیاه', 'Ahmad', '500g', $10, 'چای کیسه',
          'SKU-TEA', 'https://cdn.example.com/tea.jpg', 200000, 250000, 5, 1, 12, true, true),
         ($2, $6, gen_random_uuid(), '222', 'نوشابه صفر', 'Zamzam', '1L', $9, NULL,
          'SKU-COLA', 'javascript:alert(1)', 150000, NULL, 0, 2, 6, true, true),
         ($3, $6, NULL, NULL, 'مخفی', 'Brand', '1kg', $9, NULL,
          'SKU-HIDE', '/img/hide.png', 100000, NULL, 10, 1, 4, true, false),
         ($4, $7, gen_random_uuid(), '333', 'آب معدنی', 'Damavand', '1.5L', $9, NULL,
          'SKU-WATER', '/img/water.png', 90000, NULL, 20, 1, 6, true, true),
         ($5, $8, NULL, NULL, 'آفر غیرفعال', 'Closed', '1kg', $9, NULL,
          'SKU-OFF', NULL, 50000, NULL, 3, 1, 1, true, true)`,
      [
        OFF_TEA,
        OFF_ZERO,
        OFF_UNPUB,
        OFF_D1,
        OFF_DOFF,
        DIST_2,
        DIST_1,
        DIST_OFF,
        CAT_DRINKS,
        CAT_TEA,
      ],
    );
    app = await buildApp({
      config: testConfig(),
      healthChecks: [],
      verifier,
      sessionAuthority: authority,
      appDb: appPool,
    });
  }, 120_000);

  afterAll(() =>
    Promise.all([app?.close(), appPool?.end(), ownerPool?.end(), pgRoles?.postgres.stop()]),
  );

  const getCatalog = (
    token: string | null,
    id: string,
    extraHeaders?: Record<string, string>,
    qs = '',
  ) =>
    app.inject({
      method: 'GET',
      url: `/v1/app/distributors/${id}/catalog${qs}`,
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(extraHeaders ?? {}) },
    });

  it('allows Free shopkeeper on primary distributor with exact allowlisted shape & order', async () => {
    const res = await getCatalog('tok-a', DIST_2);
    expectRes(res, 200);
    const body = res.json() as { categories: string[]; products: Array<Record<string, unknown>> };
    const baseKeys =
      'available brand category id img minOrderQty name price size sku subCategory unitsPerCarton';
    expect(body.categories).toEqual(['نوشیدنی', 'چای و دمنوش']);
    expect(body.products.map((p) => Object.keys(p).sort())).toEqual([
      baseKeys.split(' '),
      `${baseKeys} disc original`.split(' ').sort(),
    ]);
    expect(body.products[0]).toMatchObject({
      id: OFF_ZERO,
      img: '',
      price: 150_000,
      category: 'نوشیدنی',
      subCategory: 'نوشیدنی',
      available: false,
    });
    expect(body.products[1]).toMatchObject({
      id: OFF_TEA,
      img: 'https://cdn.example.com/tea.jpg',
      price: 200_000,
      original: 250_000,
      disc: 20,
      available: true,
    });
    for (const p of body.products) expect(Object.hasOwn(p, 'lastOrder')).toBe(false);
    const upper = await getCatalog('tok-a', DIST_2.toUpperCase());
    expectRes(upper, 200);
    expect(upper.body).toBe(res.body);
  });

  it('never exposes master or stock drafts to customers, even after edits', async () => {
    const product = uuid('06000000', '01');
    await ownerPool.query(
      `INSERT INTO catalog.products
        (id, owner_distributor_id, name, brand, sku, category, sub_category, size, image_url, price, units_per_case, min_order_qty)
       VALUES ($1, $2, 'Draft', 'Brand', 'DRAFT-1', 'Draft category', 'Draft', '1kg', '/draft.png', 1000, 1, 1)`,
      [product, DIST_EMPTY],
    );
    await ownerPool.query(
      `INSERT INTO catalog.stock_drafts (distributor_id, product_id, available, cartons_left, price_override)
       VALUES ($1, $2, true, 20, 1200)`,
      [DIST_EMPTY, product],
    );
    const before = await getCatalog('tok-pro', DIST_EMPTY);
    expectRes(before, 200);
    expect(before.json()).toEqual({ products: [], categories: [] });
    await ownerPool.query(
      'UPDATE catalog.products SET price = 2000, revision = revision + 1 WHERE id = $1',
      [product],
    );
    await ownerPool.query(
      'UPDATE catalog.stock_drafts SET cartons_left = 50, revision = revision + 1 WHERE distributor_id = $1 AND product_id = $2',
      [DIST_EMPTY, product],
    );
    const after = await getCatalog('tok-pro', DIST_EMPTY);
    expectRes(after, 200);
    expect(after.json()).toEqual({ products: [], categories: [] });
    expect((await getCatalog('tok-a', DIST_EMPTY)).statusCode).toBe(403);
  });

  it('keeps a live offer unchanged when its master draft is deactivated', async () => {
    const product = uuid('06000000', '02');
    const offer = uuid('04000000', '06');
    await ownerPool.query(
      `INSERT INTO catalog.products
       (id, owner_distributor_id, name, brand, sku, category, sub_category, size, image_url, price, units_per_case, min_order_qty)
       VALUES ($1, $2, 'Live draft', 'Brand', 'LIVE-1', 'Drinks', 'Tea', '1kg', '/draft.png', 1000, 1, 1)`,
      [product, DIST_EMPTY],
    );
    await ownerPool.query(
      `INSERT INTO catalog.distributor_products
       (id, distributor_id, product_id, name, price_per_case, stock_in_cases, available, is_published)
       VALUES ($1, $2, $3, 'Live offer', 1200, 5, true, true)`,
      [offer, DIST_EMPTY, product],
    );
    try {
      const before = await getCatalog('tok-pro', DIST_EMPTY);
      expectRes(before, 200);
      expect(before.json().products).toHaveLength(1);
      expect(before.json().products[0]).toMatchObject({
        id: offer,
        name: 'Live offer',
        price: 1200,
      });
      const update = await app.inject({
        method: 'PUT',
        url: `/v1/admin/products/${product}`,
        headers: { authorization: 'Bearer tok-admin-draft' },
        payload: {
          revision: 1,
          name: 'Changed draft',
          brand: 'Brand',
          sku: 'LIVE-1',
          category: 'Drinks',
          subCategory: 'Tea',
          size: '1kg',
          img: '/draft.png',
          price: 2000,
          unitsPerCarton: 1,
          minOrderQty: 1,
          active: false,
        },
      });
      expect(update.statusCode, update.body).toBe(200);
      expect(update.json()).toMatchObject({ active: false, revision: 2 });
      const after = await getCatalog('tok-pro', DIST_EMPTY);
      expectRes(after, 200);
      expect(after.json()).toEqual(before.json());
      expect((await getCatalog('tok-a', DIST_EMPTY)).statusCode).toBe(403);
    } finally {
      await ownerPool.query('DELETE FROM catalog.distributor_products WHERE id = $1', [offer]);
      await ownerPool.query('DELETE FROM catalog.products WHERE id = $1', [product]);
    }
  });

  it('returns 403 MARKETPLACE_REQUIRES_PRO for Free on non-primary, unknown, inactive, or null primary', async () => {
    const cases = [
      ['tok-a', DIST_1],
      ['tok-a', DIST_UNKNOWN],
      ['tok-a', DIST_OFF],
      ['tok-null', DIST_1],
      ['tok-lapsed', DIST_1],
    ] as const;
    for (const [tok, dist] of cases) {
      const res = await getCatalog(tok, dist);
      expectRes(res, 403);
      expect(res.json()).toEqual({
        error: { code: 'MARKETPLACE_REQUIRES_PRO', message: 'Marketplace requires the pro plan' },
      });
    }
  });

  it('opens all active distributors to Pro, allows empty catalogs, and enforces A18 gating on lapsed Pro', async () => {
    const d1 = await getCatalog('tok-pro', DIST_1);
    expectRes(d1, 200);
    const d1Body = d1.json() as { categories: string[]; products: Array<Record<string, unknown>> };
    expect(d1Body.categories).toEqual(['نوشیدنی']);
    expect(d1Body.products).toHaveLength(1);
    expect(d1Body.products[0]).toMatchObject({
      id: OFF_D1,
      img: '/img/water.png',
      price: 90_000,
      available: true,
    });
    expect(Object.hasOwn(d1Body.products[0]!, 'lastOrder')).toBe(false);
    const empty = await getCatalog('tok-pro', DIST_EMPTY);
    expect(empty.statusCode).toBe(200);
    expect(empty.json()).toEqual({ products: [], categories: [] });
    expect((await getCatalog('tok-lapsed', DIST_2)).statusCode).toBe(200);
  });

  it('returns uniform byte-identical 404 for non-uuid, inactive distributor with published offers, blocked & missing shop', async () => {
    const responses: string[] = [];
    const pairs = [
      ['tok-a', 'd1'],
      ['tok-b', DIST_OFF],
      ['tok-pro', DIST_OFF],
      ['tok-pro', DIST_UNKNOWN],
      ['tok-d', DIST_2],
      ['tok-missing', DIST_2],
    ] as const;
    for (const [tok, dist] of pairs) {
      const a19 = await getCatalog(tok, dist);
      const a18 = await app.inject({
        method: 'GET',
        url: `/v1/app/distributors/${dist}`,
        headers: { authorization: `Bearer ${tok}` },
      });
      expectRes(a19, 404);
      expect(a19.body).toBe(a18.body);
      responses.push(a19.body);
    }
    expect(new Set(responses).size).toBe(1);
  });

  it('A19A-3: RLS fails closed with 0 rows and no error on invalid/mismatched catalog_scope or primary_distributor_id', async () => {
    const cases: Array<[string, string, string?]> = [
      ['primary', ''],
      ['primary', 'not-a-uuid'],
      ['', DIST_2],
      ['ALL', DIST_2],
      ['x', DIST_2],
      ['primary', DIST_2, DIST_1],
    ];
    for (const [scope, primary, targetDist] of cases) {
      const c = await appPool.connect();
      try {
        await c.query('BEGIN');
        const gucs = [
          'app.shopkeeper_id',
          SHOP_A,
          'app.catalog_scope',
          scope,
          'app.primary_distributor_id',
          primary,
        ];
        await c.query(
          'SELECT set_config($1, $2, true), set_config($3, $4, true), set_config($5, $6, true)',
          gucs,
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

  it('isolates shopkeeper entitlements from pool reuse/spoofing and enforces 401 and 503 fail-closed', async () => {
    const spoofed = await getCatalog(
      'tok-a',
      DIST_1,
      { 'x-shopkeeper-id': SHOP_PRO },
      `?shopkeeperId=${SHOP_PRO}`,
    );
    expectRes(spoofed, 400);
    expect((await getCatalog('tok-a', DIST_1)).statusCode).toBe(403);
    expect((await getCatalog('tok-pro', DIST_1)).statusCode).toBe(200);
    expect((await getCatalog('tok-a', DIST_1)).statusCode).toBe(403);

    const authCases = [
      [null, 'UNAUTHENTICATED'],
      ['tok-inactive', 'SESSION_REVOKED'],
      ['tok-staff', 'TOKEN_TYPE_MISMATCH'],
    ] as const;
    for (const [tok, code] of authCases) {
      const res = await getCatalog(tok, DIST_2);
      expectRes(res, 401);
      expect(res.json()).toMatchObject({ error: { code } });
    }

    const noDb = await buildApp({
      config: testConfig(),
      healthChecks: [],
      verifier,
      sessionAuthority: authority,
    });
    try {
      const res = await noDb.inject({
        method: 'GET',
        url: `/v1/app/distributors/${DIST_2}/catalog`,
        headers: { authorization: 'Bearer tok-a' },
      });
      expectRes(res, 503);
      expect(res.headers['retry-after']).toBe('5');
      expect(res.json()).toMatchObject({ error: { code: 'SERVICE_UNAVAILABLE' } });
    } finally {
      await noDb.close();
    }
  });
});
