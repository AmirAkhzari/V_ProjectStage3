import { Writable } from 'node:stream';
import type pg from 'pg';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp, type App } from '../../src/app.js';
import type { AccessTokenVerifier } from '../../src/platform/auth/jwt.js';
import { testConfig } from '../helpers/config.js';
import { allowAllSessionAuthority } from '../helpers/sessionAuthority.js';
import {
  mapOrderRows,
  parseNonNegativeSafeInt,
} from '../../src/modules/ordering/application/getMyOrders.js';
import { ORDER_STATUSES, toClientStatus } from '../../src/modules/ordering/domain/orderStatus.js';
import { appOrdersResponseSchema } from '../../src/modules/ordering/http/app.routes.js';
import {
  listShopkeeperOrderItems,
  listShopkeeperOrders,
  type ShopkeeperOrderItemRow,
  type ShopkeeperOrderRow,
} from '../../src/modules/ordering/infra/repositories/appOrdersRepository.js';

const [ORD_1, ITEM_1, DIST_1, SHOP_1] = [
  '11111111-1111-4000-8000-000000000001',
  '22222222-2222-4000-8000-000000000001',
  '33333333-3333-4000-8000-000000000001',
  '44444444-4444-4000-8000-000000000001',
] as const;

// Verbatim logic copied from Client-App-FrontEnd/src/services/httpApi.ts L57-72 & L478-479
function toClientOrder(row: Record<string, unknown>) {
  const items = (Array.isArray(row['items']) ? row['items'] : []) as unknown[];
  const rawStatus = row['status'];
  const status =
    (row['clientStatus'] as 'current' | 'delivered' | 'cancelled' | undefined) ??
    (rawStatus === 'delivered' || rawStatus === 'cancelled' ? rawStatus : 'current');
  return {
    id: String(row['id']),
    number: String(row['number'] ?? ''),
    status,
    createdAt: String(row['createdAt'] ?? new Date().toISOString()),
    deliveryDate:
      [row['deliveryDate'], row['deliverySlot']].filter(Boolean).join('، ') ||
      String(row['deliveryDate'] ?? ''),
    total: Number(row['total'] ?? 0),
    discount: Number(row['discount'] ?? 0),
    distributorId: String(row['distributorId'] ?? ''),
    distributorName: String(row['distributorName'] ?? ''),
    addressLabel: String(row['addressLabel'] ?? ''),
    items,
  };
}
const mapClientGetOrders = (rows: Record<string, unknown>[]) => rows.map(toClientOrder);

const orderRow = (ov: Partial<ShopkeeperOrderRow> = {}): ShopkeeperOrderRow => ({
  id: ORD_1,
  number: 'ORD-100',
  status: 'awaiting_payment',
  created_at: new Date('2026-12-14T01:00:00.000Z'),
  delivery_date: '2026-12-15',
  delivery_slot: '10:00-12:00',
  subtotal: '300000',
  discount: '50000',
  delivery_fee: '0',
  total: '250000',
  distributor_id: DIST_1,
  distributor_name: 'پخش تست',
  address_label: 'تهران، آزادی',
  ...ov,
});

const itemRow = (ov: Partial<ShopkeeperOrderItemRow> = {}): ShopkeeperOrderItemRow => ({
  id: ITEM_1,
  order_id: ORD_1,
  name: 'چای',
  unit_price: '125000',
  image_url: 'https://cdn.example.com/tea.png',
  units_per_carton: 12,
  qty: 2,
  ...ov,
});

const verifier: AccessTokenVerifier = {
  verify: (t) =>
    t === 'tok'
      ? Promise.resolve({ sub: SHOP_1, typ: 'shopkeeper' as const, sid: 'sid-1', sv: 0 })
      : Promise.reject(new Error('bad token')),
};
const authority = allowAllSessionAuthority('shopkeeper', { accountId: SHOP_1 });

describe('A31 unit: status mapping, strict schema, repository SQL, and client parity', () => {
  const apps: App[] = [];
  afterEach(async () => {
    while (apps.length) await apps.pop()!.close();
  });

  it('projects all 7 OrderStatus values in toClientStatus and guards non-negative safe integers', () => {
    const expMap: Record<(typeof ORDER_STATUSES)[number], string> = {
      awaiting_payment: 'current',
      pending: 'current',
      confirmed: 'current',
      packing: 'current',
      shipped: 'current',
      delivered: 'delivered',
      cancelled: 'cancelled',
    };
    for (const s of ORDER_STATUSES) expect(toClientStatus(s), s).toBe(expMap[s]);
    expect(parseNonNegativeSafeInt(0)).toBe(0);
    expect(parseNonNegativeSafeInt('250000')).toBe(250_000);
    for (const bad of [-1, '-5', 1.5, 'abc', Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => parseNonNegativeSafeInt(bad)).toThrow();
    }
  });

  it('enforces bare array .strict() schema, exact keys, and rejects string money / wrapped objects', () => {
    const mapped = mapOrderRows([orderRow()], [itemRow({ image_url: 'javascript:alert(1)' })]);
    expect(appOrdersResponseSchema.safeParse(mapped).success).toBe(true);
    expect(mapped[0]!.items[0]!.img).toBe('');
    expect(appOrdersResponseSchema.safeParse({ orders: mapped }).success).toBe(false);
    expect(appOrdersResponseSchema.safeParse({ data: mapped }).success).toBe(false);
    const o = mapped[0]!;
    const bads = [
      { ...o, total: '250000' },
      { ...o, deliveryCode: '123456' },
      { ...o, shopkeeperId: SHOP_1 },
      { ...o, shop_id: SHOP_1 },
      { ...o, items: [{ ...o.items[0]!, price: '125000' }] },
      { ...o, items: [{ ...o.items[0]!, offer_id: ORD_1 }] },
    ];
    for (const b of bads) expect(appOrdersResponseSchema.safeParse([b]).success).toBe(false);
  });

  it('locks A31 repository SQL contract (explicit columns, owner WHERE, order, cap 101)', async () => {
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const client = {
      query: async (sql: string, params: unknown[]) => (calls.push({ sql, params }), { rows: [] }),
    } as unknown as pg.PoolClient;
    await listShopkeeperOrders(client, SHOP_1);
    await listShopkeeperOrderItems(client, [ORD_1]);

    const oSql = calls[0]!.sql.replace(/\s+/g, ' ');
    expect(oSql).toContain('WHERE o.shopkeeper_id = $1');
    expect(oSql).toContain('o.shopkeeper_id IS NOT NULL');
    expect(oSql).toContain('ORDER BY o.created_at DESC, o.id DESC');
    expect(oSql).toContain('LIMIT $2');
    expect(oSql).not.toMatch(
      /\*|delivery\.assignments|verification_|customers\.shops|tenancy\.distributors/,
    );
    expect(calls[0]!.params).toEqual([SHOP_1, 101]);
    expect(calls[1]!.sql).toContain('ORDER BY i.order_id ASC, i.name ASC, i.id ASC');
    expect(calls[1]!.params).toEqual([[ORD_1]]);
  });

  it('serves bare array 200 compatible with client toOrder and safe 503 log', async () => {
    let logs = '';
    const logDestination = new Writable({ write: (c, _e, cb) => ((logs += String(c)), cb()) });
    const makePool = (fail: boolean) =>
      ({
        connect: async () => ({
          query: async (sql: string) => {
            if (fail && sql.includes('ordering.orders')) {
              throw Object.assign(new Error('SECRET_SQL_ERR'), { code: '08006' });
            }
            if (sql.includes('customers.shopkeepers')) return { rows: [{ status: 'active' }] };
            if (sql.includes('ordering.orders')) return { rows: [orderRow()] };
            if (sql.includes('ordering.order_items')) return { rows: [itemRow()] };
            return { rows: [] };
          },
          release: () => undefined,
        }),
      }) as unknown as pg.Pool;

    const buildUnitApp = async (fail: boolean) => {
      const a = await buildApp({
        config: testConfig({ LOG_LEVEL: 'info' }),
        healthChecks: [],
        verifier,
        sessionAuthority: authority,
        appDb: makePool(fail),
        logDestination,
      });
      apps.push(a);
      return a.inject({
        method: 'GET',
        url: '/v1/app/me/orders',
        headers: { authorization: 'Bearer tok' },
      });
    };

    const res = await buildUnitApp(false);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.headers['cache-control']).toBe('private, no-store');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(String(res.headers['vary'] ?? '').toLowerCase()).not.toContain('authorization');
    const body = res.json() as Record<string, unknown>[];
    expect(Array.isArray(body)).toBe(true);
    const clientOrders = mapClientGetOrders(body);
    expect(clientOrders[0]).toMatchObject({
      id: ORD_1,
      status: 'current',
      total: 250_000,
      discount: 50_000,
      deliveryDate: '2026-12-15، 10:00-12:00',
    });
    expect(clientOrders[0]!.items).toHaveLength(1);
    expect(logs).not.toContain('پخش تست');
    expect(logs).not.toContain('چای');

    const r503 = await buildUnitApp(true);
    expect(r503.statusCode).toBe(503);
    expect(r503.headers['retry-after']).toBe('5');
    expect(r503.headers['cache-control']).toBe('private, no-store');
    expect(logs).not.toContain('SECRET_SQL_ERR');
    const warn = logs
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .find((e) => e['msg'] === 'A31 orders read unavailable');
    expect(warn).toMatchObject({
      operationId: 'A31',
      sub: SHOP_1,
      outcome: 'unavailable',
      pgCode: '08006',
    });
  });
});
