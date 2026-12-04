import { describe, expect, it } from 'vitest';
import { buildApp, type App } from '../../src/app.js';
import {
  ADMIN_DELIVERIES_MAX,
  readAdminDeliveryListQuery,
} from '../../src/modules/delivery/application/listAdminDeliveries.js';
import { AppError } from '../../src/platform/http/errors.js';
import { testConfig } from '../helpers/config.js';
import { fakeTenantPool, gucValue } from '../helpers/fakeTenantPool.js';
import { allowAllSessionAuthority } from '../helpers/sessionAuthority.js';

const STAFF_ID = '05000000-0000-4000-8000-0000000000b8';
const DISTRIBUTOR_ID = '05000000-0000-4000-8000-0000000000d8';
const DRIVER_ID = '05000000-0000-4000-8000-0000000000c8';
const DELIVERY_ID = '05000000-0000-4000-8000-0000000000f8';
const ORDER_ID = '05000000-0000-4000-8000-0000000000a8';

type Row = Record<string, unknown>;
type InjectResponse = Awaited<ReturnType<App['inject']>>;

function deliveryRow(overrides: Row = {}): Row {
  return {
    id: DELIVERY_ID,
    distributor_id: DISTRIBUTOR_ID,
    driver_id: DRIVER_ID,
    sequence: 2,
    status: 'awaiting_confirmation',
    closed_reason: null,
    assigned_at: new Date('2026-12-04T06:30:00.000Z'),
    submitted_at: new Date('2026-12-04T08:00:00.000Z'),
    confirmed_at: null,
    confirmed_by_name: null,
    rejected_at: null,
    rejected_by_name: null,
    rejection_reason: null,
    verification_attempts: 1,
    order_id: ORDER_ID,
    order_number: 'ORD-9001',
    order_status: 'shipped',
    delivery_date: '2026-12-04',
    delivery_slot: '09:45',
    retailer_name: 'سوپرمارکت آفتاب',
    shop_city: 'تهران',
    shop_address: 'خیابان ولیعصر، پلاک ۱۲۴',
    cartons: 12,
    ...overrides,
  };
}

function codeOf(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (error) {
    return error instanceof AppError ? error.code : undefined;
  }
  return undefined;
}

interface HarnessOptions {
  rows?: Row[];
  permissions?: readonly string[];
  withAppDb?: boolean;
  typ?: 'staff' | 'driver';
}

async function withApp(
  options: HarnessOptions,
  run: (context: {
    get: (query?: string) => Promise<InjectResponse>;
    queries: { sql: string; params?: readonly unknown[] | undefined }[];
  }) => Promise<void>,
) {
  const rows = options.rows ?? [deliveryRow()];
  const pool = fakeTenantPool((sql) => {
    if (sql.includes('FROM delivery.assignments')) return { rows };
    return { rows: [] };
  });
  const typed = options.typ ?? 'staff';
  const app = await buildApp({
    config: testConfig(),
    healthChecks: [],
    verifier: {
      verify: () => Promise.resolve({ sub: STAFF_ID, typ: typed, sid: 'sid-b68', sv: 0 }),
    },
    sessionAuthority: allowAllSessionAuthority(typed, {
      accountId: STAFF_ID,
      distributorId: DISTRIBUTOR_ID,
      permissions: options.permissions ?? ['orders.view'],
    }),
    ...(options.withAppDb === false ? {} : { appDb: pool.pool }),
  });
  const get = (query = '') =>
    app.inject({
      method: 'GET',
      url: `/v1/admin/deliveries${query}`,
      headers: { authorization: 'Bearer tok' },
    });
  try {
    await run({ get, queries: pool.queries });
  } finally {
    await app.close();
  }
}

describe('B68 readAdminDeliveryListQuery', () => {
  it('defaults every filter to null and treats `all` as no filter', () => {
    expect(readAdminDeliveryListQuery({})).toEqual({
      driverId: null,
      orderId: null,
      status: null,
      range: null,
    });
    expect(readAdminDeliveryListQuery({ status: 'all', range: 'all' })).toEqual({
      driverId: null,
      orderId: null,
      status: null,
      range: null,
    });
  });

  it('accepts the five lifecycle states, today, and canonical uuid filters', () => {
    for (const status of [
      'assigned',
      'awaiting_confirmation',
      'confirmed',
      'rejected',
      'cancelled',
    ]) {
      expect(readAdminDeliveryListQuery({ status }).status).toBe(status);
    }
    expect(readAdminDeliveryListQuery({ range: 'today' }).range).toBe('today');
    expect(readAdminDeliveryListQuery({ driverId: DRIVER_ID.toUpperCase() }).driverId).toBe(
      DRIVER_ID,
    );
    expect(readAdminDeliveryListQuery({ orderId: ORDER_ID }).orderId).toBe(ORDER_ID);
  });

  it('refuses an unknown state, range or a non-uuid id instead of ignoring it', () => {
    for (const query of [
      { status: 'delivered' },
      { status: '' },
      { status: 'AWAITING_CONFIRMATION' },
      { range: 'week' },
      { range: '' },
      { driverId: 'not-a-uuid' },
      { orderId: 'dl_3' },
      { driverId: 5 },
    ]) {
      expect(
        codeOf(() => readAdminDeliveryListQuery(query)),
        JSON.stringify(query),
      ).toBe('VALIDATION_FAILED');
    }
  });
});

describe('B68 GET /v1/admin/deliveries', () => {
  it('returns the admin Delivery shape with no verification code and no-store', async () => {
    await withApp({}, async ({ get, queries }) => {
      const response = await get();
      expect(response.statusCode, response.body).toBe(200);
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.json()).toEqual([
        {
          id: DELIVERY_ID,
          orderId: ORDER_ID,
          orderNumber: 'ORD-9001',
          distributorId: DISTRIBUTOR_ID,
          driverId: DRIVER_ID,
          // No identity pool in this harness: the label degrades to empty, never to a guess.
          driverName: '',
          sequence: 2,
          status: 'awaiting_confirmation',
          closedReason: null,
          retailerName: 'سوپرمارکت آفتاب',
          city: 'تهران',
          addressLabel: 'خیابان ولیعصر، پلاک ۱۲۴',
          deliveryDate: '2026-12-04',
          deliverySlot: '09:45',
          cartons: 12,
          orderStatus: 'shipped',
          assignedAt: '2026-12-04T06:30:00.000Z',
          assignedByName: '',
          submittedAt: '2026-12-04T08:00:00.000Z',
          confirmedAt: null,
          confirmedByName: null,
          rejectedAt: null,
          rejectedByName: null,
          rejectionReason: null,
          failedAttempts: 1,
        },
      ]);
      expect(JSON.stringify(response.json())).not.toContain('verification');
      // Both tenant GUCs are set, and the filters are parameters, never interpolated SQL.
      expect(gucValue(queries, 'app.subject_type')).toBe('staff');
      expect(gucValue(queries, 'app.distributor_id')).toBe(DISTRIBUTOR_ID);
      const select = queries.find((q) => q.sql.includes('FROM delivery.assignments'));
      expect(select?.params).toEqual([null, null, null, null, ADMIN_DELIVERIES_MAX]);
      expect(select?.sql).toContain('ORDER BY o.delivery_date DESC, d.sequence ASC');
    });
  });

  it('passes the filters through as parameters and keeps an empty page an array', async () => {
    await withApp({ rows: [] }, async ({ get, queries }) => {
      const response = await get(
        `?driverId=${DRIVER_ID}&orderId=${ORDER_ID}&status=awaiting_confirmation&range=today`,
      );
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual([]);
      const select = queries.find((q) => q.sql.includes('FROM delivery.assignments'));
      expect(select?.params).toEqual([
        DRIVER_ID,
        ORDER_ID,
        'awaiting_confirmation',
        'today',
        ADMIN_DELIVERIES_MAX,
      ]);
    });
  });

  it('maps a decided row and a null city without inventing values', async () => {
    await withApp(
      {
        rows: [
          deliveryRow({
            status: 'rejected',
            shop_city: null,
            rejected_at: new Date('2026-12-04T09:00:00.000Z'),
            rejected_by_name: 'distributor_admin',
            rejection_reason: 'کارتن کم بود',
          }),
        ],
      },
      async ({ get }) => {
        expect(response0(await get())).toMatchObject({
          status: 'rejected',
          city: '',
          rejectedAt: '2026-12-04T09:00:00.000Z',
          rejectedByName: 'distributor_admin',
          rejectionReason: 'کارتن کم بود',
          confirmedAt: null,
        });
      },
    );
  });

  it('400s a bad filter before any query, 403s without orders.view, 401s a driver token', async () => {
    await withApp({}, async ({ get, queries }) => {
      const bad = await get('?status=delivered');
      expect(bad.statusCode).toBe(400);
      expect(bad.json()).toMatchObject({ error: { code: 'VALIDATION_FAILED' } });
      expect(queries.some((q) => q.sql.includes('FROM delivery.assignments'))).toBe(false);
    });
    await withApp({ permissions: [] }, async ({ get }) => {
      const denied = await get();
      expect(denied.statusCode).toBe(403);
      expect(denied.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });
    });
    await withApp({ typ: 'driver' }, async ({ get }) => {
      expect((await get()).statusCode).toBe(401);
    });
    await withApp({ withAppDb: false }, async ({ get }) => {
      const response = await get();
      expect(response.statusCode).toBe(503);
      expect(response.json()).toMatchObject({ error: { code: 'SERVICE_UNAVAILABLE' } });
    });
  });
});

function response0(response: InjectResponse): Row {
  return (response.json() as Row[])[0] ?? {};
}
