import { describe, expect, it } from 'vitest';
import { buildApp, type App } from '../../src/app.js';
import { testConfig } from '../helpers/config.js';
import { fakeTenantPool, gucValue } from '../helpers/fakeTenantPool.js';
import { allowAllSessionAuthority } from '../helpers/sessionAuthority.js';

const ACCOUNT_ID = '02000000-0000-4000-8000-0000000000c7';
const SID = '02000000-0000-4000-8000-0000000000e7';
const DISTRIBUTOR_ID = '02000000-0000-4000-8000-0000000000d7';
const DELIVERY_ID = '02000000-0000-4000-8000-0000000000f7';
const ORDER_ID = '02000000-0000-4000-8000-0000000000a7';

type Row = Record<string, unknown>;
type InjectResponse = Awaited<ReturnType<App['inject']>>;

const ITEMS: Row[] = [
  { id: '02000000-0000-4000-8000-0000000000b7', name: 'شیر ۱ لیتری', qty: 8, units_per_carton: 12 },
  {
    id: '02000000-0000-4000-8000-0000000000b8',
    name: 'ماست ۴۵۰ گرمی',
    qty: 4,
    units_per_carton: 12,
  },
];

function taskRow(overrides: Row = {}): Row {
  return {
    id: DELIVERY_ID,
    sequence: 1,
    status: 'assigned',
    closed_reason: null,
    assigned_at: new Date('2026-11-25T06:30:00.000Z'),
    submitted_at: null,
    confirmed_at: null,
    rejected_at: null,
    rejection_reason: null,
    updated_at: new Date('2026-11-25T06:30:00.000Z'),
    order_id: ORDER_ID,
    order_number: 'ORD-5001',
    order_status: 'shipped',
    delivery_date: '2026-11-25',
    delivery_slot: '09:45',
    shop_name: 'سوپرمارکت آفتاب',
    shop_phone: '09121110022',
    shop_address: 'خیابان ولیعصر، پلاک ۱۲۴',
    shop_city: 'تهران',
    shop_lat: 35.7579,
    shop_lng: 51.4096,
    items_count: 2,
    cartons: 12,
    instructions: 'زنگ بزن، پشت ساختمان پارک کن',
    verification_code: '338061',
    verification_attempts: 0,
    verification_locked_until: null,
    locked: false,
    ...overrides,
  };
}

interface HarnessOptions {
  typ?: 'driver' | 'staff';
  row?: Row | null;
  withAppDb?: boolean;
}

async function withApp(
  options: HarnessOptions,
  run: (context: {
    pool: ReturnType<typeof fakeTenantPool>;
    task: (id?: string) => Promise<InjectResponse>;
  }) => Promise<void>,
) {
  const typ = options.typ ?? 'driver';
  const pool = fakeTenantPool((sql) => {
    if (sql.includes('FROM delivery.assignments')) {
      return { rows: options.row === null ? [] : [options.row ?? taskRow({})] };
    }
    if (sql.includes('FROM ordering.order_items')) return { rows: ITEMS };
    return { rows: [] };
  });
  const built = await buildApp({
    config: testConfig(),
    healthChecks: [],
    verifier: { verify: () => Promise.resolve({ sub: ACCOUNT_ID, typ, sid: SID, sv: 0 }) },
    sessionAuthority: allowAllSessionAuthority(typ, {
      accountId: ACCOUNT_ID,
      distributorId: DISTRIBUTOR_ID,
    }),
    ...(options.withAppDb === false ? {} : { appDb: pool.pool }),
  });
  const task = (id = DELIVERY_ID) =>
    built.inject({
      method: 'GET',
      url: `/v1/driver/deliveries/${id}`,
      headers: { authorization: 'Bearer tok' },
    });
  try {
    await run({ pool, task });
  } finally {
    await built.close();
  }
}

describe('C7 GET /v1/driver/deliveries/{id}', () => {
  it('returns the strict DriverTask with items, instructions and the verification state', async () => {
    await withApp({}, async ({ task }) => {
      const response = await task();
      expect(response.statusCode, response.body).toBe(200);
      const body = response.json();
      expect(body).toMatchObject({
        id: DELIVERY_ID,
        orderNumber: 'ORD-5001',
        instructions: 'زنگ بزن، پشت ساختمان پارک کن',
        items: [
          { name: 'شیر ۱ لیتری', qty: 8, unitsPerCarton: 12 },
          { name: 'ماست ۴۵۰ گرمی', qty: 4, unitsPerCarton: 12 },
        ],
        verification: {
          codeLength: 6,
          canSubmitCode: true,
          blockedReason: null,
          attemptsRemaining: 5,
          lockedUntil: null,
        },
      });
      expect(response.headers['cache-control']).toBe('no-store');
    });
  });

  it('scopes the read to the session driver and tenant', async () => {
    await withApp({}, async ({ pool, task }) => {
      await task();
      const select = pool.queries.find((query) => query.sql.includes('FROM delivery.assignments'));
      expect(select?.sql).toContain('WHERE d.id = $1');
      expect(select?.sql).toContain('AND d.driver_id = $2');
      expect(select?.params).toEqual([DELIVERY_ID, ACCOUNT_ID]);
      expect(gucValue(pool.queries, 'app.driver_id')).toBe(ACCOUNT_ID);
      expect(gucValue(pool.queries, 'app.distributor_id')).toBe(DISTRIBUTOR_ID);
    });
  });

  it('reports the locked window and the blocked reasons without leaking a foreign task', async () => {
    await withApp(
      {
        row: taskRow({
          locked: true,
          verification_attempts: 5,
          verification_locked_until: new Date('2026-11-25T09:00:00.000Z'),
        }),
      },
      async ({ task }) => {
        const body = (await task()).json();
        expect(body.verification).toEqual({
          codeLength: 6,
          canSubmitCode: false,
          blockedReason: 'rate_limited',
          attemptsRemaining: 0,
          lockedUntil: '2026-11-25T09:00:00.000Z',
        });
      },
    );
    await withApp({ row: taskRow({ order_status: 'packing' }) }, async ({ task }) => {
      expect((await task()).json().verification).toMatchObject({
        canSubmitCode: false,
        blockedReason: 'not_dispatched',
      });
    });
    await withApp({ row: null }, async ({ task }) => {
      const response = await task();
      expect(response.statusCode).toBe(404);
      expect(response.json()).toMatchObject({ error: { code: 'NOT_FOUND' } });
    });
    await withApp({}, async ({ pool, task }) => {
      const response = await task('not-a-uuid');
      expect(response.statusCode).toBe(404);
      expect(pool.queries.some((query) => query.sql.includes('FROM delivery.assignments'))).toBe(
        false,
      );
    });
  });

  it('requires a driver token and the app pool', async () => {
    await withApp({ typ: 'staff' }, async ({ task }) => {
      const response = await task();
      expect(response.statusCode).toBe(401);
      expect(response.json()).toMatchObject({ error: { code: 'TOKEN_TYPE_MISMATCH' } });
    });
    await withApp({ withAppDb: false }, async ({ task }) => {
      const response = await task();
      expect(response.statusCode).toBe(503);
      expect(response.json()).toMatchObject({ error: { code: 'SERVICE_UNAVAILABLE' } });
    });
  });
});
