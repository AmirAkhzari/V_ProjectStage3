import { Writable } from 'node:stream';
import type pg from 'pg';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp, type App } from '../../src/app.js';
import type { AccessTokenVerifier } from '../../src/platform/auth/jwt.js';
import { allowAllSessionAuthority } from '../helpers/sessionAuthority.js';
import { testConfig } from '../helpers/config.js';
import {
  getAppCatalog,
  mapOfferRowsToCatalog,
  readCatalogDistributorId,
  type MembershipEntitlementReader,
} from '../../src/modules/catalog/application/getAppCatalog.js';
import type { CatalogOfferRow } from '../../src/modules/catalog/infra/repositories/appCatalogRepository.js';
import { appCatalogResponseSchema } from '../../src/modules/catalog/http/app.routes.js';

const [DIST_1, DIST_2, SHOP_ID, OFFER_1, OFFER_2] = [
  '01000000-0000-4000-8000-000000000001',
  '01000000-0000-4000-8000-000000000002',
  '02000000-0000-4000-8000-00000000000a',
  '03000000-0000-4000-8000-000000000001',
  '03000000-0000-4000-8000-000000000002',
] as const;

// Verbatim logic copied from Client-App-FrontEnd/src/services/httpApi.ts L74-114 & L359-366
function readCategory(row: Record<string, unknown>): string {
  const raw = row['category'] ?? row['categoryName'] ?? row['categoryId'];
  if (raw && typeof raw === 'object') {
    const v = raw as Record<string, unknown>;
    return String(v['name'] ?? v['label'] ?? v['slug'] ?? v['id'] ?? '');
  }
  return String(raw ?? '');
}
function readCatalogCategories(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((item) => {
      if (typeof item === 'string') return item;
      if (item && typeof item === 'object') {
        const v = item as Record<string, unknown>;
        return String(v['name'] ?? v['label'] ?? v['slug'] ?? v['id'] ?? '');
      }
      return '';
    })
    .filter(Boolean);
}
function toProduct(row: Record<string, unknown>) {
  const category = readCategory(row);
  const numOpt = (v: unknown) => (v !== null && v !== undefined ? Number(v) : undefined);
  return {
    id: String(row['id']),
    name: String(row['name'] ?? ''),
    size: String(row['size'] ?? ''),
    price: Number(row['price'] ?? 0),
    original: numOpt(row['original']),
    disc: numOpt(row['disc']),
    img: String(row['img'] ?? ''),
    brand: String(row['brand'] ?? ''),
    category,
    subCategory: String(row['subCategory'] ?? category),
    sku: String(row['sku'] ?? ''),
    unitsPerCarton: Number(row['unitsPerCarton'] ?? 1),
    minOrderQty: Number(row['minOrderQty'] ?? 1),
    lastOrder: row['lastOrder'],
    available: row['available'] as boolean | undefined,
  };
}
function mapClientGetCatalog(row: { products: Record<string, unknown>[]; categories?: unknown[] }) {
  const products = (row.products ?? []).map(toProduct);
  const fromApi = readCatalogCategories(row.categories);
  const fromProducts = [...new Set(products.map((p) => p.category).filter(Boolean))];
  return {
    products,
    categories: fromApi.length ? [...new Set([...fromApi, ...fromProducts])] : fromProducts,
  };
}

const makeOffer = (overrides: Partial<CatalogOfferRow> = {}): CatalogOfferRow => ({
  id: OFFER_1,
  name: 'نوشابه خانواده',
  size: '1.5L',
  image_url: 'https://cdn.example.com/cola.png',
  brand: 'Zamzam',
  sku: 'SKU-1',
  price_per_case: '250000',
  compare_at_price: null,
  stock_in_cases: 12,
  min_order_qty: 2,
  units_per_case: 6,
  available: true,
  sub_category: null,
  category_name: 'نوشیدنی',
  category_sort: 1,
  ...overrides,
});

const verifier: AccessTokenVerifier = {
  verify: (t) =>
    t === 'shop-tok'
      ? Promise.resolve({ sub: SHOP_ID, typ: 'shopkeeper' as const, sid: 'sid-1', sv: 0 })
      : Promise.reject(new Error('bad token')),
};
const authority = allowAllSessionAuthority('shopkeeper', { accountId: SHOP_ID });

const makeMockPool = (mode: 'ok' | 'fail'): pg.Pool =>
  ({
    connect: async () => ({
      query: async (sql: string) => {
        if (mode === 'fail' && sql.includes('set_config')) {
          throw Object.assign(new Error('SECRET_SQL_INTERNAL_DETAILS'), { code: '08006' });
        }
        if (sql.includes('customers.shopkeepers')) {
          return { rows: [{ status: 'active', primary_distributor_id: DIST_1 }] };
        }
        if (sql.includes('tenancy.distributors')) return { rows: [{ id: DIST_1 }] };
        if (sql.includes('catalog.distributor_products')) {
          return { rows: [makeOffer({ compare_at_price: '312500' })] };
        }
        return { rows: [] };
      },
      release: () => undefined,
    }),
  }) as unknown as pg.Pool;

describe('A19 unit: schema, mapping, decision order, logging, and client compatibility', () => {
  const apps: App[] = [];
  afterEach(async () => {
    while (apps.length) await apps.pop()!.close();
  });

  it('rejects extra keys, wrapper objects, string prices, and null optional keys in strict schema', () => {
    const valid = mapOfferRowsToCatalog([makeOffer({ compare_at_price: '312500' })]);
    expect(appCatalogResponseSchema.safeParse(valid).success).toBe(true);
    expect(appCatalogResponseSchema.safeParse({ data: valid }).success).toBe(false);
    expect(appCatalogResponseSchema.safeParse({ ...valid, total: 1 }).success).toBe(false);
    const p = valid.products[0]!;
    for (const bad of [
      { ...p, price: '250000' },
      { ...p, original: null },
      ...['stock_in_cases', 'barcode', 'product_id', 'is_published', 'lastOrder'].map((k) => ({
        ...p,
        [k]: 1,
      })),
    ]) {
      expect(
        appCatalogResponseSchema.safeParse({ products: [bad], categories: valid.categories })
          .success,
      ).toBe(false);
    }
  });

  it('maps bigint prices, omits optional keys, computes rounded disc, and sanitizes img URLs', () => {
    const out = mapOfferRowsToCatalog([
      makeOffer({
        id: OFFER_1,
        price_per_case: '250000',
        compare_at_price: '312500',
        image_url: 'javascript:alert(1)',
      }),
      makeOffer({
        id: OFFER_2,
        name: 'چای',
        price_per_case: '200000',
        image_url: '/img/tea.png',
        stock_in_cases: 0,
        category_name: 'چای و دمنوش',
        sub_category: 'چای سیاه',
      }),
    ]);
    const [p1, p2] = out.products;
    expect(p1).toMatchObject({
      id: OFFER_1,
      img: '',
      price: 250_000,
      original: 312_500,
      disc: 20,
      category: 'نوشیدنی',
      subCategory: 'نوشیدنی',
      available: true,
    });
    expect(Object.keys(p1!).sort()).toEqual(
      'available brand category disc id img minOrderQty name original price size sku subCategory unitsPerCarton'.split(
        ' ',
      ),
    );
    expect(p2!.img).toBe('/img/tea.png');
    expect(p2!.available).toBe(false);
    expect('original' in p2! || 'disc' in p2!).toBe(false);
    for (const prod of out.products) expect(Object.hasOwn(prod, 'lastOrder')).toBe(false);
    expect(out.categories).toEqual(['نوشیدنی', 'چای و دمنوش']);
  });

  it('normalizes UUIDs and gates free non-primary before touching pool (A18 parity)', async () => {
    expect(readCatalogDistributorId(` ${DIST_1.toUpperCase()} `)).toBe(DIST_1);
    for (const bad of ['', 'd1', 'not-a-uuid', `${DIST_1}x`, null]) {
      expect(readCatalogDistributorId(bad)).toBeNull();
    }
    let poolTouched = false;
    const unusedPool = {
      connect: () => ((poolTouched = true), Promise.reject(new Error('nope'))),
    } as unknown as pg.Pool;
    const ent = {
      plan: 'free' as const,
      primaryDistributorId: DIST_1,
      subscriptionExpiresAt: null,
    };
    const freeMembership: MembershipEntitlementReader = { getEntitlement: async () => ent };
    const tenant = { subjectType: 'shopkeeper' as const, shopkeeperId: SHOP_ID };
    await expect(getAppCatalog(unusedPool, freeMembership, tenant, DIST_2)).rejects.toMatchObject({
      statusCode: 403,
      code: 'MARKETPLACE_REQUIRES_PRO',
    });
    expect(poolTouched).toBe(false);
  });

  it('serves A19 200 compatible with client httpApi mapping, 404 for non-uuid, and safe 503 log', async () => {
    let rawLogs = '';
    const logStream = new Writable({ write: (c, _e, cb) => ((rawLogs += String(c)), cb()) });
    const makeApp = async (mode: 'ok' | 'fail') => {
      const a = await buildApp({
        config: testConfig({ LOG_LEVEL: 'info' }),
        healthChecks: [],
        verifier,
        sessionAuthority: authority,
        appDb: makeMockPool(mode),
        logDestination: logStream,
      });
      apps.push(a);
      return a;
    };
    const hit = (a: App, id: string) =>
      a.inject({
        method: 'GET',
        url: `/v1/app/distributors/${id}/catalog`,
        headers: { authorization: 'Bearer shop-tok' },
      });

    const appOk = await makeApp('ok');
    const res200 = await hit(appOk, DIST_1);
    expect(res200.statusCode, res200.body).toBe(200);
    expect(res200.headers['cache-control']).toBe('private, no-store');
    const c = mapClientGetCatalog(
      res200.json() as { products: Record<string, unknown>[]; categories: unknown[] },
    );
    expect(c.products[0]).toMatchObject({
      id: OFFER_1,
      category: 'نوشیدنی',
      price: 250_000,
      original: 312_500,
      disc: 20,
    });
    expect(c.categories).toEqual(['نوشیدنی']);

    const res404 = await hit(appOk, 'd1');
    expect(res404.statusCode).toBe(404);
    expect(res404.headers['cache-control']).toBe('private, no-store');
    expect(res404.json()).toEqual({ error: { code: 'NOT_FOUND', message: 'Resource not found' } });

    const res503 = await hit(await makeApp('fail'), DIST_1);
    expect(res503.statusCode).toBe(503);
    expect(res503.headers['retry-after']).toBe('5');
    expect(res503.headers['cache-control']).toBe('private, no-store');
    expect(rawLogs).not.toContain('SECRET_SQL_INTERNAL_DETAILS');
    const warn = rawLogs
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .find((e) => e['msg'] === 'A19 catalog read unavailable');
    expect(warn).toMatchObject({
      operationId: 'A19',
      sub: SHOP_ID,
      outcome: 'unavailable',
      pgCode: '08006',
    });
    expect(warn?.['errName']).toBe('Error');
    expect(warn?.['distributorId']).toBe(DIST_1);
    expect(warn?.['count']).toBe(0);
  });
});
