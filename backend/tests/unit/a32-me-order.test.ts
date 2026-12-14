import { Writable } from 'node:stream';
import type pg from 'pg';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp, type App } from '../../src/app.js';
import { readOrderId } from '../../src/modules/ordering/application/getMyOrder.js';
import { mapOrderRows } from '../../src/modules/ordering/application/getMyOrders.js';
import { appOrderSchema } from '../../src/modules/ordering/http/app.routes.js';
import {
  findShopkeeperOrderById,
  type ShopkeeperOrderItemRow,
  type ShopkeeperOrderRow,
} from '../../src/modules/ordering/infra/repositories/appOrdersRepository.js';
import type { AccessTokenVerifier } from '../../src/platform/auth/jwt.js';
import { testConfig } from '../helpers/config.js';
import { allowAllSessionAuthority } from '../helpers/sessionAuthority.js';

const ORD_HEX = '1111abcd-2222-4000-8000-0000000000a1';
const [ITEM_1, DIST_1, SHOP_1] = [
  '22222222-2222-4000-8000-000000000001',
  '33333333-3333-4000-8000-000000000001',
  '44444444-4444-4000-8000-000000000001',
] as const;

// Verbatim logic copied from Client-App-FrontEnd/src/services/httpApi.ts L57-72 & L482-489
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
const mapClientGetOrder = (row: Record<string, unknown> | null) =>
  row ? toClientOrder(row) : null;

const shippedRow: ShopkeeperOrderRow = {
  id: ORD_HEX,
  number: 'ORD-320',
  status: 'shipped',
  created_at: new Date('2026-12-14T01:00:00.000Z'),
  delivery_date: '2026-12-15',
  delivery_slot: '14:00-16:00',
  subtotal: '300000',
  discount: '50000',
  delivery_fee: '0',
  total: '250000',
  distributor_id: DIST_1,
  distributor_name: 'پخش آزمایش',
  address_label: 'تهران',
};
const shippedItem: ShopkeeperOrderItemRow = {
  id: ITEM_1,
  order_id: ORD_HEX,
  name: 'شیر',
  unit_price: '125000',
  image_url: 'https://cdn.example.com/milk.png',
  units_per_carton: 6,
  qty: 2,
};

const verifier: AccessTokenVerifier = {
  verify: (t) =>
    t === 'tok'
      ? Promise.resolve({ sub: SHOP_1, typ: 'shopkeeper' as const, sid: 'sid-1', sv: 0 })
      : Promise.reject(new Error('bad token')),
};
const authority = allowAllSessionAuthority('shopkeeper', { accountId: SHOP_1 });

describe('A32 unit: id normalisation, SQL contract, strict schema, timeout 503, and client parity', () => {
  const apps: App[] = [];
  afterEach(async () => {
    while (apps.length) await apps.pop()!.close();
  });

  it('normalises valid UUIDs to lowercase and rejects malformed ids without touching DB', () => {
    expect(readOrderId(`  ${ORD_HEX.toUpperCase()}  `)).toBe(ORD_HEX);
    for (const bad of ['not-a-uuid', '', '123', `${ORD_HEX}x`, "' OR 1=1--", null, 42]) {
      expect(readOrderId(bad)).toBeNull();
    }
  });

  it('locks A32 repository SQL contract (explicit columns, id+owner WHERE, LIMIT 1)', async () => {
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const client = {
      query: async (sql: string, params: unknown[]) => (calls.push({ sql, params }), { rows: [] }),
    } as unknown as pg.PoolClient;
    await findShopkeeperOrderById(client, SHOP_1, ORD_HEX);

    const sql = calls[0]!.sql.replace(/\s+/g, ' ');
    expect(sql).toContain('WHERE o.id = $2');
    expect(sql).toContain('o.shopkeeper_id = $1');
    expect(sql).toContain('o.shopkeeper_id IS NOT NULL');
    expect(sql).toContain('LIMIT 1');
    expect(sql).not.toMatch(
      /\*|delivery\.assignments|verification_|customers\.shops|tenancy\.distributors/,
    );
    expect(calls[0]!.params).toEqual([SHOP_1, ORD_HEX]);
  });

  it('enforces single-object .strict() schema with no deliveryCode or extra/string fields', () => {
    const [mapped] = mapOrderRows([shippedRow], [shippedItem]);
    expect(appOrderSchema.safeParse(mapped).success).toBe(true);
    expect(appOrderSchema.safeParse([mapped]).success).toBe(false);
    expect(appOrderSchema.safeParse({ order: mapped }).success).toBe(false);
    for (const bad of [
      { ...mapped, deliveryCode: '123456' },
      { ...mapped, verification_code: '123456' },
      { ...mapped, verificationCode: '123456' },
      { ...mapped, shopkeeperId: SHOP_1 },
      { ...mapped, total: '250000' },
    ]) {
      expect(appOrderSchema.safeParse(bad).success).toBe(false);
    }
  });

  it('serves shipped 200 compatible with client toOrder, avoids DB on bad id, and logs pgCode 57014 on 503', async () => {
    let logs = '';
    let connects = 0;
    const logDestination = new Writable({ write: (c, _e, cb) => ((logs += String(c)), cb()) });
    const makePool = (timeout: boolean) =>
      ({
        connect: async () => {
          connects += 1;
          return {
            query: async (sql: string) => {
              if (timeout && sql.includes('ordering.orders')) {
                throw Object.assign(new Error('SQL_TIMEOUT_SECRET SELECT *'), { code: '57014' });
              }
              if (sql.includes('customers.shopkeepers')) return { rows: [{ status: 'active' }] };
              if (sql.includes('ordering.orders')) return { rows: [shippedRow] };
              if (sql.includes('ordering.order_items')) return { rows: [shippedItem] };
              return { rows: [] };
            },
            release: () => undefined,
          };
        },
      }) as unknown as pg.Pool;

    const hitUnit = async (timeout: boolean, pathId: string) => {
      const a = await buildApp({
        config: testConfig({ LOG_LEVEL: 'info' }),
        healthChecks: [],
        verifier,
        sessionAuthority: authority,
        appDb: makePool(timeout),
        logDestination,
      });
      apps.push(a);
      return a.inject({
        method: 'GET',
        url: `/v1/app/me/orders/${pathId}`,
        headers: { authorization: 'Bearer tok' },
      });
    };

    const bad = await hitUnit(false, 'not-a-uuid');
    expect(bad.statusCode).toBe(404);
    expect(connects).toBe(0);

    const ok = await hitUnit(false, ORD_HEX.toUpperCase());
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.headers['cache-control']).toBe('private, no-store');
    expect(ok.headers['x-content-type-options']).toBe('nosniff');
    expect(String(ok.headers['vary'] ?? '').toLowerCase()).not.toContain('authorization');
    const body = ok.json() as Record<string, unknown>;
    expect(
      Object.keys(body).some((k) => k === 'deliveryCode' || k.startsWith('verification')),
    ).toBe(false);
    expect(mapClientGetOrder(body)).toMatchObject({
      id: ORD_HEX,
      status: 'current',
      total: 250_000,
      discount: 50_000,
      deliveryDate: '2026-12-15، 14:00-16:00',
    });
    expect(logs).not.toContain('پخش آزمایش');
    expect(logs).not.toContain('شیر');

    const r503 = await hitUnit(true, ORD_HEX);
    expect(r503.statusCode).toBe(503);
    expect(r503.headers['retry-after']).toBe('5');
    expect(r503.headers['cache-control']).toBe('private, no-store');
    expect(r503.json()).toMatchObject({ error: { code: 'SERVICE_UNAVAILABLE' } });
    expect(logs).not.toContain('SQL_TIMEOUT_SECRET');
    const warn = logs
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .find((e) => e['msg'] === 'A32 order read unavailable');
    expect(warn).toMatchObject({
      operationId: 'A32',
      sub: SHOP_1,
      outcome: 'unavailable',
      orderId: ORD_HEX,
      pgCode: '57014',
    });
  });
});
