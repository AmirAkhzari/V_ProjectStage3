import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { buildApp, type App } from '../../src/app.js';
import type { DriverAuthRuntime } from '../../src/modules/identity/application/driverAuth.js';
import type { PasswordHasher } from '../../src/modules/identity/application/ports.js';
import type { AccessTokenVerifier } from '../../src/platform/auth/jwt.js';
import type {
  SessionAuthority,
  SessionSnapshot,
  StaffRole,
} from '../../src/platform/auth/sessionAuthority.js';
import { withTenant } from '../../src/platform/db/tenant.js';
import { testConfig } from '../helpers/config.js';
import {
  attachPgTeardownGuard,
  startPostgresWithRoles,
  type StartedPostgresRoles,
} from '../helpers/containers.js';

const DIST_A = '1d000000-0000-4000-8000-0000000000a1';
const DIST_B = '1d000000-0000-4000-8000-0000000000b1';
const STAFF_A = '1f000000-0000-4000-8000-0000000000a1';
const SHOP_A = '20000000-0000-4000-8000-0000000000a1';
const ORDER_1 = '21000000-0000-4000-8000-0000000000a1';
const ORDER_2 = '21000000-0000-4000-8000-0000000000a2';
const ORDER_B = '21000000-0000-4000-8000-0000000000b1';
const ITEM_1 = '22000000-0000-4000-8000-0000000000a1';

interface Principal {
  sid: string;
  accountId: string;
  typ: 'staff' | 'driver';
  distributorId: string | null;
  staffRole: StaffRole | null;
  permissions: string[];
}

const PRINCIPALS = new Map<string, Principal>([
  [
    'tok-a',
    {
      sid: 'sid-a',
      accountId: STAFF_A,
      typ: 'staff',
      distributorId: DIST_A,
      staffRole: 'distributor_admin',
      permissions: [
        'drivers.view',
        'drivers.manage',
        'orders.view',
        'orders.update',
        'orders.cancel',
        'orders.deliver_manual',
        'deliveries.assign',
        'deliveries.confirm',
      ],
    },
  ],
]);

const verifier: AccessTokenVerifier = {
  verify: (token) => {
    const p = PRINCIPALS.get(token);
    if (!p) return Promise.reject(new Error('unknown token'));
    return Promise.resolve({ sub: p.accountId, typ: p.typ, sid: p.sid, sv: 0 });
  },
};

function snapshotOf(p: Principal): SessionSnapshot {
  return {
    sid: p.sid,
    accountId: p.accountId,
    typ: p.typ,
    familyId: `fam-${p.sid}`,
    sessionVersion: 0,
    accountStatus: 'active',
    revokedAt: null,
    distributorId: p.distributorId,
    staffRole: p.staffRole,
    permissions: p.permissions,
    mustChangePassword: false,
  };
}

const authority: SessionAuthority = {
  hasPgFallback: true,
  check: (sid) => {
    const p = [...PRINCIPALS.values()].find((r) => r.sid === sid);
    return Promise.resolve(p ? { status: 'active', row: snapshotOf(p) } : { status: 'unknown' });
  },
  rememberLive: () => Promise.resolve(),
  deny: () => Promise.resolve(),
  invalidateLive: () => Promise.resolve(),
  breakerState: () => 'closed',
  pgFallbackTotal: () => 0,
  pgLookupsFor: () => 0,
};

describe('B9/B10/B61-B67/B81 admin driver & delivery lifecycle (real RLS)', () => {
  let pgRoles: StartedPostgresRoles;
  let ownerPool: pg.Pool;
  let appPool: pg.Pool;
  let identityPool: pg.Pool;
  let app: App;

  beforeAll(async () => {
    pgRoles = await startPostgresWithRoles();
    ownerPool = new pg.Pool({ connectionString: pgRoles.ownerUrl });
    appPool = new pg.Pool({ connectionString: pgRoles.appUrl });
    identityPool = new pg.Pool({ connectionString: pgRoles.identityUrl });
    attachPgTeardownGuard(ownerPool);
    attachPgTeardownGuard(appPool);
    attachPgTeardownGuard(identityPool);

    await ownerPool.query(
      `INSERT INTO tenancy.distributors (id, name, status, created_at) VALUES
         ($1, 'پخش البرز', 'active', now()),
         ($2, 'پخش کیان', 'active', now())`,
      [DIST_A, DIST_B],
    );
    await ownerPool.query(
      `INSERT INTO customers.shops (id, distributor_id, name, phone, city, address) VALUES
         ($1, $2, 'فروشگاه بهار', '+989120001100', 'تهران', 'خیابان انقلاب')`,
      [SHOP_A, DIST_A],
    );
    await ownerPool.query(
      `INSERT INTO ordering.orders (id, distributor_id, shop_id, number, status, delivery_date, delivery_slot, created_at) VALUES
         ($1, $3, $4, 'ORD-101', 'pending', CURRENT_DATE, '09:45', now()),
         ($2, $3, $4, 'ORD-102', 'shipped', CURRENT_DATE, '10:30', now()),
         ($5, $6, $4, 'ORD-B01', 'packing', CURRENT_DATE, '11:00', now())`,
      [ORDER_1, ORDER_2, DIST_A, SHOP_A, ORDER_B, DIST_B],
    );
    await ownerPool.query(
      `INSERT INTO ordering.order_items (id, distributor_id, order_id, name, qty, units_per_carton) VALUES
         ($1, $2, $3, 'برنج طارم', 10, 1)`,
      [ITEM_1, DIST_A, ORDER_1],
    );

    const hasher: PasswordHasher = {
      hash: (plain) => Promise.resolve(`$argon2id$test$${plain}`),
      verify: () => Promise.resolve(true),
    };

    app = await buildApp({
      config: testConfig(),
      healthChecks: [],
      verifier,
      sessionAuthority: authority,
      appDb: appPool,
      driverAuth: {
        identityPool,
        hasher,
        authority,
        log: { error: () => undefined },
        breachedPassword: () => false,
      } as unknown as DriverAuthRuntime,
    });
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    await Promise.all([identityPool?.end(), appPool?.end(), ownerPool?.end()]);
    await pgRoles?.postgres?.stop();
  });

  it('runs B63 -> B61 -> B9 -> B10 -> B67 -> B81 end-to-end and enforces RLS/trigger isolation', async () => {
    const createRes = await app.inject({
      method: 'POST',
      url: '/v1/admin/drivers',
      headers: { authorization: 'Bearer tok-a', 'content-type': 'application/json' },
      payload: {
        distributorId: DIST_A,
        name: 'سعید کریمی',
        username: 'saeed.karimi',
        phone: '09124445566',
        vehicle: { type: 'نیسان', plate: '۱۱ ب ۲۲۲ ایران ۱۱' },
        active: true,
        password: 'DriverStrongPass9!',
      },
    });
    expect(createRes.statusCode).toBe(200);
    const driverId = (createRes.json() as { id: string }).id;

    // B9: pending -> confirmed -> packing
    for (const [idx, status] of ['confirmed', 'packing'].entries()) {
      const tr = await app.inject({
        method: 'POST',
        url: `/v1/admin/orders/${ORDER_1}/transition`,
        headers: {
          authorization: 'Bearer tok-a',
          'content-type': 'application/json',
          'idempotency-key': `b9-step-${idx}-0123456789`,
        },
        payload: { status },
      });
      expect(tr.statusCode).toBe(200);
    }

    // B10: assign driver to ORDER_1
    const assignRes = await app.inject({
      method: 'PUT',
      url: `/v1/admin/orders/${ORDER_1}/driver`,
      headers: {
        authorization: 'Bearer tok-a',
        'content-type': 'application/json',
        'idempotency-key': 'b10-assign-0123456789ab',
      },
      payload: { driverId },
    });
    expect(assignRes.statusCode).toBe(200);
    const deliveryId = (assignRes.json() as { delivery: { id: string } }).delivery.id;

    // B67: dispatch driver route -> ORDER_1 moves to shipped and gets a 6-digit verification code
    const dispatchRes = await app.inject({
      method: 'POST',
      url: `/v1/admin/drivers/${driverId}/dispatch`,
      headers: {
        authorization: 'Bearer tok-a',
        'idempotency-key': 'b67-dispatch-0123456789',
      },
    });
    expect(dispatchRes.statusCode).toBe(200);
    expect(dispatchRes.json()).toEqual({ shipped: 1 });

    const codeRow = await ownerPool.query<{ verification_code: string | null }>(
      'SELECT verification_code FROM delivery.assignments WHERE id = $1',
      [deliveryId],
    );
    expect(codeRow.rows[0]?.verification_code).toMatch(/^\d{6}$/);

    // B81: cancel active delivery -> revoked verification_code, order stays shipped
    const cancelRes = await app.inject({
      method: 'POST',
      url: `/v1/admin/deliveries/${deliveryId}/cancel`,
      headers: {
        authorization: 'Bearer tok-a',
        'content-type': 'application/json',
        'idempotency-key': 'b81-cancel-0123456789ab',
      },
      payload: { reason: 'تغییر راننده در مسیر' },
    });
    expect(cancelRes.statusCode).toBe(200);
    expect(cancelRes.json()).toMatchObject({
      id: deliveryId,
      status: 'cancelled',
      closedReason: 'admin_cancelled',
    });

    const afterRevoke = await ownerPool.query<{ verification_code: string | null }>(
      'SELECT verification_code FROM delivery.assignments WHERE id = $1',
      [deliveryId],
    );
    expect(afterRevoke.rows[0]?.verification_code).toBeNull();

    // Driver context cannot mutate sequence/cancel or call ensure_verification_code
    const driverTenant = { subjectType: 'driver', driverId, distributorId: DIST_A } as const;
    await expect(
      withTenant(appPool, driverTenant, ({ client }) =>
        client.query('UPDATE delivery.assignments SET sequence = 9 WHERE id = $1', [deliveryId]),
      ),
    ).rejects.toThrow(/staff context/i);
    await expect(
      withTenant(appPool, driverTenant, ({ client }) =>
        client.query("SELECT delivery.ensure_verification_code($1::uuid, '123456')", [deliveryId]),
      ),
    ).rejects.toThrow(/staff context/i);

    // Foreign tenant order B9/B10 is 404
    const foreignAssign = await app.inject({
      method: 'PUT',
      url: `/v1/admin/orders/${ORDER_B}/driver`,
      headers: {
        authorization: 'Bearer tok-a',
        'content-type': 'application/json',
        'idempotency-key': 'b10-foreign-0123456789a',
      },
      payload: { driverId },
    });
    expect(foreignAssign.statusCode).toBe(404);
  });
  it('connects a seeded order through admin dispatch, driver verification and admin confirmation', async () => {
    // Checkout is not live: this fixture deliberately seeds the order rather than claiming A30 works.
    const orderId = '21000000-0000-4000-8000-0000000000a3';
    await ownerPool.query(
      `INSERT INTO ordering.orders (id, distributor_id, shop_id, number, status, delivery_date, delivery_slot, created_at)
       VALUES ($1, $2, $3, 'ORD-HANDOFF', 'pending', CURRENT_DATE, '09:45', now())`,
      [orderId, DIST_A, SHOP_A],
    );
    const created = await app.inject({
      method: 'POST',
      url: '/v1/admin/drivers',
      headers: { authorization: 'Bearer tok-a' },
      payload: {
        distributorId: DIST_A,
        name: 'Test Driver',
        username: 'handoff.driver',
        phone: '09124445567',
        vehicle: { type: 'van', plate: 'test plate' },
        active: true,
        password: 'DriverStrongPass9!',
      },
    });
    expect(created.statusCode).toBe(200);
    const driverId = created.json<{ id: string }>().id;
    PRINCIPALS.set('tok-handoff-driver', {
      sid: 'sid-handoff-driver',
      accountId: driverId,
      typ: 'driver',
      distributorId: DIST_A,
      staffRole: null,
      permissions: [],
    });
    try {
      for (const [idx, status] of ['confirmed', 'packing'].entries()) {
        const response = await app.inject({
          method: 'POST',
          url: `/v1/admin/orders/${orderId}/transition`,
          headers: {
            authorization: 'Bearer tok-a',
            'idempotency-key': `handoff-transition-${idx}-0123456789`,
          },
          payload: { status },
        });
        expect(response.statusCode).toBe(200);
      }
      const assigned = await app.inject({
        method: 'PUT',
        url: `/v1/admin/orders/${orderId}/driver`,
        headers: { authorization: 'Bearer tok-a', 'idempotency-key': 'handoff-assign-0123456789' },
        payload: { driverId },
      });
      expect(assigned.statusCode).toBe(200);
      const deliveryId = assigned.json<{ delivery: { id: string } }>().delivery.id;
      const dispatch = await app.inject({
        method: 'POST',
        url: `/v1/admin/drivers/${driverId}/dispatch`,
        headers: {
          authorization: 'Bearer tok-a',
          'idempotency-key': 'handoff-dispatch-0123456789',
        },
      });
      expect(dispatch.statusCode).toBe(200);
      expect(dispatch.json()).toEqual({ shipped: 1 });
      const task = await app.inject({
        method: 'GET',
        url: `/v1/driver/deliveries/${deliveryId}`,
        headers: { authorization: 'Bearer tok-handoff-driver' },
      });
      expect(task.statusCode).toBe(200);
      // Owner read is a test fixture only, not an implementation of customer code delivery.
      const code = await ownerPool.query<{ verification_code: string }>(
        'SELECT verification_code FROM delivery.assignments WHERE id=$1',
        [deliveryId],
      );
      expect(code.rows[0]?.verification_code).toMatch(/^\d{6}$/);
      const submit = () =>
        app.inject({
          method: 'POST',
          url: `/v1/driver/deliveries/${deliveryId}/verification`,
          headers: {
            authorization: 'Bearer tok-handoff-driver',
            'idempotency-key': 'handoff-verify-0123456789',
          },
          payload: { code: code.rows[0]!.verification_code },
        });
      const verified = await submit();
      expect(verified.statusCode).toBe(200);
      expect(verified.json()).toMatchObject({ ok: true, outcome: 'valid' });
      expect((await submit()).json()).toEqual(verified.json());
      const before = await ownerPool.query<{ order_status: string; assignment_status: string }>(
        'SELECT o.status AS order_status, a.status AS assignment_status FROM ordering.orders o JOIN delivery.assignments a ON a.order_id=o.id WHERE a.id=$1',
        [deliveryId],
      );
      expect(before.rows[0]).toEqual({
        order_status: 'shipped',
        assignment_status: 'awaiting_confirmation',
      });
      const confirm = () =>
        app.inject({
          method: 'POST',
          url: `/v1/admin/deliveries/${deliveryId}/confirm`,
          headers: {
            authorization: 'Bearer tok-a',
            'idempotency-key': 'handoff-confirm-0123456789',
          },
        });
      const confirmed = await confirm();
      expect(confirmed.statusCode).toBe(200);
      expect((await confirm()).json()).toEqual(confirmed.json());
      const after = await ownerPool.query<{ order_status: string; assignment_status: string }>(
        'SELECT o.status AS order_status, a.status AS assignment_status FROM ordering.orders o JOIN delivery.assignments a ON a.order_id=o.id WHERE a.id=$1',
        [deliveryId],
      );
      expect(after.rows[0]).toEqual({ order_status: 'delivered', assignment_status: 'confirmed' });
    } finally {
      PRINCIPALS.delete('tok-handoff-driver');
    }
  });
});
