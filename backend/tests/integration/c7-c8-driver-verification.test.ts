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

const DRIVER_A = '07000000-0000-4000-8000-0000000003a1';
const DRIVER_B = '07000000-0000-4000-8000-0000000003b1';
const DIST_A = '07000000-0000-4000-8000-0000000003d1';
const DIST_B = '07000000-0000-4000-8000-0000000003d2';

const SHOP_A = '08000000-0000-4000-8000-0000000003a1';
const SHOP_B = '08000000-0000-4000-8000-0000000003b1';
const ORDER_HAPPY = '09000000-0000-4000-8000-0000000003a1';
const ORDER_LOCK = '09000000-0000-4000-8000-0000000003a2';
const ORDER_B = '09000000-0000-4000-8000-0000000003b1';
const ASSIGN_HAPPY = '0a000000-0000-4000-8000-0000000003a1';
const ASSIGN_LOCK = '0a000000-0000-4000-8000-0000000003a2';
const ASSIGN_B = '0a000000-0000-4000-8000-0000000003b1';

const CODE = '338061';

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

describe('C7/C8 driver delivery verification (real RLS)', () => {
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
         (id, distributor_id, shop_id, number, status, delivery_date, delivery_slot, instructions, created_at) VALUES
         ($1, $4, $6, 'ORD-7001', 'shipped', CURRENT_DATE, '09:45', 'زنگ بزن، پشت ساختمان پارک کن', now()),
         ($2, $4, $6, 'ORD-7002', 'shipped', CURRENT_DATE, '10:15', NULL, now()),
         ($3, $5, $7, 'ORD-8001', 'delivered', CURRENT_DATE, '09:45', NULL, now())`,
      [ORDER_HAPPY, ORDER_LOCK, ORDER_B, DIST_A, DIST_B, SHOP_A, SHOP_B],
    );
    await ownerPool.query(
      `INSERT INTO ordering.order_items (id, distributor_id, order_id, name, qty, units_per_carton) VALUES
         ('0b000000-0000-4000-8000-0000000003a1', $1, $2, 'شیر ۱ لیتری', 8, 12),
         ('0b000000-0000-4000-8000-0000000003a2', $1, $2, 'ماست ۴۵۰ گرمی', 4, 12)`,
      [DIST_A, ORDER_HAPPY],
    );
    await ownerPool.query(
      `INSERT INTO delivery.assignments
         (id, distributor_id, order_id, driver_id, sequence, status, verification_code,
          assigned_at, updated_at) VALUES
         ($1, $4, $6, $7, 1, 'assigned', $9, now(), now()),
         ($2, $4, $11, $7, 2, 'assigned', $9, now(), now()),
         ($3, $5, $8, $10, 1, 'confirmed', $9, now(), now())`,
      [
        ASSIGN_HAPPY,
        ASSIGN_LOCK,
        ASSIGN_B,
        DIST_A,
        DIST_B,
        ORDER_HAPPY,
        DRIVER_A,
        ORDER_B,
        CODE,
        DRIVER_B,
        ORDER_LOCK,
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

  const get = (token: string, id: string) =>
    app.inject({
      method: 'GET',
      url: `/v1/driver/deliveries/${id}`,
      headers: { authorization: `Bearer ${token}` },
    });

  const post = (token: string, id: string, code: string, key: string) =>
    app.inject({
      method: 'POST',
      url: `/v1/driver/deliveries/${id}/verification`,
      payload: { code },
      headers: { authorization: `Bearer ${token}`, 'idempotency-key': key },
    });

  it('returns the task with items, instructions and the verification state, and 404s a foreign one', async () => {
    const response = await get('tok-a', ASSIGN_HAPPY);
    expect(response.statusCode, response.body).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    const body = response.json();
    expect(body).toMatchObject({
      id: ASSIGN_HAPPY,
      orderNumber: 'ORD-7001',
      instructions: 'زنگ بزن، پشت ساختمان پارک کن',
      verification: {
        codeLength: 6,
        canSubmitCode: true,
        blockedReason: null,
        attemptsRemaining: 5,
        lockedUntil: null,
      },
    });
    expect(body.items.map((item: { name: string }) => item.name)).toEqual([
      'شیر ۱ لیتری',
      'ماست ۴۵۰ گرمی',
    ]);

    expect((await get('tok-b', ASSIGN_HAPPY)).statusCode).toBe(404);
    expect((await get('tok-a', 'not-a-uuid')).statusCode).toBe(404);
  });

  it('counts wrong codes, persists the lock and keeps another driver out', async () => {
    const first = await post('tok-a', ASSIGN_LOCK, '000000', 'lock-key-0-0123456789');
    expect(first.statusCode, first.body).toBe(200);
    expect(first.json()).toEqual({
      ok: false,
      outcome: 'invalid',
      attemptsRemaining: 4,
      lockedUntil: null,
    });

    let last = first;
    for (let attempt = 1; attempt < 5; attempt += 1) {
      last = await post('tok-a', ASSIGN_LOCK, '000000', `lock-key-${attempt}-0123456789`);
    }
    const locked = last.json() as { outcome: string; lockedUntil: string };
    expect(locked.outcome).toBe('rate_limited');
    expect(new Date(locked.lockedUntil).getTime()).toBeGreaterThan(Date.now());

    const stored = await ownerPool.query(
      `SELECT verification_attempts, verification_locked_until FROM delivery.assignments WHERE id = $1`,
      [ASSIGN_LOCK],
    );
    expect(stored.rows[0]).toMatchObject({ verification_attempts: 5 });
    expect(stored.rows[0].verification_locked_until).not.toBeNull();

    const afterLock = await get('tok-a', ASSIGN_LOCK);
    expect(afterLock.json().verification).toMatchObject({
      canSubmitCode: false,
      blockedReason: 'rate_limited',
      attemptsRemaining: 0,
    });

    expect((await post('tok-b', ASSIGN_LOCK, CODE, 'foreign-key-0123456789')).json()).toMatchObject(
      { ok: false, outcome: 'not_assigned' },
    );
  });

  it('submits the right code once and replays the same key without a second effect', async () => {
    const accepted = await post('tok-a', ASSIGN_HAPPY, CODE, 'happy-key-0123456789');
    expect(accepted.statusCode, accepted.body).toBe(200);
    expect(accepted.json()).toMatchObject({
      ok: true,
      outcome: 'valid',
      task: {
        status: 'awaiting_confirmation',
        verification: { canSubmitCode: false, blockedReason: 'awaiting_confirmation' },
      },
    });

    const stored = await ownerPool.query(
      `SELECT status, submitted_at FROM delivery.assignments WHERE id = $1`,
      [ASSIGN_HAPPY],
    );
    expect(stored.rows[0].status).toBe('awaiting_confirmation');
    expect(stored.rows[0].submitted_at).not.toBeNull();

    const replay = await post('tok-a', ASSIGN_HAPPY, CODE, 'happy-key-0123456789');
    expect(replay.json()).toEqual(accepted.json());

    const other = await post('tok-a', ASSIGN_HAPPY, CODE, 'happy-key-2-0123456789');
    expect(other.json()).toMatchObject({ ok: false, outcome: 'already_submitted' });
  });

  it('lets the app role stamp only the verification columns of its own rows', async () => {
    const tenant = { subjectType: 'driver', driverId: DRIVER_A, distributorId: DIST_A } as const;
    await expect(
      withTenant(appPool, tenant, ({ client }) =>
        client.query(
          `UPDATE delivery.assignments SET verification_attempts = verification_attempts WHERE id = $1`,
          [ASSIGN_HAPPY],
        ),
      ),
    ).resolves.toBeDefined();
    for (const statement of [
      `UPDATE delivery.assignments SET verification_code = verification_code WHERE id = $1`,
      `UPDATE delivery.assignments SET driver_id = driver_id WHERE id = $1`,
    ]) {
      await expect(
        withTenant(appPool, tenant, ({ client }) => client.query(statement, [ASSIGN_HAPPY])),
      ).rejects.toThrow(/permission denied/i);
    }
    const foreign = await withTenant(appPool, tenant, ({ client }) =>
      client.query('SELECT id FROM delivery.assignments WHERE id = $1', [ASSIGN_B]),
    );
    expect(foreign.rows).toEqual([]);
  });
});
