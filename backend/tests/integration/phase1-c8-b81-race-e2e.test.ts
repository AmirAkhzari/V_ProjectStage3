import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { pino } from 'pino';
import { buildApp, type App } from '../../src/app.js';
import type { DriverAuthRuntime } from '../../src/modules/identity/application/driverAuth.js';
import type { OtpAuthRuntime } from '../../src/modules/identity/application/otpAuth.js';
import { Argon2idPasswordHasher } from '../../src/modules/identity/infra/crypto/argon2Hasher.js';
import { PgRefreshTokenStore } from '../../src/modules/identity/infra/crypto/pgRefreshStore.js';
import { PgSessionStore } from '../../src/modules/identity/infra/session/pgSessionStore.js';
import { FakeSmsProvider } from '../../src/modules/notification/infra/sms/fakeSmsProvider.js';
import { EddsaAccessTokenService, generateEd25519Key } from '../../src/platform/auth/eddsa.js';
import { assertRedisForAuthIssuance } from '../../src/platform/auth/failClosed.js';
import { RedisPgSessionAuthority } from '../../src/platform/auth/sessionAuthority.js';
import { TEST_AUDIT_HASH_KEY, TEST_OTP_HMAC_KEY } from '../../src/platform/config.js';
import { pinoOptions } from '../../src/platform/logger.js';
import { createRedis } from '../../src/platform/redis.js';
import { testConfig } from '../helpers/config.js';
import {
  attachPgTeardownGuard,
  startPostgresWithRoles,
  startRedis,
  type StartedPostgresRoles,
  type StartedTestRedis,
} from '../helpers/containers.js';

const DIST_A = '88000000-0000-4000-8000-0000000000d1';
const SHOP_A_PHONE = '+989120008801';
const STAFF_A_PHONE = '+989120008802';
const STAFF_A_ID = '88000000-0000-4000-8000-0000000000a1';
const STAFF_B_PHONE = '+989120008803';
const STAFF_B_ID = '88000000-0000-4000-8000-0000000000a2';

describe('Phase 1 PG16 E2E (Client/Admin/Driver Login -> Delivery) and C8/B81 race condition', () => {
  let pgRoles: StartedPostgresRoles;
  let redisBox: StartedTestRedis;
  let ownerPool: pg.Pool;
  let appPool: pg.Pool;
  let identityPool: pg.Pool;
  let redis: ReturnType<typeof createRedis>;
  let fakeSms: FakeSmsProvider;
  let afterRespond: Promise<void> = Promise.resolve();
  let lockHolderOnB81: (() => Promise<void>) | null = null;
  let app: App;

  beforeAll(async () => {
    pgRoles = await startPostgresWithRoles();
    redisBox = await startRedis();
    ownerPool = new pg.Pool({ connectionString: pgRoles.ownerUrl, max: 6 });
    const rawAppPool = new pg.Pool({ connectionString: pgRoles.appUrl, max: 10 });
    identityPool = new pg.Pool({ connectionString: pgRoles.identityUrl, max: 6 });
    attachPgTeardownGuard(ownerPool);
    attachPgTeardownGuard(rawAppPool);
    attachPgTeardownGuard(identityPool);

    // Optional barrier hook on appPool connect so deterministic race tests can hold B81's lock.
    appPool = new Proxy(rawAppPool, {
      get(target, prop, receiver) {
        if (prop === 'connect') {
          return async () => {
            const client = await target.connect();
            const origQuery = client.query.bind(client);
            return new Proxy(client, {
              get(cTarget, cProp) {
                if (cProp === 'query') {
                  return async (...args: unknown[]) => {
                    const sql = typeof args[0] === 'string' ? args[0] : '';
                    const res = await (origQuery as (...a: unknown[]) => Promise<unknown>)(...args);
                    if (sql.includes("closed_reason = 'admin_cancelled'") && lockHolderOnB81) {
                      const hold = lockHolderOnB81;
                      lockHolderOnB81 = null;
                      await hold();
                    }
                    return res;
                  };
                }
                const val = Reflect.get(cTarget, cProp, cTarget);
                return typeof val === 'function' ? val.bind(cTarget) : val;
              },
            });
          };
        }
        const val = Reflect.get(target, prop, receiver);
        return typeof val === 'function' ? val.bind(target) : val;
      },
    });

    redis = createRedis(redisBox.getConnectionUrl());
    await redis.connect();
    const authority = new RedisPgSessionAuthority(redis, new PgSessionStore(identityPool));
    const jwt = new EddsaAccessTokenService({
      iss: 'vproject',
      activeKid: 'k1',
      keys: [await generateEd25519Key('k1')],
    });
    fakeSms = new FakeSmsProvider({ capture: true });
    const log = pino(pinoOptions({ LOG_LEVEL: 'silent' }));
    const store = new PgRefreshTokenStore(identityPool, {
      onSidsRevoked: (sids) => authority.deny(sids),
      log,
    });
    const hasher = new Argon2idPasswordHasher();
    const otpAuth: OtpAuthRuntime = {
      identityPool,
      redis,
      jwt,
      authority,
      store,
      sms: fakeSms,
      log,
      pepper: TEST_OTP_HMAC_KEY,
      budget: { hour: 0, day: 0, skipBudget: true },
      runAfterRespond: (fn) => {
        afterRespond = Promise.resolve(fn());
      },
    };
    const driverAuth: DriverAuthRuntime = {
      identityPool,
      redis,
      jwt,
      authority,
      store,
      hasher,
      log,
      auditHashKey: TEST_AUDIT_HASH_KEY,
      breachedPassword: () => false,
      limiter: { tarpitAfter: 100 },
    };

    await ownerPool.query(
      `INSERT INTO tenancy.distributors (id, name, status, created_at)
       VALUES ($1, 'پخش یکپارچه', 'active', now())`,
      [DIST_A],
    );
    const staffPerms = [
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
    ];
    await ownerPool.query(
      `INSERT INTO identity.accounts (id, typ, phone, status, session_version, must_change_password, created_at)
       VALUES ($1, 'staff', $2, 'active', 0, false, now()),
              ($3, 'staff', $4, 'active', 0, false, now())`,
      [STAFF_A_ID, STAFF_A_PHONE, STAFF_B_ID, STAFF_B_PHONE],
    );
    await ownerPool.query(
      `INSERT INTO identity.staff_memberships (account_id, role, distributor_id, permissions)
       VALUES ($1, 'distributor_admin', $2, $3::text[]),
              ($4, 'distributor_admin', $2, $3::text[])`,
      [STAFF_A_ID, DIST_A, staffPerms, STAFF_B_ID],
    );

    app = await buildApp({
      config: testConfig({ TRUST_PROXY_HOPS: '1' }),
      healthChecks: [],
      verifier: jwt,
      sessionAuthority: authority,
      assertIssuance: () => assertRedisForAuthIssuance(redis),
      appDb: appPool,
      otpAuth,
      driverAuth,
    });
  }, 180_000);

  afterAll(async () => {
    await app?.close();
    await redis?.quit().catch(() => redis?.disconnect());
    await Promise.all([identityPool?.end(), appPool?.end(), ownerPool?.end()]);
    await redisBox?.stop();
    await pgRoles?.postgres.stop();
  });

  async function loginOtp(group: 'app' | 'admin', phone: string, ip = '198.51.100.10') {
    const send = await app.inject({
      method: 'POST',
      url: `/v1/${group}/auth/otp/send`,
      headers: { 'x-forwarded-for': ip },
      payload: { phone },
    });
    await afterRespond;
    expect(send.statusCode).toBe(200);
    const code = fakeSms.outbox.at(-1)?.code;
    expect(code).toMatch(/^\d{6}$/);
    const verify = await app.inject({
      method: 'POST',
      url: `/v1/${group}/auth/otp/verify`,
      headers: { 'x-forwarded-for': ip },
      payload: { phone, code },
    });
    await afterRespond;
    expect(verify.statusCode).toBe(200);
    return verify.json() as {
      accessToken: string;
      refreshToken: string;
      user?: { id: string };
      staff?: { id: string; permissions: string[] };
    };
  }

  it('completes full login -> profile/address -> driver creation -> B10/B67 -> C1/C2/C8 -> B69 -> delivered', async () => {
    const shopSession = await loginOtp('app', SHOP_A_PHONE);
    const shopId = shopSession.user!.id;
    await ownerPool.query(
      `INSERT INTO customers.shopkeepers (id, account_id, phone, name, primary_distributor_id, status, created_at)
       VALUES ($1, $1, $2, NULL, NULL, 'active', now())
       ON CONFLICT (id) DO NOTHING`,
      [shopId, SHOP_A_PHONE],
    );

    const setName = await app.inject({
      method: 'PATCH',
      url: '/v1/app/me',
      headers: { authorization: `Bearer ${shopSession.accessToken}` },
      payload: { name: 'سوپرمارکت طلوع' },
    });
    expect(setName.statusCode).toBe(200);
    expect((setName.json() as { user: { name: string } }).user.name).toBe('سوپرمارکت طلوع');

    const saveAddr = await app.inject({
      method: 'POST',
      url: '/v1/app/me/addresses',
      headers: { authorization: `Bearer ${shopSession.accessToken}` },
      payload: {
        title: 'فروشگاه',
        fullAddress: 'خیابان ولیعصر پلاک ۱۰',
        plaque: '۱۰',
        unit: '۱',
        tag: 'store',
        cityName: 'تهران',
        lat: 35.7,
        lng: 51.4,
        streetLabel: 'ولیعصر',
      },
    });
    expect(saveAddr.statusCode).toBe(200);

    const setPrimary = await app.inject({
      method: 'POST',
      url: '/v1/app/me/primary-distributor',
      headers: { authorization: `Bearer ${shopSession.accessToken}` },
      payload: { primaryDistributorId: DIST_A },
    });
    expect(setPrimary.statusCode).toBe(200);

    const adminSession = await loginOtp('admin', STAFF_A_PHONE);
    expect(adminSession.staff?.permissions).toContain('deliveries.confirm');

    const driverCreate = await app.inject({
      method: 'POST',
      url: '/v1/admin/drivers',
      headers: { authorization: `Bearer ${adminSession.accessToken}` },
      payload: {
        distributorId: DIST_A,
        name: 'حسین رضایی',
        username: 'hossein.e2e',
        phone: '09120008899',
        active: true,
        password: 'DriverPassword99!',
      },
    });
    expect(driverCreate.statusCode).toBe(200);
    const driverId = (driverCreate.json() as { id: string }).id;

    // Seed an active order in packing for the customer's shop.
    const customerShopId = randomUUID();
    const orderId = randomUUID();
    await ownerPool.query(
      `INSERT INTO customers.shops (id, distributor_id, name, phone, city, address)
       VALUES ($1, $2, 'سوپرمارکت طلوع', $3, 'تهران', 'خیابان ولیعصر پلاک ۱۰')`,
      [customerShopId, DIST_A, SHOP_A_PHONE],
    );
    await ownerPool.query(
      `INSERT INTO ordering.orders (id, distributor_id, shop_id, number, status, delivery_date, delivery_slot, created_at)
       VALUES ($1, $2, $3, 'ORD-E2E-1', 'packing', CURRENT_DATE, '10:00', now())`,
      [orderId, DIST_A, customerShopId],
    );
    await ownerPool.query(
      `INSERT INTO ordering.order_items (id, distributor_id, order_id, name, qty, units_per_carton)
       VALUES ($1, $2, $3, 'چای ایرانی', 3, 6)`,
      [randomUUID(), DIST_A, orderId],
    );

    const assign = await app.inject({
      method: 'PUT',
      url: `/v1/admin/orders/${orderId}/driver`,
      headers: {
        authorization: `Bearer ${adminSession.accessToken}`,
        'idempotency-key': `pg-b10-${orderId}`,
      },
      payload: { driverId },
    });
    expect(assign.statusCode).toBe(200);
    const deliveryId = (assign.json() as { delivery: { id: string } }).delivery.id;

    const dispatch = await app.inject({
      method: 'POST',
      url: `/v1/admin/drivers/${driverId}/dispatch`,
      headers: {
        authorization: `Bearer ${adminSession.accessToken}`,
        'idempotency-key': `pg-b67-${orderId}`,
      },
    });
    expect(dispatch.statusCode).toBe(200);

    // Driver logs in (C1), clears mustChangePassword via C11, exercises refresh (C2), and verifies (C8).
    const driverLogin = await app.inject({
      method: 'POST',
      url: '/v1/driver/auth/login',
      headers: { 'x-forwarded-for': '198.51.100.20' },
      payload: { username: 'hossein.e2e', password: 'DriverPassword99!' },
    });
    await afterRespond;
    expect(driverLogin.statusCode).toBe(200);
    const dInitial = driverLogin.json() as {
      accessToken: string;
      refreshToken: string;
      mustChangePassword: boolean;
    };
    expect(dInitial.mustChangePassword).toBe(true);

    const dPwd = await app.inject({
      method: 'POST',
      url: '/v1/driver/auth/password',
      headers: {
        authorization: `Bearer ${dInitial.accessToken}`,
        'x-forwarded-for': '198.51.100.20',
      },
      payload: { currentPassword: 'DriverPassword99!', newPassword: 'DriverUpdated99!' },
    });
    await afterRespond;
    expect(dPwd.statusCode).toBe(200);
    const dSess = dPwd.json() as {
      accessToken: string;
      refreshToken: string;
      mustChangePassword: boolean;
    };
    expect(dSess.mustChangePassword).toBe(false);

    const dRefresh = await app.inject({
      method: 'POST',
      url: '/v1/driver/auth/refresh',
      headers: { 'x-forwarded-for': '198.51.100.20' },
      payload: { refreshToken: dSess.refreshToken },
    });
    await afterRespond;
    expect(dRefresh.statusCode).toBe(200);
    const dFresh = dRefresh.json() as { accessToken: string };

    const me = await app.inject({
      method: 'GET',
      url: '/v1/driver/me',
      headers: { authorization: `Bearer ${dFresh.accessToken}` },
    });
    expect(me.statusCode).toBe(200);

    const today = await app.inject({
      method: 'GET',
      url: '/v1/driver/today',
      headers: { authorization: `Bearer ${dFresh.accessToken}` },
    });
    expect(today.statusCode).toBe(200);
    expect(
      (today.json() as { stops: Array<{ id: string }> }).stops.some((s) => s.id === deliveryId),
    ).toBe(true);

    const task = await app.inject({
      method: 'GET',
      url: `/v1/driver/deliveries/${deliveryId}`,
      headers: { authorization: `Bearer ${dFresh.accessToken}` },
    });
    expect(task.statusCode).toBe(200);
    expect(
      (task.json() as { verification: { canSubmitCode: boolean } }).verification.canSubmitCode,
    ).toBe(true);

    const codeRow = await ownerPool.query<{ verification_code: string }>(
      `SELECT verification_code FROM delivery.assignments WHERE id = $1`,
      [deliveryId],
    );
    const code = codeRow.rows[0]!.verification_code;

    const c8 = await app.inject({
      method: 'POST',
      url: `/v1/driver/deliveries/${deliveryId}/verification`,
      headers: {
        authorization: `Bearer ${dFresh.accessToken}`,
        'idempotency-key': `pg-c8-${deliveryId}`,
      },
      payload: { code },
    });
    expect(c8.statusCode).toBe(200);
    expect((c8.json() as { ok: boolean; outcome: string }).outcome).toBe('valid');

    const confirm = await app.inject({
      method: 'POST',
      url: `/v1/admin/deliveries/${deliveryId}/confirm`,
      headers: {
        authorization: `Bearer ${adminSession.accessToken}`,
        'idempotency-key': `pg-b69-${deliveryId}`,
      },
    });
    expect(confirm.statusCode).toBe(200);
    expect(confirm.json() as { status: string; orderStatus: string }).toMatchObject({
      status: 'confirmed',
      orderStatus: 'delivered',
    });
  }, 60_000);

  it('serializes C8 and B81 in real PG16 without lost updates or state corruption', async () => {
    const adminSession = await loginOtp('admin', STAFF_B_PHONE, '198.51.100.12');
    const driverCreate = await app.inject({
      method: 'POST',
      url: '/v1/admin/drivers',
      headers: { authorization: `Bearer ${adminSession.accessToken}` },
      payload: {
        distributorId: DIST_A,
        name: 'مهدی race',
        username: 'mehdi.race',
        phone: '09120007788',
        active: true,
        password: 'RacePassword99!',
      },
    });
    expect(driverCreate.statusCode).toBe(200);
    const driverId = (driverCreate.json() as { id: string }).id;

    const driverLogin = await app.inject({
      method: 'POST',
      url: '/v1/driver/auth/login',
      headers: { 'x-forwarded-for': '198.51.100.21' },
      payload: { username: 'mehdi.race', password: 'RacePassword99!' },
    });
    await afterRespond;
    expect(driverLogin.statusCode).toBe(200);
    const driverInitialTok = (driverLogin.json() as { accessToken: string }).accessToken;

    const driverPwd = await app.inject({
      method: 'POST',
      url: '/v1/driver/auth/password',
      headers: { authorization: `Bearer ${driverInitialTok}`, 'x-forwarded-for': '198.51.100.21' },
      payload: { currentPassword: 'RacePassword99!', newPassword: 'RaceUpdated99!' },
    });
    await afterRespond;
    expect(driverPwd.statusCode).toBe(200);
    const driverTok = (driverPwd.json() as { accessToken: string }).accessToken;

    const shopId = randomUUID();
    await ownerPool.query(
      `INSERT INTO customers.shops (id, distributor_id, name, phone, city, address)
       VALUES ($1, $2, 'فروشگاه رقابت', '+989120001122', 'تهران', 'خیابان آزادی')`,
      [shopId, DIST_A],
    );

    const setupDelivery = async (orderNumber: string) => {
      const orderId = randomUUID();
      await ownerPool.query(
        `INSERT INTO ordering.orders (id, distributor_id, shop_id, number, status, delivery_date, delivery_slot, created_at)
         VALUES ($1, $2, $3, $4, 'packing', CURRENT_DATE, '12:00', now())`,
        [orderId, DIST_A, shopId, orderNumber],
      );
      const assignRes = await app.inject({
        method: 'PUT',
        url: `/v1/admin/orders/${orderId}/driver`,
        headers: {
          authorization: `Bearer ${adminSession.accessToken}`,
          'idempotency-key': `race-b10-${orderId}`,
        },
        payload: { driverId },
      });
      expect(assignRes.statusCode).toBe(200);
      const deliveryId = (assignRes.json() as { delivery: { id: string } }).delivery.id;

      const dispatchRes = await app.inject({
        method: 'POST',
        url: `/v1/admin/drivers/${driverId}/dispatch`,
        headers: {
          authorization: `Bearer ${adminSession.accessToken}`,
          'idempotency-key': `race-b67-${orderId}`,
        },
      });
      expect(dispatchRes.statusCode).toBe(200);

      const codeRes = await ownerPool.query<{ verification_code: string }>(
        `SELECT verification_code FROM delivery.assignments WHERE id = $1`,
        [deliveryId],
      );
      return { deliveryId, code: codeRes.rows[0]!.verification_code };
    };

    // Case 1: Deterministic contention — B81 acquires `delivery:<id>` lock and updates to
    // cancelled while concurrent C8 waits in PG16. After B81 commits, C8 must return `not_assigned`
    // and never overwrite `cancelled` back to `awaiting_confirmation`.
    const d1 = await setupDelivery('ORD-RACE-1');
    let markB81InTx: (() => void) | null = null;
    const b81EnteredTx = new Promise<void>((resolve) => {
      markB81InTx = resolve;
    });
    let releaseB81Commit: (() => void) | null = null;
    const allowB81Commit = new Promise<void>((resolve) => {
      releaseB81Commit = resolve;
    });
    lockHolderOnB81 = async () => {
      markB81InTx?.();
      await allowB81Commit;
    };

    const b81Promise = app.inject({
      method: 'POST',
      url: `/v1/admin/deliveries/${d1.deliveryId}/cancel`,
      headers: {
        authorization: `Bearer ${adminSession.accessToken}`,
        'idempotency-key': `race-b81-1-${d1.deliveryId}`,
      },
      payload: { reason: 'لغو همزمان ارسال' },
    });
    await b81EnteredTx;

    // Now C8 enters and blocks on PG16 advisory lock `delivery:<id>` held by B81.
    const c8Promise = app.inject({
      method: 'POST',
      url: `/v1/driver/deliveries/${d1.deliveryId}/verification`,
      headers: {
        authorization: `Bearer ${driverTok}`,
        'idempotency-key': `race-c8-1-${d1.deliveryId}`,
      },
      payload: { code: d1.code },
    });
    await new Promise((r) => setTimeout(r, 80));
    releaseB81Commit!();

    const [b81Res, c8Res] = await Promise.all([b81Promise, c8Promise]);
    expect(b81Res.statusCode).toBe(200);
    expect(b81Res.json() as { status: string; closedReason: string }).toMatchObject({
      status: 'cancelled',
      closedReason: 'admin_cancelled',
    });
    expect(c8Res.statusCode).toBe(200);
    expect(c8Res.json()).toMatchObject({ ok: false, outcome: 'not_assigned' });

    const final1 = await ownerPool.query<{
      status: string;
      closed_reason: string | null;
      verification_code: string | null;
    }>(`SELECT status, closed_reason, verification_code FROM delivery.assignments WHERE id = $1`, [
      d1.deliveryId,
    ]);
    expect(final1.rows[0]).toEqual({
      status: 'cancelled',
      closed_reason: 'admin_cancelled',
      verification_code: null,
    });

    // Case 2: Unordered simultaneous Promise.all race completes cleanly and leaves valid final state.
    const d2 = await setupDelivery('ORD-RACE-2');
    const [simC8, simB81] = await Promise.all([
      app.inject({
        method: 'POST',
        url: `/v1/driver/deliveries/${d2.deliveryId}/verification`,
        headers: {
          authorization: `Bearer ${driverTok}`,
          'idempotency-key': `race-c8-2-${d2.deliveryId}`,
        },
        payload: { code: d2.code },
      }),
      app.inject({
        method: 'POST',
        url: `/v1/admin/deliveries/${d2.deliveryId}/cancel`,
        headers: {
          authorization: `Bearer ${adminSession.accessToken}`,
          'idempotency-key': `race-b81-2-${d2.deliveryId}`,
        },
        payload: { reason: 'لغو پس از ارسال همزمان' },
      }),
    ]);
    expect(simC8.statusCode).toBe(200);
    expect(simB81.statusCode).toBe(200);
    const final2 = await ownerPool.query<{
      status: string;
      closed_reason: string | null;
      verification_code: string | null;
    }>(`SELECT status, closed_reason, verification_code FROM delivery.assignments WHERE id = $1`, [
      d2.deliveryId,
    ]);
    expect(final2.rows[0]).toEqual({
      status: 'cancelled',
      closed_reason: 'admin_cancelled',
      verification_code: null,
    });
  }, 60_000);
});
