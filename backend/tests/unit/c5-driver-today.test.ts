import { describe, expect, it } from 'vitest';
import { buildApp, type App } from '../../src/app.js';
import { testConfig } from '../helpers/config.js';
import { fakeTenantPool, gucValue } from '../helpers/fakeTenantPool.js';
import { allowAllSessionAuthority } from '../helpers/sessionAuthority.js';

const ACCOUNT_ID = '02000000-0000-4000-8000-0000000000c5';
const SID = '02000000-0000-4000-8000-0000000000e5';
const DISTRIBUTOR_ID = '02000000-0000-4000-8000-0000000000d5';
const ORDER_A = '02000000-0000-4000-8000-0000000000a5';
const ORDER_B = '02000000-0000-4000-8000-0000000000b5';

type Row = Record<string, unknown>;
type InjectResponse = Awaited<ReturnType<App['inject']>>;

function stopRow(overrides: Row): Row {
  return {
    id: '02000000-0000-4000-8000-0000000000f5',
    sequence: 1,
    status: 'assigned',
    closed_reason: null,
    assigned_at: new Date('2026-11-25T06:30:00.000Z'),
    submitted_at: null,
    confirmed_at: null,
    rejected_at: null,
    rejection_reason: null,
    updated_at: new Date('2026-11-25T06:30:00.000Z'),
    order_id: ORDER_A,
    order_number: 'ORD-1001',
    order_status: 'shipped',
    delivery_date: '2026-11-25',
    delivery_slot: '09:45',
    shop_name: 'سوپرمارکت آفتاب',
    shop_phone: '09121110022',
    shop_address: 'خیابان ولیعصر، پلاک ۱۲۴',
    shop_city: 'تهران',
    shop_lat: 35.7579,
    shop_lng: 51.4096,
    items_count: 3,
    cartons: 15,
    ...overrides,
  };
}

const ROWS: Row[] = [
  stopRow({}),
  stopRow({
    id: '02000000-0000-4000-8000-0000000000f6',
    sequence: 2,
    status: 'awaiting_confirmation',
    order_id: ORDER_B,
    submitted_at: new Date('2026-11-25T07:00:00.000Z'),
    updated_at: new Date('2026-11-25T07:00:00.000Z'),
  }),
  stopRow({
    id: '02000000-0000-4000-8000-0000000000f7',
    sequence: 3,
    status: 'confirmed',
    confirmed_at: new Date('2026-11-25T07:30:00.000Z'),
    updated_at: new Date('2026-11-25T07:30:00.000Z'),
  }),
  stopRow({
    id: '02000000-0000-4000-8000-0000000000f8',
    sequence: 4,
    status: 'cancelled',
    closed_reason: 'order_cancelled',
    order_status: 'cancelled',
    updated_at: new Date('2026-11-25T08:00:00.000Z'),
  }),
];

interface HarnessOptions {
  typ?: 'driver' | 'staff';
  rows?: Row[];
  withAppDb?: boolean;
}

async function withApp(
  options: HarnessOptions,
  run: (context: {
    pool: ReturnType<typeof fakeTenantPool>;
    today: () => Promise<InjectResponse>;
  }) => Promise<void>,
) {
  const typ = options.typ ?? 'driver';
  const pool = fakeTenantPool((sql) => {
    if (sql.includes('CURRENT_DATE::text AS today')) return { rows: [{ today: '2026-11-25' }] };
    if (sql.includes('FROM delivery.assignments')) return { rows: options.rows ?? ROWS };
    return { rows: [] };
  });
  const built = await buildApp({
    config: testConfig(),
    healthChecks: [],
    verifier: {
      verify: () => Promise.resolve({ sub: ACCOUNT_ID, typ, sid: SID, sv: 0 }),
    },
    sessionAuthority: allowAllSessionAuthority(typ, {
      accountId: ACCOUNT_ID,
      distributorId: DISTRIBUTOR_ID,
    }),
    ...(options.withAppDb === false ? {} : { appDb: pool.pool }),
  });
  const today = () =>
    built.inject({
      method: 'GET',
      url: '/v1/driver/today',
      headers: { authorization: 'Bearer tok' },
    });
  try {
    await run({ pool, today });
  } finally {
    await built.close();
  }
}

describe('C5 GET /v1/driver/today', () => {
  it('returns the strict TodaySummary with the frontend basket counts and no-store', async () => {
    await withApp({}, async ({ today }) => {
      const response = await today();
      expect(response.statusCode, response.body).toBe(200);
      const body = response.json();
      expect(body).toMatchObject({
        date: '2026-11-25',
        stats: { total: 3, confirmed: 1, awaiting: 1, remaining: 1 },
      });
      expect(body.stops).toHaveLength(4);
      expect(body.stops[0]).toEqual({
        id: '02000000-0000-4000-8000-0000000000f5',
        sequence: 1,
        orderId: ORDER_A,
        orderNumber: 'ORD-1001',
        orderStatus: 'shipped',
        status: 'assigned',
        closedReason: null,
        shop: {
          name: 'سوپرمارکت آفتاب',
          phone: '09121110022',
          address: 'خیابان ولیعصر، پلاک ۱۲۴',
          city: 'تهران',
          lat: 35.7579,
          lng: 51.4096,
        },
        deliveryDate: '2026-11-25',
        deliverySlot: '09:45',
        itemsCount: 3,
        cartons: 15,
        assignedAt: '2026-11-25T06:30:00.000Z',
        submittedAt: null,
        confirmedAt: null,
        rejectedAt: null,
        rejectionReason: null,
        updatedAt: '2026-11-25T06:30:00.000Z',
      });
      // A cancelled stop is listed but counted in no bucket.
      expect(body.stops[3]).toMatchObject({ status: 'cancelled', closedReason: 'order_cancelled' });
      expect(response.headers['cache-control']).toBe('no-store');
    });
  });

  it('scopes both statements to the session driver and tenant', async () => {
    await withApp({}, async ({ pool, today }) => {
      await today();
      const stopSelect = pool.queries.find((query) =>
        query.sql.includes('FROM delivery.assignments'),
      );
      expect(stopSelect?.sql).toContain('WHERE d.driver_id = $1');
      expect(stopSelect?.params).toEqual([ACCOUNT_ID]);
      expect(stopSelect?.sql).toContain('o.delivery_date = CURRENT_DATE');
      expect(gucValue(pool.queries, 'app.driver_id')).toBe(ACCOUNT_ID);
      expect(gucValue(pool.queries, 'app.distributor_id')).toBe(DISTRIBUTOR_ID);
    });
  });

  it('answers an empty day and requires a driver token and the app pool', async () => {
    await withApp({ rows: [] }, async ({ today }) => {
      const response = await today();
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({
        date: '2026-11-25',
        stats: { total: 0, confirmed: 0, awaiting: 0, remaining: 0 },
        stops: [],
      });
    });
    await withApp({ typ: 'staff' }, async ({ today }) => {
      const response = await today();
      expect(response.statusCode).toBe(401);
      expect(response.json()).toMatchObject({ error: { code: 'TOKEN_TYPE_MISMATCH' } });
    });
    await withApp({ withAppDb: false }, async ({ today }) => {
      const response = await today();
      expect(response.statusCode).toBe(503);
      expect(response.json()).toMatchObject({ error: { code: 'SERVICE_UNAVAILABLE' } });
    });
  });
});
