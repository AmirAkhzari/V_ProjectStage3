import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { buildApp, type App } from '../../src/app.js';
import type { AccessTokenVerifier } from '../../src/platform/auth/jwt.js';
import type {
  SessionAuthority,
  SessionSnapshot,
} from '../../src/platform/auth/sessionAuthority.js';
import { testConfig } from '../helpers/config.js';
import {
  attachPgTeardownGuard,
  startPostgresWithRoles,
  type StartedPostgresRoles,
} from '../helpers/containers.js';

const DRIVER_A = '07000000-0000-4000-8000-0000000001a1';
const DRIVER_B = '07000000-0000-4000-8000-0000000001b1';
const DIST_A = '07000000-0000-4000-8000-0000000001d1';
const DIST_B = '07000000-0000-4000-8000-0000000001d2';

const SHOP_A = '08000000-0000-4000-8000-0000000001a1';
const SHOP_B = '08000000-0000-4000-8000-0000000001b1';
const ORDER_AWAIT = '09000000-0000-4000-8000-0000000001a1';
const ORDER_CONFIRMED = '09000000-0000-4000-8000-0000000001a2';
const ORDER_REJECTED = '09000000-0000-4000-8000-0000000001a3';
const ORDER_CANCELLED = '09000000-0000-4000-8000-0000000001a4';
const ORDER_TODAY = '09000000-0000-4000-8000-0000000001a5';
const ORDER_B = '09000000-0000-4000-8000-0000000001b1';
const ASSIGN_AWAIT = '0a000000-0000-4000-8000-0000000001a1';
const ASSIGN_CONFIRMED = '0a000000-0000-4000-8000-0000000001a2';
const ASSIGN_REJECTED = '0a000000-0000-4000-8000-0000000001a3';
const ASSIGN_CANCELLED = '0a000000-0000-4000-8000-0000000001a4';
const ASSIGN_TODAY = '0a000000-0000-4000-8000-0000000001a5';
const ASSIGN_B = '0a000000-0000-4000-8000-0000000001b1';

interface Principal {
  sid: string;
  accountId: string;
  distributorId: string;
}

const PRINCIPALS = new Map<string, Principal>([
  ['tok-a', { sid: 'sid-a', accountId: DRIVER_A, distributorId: DIST_A }],
  ['tok-b', { sid: 'sid-b', accountId: DRIVER_B, distributorId: DIST_B }],
]);

const verifier: AccessTokenVerifier = {
  verify: (token) => {
    const principal = PRINCIPALS.get(token);
    if (!principal) return Promise.reject(new Error('unknown token'));
    return Promise.resolve({
      sub: principal.accountId,
      typ: 'driver',
      sid: principal.sid,
      sv: 0,
    });
  },
};

function snapshotOf(principal: Principal): SessionSnapshot {
  return {
    sid: principal.sid,
    accountId: principal.accountId,
    typ: 'driver',
    familyId: `family-${principal.sid}`,
    sessionVersion: 0,
    accountStatus: 'active',
    revokedAt: null,
    distributorId: principal.distributorId,
    staffRole: null,
    permissions: [],
    mustChangePassword: false,
  };
}

const authority: SessionAuthority = {
  hasPgFallback: true,
  check: (sid) => {
    const principal = [...PRINCIPALS.values()].find((row) => row.sid === sid);
    if (!principal) return Promise.resolve({ status: 'unknown' });
    return Promise.resolve({ status: 'active', row: snapshotOf(principal) });
  },
  rememberLive: () => Promise.resolve(),
  deny: () => Promise.resolve(),
  invalidateLive: () => Promise.resolve(),
  breakerState: () => 'closed',
  pgFallbackTotal: () => 0,
  pgLookupsFor: () => 0,
};

describe('C6 driver history (real RLS)', () => {
  let pgRoles: StartedPostgresRoles;
  let ownerPool: pg.Pool;
  let appPool: pg.Pool;
  let app: App;

  beforeAll(async () => {
    pgRoles = await startPostgresWithRoles();
    ownerPool = new pg.Pool({ connectionString: pgRoles.ownerUrl });
    appPool = new pg.Pool({ connectionString: pgRoles.appUrl });
    attachPgTeardownGuard(ownerPool);
    attachPgTeardownGuard(appPool);
    await ownerPool.query(
      `INSERT INTO tenancy.distributors (id, name, status, created_at) VALUES
         ($1, 'پخش الف', 'active', now()),
         ($2, 'پخش ب', 'active', now())`,
      [DIST_A, DIST_B],
    );
    await ownerPool.query(
      `INSERT INTO customers.shops (id, distributor_id, name, phone, city, address, lat, lng) VALUES
         ($1, $3, 'سوپرمارکت آفتاب', '09121110022', 'تهران', 'خیابان ولیعصر، پلاک ۱۲۴', 35.7579, 51.4096),
         ($2, $4, 'فروشگاه ب', '09123334455', 'کرج', 'عظیمیه، پلاک ۸', 35.8327, 50.9915)`,
      [SHOP_A, SHOP_B, DIST_A, DIST_B],
    );
    await ownerPool.query(
      `INSERT INTO ordering.orders
         (id, distributor_id, shop_id, number, status, delivery_date, delivery_slot, created_at) VALUES
         ($1, $7, $8, 'ORD-3001', 'shipped', CURRENT_DATE - 1, '09:45', now()),
         ($2, $7, $8, 'ORD-3002', 'delivered', CURRENT_DATE - 2, '10:15', now()),
         ($3, $7, $8, 'ORD-3003', 'shipped', CURRENT_DATE - 3, '11:00', now()),
         ($4, $7, $8, 'ORD-3004', 'cancelled', CURRENT_DATE - 4, '12:00', now()),
         ($5, $7, $8, 'ORD-3005', 'shipped', CURRENT_DATE, '09:45', now()),
         ($6, $9, $10, 'ORD-4001', 'delivered', CURRENT_DATE - 1, '09:45', now())`,
      [
        ORDER_AWAIT,
        ORDER_CONFIRMED,
        ORDER_REJECTED,
        ORDER_CANCELLED,
        ORDER_TODAY,
        ORDER_B,
        DIST_A,
        SHOP_A,
        DIST_B,
        SHOP_B,
      ],
    );
    await ownerPool.query(
      `INSERT INTO ordering.order_items (id, distributor_id, order_id, name, qty, units_per_carton) VALUES
         ('0b000000-0000-4000-8000-0000000002a1', $1, $3, 'شیر ۱ لیتری', 8, 12),
         ('0b000000-0000-4000-8000-0000000002a2', $1, $3, 'ماست ۴۵۰ گرمی', 4, 12),
         ('0b000000-0000-4000-8000-0000000002b1', $2, $4, 'آب ۱.۵ لیتری', 3, 12)`,
      [DIST_A, DIST_B, ORDER_AWAIT, ORDER_B],
    );
    await ownerPool.query(
      `INSERT INTO delivery.assignments
         (id, distributor_id, order_id, driver_id, sequence, status, closed_reason,
          assigned_at, submitted_at, confirmed_at, rejected_at, rejection_reason, updated_at) VALUES
         ($1, $7, $9, $11, 1, 'awaiting_confirmation', NULL, now(), now(), NULL, NULL, NULL, now()),
         ($2, $7, $10, $11, 2, 'confirmed', NULL, now(), now(), now(), NULL, NULL, now()),
         ($3, $7, $12, $11, 3, 'rejected', NULL, now(), now(), NULL, now(), 'مشتری نبود', now()),
         ($4, $7, $13, $11, 4, 'cancelled', 'order_cancelled', now(), NULL, NULL, NULL, NULL, now()),
         ($5, $7, $14, $11, 5, 'assigned', NULL, now(), NULL, NULL, NULL, NULL, now()),
         ($6, $8, $15, $16, 1, 'confirmed', NULL, now(), now(), now(), NULL, NULL, now())`,
      [
        ASSIGN_AWAIT,
        ASSIGN_CONFIRMED,
        ASSIGN_REJECTED,
        ASSIGN_CANCELLED,
        ASSIGN_TODAY,
        ASSIGN_B,
        DIST_A,
        DIST_B,
        ORDER_AWAIT,
        ORDER_CONFIRMED,
        DRIVER_A,
        ORDER_REJECTED,
        ORDER_CANCELLED,
        ORDER_TODAY,
        ORDER_B,
        DRIVER_B,
      ],
    );
    app = await buildApp({
      config: testConfig(),
      healthChecks: [],
      verifier,
      sessionAuthority: authority,
      appDb: appPool,
    });
  }, 180_000);

  afterAll(async () => {
    await app.close();
    await ownerPool.end();
    await appPool.end();
    await pgRoles.postgres.stop();
  });

  const history = (token: string, query = '?scope=history&status=all') =>
    app.inject({
      method: 'GET',
      url: `/v1/driver/deliveries${query}`,
      headers: { authorization: `Bearer ${token}` },
    });

  it('lists the driver’s closed-out assignments newest first and never the assigned today one', async () => {
    const response = await history('tok-a');
    expect(response.statusCode, response.body).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    const body = response.json() as {
      id: string;
      status: string;
      itemsCount: number;
      cartons: number;
    }[];
    expect(body.map((stop) => stop.id)).toEqual([
      ASSIGN_AWAIT,
      ASSIGN_CONFIRMED,
      ASSIGN_REJECTED,
      ASSIGN_CANCELLED,
    ]);
    expect(body.map((stop) => stop.status)).toEqual([
      'awaiting_confirmation',
      'confirmed',
      'rejected',
      'cancelled',
    ]);
    expect(body[0]).toMatchObject({ itemsCount: 2, cartons: 12 });
    expect(body[2]).toMatchObject({ rejectionReason: 'مشتری نبود' });
    expect(body[3]).toMatchObject({ closedReason: 'order_cancelled' });
  });

  it('filters by assignment status and keeps another driver’s history out of reach', async () => {
    const confirmed = await history('tok-a', '?scope=history&status=confirmed');
    expect(confirmed.statusCode, confirmed.body).toBe(200);
    expect((confirmed.json() as { id: string }[]).map((stop) => stop.id)).toEqual([
      ASSIGN_CONFIRMED,
    ]);

    const other = await history('tok-b');
    expect((other.json() as { id: string }[]).map((stop) => stop.id)).toEqual([ASSIGN_B]);
  });

  it('rejects an unknown status or scope with 400 before any query', async () => {
    for (const query of ['?status=delivered', '?scope=today']) {
      const response = await history('tok-a', query);
      expect(response.statusCode, query).toBe(400);
      expect(response.json()).toMatchObject({ error: { code: 'VALIDATION_FAILED' } });
    }
  });
});
