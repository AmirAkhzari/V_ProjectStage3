import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { buildApp, type App } from '../../src/app.js';
import type { AccessTokenVerifier } from '../../src/platform/auth/jwt.js';
import type {
  SessionAuthority,
  SessionSnapshot,
} from '../../src/platform/auth/sessionAuthority.js';
import { withTenant } from '../../src/platform/db/tenant.js';
import { testConfig } from '../helpers/config.js';
import {
  attachPgTeardownGuard,
  startPostgresWithRoles,
  type StartedPostgresRoles,
} from '../helpers/containers.js';

const DRIVER_A = '07000000-0000-4000-8000-0000000000a1';
const DRIVER_B = '07000000-0000-4000-8000-0000000000b1';
const DIST_A = '07000000-0000-4000-8000-0000000000d1';
const DIST_B = '07000000-0000-4000-8000-0000000000d2';

const SHOP_A = '08000000-0000-4000-8000-0000000000a1';
const SHOP_B = '08000000-0000-4000-8000-0000000000b1';
const ORDER_A1 = '09000000-0000-4000-8000-0000000000a1';
const ORDER_A2 = '09000000-0000-4000-8000-0000000000a2';
const ORDER_OLD = '09000000-0000-4000-8000-0000000000a3';
const ORDER_B = '09000000-0000-4000-8000-0000000000b1';
const ASSIGN_A1 = '0a000000-0000-4000-8000-0000000000a1';
const ASSIGN_A2 = '0a000000-0000-4000-8000-0000000000a2';
const ASSIGN_OLD = '0a000000-0000-4000-8000-0000000000a3';
const ASSIGN_B = '0a000000-0000-4000-8000-0000000000b1';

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

describe('C5 driver today (real RLS)', () => {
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
         ($1, $5, $7, 'ORD-1001', 'shipped', CURRENT_DATE, '09:45', now()),
         ($2, $5, $7, 'ORD-1002', 'shipped', CURRENT_DATE, '10:15', now()),
         ($3, $5, $7, 'ORD-0999', 'delivered', CURRENT_DATE - 1, '11:00', now()),
         ($4, $6, $8, 'ORD-2001', 'shipped', CURRENT_DATE, '09:45', now())`,
      [ORDER_A1, ORDER_A2, ORDER_OLD, ORDER_B, DIST_A, DIST_B, SHOP_A, SHOP_B],
    );
    await ownerPool.query(
      `INSERT INTO ordering.order_items (id, distributor_id, order_id, name, qty, units_per_carton) VALUES
         ('0b000000-0000-4000-8000-0000000000a1', $1, $3, 'شیر ۱ لیتری', 8, 12),
         ('0b000000-0000-4000-8000-0000000000a2', $1, $3, 'ماست ۴۵۰ گرمی', 4, 12),
         ('0b000000-0000-4000-8000-0000000000a3', $1, $4, 'پنیر ۴۵۰ گرمی', 6, 8),
         ('0b000000-0000-4000-8000-0000000000b1', $2, $5, 'آب ۱.۵ لیتری', 3, 12)`,
      [DIST_A, DIST_B, ORDER_A1, ORDER_A2, ORDER_B],
    );
    await ownerPool.query(
      `INSERT INTO delivery.assignments
         (id, distributor_id, order_id, driver_id, sequence, status, assigned_at, updated_at) VALUES
         ($1, $5, $7, $9, 1, 'assigned', now(), now()),
         ($2, $5, $8, $9, 2, 'awaiting_confirmation', now(), now()),
         ($3, $5, $10, $9, 3, 'confirmed', now(), now()),
         ($4, $6, $11, $12, 1, 'assigned', now(), now())`,
      [
        ASSIGN_A1,
        ASSIGN_A2,
        ASSIGN_OLD,
        ASSIGN_B,
        DIST_A,
        DIST_B,
        ORDER_A1,
        ORDER_A2,
        DRIVER_A,
        ORDER_OLD,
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

  const today = (token: string) =>
    app.inject({
      method: 'GET',
      url: '/v1/driver/today',
      headers: { authorization: `Bearer ${token}` },
    });

  it("returns only the token driver's stops for today, ordered, with basket counts", async () => {
    const response = await today('tok-a');
    expect(response.statusCode, response.body).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    const body = response.json() as {
      stats: Record<string, number>;
      stops: { id: string; orderNumber: string; itemsCount: number; cartons: number }[];
    };
    expect(body.stops.map((stop) => stop.id)).toEqual([ASSIGN_A1, ASSIGN_A2]);
    expect(body.stops.map((stop) => stop.orderNumber)).toEqual(['ORD-1001', 'ORD-1002']);
    expect(body.stops[0]).toMatchObject({ itemsCount: 2, cartons: 12 });
    expect(body.stops[1]).toMatchObject({ itemsCount: 1, cartons: 6 });
    expect(body.stats).toEqual({ total: 2, confirmed: 0, awaiting: 1, remaining: 1 });

    const other = (await today('tok-b').then((r) => r.json())) as { stops: { id: string }[] };
    expect(other.stops.map((stop) => stop.id)).toEqual([ASSIGN_B]);
  });

  it('hides other tenants under the same queries and keeps the app role read-only', async () => {
    const foreign = await withTenant(
      appPool,
      { subjectType: 'driver', driverId: DRIVER_A, distributorId: DIST_A },
      ({ client }) => client.query('SELECT id FROM delivery.assignments WHERE id = $1', [ASSIGN_B]),
    );
    expect(foreign.rows).toEqual([]);

    // 0031 opens INSERT to vproject_app for admin assignment (B10) behind a RESTRICTIVE
    // staff/platform policy, so a driver context is blocked at RLS instead of table ACL.
    await expect(
      withTenant(
        appPool,
        { subjectType: 'driver', driverId: DRIVER_A, distributorId: DIST_A },
        ({ client }) =>
          client.query(
            `INSERT INTO delivery.assignments
               (id, distributor_id, order_id, driver_id, sequence, status, assigned_at, updated_at)
             VALUES ('0c000000-0000-4000-8000-0000000000a1', $1, $2, $3, 9, 'assigned', now(), now())`,
            [DIST_A, ORDER_A1, DRIVER_A],
          ),
      ),
    ).rejects.toThrow(/row-level security policy/i);

    const denied: [statement: string, params: unknown[]][] = [
      // 0014 grants UPDATE on the verification columns only; the route/ownership columns stay shut.
      [`UPDATE delivery.assignments SET driver_id = driver_id WHERE id = $1`, [ASSIGN_A1]],
      [`DELETE FROM delivery.assignments WHERE id = $1`, [ASSIGN_A1]],
    ];
    for (const [statement, params] of denied) {
      await expect(
        withTenant(
          appPool,
          { subjectType: 'driver', driverId: DRIVER_A, distributorId: DIST_A },
          ({ client }) => client.query(statement, params),
        ),
      ).rejects.toThrow(/permission denied/i);
    }
  });
});
