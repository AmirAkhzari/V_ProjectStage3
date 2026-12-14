import { describe, expect, it } from 'vitest';
import { buildApp, type App } from '../../src/app.js';
import type { DriverAuthRuntime } from '../../src/modules/identity/application/driverAuth.js';
import { InMemoryIdempotencyStore } from '../../src/platform/http/idempotency.js';
import { testConfig } from '../helpers/config.js';
import { fakeTenantPool } from '../helpers/fakeTenantPool.js';
import { allowAllSessionAuthority } from '../helpers/sessionAuthority.js';

const STAFF_ID = '08000000-0000-4000-8000-0000000000b1';
const DIST_A = '08000000-0000-4000-8000-0000000000d1';
const DRIVER_A = '08000000-0000-4000-8000-0000000000c1';
const DRIVER_B = '08000000-0000-4000-8000-0000000000c2';
const SHOP_A = '08000000-0000-4000-8000-0000000000e1';
const ORDER_ID = '08000000-0000-4000-8000-0000000000a1';
const ASSIGN_A = '08000000-0000-4000-8000-0000000000f1';
const ASSIGN_B = '08000000-0000-4000-8000-0000000000f2';
const ITEM_ID = '08000000-0000-4000-8000-000000000011';
const KEY_1 = 'idem-key-0123456789abcdef';
const KEY_2 = 'idem-key-fedcba9876543210';

type InjectResponse = Awaited<ReturnType<App['inject']>>;

interface AssignmentState {
  [key: string]: unknown;
  id: string;
  distributor_id: string;
  order_id: string;
  driver_id: string;
  sequence: number;
  status: string;
  closed_reason: string | null;
  assigned_at: Date;
  assigned_by_name: string | null;
  submitted_at: Date | null;
  confirmed_at: Date | null;
  confirmed_by_name: string | null;
  rejected_at: Date | null;
  rejected_by_name: string | null;
  rejection_reason: string | null;
  verification_attempts: number;
  has_code: boolean;
}

interface HarnessOptions {
  orderStatus?: string;
  assignment?: AssignmentState | null;
  driverActive?: boolean;
  driverMissing?: boolean;
  permissions?: readonly string[];
  routeIds?: string[];
  packingOrderIds?: string[];
}

async function withApp(
  options: HarnessOptions,
  run: (ctx: {
    call: (
      method: 'POST' | 'PUT',
      url: string,
      opts?: { body?: unknown; key?: string | null },
    ) => Promise<InjectResponse>;
    orderState: { status: string; cancel_reason: string | null };
    assignments: AssignmentState[];
    codesEnsured: string[];
    codesRevoked: string[];
    audits: string[];
  }) => Promise<void>,
) {
  const orderState = {
    id: ORDER_ID,
    distributor_id: DIST_A,
    status: options.orderStatus ?? 'packing',
    delivery_date: '2026-12-07',
    delivery_slot: '10:00',
    cancel_reason: null as string | null,
  };
  const assignments: AssignmentState[] =
    options.assignment === null
      ? []
      : [
          options.assignment ?? {
            id: ASSIGN_A,
            distributor_id: DIST_A,
            order_id: ORDER_ID,
            driver_id: DRIVER_A,
            sequence: 1,
            status: 'assigned',
            closed_reason: null,
            assigned_at: new Date('2026-12-07T07:00:00.000Z'),
            assigned_by_name: 'distributor_admin',
            submitted_at: null,
            confirmed_at: null,
            confirmed_by_name: null,
            rejected_at: null,
            rejected_by_name: null,
            rejection_reason: null,
            verification_attempts: 0,
            has_code: false,
          },
        ];
  const codesEnsured: string[] = [];
  const codesRevoked: string[] = [];
  const audits: string[] = [];

  const appDb = fakeTenantPool((sql, params) => {
    if (sql.includes('delivery.ensure_verification_code')) {
      const id = String(params?.[0]);
      codesEnsured.push(id);
      const a = assignments.find((x) => x.id === id);
      if (a) a.has_code = true;
      return { rows: [{ ensure_verification_code: true }] };
    }
    if (sql.includes('delivery.revoke_verification_code')) {
      const id = String(params?.[0]);
      codesRevoked.push(id);
      const a = assignments.find((x) => x.id === id);
      if (a) a.has_code = false;
      return { rows: [{ revoke_verification_code: true }] };
    }
    if (sql.includes('SELECT id FROM ordering.orders WHERE id = $1')) {
      return { rows: params?.[0] === ORDER_ID ? [{ id: ORDER_ID }] : [] };
    }
    if (sql.includes('SELECT id, distributor_id, status') && sql.includes('FROM ordering.orders')) {
      return {
        rows:
          params?.[0] === ORDER_ID
            ? [
                {
                  id: orderState.id,
                  distributor_id: orderState.distributor_id,
                  status: orderState.status,
                  delivery_date: orderState.delivery_date,
                },
              ]
            : [],
      };
    }
    if (sql.includes('FROM ordering.orders o') && sql.includes('JOIN tenancy.distributors')) {
      if (params?.[0] !== ORDER_ID) return { rows: [] };
      return {
        rows: [
          {
            id: ORDER_ID,
            number: 'ORD-1001',
            status: orderState.status,
            created_at: new Date('2026-12-07T06:00:00.000Z'),
            delivery_date: orderState.delivery_date,
            delivery_slot: orderState.delivery_slot,
            cancel_reason: orderState.cancel_reason,
            distributor_id: DIST_A,
            distributor_name: 'پخش البرز',
            shop_id: SHOP_A,
            shop_name: 'فروشگاه بهار',
            shop_phone: '+989120001122',
            shop_city: 'تهران',
            shop_address: 'خیابان انقلاب',
          },
        ],
      };
    }
    if (sql.includes('FROM ordering.order_items') && !sql.includes('FROM delivery.assignments')) {
      return { rows: [{ id: ITEM_ID, name: 'روغن', qty: 5, units_per_carton: 12 }] };
    }
    if (
      sql.includes('FROM delivery.assignments d') &&
      sql.includes('JOIN ordering.orders o') &&
      sql.includes('s.name AS retailer_name')
    ) {
      const a = assignments.find((x) => x.id === params?.[0]);
      if (!a) return { rows: [] };
      return {
        rows: [
          {
            ...a,
            order_number: 'ORD-1001',
            order_status: orderState.status,
            delivery_date: orderState.delivery_date,
            delivery_slot: orderState.delivery_slot,
            retailer_name: 'فروشگاه بهار',
            shop_city: 'تهران',
            shop_address: 'خیابان انقلاب',
            cartons: 5,
          },
        ],
      };
    }
    if (sql.includes('SELECT EXISTS') && sql.includes('FROM delivery.assignments')) {
      const has = assignments.some(
        (a) =>
          a.order_id === params?.[0] &&
          (a.status === 'assigned' || a.status === 'awaiting_confirmation'),
      );
      return { rows: [{ active: has }] };
    }
    if (sql.includes('FROM delivery.assignments') && sql.includes('LIMIT 1')) {
      const active =
        assignments.find(
          (a) =>
            a.order_id === params?.[0] &&
            (a.status === 'assigned' || a.status === 'awaiting_confirmation'),
        ) ?? assignments.at(-1);
      return { rows: active ? [active] : [] };
    }
    if (
      sql.includes("status IN ('assigned', 'awaiting_confirmation')") &&
      sql.includes('FOR UPDATE')
    ) {
      const active = assignments.find(
        (a) =>
          a.order_id === params?.[0] &&
          (a.status === 'assigned' || a.status === 'awaiting_confirmation'),
      );
      return { rows: active ? [active] : [] };
    }
    if (
      sql.includes("status = 'assigned'") &&
      sql.includes('FOR UPDATE') &&
      !sql.includes("o.status = 'packing'")
    ) {
      const active = assignments.find((a) => a.order_id === params?.[0] && a.status === 'assigned');
      return { rows: active ? [active] : [] };
    }
    if (sql.includes("o.status = 'packing'") && sql.includes('FOR UPDATE OF d, o')) {
      const ids = options.packingOrderIds ?? [ORDER_ID];
      return {
        rows: ids.map((oid, i) => ({
          assignment_id: assignments[i]?.id ?? ASSIGN_A,
          order_id: oid,
        })),
      };
    }
    if (sql.includes('SELECT d.id') && sql.includes('o.delivery_date = CURRENT_DATE')) {
      const ids = options.routeIds ?? [ASSIGN_A, ASSIGN_B];
      return { rows: ids.map((id) => ({ id })) };
    }
    if (sql.includes('COALESCE(max(d.sequence), 0)')) {
      return { rows: [{ max_seq: 2 }] };
    }
    if (sql.includes('INSERT INTO delivery.assignments')) {
      assignments.push({
        id: String(params?.[0]),
        distributor_id: String(params?.[1]),
        order_id: String(params?.[2]),
        driver_id: String(params?.[3]),
        sequence: Number(params?.[4]),
        status: 'assigned',
        closed_reason: null,
        assigned_at: new Date(),
        assigned_by_name: String(params?.[6]),
        submitted_at: null,
        confirmed_at: null,
        confirmed_by_name: null,
        rejected_at: null,
        rejected_by_name: null,
        rejection_reason: null,
        verification_attempts: 0,
        has_code: false,
      });
      return { rows: [] };
    }
    if (sql.includes('UPDATE delivery.assignments') && sql.includes("status = 'cancelled'")) {
      const a = assignments.find((x) => x.id === params?.[0]);
      if (!a) return { rows: [], rowCount: 0 };
      a.status = 'cancelled';
      a.closed_reason = sql.includes('order_cancelled')
        ? 'order_cancelled'
        : sql.includes('reassigned')
          ? 'reassigned'
          : sql.includes('unassigned')
            ? 'unassigned'
            : 'admin_cancelled';
      return { rows: [{ id: a.id }], rowCount: 1 };
    }
    if (sql.includes('UPDATE delivery.assignments') && sql.includes('SET sequence =')) {
      const a = assignments.find((x) => x.id === params?.[0]);
      if (a) a.sequence = Number(params?.[1]);
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes("UPDATE ordering.orders SET status = 'shipped'")) {
      if (orderState.status !== 'packing') return { rows: [], rowCount: 0 };
      orderState.status = 'shipped';
      return { rows: [{ id: ORDER_ID }], rowCount: 1 };
    }
    if (sql.includes('UPDATE ordering.orders') && sql.includes("SET status = 'cancelled'")) {
      orderState.status = 'cancelled';
      orderState.cancel_reason = String(params?.[1]);
      return { rows: [{ id: ORDER_ID }], rowCount: 1 };
    }
    if (sql.includes('UPDATE ordering.orders') && sql.includes('SET status = $2')) {
      orderState.status = String(params?.[1]);
      return { rows: [{ id: ORDER_ID }], rowCount: 1 };
    }
    if (sql.includes('INSERT INTO platform.audit_log')) {
      const actionMatch = /'([a-z0-9_]+)'\s*,\s*'(?:delivery|account|order)'/.exec(sql);
      if (actionMatch?.[1]) audits.push(actionMatch[1]);
      return { rows: [] };
    }
    return { rows: [] };
  });

  const identityPool = fakeTenantPool((sql, params) => {
    if (sql.includes('FROM identity.accounts a') && sql.includes('WHERE a.id = $1')) {
      if (options.driverMissing) return { rows: [] };
      const id = String(params?.[0]);
      return {
        rows: [
          {
            id,
            distributor_id: DIST_A,
            username: id === DRIVER_B ? 'driver.b' : 'driver.a',
            name: id === DRIVER_B ? 'راننده ب' : 'راننده الف',
            phone: '+989121112233',
            vehicle_type: null,
            vehicle_plate: null,
            status: options.driverActive === false ? 'inactive' : 'active',
            created_at: new Date('2026-12-01T08:00:00.000Z'),
            password_updated_at: new Date('2026-12-01T08:00:00.000Z'),
            last_login_at: null,
          },
        ],
      };
    }
    if (sql.includes('FROM identity.accounts a') && sql.includes('ANY($1::uuid[])')) {
      const ids = (params?.[0] as string[]) ?? [];
      return {
        rows: ids.map((id) => ({
          id,
          username_norm: id === DRIVER_B ? 'driver.b' : 'driver.a',
        })),
      };
    }
    return { rows: [] };
  });

  const app = await buildApp({
    config: testConfig(),
    healthChecks: [],
    verifier: {
      verify: () => Promise.resolve({ sub: STAFF_ID, typ: 'staff', sid: 'sid-del', sv: 0 }),
    },
    sessionAuthority: allowAllSessionAuthority('staff', {
      accountId: STAFF_ID,
      distributorId: DIST_A,
      permissions: options.permissions ?? [
        'orders.view',
        'orders.update',
        'orders.cancel',
        'orders.deliver_manual',
        'deliveries.assign',
      ],
    }),
    appDb: appDb.pool,
    driverAuth: { identityPool: identityPool.pool } as unknown as DriverAuthRuntime,
    deliveryIdempotency: new InMemoryIdempotencyStore(),
  });

  const call = (
    method: 'POST' | 'PUT',
    url: string,
    opts: { body?: unknown; key?: string | null } = {},
  ) =>
    app.inject({
      method,
      url,
      headers: {
        authorization: 'Bearer tok',
        ...(opts.key === null ? {} : { 'idempotency-key': opts.key ?? KEY_1 }),
        ...(opts.body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(opts.body !== undefined ? { payload: opts.body as Record<string, unknown> } : {}),
    });

  try {
    await run({ call, orderState, assignments, codesEnsured, codesRevoked, audits });
  } finally {
    await app.close();
  }
}

describe('B10 PUT /v1/admin/orders/{id}/driver', () => {
  it('assigns, ensures code when shipped, reassigns, unassigns, and replays idempotently', async () => {
    await withApp(
      { orderStatus: 'shipped', assignment: null },
      async ({ call, assignments, codesEnsured, codesRevoked }) => {
        const assign = await call('PUT', `/v1/admin/orders/${ORDER_ID}/driver`, {
          body: { driverId: DRIVER_A },
          key: KEY_1,
        });
        expect(assign.statusCode).toBe(200);
        expect(assign.headers['cache-control']).toBe('no-store');
        expect(assign.json()).toMatchObject({
          id: ORDER_ID,
          delivery: {
            driverId: DRIVER_A,
            driverName: 'راننده الف',
            sequence: 3,
            status: 'assigned',
          },
        });
        expect(codesEnsured).toHaveLength(1);

        const replay = await call('PUT', `/v1/admin/orders/${ORDER_ID}/driver`, {
          body: { driverId: DRIVER_A },
          key: KEY_1,
        });
        expect(replay.statusCode).toBe(200);
        expect(assignments).toHaveLength(1);

        const reuse = await call('PUT', `/v1/admin/orders/${ORDER_ID}/driver`, {
          body: { driverId: DRIVER_B },
          key: KEY_1,
        });
        expect(reuse.statusCode).toBe(422);
        expect(reuse.json()).toMatchObject({ error: { code: 'IDEMPOTENCY_KEY_REUSE' } });

        const unassign = await call('PUT', `/v1/admin/orders/${ORDER_ID}/driver`, {
          body: { driverId: null },
          key: KEY_2,
        });
        expect(unassign.statusCode).toBe(200);
        expect(assignments[0]?.closed_reason).toBe('unassigned');
        expect(codesRevoked).toEqual([assignments[0]!.id]);
      },
    );
  });

  it('rejects awaiting_confirmation, inactive driver, pending order, and missing permission', async () => {
    await withApp(
      {
        assignment: {
          id: ASSIGN_A,
          distributor_id: DIST_A,
          order_id: ORDER_ID,
          driver_id: DRIVER_A,
          sequence: 1,
          status: 'awaiting_confirmation',
          closed_reason: null,
          assigned_at: new Date(),
          assigned_by_name: null,
          submitted_at: new Date(),
          confirmed_at: null,
          confirmed_by_name: null,
          rejected_at: null,
          rejected_by_name: null,
          rejection_reason: null,
          verification_attempts: 0,
          has_code: true,
        },
      },
      async ({ call }) => {
        const res = await call('PUT', `/v1/admin/orders/${ORDER_ID}/driver`, {
          body: { driverId: DRIVER_B },
        });
        expect(res.statusCode).toBe(409);
        expect(res.json()).toMatchObject({ error: { code: 'DELIVERY_AWAITING_CONFIRMATION' } });
      },
    );

    await withApp({ assignment: null, driverActive: false }, async ({ call }) => {
      const res = await call('PUT', `/v1/admin/orders/${ORDER_ID}/driver`, {
        body: { driverId: DRIVER_A },
      });
      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({ error: { code: 'driver_inactive' } });
    });

    await withApp({ orderStatus: 'pending', assignment: null }, async ({ call }) => {
      const res = await call('PUT', `/v1/admin/orders/${ORDER_ID}/driver`, {
        body: { driverId: DRIVER_A },
      });
      expect(res.statusCode).toBe(409);
    });

    await withApp({ permissions: ['orders.view'] }, async ({ call }) => {
      const res = await call('PUT', `/v1/admin/orders/${ORDER_ID}/driver`, {
        body: { driverId: DRIVER_A },
      });
      expect(res.statusCode).toBe(403);
    });
  });
});

describe('B66 PUT /v1/admin/drivers/{id}/route and B67 POST /v1/admin/drivers/{id}/dispatch', () => {
  it('B66 reorders today deliveries and rejects duplicate or incomplete lists', async () => {
    await withApp({ routeIds: [ASSIGN_A, ASSIGN_B] }, async ({ call, audits }) => {
      const ok = await call('PUT', `/v1/admin/drivers/${DRIVER_A}/route`, {
        body: { deliveryIds: [ASSIGN_B, ASSIGN_A] },
        key: null,
      });
      expect(ok.statusCode).toBe(200);
      expect(ok.json()).toEqual({ deliveryIds: [ASSIGN_B, ASSIGN_A] });
      expect(audits).toContain('driver_route_reordered');

      const partial = await call('PUT', `/v1/admin/drivers/${DRIVER_A}/route`, {
        body: { deliveryIds: [ASSIGN_A] },
        key: null,
      });
      expect(partial.statusCode).toBe(400);

      const dup = await call('PUT', `/v1/admin/drivers/${DRIVER_A}/route`, {
        body: { deliveryIds: [ASSIGN_A, ASSIGN_A] },
        key: null,
      });
      expect(dup.statusCode).toBe(400);
    });
  });

  it('B67 dispatches packing orders to shipped, ensures codes, and replays idempotently', async () => {
    await withApp({}, async ({ call, orderState, codesEnsured }) => {
      const res = await call('POST', `/v1/admin/drivers/${DRIVER_A}/dispatch`, { key: KEY_1 });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ shipped: 1 });
      expect(orderState.status).toBe('shipped');
      expect(codesEnsured).toEqual([ASSIGN_A]);

      const replay = await call('POST', `/v1/admin/drivers/${DRIVER_A}/dispatch`, { key: KEY_1 });
      expect(replay.statusCode).toBe(200);
      expect(replay.json()).toEqual({ shipped: 1 });
      expect(codesEnsured).toHaveLength(1);
    });

    await withApp({ packingOrderIds: [] }, async ({ call }) => {
      const empty = await call('POST', `/v1/admin/drivers/${DRIVER_A}/dispatch`);
      expect(empty.statusCode).toBe(409);
      expect(empty.json()).toMatchObject({ error: { code: 'INVALID_TRANSITION' } });
    });
  });
});

describe('B81 POST /v1/admin/deliveries/{id}/cancel', () => {
  it('cancels active delivery with admin_cancelled, revokes code, leaves order unchanged', async () => {
    await withApp(
      { orderStatus: 'shipped' },
      async ({ call, orderState, assignments, codesRevoked }) => {
        const res = await call('POST', `/v1/admin/deliveries/${ASSIGN_A}/cancel`, {
          body: { reason: 'عدم حضور راننده' },
          key: KEY_1,
        });
        expect(res.statusCode).toBe(200);
        expect(res.headers['cache-control']).toBe('no-store');
        expect(res.json()).toMatchObject({
          id: ASSIGN_A,
          status: 'cancelled',
          closedReason: 'admin_cancelled',
        });
        expect(orderState.status).toBe('shipped');
        expect(codesRevoked).toEqual([ASSIGN_A]);
        expect(assignments[0]?.status).toBe('cancelled');
      },
    );

    await withApp(
      {
        assignment: {
          id: ASSIGN_A,
          distributor_id: DIST_A,
          order_id: ORDER_ID,
          driver_id: DRIVER_A,
          sequence: 1,
          status: 'confirmed',
          closed_reason: null,
          assigned_at: new Date(),
          assigned_by_name: null,
          submitted_at: new Date(),
          confirmed_at: new Date(),
          confirmed_by_name: 'admin',
          rejected_at: null,
          rejected_by_name: null,
          rejection_reason: null,
          verification_attempts: 0,
          has_code: false,
        },
      },
      async ({ call }) => {
        const res = await call('POST', `/v1/admin/deliveries/${ASSIGN_A}/cancel`, {
          body: { reason: 'دلیل معتبر' },
        });
        expect(res.statusCode).toBe(409);
        expect(res.json()).toMatchObject({ error: { code: 'DELIVERY_NOT_ACTIVE' } });
      },
    );
  });
});

describe('B9 POST /v1/admin/orders/{id}/transition', () => {
  it('advances packing -> shipped and ensures code on assigned delivery', async () => {
    await withApp({ orderStatus: 'packing' }, async ({ call, orderState, codesEnsured }) => {
      const res = await call('POST', `/v1/admin/orders/${ORDER_ID}/transition`, {
        body: { status: 'shipped' },
        key: KEY_1,
      });
      expect(res.statusCode).toBe(200);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.json()).toMatchObject({ id: ORDER_ID, status: 'shipped' });
      expect(orderState.status).toBe('shipped');
      expect(codesEnsured).toEqual([ASSIGN_A]);
    });
  });

  it('forbids manual delivered with active driver and shipped->cancelled', async () => {
    await withApp({ orderStatus: 'shipped' }, async ({ call }) => {
      const manualBlocked = await call('POST', `/v1/admin/orders/${ORDER_ID}/transition`, {
        body: { status: 'delivered', note: 'تحویل دستی بدون راننده' },
        key: KEY_1,
      });
      expect(manualBlocked.statusCode).toBe(409);
      expect(manualBlocked.json()).toMatchObject({ error: { code: 'ACTIVE_DELIVERY_EXISTS' } });

      const cancelShipped = await call('POST', `/v1/admin/orders/${ORDER_ID}/transition`, {
        body: { status: 'cancelled', note: 'درخواست لغو' },
        key: KEY_2,
      });
      expect(cancelShipped.statusCode).toBe(409);
      expect(cancelShipped.json()).toMatchObject({ error: { code: 'ORDER_NOT_CANCELLABLE' } });
    });
  });

  it('allows manual delivered without active driver and cancels packing order closing active delivery', async () => {
    await withApp({ orderStatus: 'shipped', assignment: null }, async ({ call, orderState }) => {
      const delivered = await call('POST', `/v1/admin/orders/${ORDER_ID}/transition`, {
        body: { status: 'delivered', note: 'تحویل حضوری توسط انبار' },
      });
      expect(delivered.statusCode).toBe(200);
      expect(orderState.status).toBe('delivered');
    });

    await withApp(
      { orderStatus: 'packing' },
      async ({ call, orderState, assignments, codesRevoked }) => {
        const cancelled = await call('POST', `/v1/admin/orders/${ORDER_ID}/transition`, {
          body: { status: 'cancelled', note: 'عدم موجودی کالا' },
        });
        expect(cancelled.statusCode).toBe(200);
        expect(orderState.status).toBe('cancelled');
        expect(orderState.cancel_reason).toBe('عدم موجودی کالا');
        expect(assignments[0]?.closed_reason).toBe('order_cancelled');
        expect(codesRevoked).toEqual([ASSIGN_A]);
      },
    );
  });

  it('enforces per-target permissions (orders.update / orders.cancel / orders.deliver_manual)', async () => {
    await withApp({ orderStatus: 'pending', permissions: ['orders.update'] }, async ({ call }) => {
      const cancelDenied = await call('POST', `/v1/admin/orders/${ORDER_ID}/transition`, {
        body: { status: 'cancelled', note: 'تست دسترسی' },
      });
      expect(cancelDenied.statusCode).toBe(403);
    });
    await withApp(
      { orderStatus: 'shipped', assignment: null, permissions: ['orders.update'] },
      async ({ call }) => {
        const deliverDenied = await call('POST', `/v1/admin/orders/${ORDER_ID}/transition`, {
          body: { status: 'delivered', note: 'تحویل دستی' },
        });
        expect(deliverDenied.statusCode).toBe(403);
      },
    );
  });

  it('rejects transitions from awaiting_payment with 409 INVALID_TRANSITION (A31 PR-A)', async () => {
    await withApp({ orderStatus: 'awaiting_payment', assignment: null }, async ({ call }) => {
      for (const body of [{ status: 'confirmed' }, { status: 'cancelled', note: 'عدم پرداخت' }]) {
        const res = await call('POST', `/v1/admin/orders/${ORDER_ID}/transition`, { body });
        expect(res.statusCode).toBe(409);
        expect(res.json()).toMatchObject({ error: { code: 'INVALID_TRANSITION' } });
      }
    });
  });
});
