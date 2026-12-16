import { describe, expect, it } from 'vitest';
import { buildApp, type App } from '../../src/app.js';
import type { DriverAuthRuntime } from '../../src/modules/identity/application/driverAuth.js';
import type { AccessTokenVerifier } from '../../src/platform/auth/jwt.js';
import type {
  SessionAuthority,
  SessionSnapshot,
} from '../../src/platform/auth/sessionAuthority.js';
import { InMemoryIdempotencyStore } from '../../src/platform/http/idempotency.js';
import { testConfig } from '../helpers/config.js';
import { fakeTenantPool } from '../helpers/fakeTenantPool.js';

const DIST_A = '77000000-0000-4000-8000-0000000000d1';
const STAFF_ID = '77000000-0000-4000-8000-0000000000a1';
const DRIVER_ID = '77000000-0000-4000-8000-0000000000c1';
const SHOP_ID = '77000000-0000-4000-8000-0000000000e1';
const ORDER_ID = '77000000-0000-4000-8000-0000000000b1';
const DELIVERY_ID = '77000000-0000-4000-8000-0000000000f1';

interface Actor {
  sid: string;
  accountId: string;
  typ: 'staff' | 'driver' | 'shopkeeper';
  distributorId: string | null;
  permissions: string[];
}

const ACTORS = new Map<string, Actor>([
  [
    'staff-tok',
    {
      sid: 'sid-staff',
      accountId: STAFF_ID,
      typ: 'staff',
      distributorId: DIST_A,
      permissions: [
        'drivers.view',
        'drivers.manage',
        'orders.view',
        'orders.update',
        'orders.cancel',
        'deliveries.view',
        'deliveries.assign',
        'deliveries.confirm',
        'deliveries.reject',
        'deliveries.cancel',
      ],
    },
  ],
  [
    'driver-tok',
    {
      sid: 'sid-driver',
      accountId: DRIVER_ID,
      typ: 'driver',
      distributorId: DIST_A,
      permissions: [],
    },
  ],
]);

const verifier: AccessTokenVerifier = {
  verify: (token) => {
    const actor = ACTORS.get(token);
    if (!actor) return Promise.reject(new Error('unknown token'));
    return Promise.resolve({ sub: actor.accountId, typ: actor.typ, sid: actor.sid, sv: 0 });
  },
};

const authority: SessionAuthority = {
  hasPgFallback: true,
  check: (sid) => {
    const actor = [...ACTORS.values()].find((a) => a.sid === sid);
    if (!actor) return Promise.resolve({ status: 'revoked', reason: 'missing' });
    const row: SessionSnapshot = {
      sid: actor.sid,
      accountId: actor.accountId,
      typ: actor.typ,
      familyId: `fam-${actor.sid}`,
      sessionVersion: 0,
      accountStatus: 'active',
      revokedAt: null,
      distributorId: actor.distributorId,
      staffRole: actor.typ === 'staff' ? 'distributor_admin' : null,
      permissions: actor.permissions,
      mustChangePassword: false,
    };
    return Promise.resolve({ status: 'active', row });
  },
  rememberLive: () => Promise.resolve(),
  deny: () => Promise.resolve(),
  invalidateLive: () => Promise.resolve(),
  breakerState: () => 'closed',
  pgFallbackTotal: () => 0,
  pgLookupsFor: () => 0,
};

function createE2eHarness(opts?: { simulateConcurrentCancelBeforeC8Update?: boolean }) {
  const lockKeys: string[] = [];
  const order = {
    id: ORDER_ID,
    distributor_id: DIST_A,
    shop_id: SHOP_ID,
    number: 'ORD-7701',
    status: 'packing',
    delivery_date: '2026-12-09',
    delivery_slot: '10:00',
    cancel_reason: null as string | null,
  };
  let assignment: {
    id: string;
    distributor_id: string;
    order_id: string;
    driver_id: string;
    sequence: number;
    status: string;
    closed_reason: string | null;
    assigned_at: Date;
    assigned_by: string;
    assigned_by_name: string;
    submitted_at: Date | null;
    confirmed_at: Date | null;
    confirmed_by: string | null;
    confirmed_by_name: string | null;
    rejected_at: Date | null;
    rejected_by: string | null;
    rejected_by_name: string | null;
    rejection_reason: string | null;
    cancelled_at: Date | null;
    cancelled_by: string | null;
    cancelled_by_name: string | null;
    cancel_reason: string | null;
    verification_code: string | null;
    verification_attempts: number;
    verification_locked_until: Date | null;
    updated_at: Date;
  } | null = null;
  let cancelSimulated = false;

  const tenant = fakeTenantPool((sql, params) => {
    if (sql.includes('CURRENT_DATE::text AS today')) {
      return { rows: [{ today: '2026-12-09' }] };
    }
    if (sql.includes('pg_advisory_xact_lock')) {
      lockKeys.push(String(params?.[0] ?? ''));
      return { rows: [] };
    }
    if (sql.includes('SELECT id FROM ordering.orders WHERE id = $1')) {
      return { rows: [{ id: order.id }] };
    }
    if (sql.includes('SELECT id, distributor_id, status') && sql.includes('FROM ordering.orders')) {
      return {
        rows: [
          {
            id: order.id,
            distributor_id: order.distributor_id,
            status: order.status,
            delivery_date: order.delivery_date,
          },
        ],
      };
    }
    if (sql.includes('FROM ordering.orders o') && sql.includes('JOIN tenancy.distributors')) {
      return {
        rows: [
          {
            id: order.id,
            number: order.number,
            status: order.status,
            created_at: new Date('2026-12-09T08:00:00.000Z'),
            delivery_date: order.delivery_date,
            delivery_slot: order.delivery_slot,
            cancel_reason: order.cancel_reason,
            distributor_id: DIST_A,
            distributor_name: 'پخش البرز',
            shop_id: SHOP_ID,
            shop_name: 'فروشگاه بهار',
            shop_phone: '+989120001100',
            shop_city: 'تهران',
            shop_address: 'خیابان انقلاب',
          },
        ],
      };
    }
    if (sql.includes('SELECT EXISTS') && sql.includes('FROM delivery.assignments')) {
      return {
        rows: [
          {
            active:
              assignment !== null &&
              (assignment.status === 'assigned' || assignment.status === 'awaiting_confirmation'),
          },
        ],
      };
    }
    if (sql.includes('SELECT COALESCE(max(d.sequence)')) {
      return { rows: [{ max_seq: assignment ? assignment.sequence : 0 }] };
    }
    if (sql.includes('FROM delivery.assignments') && sql.includes('FOR UPDATE')) {
      return {
        rows:
          assignment &&
          (assignment.status === 'assigned' || assignment.status === 'awaiting_confirmation')
            ? [{ id: assignment.id, driver_id: assignment.driver_id, status: assignment.status }]
            : [],
      };
    }
    if (sql.includes('INSERT INTO delivery.assignments')) {
      assignment = {
        id: String(params?.[0] ?? DELIVERY_ID),
        distributor_id: DIST_A,
        order_id: ORDER_ID,
        driver_id: DRIVER_ID,
        sequence: Number(params?.[4] ?? 1),
        status: 'assigned',
        closed_reason: null,
        assigned_at: new Date('2026-12-09T09:00:00.000Z'),
        assigned_by: STAFF_ID,
        assigned_by_name: 'distributor_admin',
        submitted_at: null,
        confirmed_at: null,
        confirmed_by: null,
        confirmed_by_name: null,
        rejected_at: null,
        rejected_by: null,
        rejected_by_name: null,
        rejection_reason: null,
        cancelled_at: null,
        cancelled_by: null,
        cancelled_by_name: null,
        cancel_reason: null,
        verification_code: null,
        verification_attempts: 0,
        verification_locked_until: null,
        updated_at: new Date('2026-12-09T09:00:00.000Z'),
      };
      return { rows: [{ id: DELIVERY_ID }] };
    }
    if (sql.includes('ensure_verification_code')) {
      if (assignment) assignment.verification_code = String(params?.[1] ?? '654321');
      return { rows: [{ ensure_verification_code: true }] };
    }
    if (sql.includes('revoke_verification_code')) {
      if (assignment) assignment.verification_code = null;
      return { rows: [{ revoke_verification_code: true }] };
    }
    if (
      sql.includes('JOIN ordering.orders o ON o.id = d.order_id') &&
      sql.includes("o.status = 'packing'")
    ) {
      if (!assignment || order.status !== 'packing') return { rows: [] };
      return { rows: [{ assignment_id: assignment.id, order_id: order.id }] };
    }
    if (sql.includes("SET status = 'shipped'")) {
      order.status = 'shipped';
      return { rows: [{ id: order.id }], rowCount: 1 };
    }
    if (sql.includes("SET status = 'delivered'")) {
      order.status = 'delivered';
      return { rows: [{ id: order.id }], rowCount: 1 };
    }
    if (sql.includes('FROM delivery.assignments d') && sql.includes('s.name AS retailer_name')) {
      if (!assignment) return { rows: [] };
      return {
        rows: [
          {
            ...assignment,
            order_number: order.number,
            order_status: order.status,
            delivery_date: order.delivery_date,
            delivery_slot: order.delivery_slot,
            retailer_name: 'فروشگاه بهار',
            shop_city: 'تهران',
            shop_address: 'خیابان انقلاب',
            cartons: 5,
          },
        ],
      };
    }
    if (sql.includes('FROM delivery.assignments') && sql.includes('verification_code')) {
      if (!assignment) return { rows: [] };
      return {
        rows: [
          {
            id: assignment.id,
            sequence: assignment.sequence,
            status: assignment.status,
            closed_reason: assignment.closed_reason,
            assigned_at: assignment.assigned_at,
            submitted_at: assignment.submitted_at,
            confirmed_at: assignment.confirmed_at,
            rejected_at: assignment.rejected_at,
            rejection_reason: assignment.rejection_reason,
            updated_at: assignment.updated_at,
            order_id: order.id,
            order_number: order.number,
            order_status: order.status,
            delivery_date: order.delivery_date,
            delivery_slot: order.delivery_slot,
            shop_name: 'فروشگاه بهار',
            shop_phone: '+989120001100',
            shop_address: 'خیابان انقلاب',
            shop_city: 'تهران',
            shop_lat: 35.7,
            shop_lng: 51.4,
            items_count: 1,
            cartons: 5,
            instructions: null,
            verification_code: assignment.verification_code,
            verification_attempts: assignment.verification_attempts,
            verification_locked_until: assignment.verification_locked_until,
            locked: false,
          },
        ],
      };
    }
    if (sql.includes('FROM delivery.assignments') && sql.includes('JOIN ordering.orders')) {
      if (!assignment) return { rows: [] };
      return {
        rows: [
          {
            id: assignment.id,
            sequence: assignment.sequence,
            status: assignment.status,
            closed_reason: assignment.closed_reason,
            assigned_at: assignment.assigned_at,
            submitted_at: assignment.submitted_at,
            confirmed_at: assignment.confirmed_at,
            rejected_at: assignment.rejected_at,
            rejection_reason: assignment.rejection_reason,
            updated_at: assignment.updated_at,
            order_id: order.id,
            order_number: order.number,
            order_status: order.status,
            delivery_date: order.delivery_date,
            delivery_slot: order.delivery_slot,
            shop_name: 'فروشگاه بهار',
            shop_phone: '+989120001100',
            shop_address: 'خیابان انقلاب',
            shop_city: 'تهران',
            shop_lat: 35.7,
            shop_lng: 51.4,
            items_count: 1,
            cartons: 5,
          },
        ],
      };
    }
    if (sql.includes("SET status = 'awaiting_confirmation'")) {
      if (opts?.simulateConcurrentCancelBeforeC8Update && !cancelSimulated && assignment) {
        cancelSimulated = true;
        assignment.status = 'cancelled';
        assignment.closed_reason = 'admin_cancelled';
        assignment.verification_code = null;
      }
      if (
        !assignment ||
        assignment.status !== 'assigned' ||
        assignment.verification_code !== params?.[1]
      ) {
        return { rows: [] };
      }
      assignment.status = 'awaiting_confirmation';
      assignment.submitted_at = new Date('2026-12-09T10:00:00.000Z');
      return { rows: [{ id: assignment.id }] };
    }
    if (sql.includes("SET status = 'confirmed'")) {
      if (!assignment || assignment.status !== 'awaiting_confirmation') return { rows: [] };
      assignment.status = 'confirmed';
      assignment.confirmed_at = new Date('2026-12-09T10:05:00.000Z');
      assignment.confirmed_by_name = 'distributor_admin';
      return { rows: [{ id: assignment.id }] };
    }
    if (sql.includes("closed_reason = 'admin_cancelled'")) {
      if (
        !assignment ||
        (assignment.status !== 'assigned' && assignment.status !== 'awaiting_confirmation')
      ) {
        return { rows: [] };
      }
      assignment.status = 'cancelled';
      assignment.closed_reason = 'admin_cancelled';
      assignment.cancel_reason = String(params?.[3] ?? '');
      return { rows: [{ id: assignment.id }] };
    }
    if (sql.includes('FROM delivery.assignments')) {
      return {
        rows: assignment
          ? [
              {
                id: assignment.id,
                driver_id: assignment.driver_id,
                status: assignment.status,
                sequence: assignment.sequence,
                submitted_at: assignment.submitted_at,
                confirmed_at: assignment.confirmed_at,
                rejection_reason: assignment.rejection_reason,
              },
            ]
          : [],
      };
    }
    if (sql.includes('FROM ordering.order_items')) {
      return {
        rows: [
          { id: '77000000-0000-4000-8000-000000000099', name: 'شکر', qty: 2, units_per_carton: 10 },
        ],
      };
    }
    return { rows: [] };
  });

  const driverAuth = {
    identityPool: {
      connect: () =>
        Promise.resolve({
          query: (sql: string, params?: unknown[]) => {
            if (sql.includes('FROM identity.accounts a') && sql.includes('WHERE a.id = $1')) {
              return Promise.resolve({
                rows: [
                  {
                    id: DRIVER_ID,
                    distributor_id: DIST_A,
                    username: 'driver.e2e',
                    name: 'راننده تست',
                    phone: '+989121112233',
                    vehicle_type: 'وانت',
                    vehicle_plate: '۱۲ الف ۳۴۵ ایران ۶۶',
                    status: 'active',
                    created_at: new Date('2026-12-09T07:00:00.000Z'),
                    last_login_at: null,
                    password_updated_at: new Date('2026-12-09T07:00:00.000Z'),
                  },
                ],
                rowCount: 1,
              });
            }
            if (sql.includes('FROM identity.accounts a') && sql.includes('ANY($1::uuid[])')) {
              const ids = (params?.[0] as string[]) ?? [];
              return Promise.resolve({
                rows: ids.map((id) => ({ id, username_norm: 'driver.e2e' })),
              });
            }
            return Promise.resolve({ rows: [], rowCount: 0 });
          },
          release: () => undefined,
        }),
    },
  } as unknown as DriverAuthRuntime;

  return {
    lockKeys,
    getAssignment: () => assignment,
    getOrder: () => order,
    tenant,
    driverAuth,
  };
}

describe('Phase 1 E2E HTTP lifecycle and C8/B81 lock guard', () => {
  it('completes CORS preflight -> B10 -> B67 -> C5 -> C7 -> C8 -> B68 -> B69 -> delivered', async () => {
    const h = createE2eHarness();
    const app: App = await buildApp({
      config: testConfig({ CORS_ALLOWED_ORIGINS: 'http://localhost:8445' }),
      healthChecks: [],
      verifier,
      sessionAuthority: authority,
      appDb: h.tenant.pool,
      driverAuth: h.driverAuth,
      deliveryIdempotency: new InMemoryIdempotencyStore(),
    });
    try {
      const preflight = await app.inject({
        method: 'OPTIONS',
        url: '/v1/driver/deliveries/x/verification',
        headers: {
          origin: 'http://localhost:8445',
          'access-control-request-method': 'POST',
          'access-control-request-headers': 'Authorization, Content-Type, Idempotency-Key',
        },
      });
      expect(preflight.statusCode).toBe(204);
      expect(preflight.headers['access-control-allow-origin']).toBe('http://localhost:8445');

      const assign = await app.inject({
        method: 'PUT',
        url: `/v1/admin/orders/${ORDER_ID}/driver`,
        headers: {
          authorization: 'Bearer staff-tok',
          'idempotency-key': 'e2e-b10-key-0123456789',
        },
        payload: { driverId: DRIVER_ID },
      });
      expect(assign.statusCode).toBe(200);

      const dispatch = await app.inject({
        method: 'POST',
        url: `/v1/admin/drivers/${DRIVER_ID}/dispatch`,
        headers: {
          authorization: 'Bearer staff-tok',
          'idempotency-key': 'e2e-b67-key-0123456789',
        },
      });
      expect(dispatch.statusCode).toBe(200);
      expect(dispatch.json()).toEqual({ shipped: 1 });
      const deliveryId = h.getAssignment()!.id;
      const code = h.getAssignment()?.verification_code;
      expect(code).toMatch(/^\d{6}$/);

      const today = await app.inject({
        method: 'GET',
        url: '/v1/driver/today',
        headers: { authorization: 'Bearer driver-tok', origin: 'http://localhost:8445' },
      });
      expect(today.statusCode).toBe(200);
      expect(today.headers['access-control-allow-origin']).toBe('http://localhost:8445');
      expect((today.json() as { stops: Array<{ id: string }> }).stops[0]?.id).toBe(deliveryId);

      const task = await app.inject({
        method: 'GET',
        url: `/v1/driver/deliveries/${deliveryId}`,
        headers: { authorization: 'Bearer driver-tok' },
      });
      expect(task.statusCode).toBe(200);
      expect(
        (task.json() as { verification: { canSubmitCode: boolean } }).verification.canSubmitCode,
      ).toBe(true);

      const verify = await app.inject({
        method: 'POST',
        url: `/v1/driver/deliveries/${deliveryId}/verification`,
        headers: {
          authorization: 'Bearer driver-tok',
          'idempotency-key': 'e2e-c8-key-0123456789abcdef',
        },
        payload: { code },
      });
      expect(verify.statusCode).toBe(200);
      expect((verify.json() as { ok: boolean; outcome: string }).outcome).toBe('valid');
      expect(h.lockKeys).toContain(`delivery:${deliveryId}`);

      const list = await app.inject({
        method: 'GET',
        url: '/v1/admin/deliveries?status=awaiting_confirmation',
        headers: { authorization: 'Bearer staff-tok' },
      });
      expect(list.statusCode).toBe(200);
      expect((list.json() as Array<{ id: string }>)[0]?.id).toBe(deliveryId);

      const confirm = await app.inject({
        method: 'POST',
        url: `/v1/admin/deliveries/${deliveryId}/confirm`,
        headers: {
          authorization: 'Bearer staff-tok',
          'idempotency-key': 'e2e-b69-key-0123456789',
        },
      });
      expect(confirm.statusCode).toBe(200);
      expect(confirm.json() as { status: string; orderStatus: string }).toMatchObject({
        status: 'confirmed',
        orderStatus: 'delivered',
      });
    } finally {
      await app.close();
    }
  });

  it('prevents C8 from overwriting a concurrently cancelled delivery even if B81 committed right before UPDATE', async () => {
    const h = createE2eHarness({ simulateConcurrentCancelBeforeC8Update: true });
    const app: App = await buildApp({
      config: testConfig({ CORS_ALLOWED_ORIGINS: 'http://localhost:8445' }),
      healthChecks: [],
      verifier,
      sessionAuthority: authority,
      appDb: h.tenant.pool,
      driverAuth: h.driverAuth,
      deliveryIdempotency: new InMemoryIdempotencyStore(),
    });
    try {
      await app.inject({
        method: 'PUT',
        url: `/v1/admin/orders/${ORDER_ID}/driver`,
        headers: {
          authorization: 'Bearer staff-tok',
          'idempotency-key': 'race-b10-key-0123456789',
        },
        payload: { driverId: DRIVER_ID },
      });
      await app.inject({
        method: 'POST',
        url: `/v1/admin/drivers/${DRIVER_ID}/dispatch`,
        headers: {
          authorization: 'Bearer staff-tok',
          'idempotency-key': 'race-b67-key-0123456789',
        },
      });
      const deliveryId = h.getAssignment()!.id;
      const code = h.getAssignment()!.verification_code!;

      const c8 = await app.inject({
        method: 'POST',
        url: `/v1/driver/deliveries/${deliveryId}/verification`,
        headers: {
          authorization: 'Bearer driver-tok',
          'idempotency-key': 'race-c8-key-0123456789abcdef',
        },
        payload: { code },
      });
      expect(c8.statusCode).toBe(200);
      expect(c8.json()).toMatchObject({ ok: false, outcome: 'not_assigned' });
      expect(h.getAssignment()?.status).toBe('cancelled');
      expect(h.getAssignment()?.closed_reason).toBe('admin_cancelled');
    } finally {
      await app.close();
    }
  });
});
