import { completeMockPayment } from '../../src/modules/payment/application/completeMockPayment.js';
import { describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app.js';
import { submitCheckout } from '../../src/modules/ordering/application/checkout.js';
import { createMembershipApi } from '../../src/modules/membership/api.js';
import { testConfig } from '../helpers/config.js';
import { fakeTenantPool } from '../helpers/fakeTenantPool.js';
import { allowAllSessionAuthority } from '../helpers/sessionAuthority.js';

const SHOP_ID = '05000000-0000-4000-8000-000000000001';
const DIST_1 = '02000000-0000-4000-8000-000000000001';
const DIST_2 = '02000000-0000-4000-8000-000000000002';
const ADDR_1 = '08000000-0000-4000-8000-000000000001';
const OFFER_1 = '07000000-0000-4000-8000-000000000001';

describe('Mocked checkout service, slot and payment behavior (not end-to-end)', () => {
  function createHarness() {
    const state = {
      stockInCases: 10,
      slotReserved: 0,
      orderStatus: 'awaiting_payment' as string,
      paymentStatus: 'pending' as string,
      orderId: null as string | null,
      paymentId: null as string | null,
      idempotency: new Map<
        string,
        { hash: string; statusCode: number | null; response: unknown }
      >(),
    };

    const pool = fakeTenantPool((sql, params) => {
      if (sql.includes('FROM membership.subscriptions')) {
        return { rows: [] };
      }
      if (sql.includes('FROM customers.shopkeepers')) {
        return {
          rows: [
            {
              id: SHOP_ID,
              status: 'active',
              primaryDistributorId: DIST_1,
              primary_distributor_id: DIST_1,
            },
          ],
        };
      }
      if (sql.includes('FROM tenancy.distributors')) {
        const id = String(params?.[0] ?? '');
        if (id !== DIST_1 && id !== DIST_2) return { rows: [] };
        return {
          rows: [
            {
              id,
              name: id === DIST_1 ? 'پخش یک' : 'پخش دو',
              status: 'active',
              minOrderAmount: 0,
              deliveryFee: 25000,
              freeDeliveryThreshold: 500000,
            },
          ],
        };
      }
      if (sql.includes('FROM delivery.slot_configs')) {
        return { rows: [] };
      }
      if (sql.includes('FROM delivery.slot_reservations')) {
        return { rows: [] };
      }
      if (sql.includes('INSERT INTO platform.idempotency_keys')) {
        const key = `${params?.[0]}|${params?.[1]}|${params?.[2]}`;
        if (state.idempotency.has(key)) return { rows: [], rowCount: 0 };
        state.idempotency.set(key, {
          hash: String(params?.[3]),
          statusCode: null,
          response: null,
        });
        return { rows: [{ key: params?.[2] }], rowCount: 1 };
      }
      if (sql.includes('FROM platform.idempotency_keys')) {
        const key = `${params?.[0]}|${params?.[1]}|${params?.[2]}`;
        const row = state.idempotency.get(key);
        return {
          rows: row
            ? [{ request_hash: row.hash, status_code: row.statusCode, response: row.response }]
            : [],
        };
      }
      if (sql.includes('UPDATE platform.idempotency_keys')) {
        const key = `${params?.[0]}|${params?.[1]}|${params?.[2]}`;
        const row = state.idempotency.get(key);
        if (row) {
          row.statusCode = 200;
          row.response = JSON.parse(String(params?.[3]));
        }
        return { rows: [{ key: params?.[2] }], rowCount: 1 };
      }
      if (sql.includes('FROM catalog.distributor_products')) {
        return {
          rows: [
            {
              id: OFFER_1,
              name: 'چای ممتاز',
              imageUrl: '/tea.png',
              pricePerCase: 100000,
              stockInCases: state.stockInCases,
              minOrderQty: 1,
              unitsPerCase: 12,
              available: state.stockInCases > 0,
            },
          ],
        };
      }
      if (sql.includes('FROM customers.addresses')) {
        return {
          rows: [{ id: ADDR_1, label: 'مغازه مرکزی', fullAddress: 'تهران، خیابان آزادی' }],
        };
      }
      if (sql.includes('INSERT INTO delivery.slot_reservations')) {
        if (state.slotReserved >= 20) return { rows: [], rowCount: 0 };
        state.slotReserved += 1;
        return { rows: [{ reserved_count: state.slotReserved }], rowCount: 1 };
      }
      if (sql.includes('UPDATE delivery.slot_reservations')) {
        state.slotReserved = Math.max(0, state.slotReserved - 1);
        return { rows: [], rowCount: 1 };
      }
      if (
        sql.includes('UPDATE catalog.distributor_products') &&
        sql.includes('stock_in_cases - $3')
      ) {
        const qty = Number(params?.[2] ?? 0);
        if (state.stockInCases < qty) return { rows: [], rowCount: 0 };
        state.stockInCases -= qty;
        return { rows: [{ id: OFFER_1 }], rowCount: 1 };
      }
      if (
        sql.includes('UPDATE catalog.distributor_products') &&
        sql.includes('stock_in_cases + $3')
      ) {
        state.stockInCases += Number(params?.[2] ?? 0);
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes('INSERT INTO ordering.orders')) {
        state.orderId = String(params?.[0]);
        state.orderStatus = String(params?.[4]);
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes('INSERT INTO ordering.order_items')) {
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes('INSERT INTO payment.payments')) {
        state.paymentId = String(params?.[0]);
        state.paymentStatus = String(params?.[4]);
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes('FROM payment.payments') && sql.includes('FOR UPDATE')) {
        if (String(params?.[0]) !== state.paymentId) return { rows: [] };
        return {
          rows: [
            {
              id: state.paymentId,
              kind: 'order',
              orderId: state.orderId,
              status: state.paymentStatus,
            },
          ],
        };
      }
      if (sql.includes('UPDATE payment.payments') && sql.includes("status = 'paid'")) {
        state.paymentStatus = 'paid';
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes('UPDATE payment.payments') && sql.includes("status = 'failed'")) {
        state.paymentStatus = 'failed';
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes('UPDATE ordering.orders') && sql.includes("status = 'pending'")) {
        if (state.orderStatus === 'awaiting_payment') state.orderStatus = 'pending';
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes('UPDATE ordering.orders') && sql.includes("status = 'cancelled'")) {
        if (state.orderStatus === 'awaiting_payment') {
          state.orderStatus = 'cancelled';
          return {
            rows: [{ distributorId: DIST_1, deliveryDate: '2026-12-30', deliverySlot: '09:45' }],
            rowCount: 1,
          };
        }
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes('FROM ordering.orders')) {
        if (!state.orderId) return { rows: [] };
        return {
          rows: [
            {
              id: state.orderId,
              number: 'ORD-1001',
              status: state.orderStatus,
              created_at: new Date('2026-12-29T10:00:00.000Z'),
              delivery_date: '2026-12-30',
              delivery_slot: '09:45',
              subtotal: 200000,
              discount: 0,
              delivery_fee: 25000,
              total: 225000,
              distributor_id: DIST_1,
              distributor_name: 'پخش یک',
              address_label: 'تهران، خیابان آزادی',
            },
          ],
        };
      }
      if (sql.includes('FROM ordering.order_items')) {
        return {
          rows: [
            {
              id: '09000000-0000-4000-8000-000000000001',
              order_id: state.orderId,
              offerId: OFFER_1,
              name: 'چای ممتاز',
              unit_price: 100000,
              image_url: '/tea.png',
              units_per_carton: 12,
              qty: 3,
            },
          ],
        };
      }
      return { rows: [] };
    });

    return { state, pool };
  }

  it.each([
    { name: 'non-demo gateway', demo: false, paymentMethod: 'gateway' },
    { name: 'non-demo wallet', demo: false, paymentMethod: 'wallet' },
    { name: 'demo wallet', demo: true, paymentMethod: 'wallet' },
    { name: 'demo gateway', demo: true, paymentMethod: 'gateway' },
  ])(
    'fails closed for $name without creating an order or payment',
    async ({ demo, paymentMethod }) => {
      const { state, pool } = createHarness();
      const app = await buildApp({
        config: testConfig({
          NODE_ENV: 'development',
          DEMO_LOGIN_ENABLED: demo ? 'true' : 'false',
        }),
        healthChecks: [],
        verifier: {
          verify: () =>
            Promise.resolve({ sub: SHOP_ID, typ: 'shopkeeper', sid: 'sid-shop-1', sv: 0 }),
        },
        sessionAuthority: allowAllSessionAuthority('shopkeeper', { accountId: SHOP_ID }),
        appDb: pool.pool,
      });
      try {
        const slots = await app.inject({
          method: 'GET',
          url: `/v1/app/distributors/${DIST_1}/slots`,
          headers: { authorization: 'Bearer tok' },
        });
        expect(slots.statusCode).toBe(503);
        expect(slots.json()).not.toHaveProperty('times');
        const response = await app.inject({
          method: 'POST',
          url: '/v1/app/checkout',
          headers: {
            authorization: 'Bearer tok',
            'idempotency-key': 'blocked-checkout-0123456789',
          },
          payload: {
            distributorId: DIST_1,
            items: [{ productId: OFFER_1, qty: 1 }],
            addressId: ADDR_1,
            deliveryDate: '2030-01-01',
            deliverySlot: '09:45',
            paymentMethod,
          },
        });
        expect(response.statusCode).toBe(503);
        expect(state.paymentId).toBeNull();
        expect(state.orderId).toBeNull();
      } finally {
        await app.close();
      }
    },
  );

  it('exercises the unmounted checkout service with a fake database, followed by mock payment', async () => {
    const { state, pool } = createHarness();
    const app = await buildApp({
      config: testConfig({ NODE_ENV: 'development', DEMO_LOGIN_ENABLED: 'true' }),
      healthChecks: [],
      verifier: {
        verify: () =>
          Promise.resolve({ sub: SHOP_ID, typ: 'shopkeeper', sid: 'sid-shop-1', sv: 0 }),
      },
      sessionAuthority: allowAllSessionAuthority('shopkeeper', { accountId: SHOP_ID }),
      appDb: pool.pool,
    });
    try {
      const slotsRes = await app.inject({
        method: 'GET',
        url: `/v1/app/distributors/${DIST_1}/slots`,
        headers: { authorization: 'Bearer tok' },
      });
      expect(slotsRes.statusCode).toBe(503);
      expect(slotsRes.json()).not.toHaveProperty('times');

      const quoteRes = await app.inject({
        method: 'POST',
        url: '/v1/app/checkout/quote',
        headers: { authorization: 'Bearer tok' },
        payload: { distributorId: DIST_1, items: [{ productId: OFFER_1, qty: 2 }] },
      });
      expect(quoteRes.statusCode).toBe(200);
      expect(quoteRes.json()).toMatchObject({
        subtotal: 200000,
        deliveryFee: 25000,
        total: 225000,
      });

      const checkoutPayload = {
        distributorId: DIST_1,
        items: [{ productId: OFFER_1, qty: 2 }],
        addressId: ADDR_1,
        deliveryDate: '2030-01-01',
        deliverySlot: '09:45',
        paymentMethod: 'gateway' as const,
        expectedTotal: 225000,
      };
      const tenant = { subjectType: 'shopkeeper', shopkeeperId: SHOP_ID } as const;
      const key = 'checkout-key-0123456789';
      const body1 = await submitCheckout(
        pool.pool,
        createMembershipApi(),
        tenant,
        checkoutPayload,
        key,
      );
      expect(body1.order.status).toBe('awaiting_payment');
      expect(state.stockInCases).toBe(8);
      expect(state.slotReserved).toBe(1);

      const replay = await submitCheckout(
        pool.pool,
        createMembershipApi(),
        tenant,
        checkoutPayload,
        key,
      );
      expect(replay).toEqual(body1);
      expect(state.stockInCases).toBe(8);
      await expect(
        submitCheckout(
          pool.pool,
          createMembershipApi(),
          tenant,
          {
            ...checkoutPayload,
            items: [{ productId: OFFER_1, qty: 3 }],
          },
          key,
        ),
      ).rejects.toMatchObject({ statusCode: 409 });

      // The HTTP path is unavailable; exercise only the old service against a fake DB.
      for (const outcome of ['ok', 'fail'] as const) {
        const response = await app.inject({
          method: 'POST',
          url: `/v1/app/payments/${body1.payment.id}/mock-complete`,
          headers: { authorization: 'Bearer tok' },
          payload: { outcome },
        });
        expect(response.statusCode).toBe(503);
        expect(state.orderStatus).toBe('awaiting_payment');
        expect(state.stockInCases).toBe(8);
        expect(state.slotReserved).toBe(1);
      }
      const result = await completeMockPayment(pool.pool, tenant, body1.payment.id, 'ok');
      expect(result.data?.order?.status).toBe('pending');
      expect(state.orderStatus).toBe('pending');
    } finally {
      await app.close();
    }
  });

  it('enforces distributor isolation and releases stock + slot on payment failure', async () => {
    const { state, pool } = createHarness();
    const app = await buildApp({
      config: testConfig({ NODE_ENV: 'development', DEMO_LOGIN_ENABLED: 'true' }),
      healthChecks: [],
      verifier: {
        verify: () =>
          Promise.resolve({ sub: SHOP_ID, typ: 'shopkeeper', sid: 'sid-shop-1', sv: 0 }),
      },
      sessionAuthority: allowAllSessionAuthority('shopkeeper', { accountId: SHOP_ID }),
      appDb: pool.pool,
    });
    try {
      // Slot reads fail closed for both entitled and other distributors.
      const wrongDist = await app.inject({
        method: 'GET',
        url: `/v1/app/distributors/${DIST_2}/slots`,
        headers: { authorization: 'Bearer tok' },
      });
      expect(wrongDist.statusCode).toBe(503);

      const wrongQuote = await app.inject({
        method: 'POST',
        url: '/v1/app/checkout/quote',
        headers: { authorization: 'Bearer tok' },
        payload: { distributorId: DIST_2, items: [{ productId: OFFER_1, qty: 1 }] },
      });
      expect(wrongQuote.statusCode).toBe(403);

      // Checkout then fail payment -> releases stock & slot
      const checkout = await submitCheckout(
        pool.pool,
        createMembershipApi(),
        { subjectType: 'shopkeeper', shopkeeperId: SHOP_ID },
        {
          distributorId: DIST_1,
          items: [{ productId: OFFER_1, qty: 3 }],
          addressId: ADDR_1,
          deliveryDate: '2026-12-30',
          deliverySlot: '09:45',
          paymentMethod: 'gateway',
        },
        'checkout-fail-key-012345',
      );
      expect(state.stockInCases).toBe(7);
      expect(state.slotReserved).toBe(1);

      const failPay = await completeMockPayment(
        pool.pool,
        { subjectType: 'shopkeeper', shopkeeperId: SHOP_ID },
        checkout.payment.id,
        'fail',
      );
      expect(failPay).toEqual({ ok: false });
      expect(state.orderStatus).toBe('cancelled');
      expect(state.stockInCases).toBe(10);
      expect(state.slotReserved).toBe(0);
    } finally {
      await app.close();
    }
  });
});
