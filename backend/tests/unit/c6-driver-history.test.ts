import { describe, expect, it } from 'vitest';
import { buildApp, type App } from '../../src/app.js';
import { testConfig } from '../helpers/config.js';
import { fakeTenantPool, gucValue } from '../helpers/fakeTenantPool.js';
import { allowAllSessionAuthority } from '../helpers/sessionAuthority.js';

const ACCOUNT_ID = '02000000-0000-4000-8000-0000000000c6';
const SID = '02000000-0000-4000-8000-0000000000e6';
const DISTRIBUTOR_ID = '02000000-0000-4000-8000-0000000000d6';

type Row = Record<string, unknown>;
type InjectResponse = Awaited<ReturnType<App['inject']>>;

function stopRow(overrides: Row): Row {
  return {
    id: '02000000-0000-4000-8000-0000000000f6',
    sequence: 1,
    status: 'confirmed',
    closed_reason: null,
    assigned_at: new Date('2026-11-20T06:30:00.000Z'),
    submitted_at: new Date('2026-11-20T07:00:00.000Z'),
    confirmed_at: new Date('2026-11-20T07:10:00.000Z'),
    rejected_at: null,
    rejection_reason: null,
    updated_at: new Date('2026-11-20T07:10:00.000Z'),
    order_id: '02000000-0000-4000-8000-0000000000a6',
    order_number: 'ORD-2001',
    order_status: 'delivered',
    delivery_date: '2026-11-20',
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
    id: '02000000-0000-4000-8000-0000000000f7',
    sequence: 2,
    status: 'cancelled',
    closed_reason: 'order_cancelled',
    order_status: 'cancelled',
    delivery_date: '2026-11-19',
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
    history: (query?: string) => Promise<InjectResponse>;
  }) => Promise<void>,
) {
  const typ = options.typ ?? 'driver';
  const pool = fakeTenantPool((sql) => {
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
  const history = (query = '?scope=history') =>
    built.inject({
      method: 'GET',
      url: `/v1/driver/deliveries${query}`,
      headers: { authorization: 'Bearer tok' },
    });
  try {
    await run({ pool, history });
  } finally {
    await built.close();
  }
}

describe('C6 GET /v1/driver/deliveries', () => {
  it('returns the strict DriverStop list with the shared stop shape and no-store', async () => {
    await withApp({}, async ({ history }) => {
      const response = await history();
      expect(response.statusCode, response.body).toBe(200);
      const body = response.json();
      expect(body).toHaveLength(2);
      expect(body[0]).toEqual({
        id: '02000000-0000-4000-8000-0000000000f6',
        sequence: 1,
        orderId: '02000000-0000-4000-8000-0000000000a6',
        orderNumber: 'ORD-2001',
        orderStatus: 'delivered',
        status: 'confirmed',
        closedReason: null,
        shop: {
          name: 'سوپرمارکت آفتاب',
          phone: '09121110022',
          address: 'خیابان ولیعصر، پلاک ۱۲۴',
          city: 'تهران',
          lat: 35.7579,
          lng: 51.4096,
        },
        deliveryDate: '2026-11-20',
        deliverySlot: '09:45',
        itemsCount: 3,
        cartons: 15,
        assignedAt: '2026-11-20T06:30:00.000Z',
        submittedAt: '2026-11-20T07:00:00.000Z',
        confirmedAt: '2026-11-20T07:10:00.000Z',
        rejectedAt: null,
        rejectionReason: null,
        updatedAt: '2026-11-20T07:10:00.000Z',
      });
      expect(body[1]).toMatchObject({ status: 'cancelled', closedReason: 'order_cancelled' });
      expect(response.headers['cache-control']).toBe('no-store');
    });
  });

  it('scopes to the session driver and filters by assignment status in SQL', async () => {
    await withApp({}, async ({ pool, history }) => {
      await history('?scope=history&status=confirmed');
      const select = pool.queries.find((query) => query.sql.includes('FROM delivery.assignments'));
      expect(select?.sql).toContain('WHERE d.driver_id = $1');
      expect(select?.sql).toContain("d.status <> 'assigned'");
      expect(select?.sql).toContain('($2::text IS NULL OR d.status = $2)');
      expect(select?.sql).toContain('ORDER BY o.delivery_date DESC');
      expect(select?.params).toEqual([ACCOUNT_ID, 'confirmed']);
      expect(gucValue(pool.queries, 'app.driver_id')).toBe(ACCOUNT_ID);
      expect(gucValue(pool.queries, 'app.distributor_id')).toBe(DISTRIBUTOR_ID);

      await history();
      const all = pool.queries.filter((query) => query.sql.includes('FROM delivery.assignments'));
      expect(all.at(-1)?.params).toEqual([ACCOUNT_ID, null]);
    });
  });

  it('answers an empty history and rejects an unknown scope or status before querying', async () => {
    await withApp({ rows: [] }, async ({ history }) => {
      const response = await history('?status=all');
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual([]);
    });
    await withApp({}, async ({ pool, history }) => {
      for (const query of ['?status=delivered', '?scope=today', '?status=']) {
        const response = await history(query);
        expect(response.statusCode, query).toBe(400);
        expect(response.json()).toMatchObject({ error: { code: 'VALIDATION_FAILED' } });
      }
      expect(pool.queries.some((query) => query.sql.includes('FROM delivery.assignments'))).toBe(
        false,
      );
    });
  });

  it('requires a driver token and the app pool', async () => {
    await withApp({ typ: 'staff' }, async ({ history }) => {
      const response = await history();
      expect(response.statusCode).toBe(401);
      expect(response.json()).toMatchObject({ error: { code: 'TOKEN_TYPE_MISMATCH' } });
    });
    await withApp({ withAppDb: false }, async ({ history }) => {
      const response = await history();
      expect(response.statusCode).toBe(503);
      expect(response.json()).toMatchObject({ error: { code: 'SERVICE_UNAVAILABLE' } });
    });
  });
});
