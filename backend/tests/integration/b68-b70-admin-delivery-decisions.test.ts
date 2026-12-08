import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { buildApp, type App } from '../../src/app.js';
import type { DriverAuthRuntime } from '../../src/modules/identity/application/driverAuth.js';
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

const DIST_A = '0d000000-0000-4000-8000-0000000000a1';
const DIST_B = '0d000000-0000-4000-8000-0000000000b1';
const DRIVER_A = '0e000000-0000-4000-8000-0000000000a1';
const DRIVER_B = '0e000000-0000-4000-8000-0000000000b1';
const STAFF_A = '0f000000-0000-4000-8000-0000000000a1';
const STAFF_B = '0f000000-0000-4000-8000-0000000000b1';
const STAFF_SA = '0f000000-0000-4000-8000-0000000000c1';

const SHOP_A = '10000000-0000-4000-8000-0000000000a1';
const SHOP_B = '10000000-0000-4000-8000-0000000000b1';
const ORDER_CONFIRM = '11000000-0000-4000-8000-0000000000a1';
const ORDER_REJECT = '11000000-0000-4000-8000-0000000000a2';
const ORDER_ASSIGNED = '11000000-0000-4000-8000-0000000000a3';
const ORDER_CANCELLED = '11000000-0000-4000-8000-0000000000a4';
const ORDER_B = '11000000-0000-4000-8000-0000000000b1';
const ASSIGN_CONFIRM = '12000000-0000-4000-8000-0000000000a1';
const ASSIGN_REJECT = '12000000-0000-4000-8000-0000000000a2';
const ASSIGN_ASSIGNED = '12000000-0000-4000-8000-0000000000a3';
const ASSIGN_CANCELLED = '12000000-0000-4000-8000-0000000000a4';
const ASSIGN_B = '12000000-0000-4000-8000-0000000000b1';

interface Principal {
  sid: string;
  accountId: string;
  typ: 'staff' | 'driver';
  distributorId: string | null;
  staffRole: StaffRole | null;
  permissions: string[];
  /** super_admin only: the X-Scope-Distributor the token acts under. */
  scoped?: boolean;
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
      permissions: ['orders.view', 'deliveries.confirm'],
    },
  ],
  [
    'tok-b',
    {
      sid: 'sid-b',
      accountId: STAFF_B,
      typ: 'staff',
      distributorId: DIST_B,
      staffRole: 'distributor_admin',
      permissions: ['orders.view', 'deliveries.confirm'],
    },
  ],
  [
    'tok-view',
    {
      sid: 'sid-view',
      accountId: STAFF_A,
      typ: 'staff',
      distributorId: DIST_A,
      staffRole: 'distributor_admin',
      permissions: ['orders.view'],
    },
  ],
  [
    'tok-sa',
    {
      sid: 'sid-sa',
      accountId: STAFF_SA,
      typ: 'staff',
      distributorId: null,
      staffRole: 'super_admin',
      permissions: ['orders.view', 'deliveries.confirm'],
    },
  ],
  [
    'tok-driver',
    {
      sid: 'sid-driver',
      accountId: DRIVER_A,
      typ: 'driver',
      distributorId: DIST_A,
      staffRole: null,
      permissions: [],
    },
  ],
]);

const verifier: AccessTokenVerifier = {
  verify: (token) => {
    const principal = PRINCIPALS.get(token);
    if (!principal) return Promise.reject(new Error('unknown token'));
    return Promise.resolve({
      sub: principal.accountId,
      typ: principal.typ,
      sid: principal.sid,
      sv: 0,
    });
  },
};

function snapshotOf(principal: Principal): SessionSnapshot {
  return {
    sid: principal.sid,
    accountId: principal.accountId,
    typ: principal.typ,
    familyId: `family-${principal.sid}`,
    sessionVersion: 0,
    accountStatus: 'active',
    revokedAt: null,
    distributorId: principal.distributorId,
    staffRole: principal.staffRole,
    permissions: principal.permissions,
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

describe('B68/B69/B70 admin delivery decisions (real RLS)', () => {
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
         ($1, 'پخش الف', 'active', now()), ($2, 'پخش ب', 'active', now())`,
      [DIST_A, DIST_B],
    );
    await ownerPool.query(
      `INSERT INTO identity.accounts
         (id, typ, phone, username_norm, status, session_version, must_change_password, created_at) VALUES
         ($1, 'driver', '09120000001', 'driver_a', 'active', 0, false, now()),
         ($2, 'driver', '09120000002', 'driver_b', 'active', 0, false, now())`,
      [DRIVER_A, DRIVER_B],
    );
    await ownerPool.query(
      `INSERT INTO identity.driver_credentials (account_id, distributor_id, password_hash) VALUES
         ($1, $3, 'argon2id$test$unused'), ($2, $4, 'argon2id$test$unused')`,
      [DRIVER_A, DRIVER_B, DIST_A, DIST_B],
    );
    await ownerPool.query(
      `INSERT INTO customers.shops (id, distributor_id, name, phone, city, address) VALUES
         ($1, $3, 'سوپرمارکت آفتاب', '09121110022', 'تهران', 'خیابان ولیعصر، پلاک ۱۲۴'),
         ($2, $4, 'فروشگاه ب', '09123334455', 'کرج', 'عظیمیه، پلاک ۸')`,
      [SHOP_A, SHOP_B, DIST_A, DIST_B],
    );
    await ownerPool.query(
      `INSERT INTO ordering.orders
         (id, distributor_id, shop_id, number, status, delivery_date, delivery_slot, created_at) VALUES
         ($1, $6, $7, 'ORD-9001', 'shipped',   CURRENT_DATE,     '09:45', now()),
         ($2, $6, $7, 'ORD-9002', 'shipped',   CURRENT_DATE,     '10:15', now()),
         ($3, $6, $7, 'ORD-9003', 'packing',   CURRENT_DATE,     '11:00', now()),
         ($4, $6, $7, 'ORD-9004', 'cancelled', CURRENT_DATE - 1, '09:45', now()),
         ($5, $8, $9, 'ORD-9500', 'shipped',   CURRENT_DATE,     '09:45', now())`,
      [
        ORDER_CONFIRM,
        ORDER_REJECT,
        ORDER_ASSIGNED,
        ORDER_CANCELLED,
        ORDER_B,
        DIST_A,
        SHOP_A,
        DIST_B,
        SHOP_B,
      ],
    );
    await ownerPool.query(
      `INSERT INTO ordering.order_items (id, distributor_id, order_id, name, qty, units_per_carton) VALUES
         ('13000000-0000-4000-8000-0000000000a1', $1, $2, 'شیر ۱ لیتری', 8, 12),
         ('13000000-0000-4000-8000-0000000000a2', $1, $2, 'ماست ۴۵۰ گرمی', 4, 12)`,
      [DIST_A, ORDER_CONFIRM],
    );
    await ownerPool.query(
      `INSERT INTO delivery.assignments
         (id, distributor_id, order_id, driver_id, sequence, status, verification_code,
          verification_attempts, submitted_at, assigned_at, updated_at) VALUES
         ($1, $6, $7,  $8, 2, 'awaiting_confirmation', '338061', 1, now(), now(), now()),
         ($2, $6, $9,  $8, 1, 'awaiting_confirmation', '112233', 0, now(), now(), now()),
         ($3, $6, $10, $8, 3, 'assigned',              '445566', 0, NULL,  now(), now()),
         ($4, $6, $11, $8, 1, 'cancelled',             NULL,     0, NULL,  now(), now()),
         ($5, $12, $13, $14, 1, 'awaiting_confirmation', '778899', 0, now(), now(), now())`,
      [
        ASSIGN_CONFIRM,
        ASSIGN_REJECT,
        ASSIGN_ASSIGNED,
        ASSIGN_CANCELLED,
        ASSIGN_B,
        DIST_A,
        ORDER_CONFIRM,
        DRIVER_A,
        ORDER_REJECT,
        ORDER_ASSIGNED,
        ORDER_CANCELLED,
        DIST_B,
        ORDER_B,
        DRIVER_B,
      ],
    );

    app = await buildApp({
      config: testConfig(),
      healthChecks: [],
      verifier,
      sessionAuthority: authority,
      driverAuth: { identityPool } as unknown as DriverAuthRuntime,
      appDb: appPool,
    });
  }, 180_000);

  afterAll(async () => {
    await app.close();
    await ownerPool.end();
    await appPool.end();
    await identityPool.end();
    await pgRoles.postgres.stop();
  });

  const list = (token: string, query = '') =>
    app.inject({
      method: 'GET',
      url: `/v1/admin/deliveries${query}`,
      headers: { authorization: `Bearer ${token}` },
    });

  const decide = (
    token: string,
    id: string,
    action: 'confirm' | 'reject',
    key: string,
    body?: object,
  ) =>
    app.inject({
      method: 'POST',
      url: `/v1/admin/deliveries/${id}/${action}`,
      ...(body === undefined ? {} : { payload: body }),
      headers: { authorization: `Bearer ${token}`, 'idempotency-key': key },
    });

  it('lists only the tenant queue, newest day first then sequence, with the driver label', async () => {
    const response = await list('tok-a');
    expect(response.statusCode, response.body).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    const rows = response.json() as { id: string; sequence: number; deliveryDate: string }[];
    // Yesterday's cancelled row sorts last; today's rows are in route sequence order.
    expect(rows.map((row) => row.id)).toEqual([
      ASSIGN_REJECT,
      ASSIGN_CONFIRM,
      ASSIGN_ASSIGNED,
      ASSIGN_CANCELLED,
    ]);
    expect(rows.some((row) => row.id === ASSIGN_B)).toBe(false);

    const confirmRow = (response.json() as Record<string, unknown>[]).find(
      (row) => row['id'] === ASSIGN_CONFIRM,
    );
    expect(confirmRow).toMatchObject({
      orderNumber: 'ORD-9001',
      driverId: DRIVER_A,
      driverName: 'driver_a',
      retailerName: 'سوپرمارکت آفتاب',
      city: 'تهران',
      addressLabel: 'خیابان ولیعصر، پلاک ۱۲۴',
      cartons: 12,
      orderStatus: 'shipped',
      status: 'awaiting_confirmation',
      failedAttempts: 1,
    });
    // The customer's code never reaches the admin panel.
    expect(response.body).not.toContain('338061');
    expect(response.body).not.toContain('verificationCode');
  });

  it('narrows by status, driver, order and today without ever widening the tenant', async () => {
    const awaiting = await list('tok-a', '?status=awaiting_confirmation');
    expect((awaiting.json() as { id: string }[]).map((row) => row.id).sort()).toEqual(
      [ASSIGN_CONFIRM, ASSIGN_REJECT].sort(),
    );

    const today = await list('tok-a', '?range=today');
    expect((today.json() as { id: string }[]).some((row) => row.id === ASSIGN_CANCELLED)).toBe(
      false,
    );

    const byOrder = await list('tok-a', `?orderId=${ORDER_CONFIRM}`);
    expect((byOrder.json() as { id: string }[]).map((row) => row.id)).toEqual([ASSIGN_CONFIRM]);

    // A foreign tenant's driver id is a legal filter that simply matches nothing.
    const foreignDriver = await list('tok-a', `?driverId=${DRIVER_B}`);
    expect(foreignDriver.statusCode).toBe(200);
    expect(foreignDriver.json()).toEqual([]);

    const other = await list('tok-b');
    expect((other.json() as { id: string }[]).map((row) => row.id)).toEqual([ASSIGN_B]);

    // A platform super admin without a scope header sees both tenants.
    const platform = await list('tok-sa');
    expect((platform.json() as { id: string }[]).map((row) => row.id)).toContain(ASSIGN_B);
    expect((platform.json() as { id: string }[]).map((row) => row.id)).toContain(ASSIGN_CONFIRM);
  });

  it('confirms a delivery, moves the order to delivered and replays without a second effect', async () => {
    const key = 'confirm-key-0123456789';
    const first = await decide('tok-a', ASSIGN_CONFIRM, 'confirm', key);
    expect(first.statusCode, first.body).toBe(200);
    expect(first.headers['cache-control']).toBe('no-store');
    expect(first.json()).toMatchObject({
      id: ASSIGN_CONFIRM,
      status: 'confirmed',
      orderStatus: 'delivered',
      confirmedByName: 'distributor_admin',
      rejectedAt: null,
    });
    expect(first.json().confirmedAt).toBeTruthy();

    const stored = await ownerPool.query(
      `SELECT a.status, a.confirmed_at, a.confirmed_by, a.confirmed_by_name, o.status AS order_status
         FROM delivery.assignments a JOIN ordering.orders o ON o.id = a.order_id
        WHERE a.id = $1`,
      [ASSIGN_CONFIRM],
    );
    expect(stored.rows[0]).toMatchObject({
      status: 'confirmed',
      confirmed_by: STAFF_A,
      confirmed_by_name: 'distributor_admin',
      order_status: 'delivered',
    });
    expect(stored.rows[0].confirmed_at).not.toBeNull();

    const audit = await ownerPool.query(
      `SELECT action, entity, actor_id, data FROM platform.audit_log WHERE entity_id = $1`,
      [ASSIGN_CONFIRM],
    );
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0]).toMatchObject({ action: 'delivery_confirmed', entity: 'delivery' });
    expect(audit.rows[0].data).toMatchObject({
      statusBefore: 'awaiting_confirmation',
      statusAfter: 'confirmed',
      orderStatusAfter: 'delivered',
    });

    const replay = await decide('tok-a', ASSIGN_CONFIRM, 'confirm', key);
    expect(replay.json()).toEqual(first.json());
    const stillOne = await ownerPool.query(
      `SELECT count(*)::int AS n FROM platform.audit_log WHERE entity_id = $1`,
      [ASSIGN_CONFIRM],
    );
    expect(stillOne.rows[0].n).toBe(1);

    // A second decision on the now-confirmed delivery is a 409, not a second transition.
    const again = await decide('tok-a', ASSIGN_CONFIRM, 'confirm', 'confirm-key-2-0123456789');
    expect(again.statusCode).toBe(409);
    expect(again.json()).toMatchObject({ error: { code: 'INVALID_TRANSITION' } });
  });

  it('rejects with a reason, leaves the order shipped and shows the reason to the driver', async () => {
    const key = 'reject-key-0123456789';
    const first = await decide('tok-a', ASSIGN_REJECT, 'reject', key, {
      reason: '  کارتن کم بود  ',
    });
    expect(first.statusCode, first.body).toBe(200);
    expect(first.json()).toMatchObject({
      status: 'rejected',
      orderStatus: 'shipped',
      rejectionReason: 'کارتن کم بود',
      rejectedByName: 'distributor_admin',
      confirmedAt: null,
    });

    const stored = await ownerPool.query(
      `SELECT a.status, a.rejected_by, a.rejection_reason, o.status AS order_status
         FROM delivery.assignments a JOIN ordering.orders o ON o.id = a.order_id
        WHERE a.id = $1`,
      [ASSIGN_REJECT],
    );
    expect(stored.rows[0]).toMatchObject({
      status: 'rejected',
      rejected_by: STAFF_A,
      rejection_reason: 'کارتن کم بود',
      order_status: 'shipped',
    });

    const replay = await decide('tok-a', ASSIGN_REJECT, 'reject', key, { reason: 'کارتن کم بود' });
    expect(replay.json()).toEqual(first.json());

    // The driver reads the decision through C7 — no notification producer is needed for it.
    const task = await app.inject({
      method: 'GET',
      url: `/v1/driver/deliveries/${ASSIGN_REJECT}`,
      headers: { authorization: 'Bearer tok-driver' },
    });
    expect(task.statusCode).toBe(200);
    expect(task.json()).toMatchObject({
      status: 'rejected',
      rejectionReason: 'کارتن کم بود',
    });
  });

  it('404s a foreign or unknown delivery and 409s one that is not awaiting confirmation', async () => {
    expect((await decide('tok-a', ASSIGN_B, 'confirm', 'foreign-key-0123456789')).statusCode).toBe(
      404,
    );
    expect(
      (
        await decide(
          'tok-a',
          '12000000-0000-4000-8000-00000000ffff',
          'confirm',
          'missing-key-0123456789',
        )
      ).statusCode,
    ).toBe(404);
    expect(
      (await decide('tok-a', 'not-a-uuid', 'confirm', 'bad-key-0123456789ab')).statusCode,
    ).toBe(404);
    // A foreign id must not leave an idempotency row behind.
    const keys = await ownerPool.query(
      `SELECT count(*)::int AS n FROM platform.idempotency_keys WHERE scope LIKE 'B69:%' AND key = $1`,
      ['foreign-key-0123456789'],
    );
    expect(keys.rows[0].n).toBe(0);

    const assigned = await decide('tok-a', ASSIGN_ASSIGNED, 'confirm', 'assigned-key-0123456789');
    expect(assigned.statusCode).toBe(409);
    expect(assigned.json()).toMatchObject({ error: { code: 'INVALID_TRANSITION' } });

    const cancelled = await decide(
      'tok-a',
      ASSIGN_CANCELLED,
      'reject',
      'cancelled-key-0123456789',
      {
        reason: 'سفارش لغو شده',
      },
    );
    expect(cancelled.statusCode).toBe(409);

    // orders.view alone cannot decide.
    const denied = await decide('tok-view', ASSIGN_ASSIGNED, 'confirm', 'view-key-0123456789ab');
    expect(denied.statusCode).toBe(403);
  });

  it('keeps the driver out of the decision: no self-confirm, no order write, no admin queue', async () => {
    const tenant = { subjectType: 'driver', driverId: DRIVER_A, distributorId: DIST_A } as const;
    // C8's own write still works after 0029's restrictive policy.
    await expect(
      withTenant(appPool, tenant, ({ client }) =>
        client.query(
          `UPDATE delivery.assignments SET verification_attempts = verification_attempts WHERE id = $1`,
          [ASSIGN_ASSIGNED],
        ),
      ),
    ).resolves.toBeDefined();
    await expect(
      withTenant(appPool, tenant, ({ client }) =>
        client.query(
          `UPDATE delivery.assignments SET status = 'awaiting_confirmation', submitted_at = now()
            WHERE id = $1`,
          [ASSIGN_ASSIGNED],
        ),
      ),
    ).resolves.toBeDefined();

    // The invariant: a driver can never decide its own delivery, even with the column grant.
    for (const statement of [
      `UPDATE delivery.assignments SET status = 'confirmed', confirmed_at = now() WHERE id = $1`,
      `UPDATE delivery.assignments SET status = 'rejected', rejected_at = now() WHERE id = $1`,
      `UPDATE delivery.assignments SET confirmed_by_name = 'me' WHERE id = $1`,
    ]) {
      await expect(
        withTenant(appPool, tenant, ({ client }) => client.query(statement, [ASSIGN_ASSIGNED])),
      ).rejects.toThrow(/row-level security policy/i);
    }
    // Nor may it move its own order. `orders_staff_update` is RESTRICTIVE on USING, so the row is
    // not even visible to a driver's UPDATE: the statement is a no-op, not an error, and the order
    // keeps its status. Asserting the stored value is stronger than asserting the error text.
    const driverOrderWrite = await withTenant(appPool, tenant, ({ client }) =>
      client.query(`UPDATE ordering.orders SET status = 'delivered' WHERE id = $1 RETURNING id`, [
        ORDER_ASSIGNED,
      ]),
    );
    expect(driverOrderWrite.rows).toEqual([]);
    const orderStill = await ownerPool.query('SELECT status FROM ordering.orders WHERE id = $1', [
      ORDER_ASSIGNED,
    ]);
    expect(orderStill.rows[0].status).toBe('packing');

    // The admin surface itself is staff-only.
    expect((await list('tok-driver')).statusCode).toBe(401);
    expect(
      (await decide('tok-driver', ASSIGN_ASSIGNED, 'confirm', 'driver-key-0123456789')).statusCode,
    ).toBe(401);
  });

  it('lets the app role stamp only the decision columns, and only inside its own tenant', async () => {
    const staffTenant = {
      subjectType: 'staff',
      distributorId: DIST_A,
      isPlatform: false,
    } as const;
    // The decision and routing columns are granted; immutable assignment and code columns are not.
    for (const statement of [
      `UPDATE delivery.assignments SET assigned_at = assigned_at WHERE id = $1`,
      `UPDATE delivery.assignments SET driver_id = driver_id WHERE id = $1`,
      `UPDATE delivery.assignments SET verification_code = verification_code WHERE id = $1`,
      `UPDATE delivery.assignments SET distributor_id = distributor_id WHERE id = $1`,
      `DELETE FROM delivery.assignments WHERE id = $1`,
    ]) {
      await expect(
        withTenant(appPool, staffTenant, ({ client }) =>
          client.query(statement, [ASSIGN_ASSIGNED]),
        ),
      ).rejects.toThrow(/permission denied/i);
    }
    // Only `status` moves on the order; every other order column stays out of reach.
    for (const statement of [
      `UPDATE ordering.orders SET number = number WHERE id = $1`,
      `UPDATE ordering.orders SET delivery_date = delivery_date WHERE id = $1`,
      `DELETE FROM ordering.orders WHERE id = $1`,
    ]) {
      await expect(
        withTenant(appPool, staffTenant, ({ client }) => client.query(statement, [ORDER_ASSIGNED])),
      ).rejects.toThrow(/permission denied/i);
    }
    // A staff token in tenant A cannot read or write tenant B's assignment.
    const foreign = await withTenant(appPool, staffTenant, ({ client }) =>
      client.query('SELECT id FROM delivery.assignments WHERE id = $1', [ASSIGN_B]),
    );
    expect(foreign.rows).toEqual([]);
    const foreignWrite = await withTenant(appPool, staffTenant, ({ client }) =>
      client.query(
        `UPDATE delivery.assignments SET status = 'confirmed' WHERE id = $1 RETURNING id`,
        [ASSIGN_B],
      ),
    );
    expect(foreignWrite.rows).toEqual([]);
  });
});
