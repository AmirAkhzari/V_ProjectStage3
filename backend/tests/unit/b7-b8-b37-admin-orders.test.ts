import { afterEach, describe, expect, it } from 'vitest';
import { buildApp, type App } from '../../src/app.js';
import type { DriverAuthRuntime } from '../../src/modules/identity/application/driverAuth.js';
import { parseAdminOrderFilters } from '../../src/modules/ordering/application/listAdminOrders.js';
import type { AccessTokenVerifier } from '../../src/platform/auth/jwt.js';
import { testConfig } from '../helpers/config.js';
import { fakeTenantPool } from '../helpers/fakeTenantPool.js';
import { allowAllSessionAuthority } from '../helpers/sessionAuthority.js';

const [DIST_A, STAFF_A, DRIVER_A, SHOP_A, SHOPKEEPER_A, ORDER_A, ORDER_B, DELIV_A, ITEM_A] = [
  '11000000-0000-4000-8000-0000000000d1',
  '11000000-0000-4000-8000-0000000000a1',
  '11000000-0000-4000-8000-0000000000c1',
  '11000000-0000-4000-8000-0000000000e1',
  '11000000-0000-4000-8000-0000000000e2',
  '11000000-0000-4000-8000-0000000000b1',
  '11000000-0000-4000-8000-0000000000b2',
  '11000000-0000-4000-8000-0000000000f1',
  '11000000-0000-4000-8000-000000000091',
] as const;

const verifier: AccessTokenVerifier = {
  verify: (token) =>
    token === 'staff-tok'
      ? Promise.resolve({ sub: STAFF_A, typ: 'staff' as const, sid: 'sid-a', sv: 0 })
      : Promise.reject(new Error('bad token')),
};

function makeIdentityPool() {
  return fakeTenantPool((sql, params) => {
    if (sql.includes('FROM identity.accounts a') && sql.includes('ANY($1::uuid[])')) {
      const ids = (params?.[0] as string[]) ?? [];
      return { rows: ids.map((id) => ({ id, username_norm: 'driver.a' })) };
    }
    return { rows: [] };
  }).pool;
}

describe('B7/B8/B37 unit: filter parsing, batched hydration, permissions, and 404 guards', () => {
  const apps: App[] = [];
  afterEach(async () => {
    while (apps.length) await apps.pop()!.close();
  });

  it('parses and validates B7 order query filters', () => {
    expect(
      parseAdminOrderFilters({
        q: ' 1001 ',
        status: 'packing',
        distributorId: DIST_A.toUpperCase(),
        city: 'تهران',
        from: '2026-12-01T00:00:00.000Z',
        driver: 'unassigned',
      }),
    ).toMatchObject({
      q: '1001',
      status: 'packing',
      distributorId: DIST_A,
      city: 'تهران',
      driver: 'unassigned',
    });

    expect(parseAdminOrderFilters({ status: 'all', driver: 'all' })).toEqual({
      q: null,
      status: null,
      distributorId: null,
      city: null,
      from: null,
      to: null,
      driver: null,
    });

    expect(() => parseAdminOrderFilters({ status: 'bogus' })).toThrow();
    expect(() => parseAdminOrderFilters({ distributorId: 'not-a-uuid' })).toThrow();
    expect(() => parseAdminOrderFilters({ from: 'not-a-date' })).toThrow();
    expect(() => parseAdminOrderFilters({ driver: 'invalid-driver' })).toThrow();
  });

  it('hydrates B7 list, B8 detail, and B37 retailer orders with batched queries and real totals', async () => {
    let seenParams: readonly unknown[] | undefined;
    const pool = fakeTenantPool((sql, params) => {
      if (sql.includes('FROM ordering.orders o') && sql.includes('LIMIT $10')) {
        seenParams = params;
        const rows = [
          {
            id: ORDER_A,
            number: 'ORD-2001',
            status: 'shipped',
            created_at: new Date('2026-12-16T08:00:00.000Z'),
            delivery_date: '2026-12-16',
            delivery_slot: '10:00-12:00',
            cancel_reason: null,
            subtotal: '240000',
            discount: '40000',
            delivery_fee: '0',
            total: '200000',
            address_label: 'تهران، ولیعصر',
            distributor_id: DIST_A,
            distributor_name: 'پخش البرز',
            shop_id: SHOP_A,
            shopkeeper_id: SHOPKEEPER_A,
            shop_name: 'فروشگاه بهار',
            shop_phone: '+989120001100',
            shop_city: 'تهران',
            shop_address: 'خیابان ولیعصر',
          },
          {
            id: ORDER_B,
            number: 'ORD-2002',
            status: 'pending',
            created_at: new Date('2026-12-16T07:00:00.000Z'),
            delivery_date: '2026-12-17',
            delivery_slot: '14:00-16:00',
            cancel_reason: null,
            subtotal: '100000',
            discount: '0',
            delivery_fee: '0',
            total: '100000',
            address_label: '',
            distributor_id: DIST_A,
            distributor_name: 'پخش البرز',
            shop_id: SHOP_A,
            shopkeeper_id: SHOPKEEPER_A,
            shop_name: 'فروشگاه بهار',
            shop_phone: '+989120001100',
            shop_city: 'تهران',
            shop_address: 'خیابان ولیعصر',
          },
        ];
        const first = rows[0];
        return { rows: params?.[6] ? (first ? [first] : []) : rows };
      }
      if (sql.includes('FROM ordering.orders o') && sql.includes('WHERE o.id = $1')) {
        if (params?.[0] !== ORDER_A) return { rows: [] };
        return {
          rows: [
            {
              id: ORDER_A,
              number: 'ORD-2001',
              status: 'shipped',
              created_at: new Date('2026-12-16T08:00:00.000Z'),
              delivery_date: '2026-12-16',
              delivery_slot: '10:00-12:00',
              cancel_reason: null,
              subtotal: '240000',
              discount: '40000',
              delivery_fee: '0',
              total: '200000',
              address_label: 'تهران، ولیعصر',
              distributor_id: DIST_A,
              distributor_name: 'پخش البرز',
              shop_id: SHOP_A,
              shopkeeper_id: SHOPKEEPER_A,
              shop_name: 'فروشگاه بهار',
              shop_phone: '+989120001100',
              shop_city: 'تهران',
              shop_address: 'خیابان ولیعصر',
            },
          ],
        };
      }
      if (sql.includes('FROM ordering.order_items')) {
        return {
          rows: [
            {
              id: ITEM_A,
              order_id: ORDER_A,
              name: 'برنج ایرانی',
              qty: 2,
              units_per_carton: 10,
              unit_price: '120000',
            },
          ],
        };
      }
      if (sql.includes('DISTINCT ON (order_id)') && sql.includes('FROM delivery.assignments')) {
        return {
          rows: [
            {
              order_id: ORDER_A,
              id: DELIV_A,
              driver_id: DRIVER_A,
              status: 'assigned',
              sequence: 1,
              submitted_at: null,
              confirmed_at: null,
              rejection_reason: null,
            },
          ],
        };
      }
      if (sql.includes('FROM delivery.assignments') && sql.includes('LIMIT 1')) {
        if (params?.[0] !== ORDER_A) return { rows: [] };
        return {
          rows: [
            {
              id: DELIV_A,
              driver_id: DRIVER_A,
              status: 'assigned',
              sequence: 1,
              submitted_at: null,
              confirmed_at: null,
              rejection_reason: null,
            },
          ],
        };
      }
      if (sql.includes('EXISTS (SELECT 1 FROM customers.shopkeepers')) {
        return { rows: [{ present: params?.[0] === SHOPKEEPER_A }] };
      }
      return { rows: [] };
    });

    const app = await buildApp({
      config: testConfig(),
      healthChecks: [],
      verifier,
      sessionAuthority: allowAllSessionAuthority('staff', {
        accountId: STAFF_A,
        distributorId: DIST_A,
        permissions: ['orders.view', 'retailers.view'],
      }),
      appDb: pool.pool,
      driverAuth: { identityPool: makeIdentityPool() } as unknown as DriverAuthRuntime,
    });
    apps.push(app);

    const b7 = await app.inject({
      method: 'GET',
      url: '/v1/admin/orders?q=100%25_%5C&status=shipped&driver=awaiting',
      headers: { authorization: 'Bearer staff-tok' },
    });
    expect(b7.statusCode).toBe(200);
    expect(seenParams?.[0]).toBe('%100\\%\\_\\\\%');
    const list = b7.json() as Array<Record<string, unknown>>;
    expect(list).toHaveLength(2);
    expect(list[0]).toMatchObject({
      id: ORDER_A,
      subtotal: 240000,
      discount: 40000,
      total: 200000,
      retailerId: SHOPKEEPER_A,
      items: [{ productId: ITEM_A, unitPrice: 120000, lineTotal: 240000 }],
      delivery: { id: DELIV_A, driverId: DRIVER_A, driverName: 'driver.a' },
    });
    expect(list[1]?.['addressLabel']).toBe('خیابان ولیعصر');
    expect(list[1]?.['delivery']).toBeNull();

    const b8 = await app.inject({
      method: 'GET',
      url: `/v1/admin/orders/${ORDER_A}`,
      headers: { authorization: 'Bearer staff-tok' },
    });
    expect(b8.statusCode).toBe(200);
    expect(
      (b8.json() as { id: string; delivery: { driverName: string } }).delivery.driverName,
    ).toBe('driver.a');

    const b8Missing = await app.inject({
      method: 'GET',
      url: `/v1/admin/orders/${ORDER_B}`,
      headers: { authorization: 'Bearer staff-tok' },
    });
    expect(b8Missing.statusCode).toBe(404);

    const b37 = await app.inject({
      method: 'GET',
      url: `/v1/admin/retailers/${SHOPKEEPER_A}/orders`,
      headers: { authorization: 'Bearer staff-tok' },
    });
    expect(b37.statusCode).toBe(200);
    expect(b37.json() as Array<{ id: string }>).toHaveLength(1);

    const b37Missing = await app.inject({
      method: 'GET',
      url: '/v1/admin/retailers/not-a-uuid/orders',
      headers: { authorization: 'Bearer staff-tok' },
    });
    expect(b37Missing.statusCode).toBe(404);
  });

  it('enforces orders.view on B7/B8 and retailers.view on B37', async () => {
    const app = await buildApp({
      config: testConfig(),
      healthChecks: [],
      verifier,
      sessionAuthority: allowAllSessionAuthority('staff', {
        accountId: STAFF_A,
        distributorId: DIST_A,
        permissions: ['deliveries.view'],
      }),
      appDb: fakeTenantPool(() => ({ rows: [] })).pool,
    });
    apps.push(app);

    expect(
      (
        await app.inject({
          method: 'GET',
          url: '/v1/admin/orders',
          headers: { authorization: 'Bearer staff-tok' },
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: 'GET',
          url: `/v1/admin/orders/${ORDER_A}`,
          headers: { authorization: 'Bearer staff-tok' },
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: 'GET',
          url: `/v1/admin/retailers/${SHOPKEEPER_A}/orders`,
          headers: { authorization: 'Bearer staff-tok' },
        })
      ).statusCode,
    ).toBe(403);
  });
});
