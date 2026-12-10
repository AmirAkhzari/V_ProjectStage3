import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import pg from 'pg';
import { pino } from 'pino';
import { buildApp, type App } from '../../src/app.js';
import { type DriverAuthRuntime } from '../../src/modules/identity/application/driverAuth.js';
import { TEST_AUDIT_HASH_KEY } from '../../src/modules/identity/domain/loginPolicy.js';
import { Argon2idPasswordHasher } from '../../src/modules/identity/infra/crypto/argon2Hasher.js';
import { PgRefreshTokenStore } from '../../src/modules/identity/infra/crypto/pgRefreshStore.js';
import {
  PgSessionStore,
  silentDrainLog,
} from '../../src/modules/identity/infra/session/pgSessionStore.js';
import { EddsaAccessTokenService, generateEd25519Key } from '../../src/platform/auth/eddsa.js';
import { assertRedisForAuthIssuance } from '../../src/platform/auth/failClosed.js';
import { RedisPgSessionAuthority } from '../../src/platform/auth/sessionAuthority.js';
import { createRedis } from '../../src/platform/redis.js';
import { testConfig } from '../helpers/config.js';
import {
  attachPgTeardownGuard,
  startPostgresWithRoles,
  startRedis,
  type StartedPostgresRoles,
  type StartedTestRedis,
} from '../helpers/containers.js';

/**
 * Login → Delivery, end to end, on the real stack: argon2 credentials, Postgres (owner seeds, app
 * and identity roles, RLS), Redis-backed session authority, and EdDSA access tokens. Only the
 * assignment is seeded directly, standing in for the admin dispatch step. The driver app sees
 * exactly what the backend returns from C1 onwards.
 */

const DIST = '13000000-0000-4000-8000-0000000000d1';
const SHOP = '13000000-0000-4000-8000-0000000000a1';
const ORDER = '13000000-0000-4000-8000-0000000000b1';
const ORDER_2 = '13000000-0000-4000-8000-0000000000b2';
const ITEM = '13000000-0000-4000-8000-0000000000c1';
const PASSWORD = 'correct-horse-12';
const CODE = '482913';
const LOGIN_IP = '203.0.113.77';

describe('E2E driver login to delivery (real stack)', () => {
  let pgRoles: StartedPostgresRoles;
  let redisBox: StartedTestRedis;
  let identityPool: pg.Pool;
  let appPool: pg.Pool;
  let ownerPool: pg.Pool;
  let redis: ReturnType<typeof createRedis>;
  let app: App;
  let driverId: string;
  let assignmentId: string;

  beforeAll(async () => {
    pgRoles = await startPostgresWithRoles();
    redisBox = await startRedis();
    identityPool = new pg.Pool({ connectionString: pgRoles.identityUrl });
    appPool = new pg.Pool({ connectionString: pgRoles.appUrl, max: 10 });
    ownerPool = new pg.Pool({ connectionString: pgRoles.ownerUrl });
    attachPgTeardownGuard(identityPool);
    attachPgTeardownGuard(appPool);
    attachPgTeardownGuard(ownerPool);
    redis = createRedis(redisBox.getConnectionUrl());
    await redis.connect();

    const jwt = new EddsaAccessTokenService({
      iss: 'vproject',
      activeKid: 'k1',
      keys: [await generateEd25519Key('k1')],
    });
    const authority = new RedisPgSessionAuthority(redis, new PgSessionStore(identityPool));
    const hasher = new Argon2idPasswordHasher();

    await ownerPool.query(
      `INSERT INTO tenancy.distributors (id, name, status, created_at)
       VALUES ($1, 'Dist E2E', 'active', now())`,
      [DIST],
    );
    driverId = randomUUID();
    await ownerPool.query(
      `INSERT INTO identity.accounts
         (id, typ, phone, username_norm, status, session_version, must_change_password, created_at)
       VALUES ($1, 'driver', '+989120000077', 'e2e-driver', 'active', 0, false, now())`,
      [driverId],
    );
    await ownerPool.query(
      `INSERT INTO identity.driver_credentials (account_id, distributor_id, password_hash)
       VALUES ($1, $2, $3)`,
      [driverId, DIST, await hasher.hash(PASSWORD)],
    );
    await ownerPool.query(
      `INSERT INTO customers.shops (id, distributor_id, name, phone, city, address, lat, lng)
       VALUES ($1, $2, 'سوپرمارکت E2E', '09121110077', 'تهران', 'خیابان ولیعصر', 35.7579, 51.4096)`,
      [SHOP, DIST],
    );
    await ownerPool.query(
      `INSERT INTO ordering.orders
         (id, distributor_id, shop_id, number, status, delivery_date, delivery_slot, instructions, created_at)
       VALUES ($1, $3, $4, 'ORD-E2E-1', 'shipped', CURRENT_DATE, '09:45', NULL, now()),
              ($2, $3, $4, 'ORD-E2E-2', 'shipped', CURRENT_DATE, '10:15', NULL, now())`,
      [ORDER, ORDER_2, DIST, SHOP],
    );
    await ownerPool.query(
      `INSERT INTO ordering.order_items (id, distributor_id, order_id, name, qty, units_per_carton)
       VALUES ($1, $2, $3, 'شیر ۱ لیتری', 8, 12)`,
      [ITEM, DIST, ORDER],
    );
    // Stands in for admin dispatch: one stop assigned to this driver, with the verification code.
    assignmentId = randomUUID();
    await ownerPool.query(
      `INSERT INTO delivery.assignments
         (id, distributor_id, order_id, driver_id, sequence, status, verification_code, assigned_at, updated_at)
       VALUES ($1, $2, $3, $4, 1, 'assigned', $5, now(), now()),
              ($6, $2, $7, $4, 2, 'assigned', $5, now(), now())`,
      [assignmentId, DIST, ORDER, driverId, CODE, randomUUID(), ORDER_2],
    );

    const runtime: DriverAuthRuntime = {
      identityPool,
      redis,
      jwt,
      authority,
      store: new PgRefreshTokenStore(identityPool, {
        onSidsRevoked: (sids) => authority.deny(sids),
        log: silentDrainLog,
      }),
      hasher,
      log: silentDrainLog,
      auditHashKey: TEST_AUDIT_HASH_KEY,
      limiter: { tarpitAfter: 100 },
    };
    app = await buildApp({
      config: testConfig({ REDIS_URL: redisBox.getConnectionUrl(), TRUST_PROXY_HOPS: '1' }),
      verifier: jwt,
      sessionAuthority: authority,
      assertIssuance: () => assertRedisForAuthIssuance(redis),
      driverAuth: runtime,
      appDb: appPool,
      healthChecks: [],
      logDestination: pino.destination(),
    });
  }, 240_000);

  afterAll(async () => {
    await app?.close();
    await redis?.quit().catch(() => redis?.disconnect());
    await identityPool?.end();
    await appPool?.end();
    await ownerPool?.end();
    await redisBox?.stop();
    await pgRoles?.postgres.stop();
  });

  beforeEach(async () => {
    const keys = await redis.keys('login:*');
    if (keys.length > 0) await redis.del(...keys);
  });

  const login = () =>
    app.inject({
      method: 'POST',
      url: '/v1/driver/auth/login',
      payload: { username: 'e2e-driver', password: PASSWORD },
      headers: { 'x-forwarded-for': LOGIN_IP },
    });

  it('C1 login returns the session fields every driver client reads: accessToken, refreshToken, tokenType', async () => {
    const res = await login();
    expect(res.statusCode).toBe(200);
    const body = res.json<Record<string, unknown>>();
    expect(typeof body['accessToken']).toBe('string');
    expect(typeof body['refreshToken']).toBe('string');
    expect(body['tokenType']).toBe('Bearer');
    expect(body['token']).toBeUndefined();
    expect(typeof body['absoluteExpiresAt']).toBe('string');
  });

  it("C5 today lists the driver's stops for the access token from C1", async () => {
    const session = (await login()).json<{ accessToken: string }>();
    const res = await app.inject({
      method: 'GET',
      url: '/v1/driver/today',
      headers: { authorization: `Bearer ${session.accessToken}` },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json<{ stops: Array<{ id: string }>; stats: { total: number } }>();
    expect(body.stops.map((s) => s.id)).toEqual(expect.arrayContaining([assignmentId]));
    expect(body.stats.total).toBe(2);
  });

  it('rejects a list request without a token', async () => {
    const res = await app.inject({ method: 'GET', url: '/v1/driver/deliveries' });
    expect(res.statusCode).toBe(401);
  });

  it('refresh with the C1 refresh token yields a token that still lists stops', async () => {
    const first = (await login()).json<{ refreshToken: string }>();
    const refreshed = await app.inject({
      method: 'POST',
      url: '/v1/driver/auth/refresh',
      payload: { refreshToken: first.refreshToken },
    });
    expect(refreshed.statusCode).toBe(200);
    const next = refreshed.json<{ accessToken: string; refreshToken: string }>();
    expect(next.refreshToken).not.toBe(first.refreshToken);
    const list = await app.inject({
      method: 'GET',
      url: '/v1/driver/deliveries',
      headers: { authorization: `Bearer ${next.accessToken}` },
    });
    expect(list.statusCode).toBe(200);
  });

  it('submitting the right code verifies the stop once; a retry with the same key replays it', async () => {
    const session = (await login()).json<{ accessToken: string }>();
    const key = `e2e-${randomUUID()}`;
    const submit = () =>
      app.inject({
        method: 'POST',
        url: `/v1/driver/deliveries/${assignmentId}/verification`,
        payload: { code: CODE },
        headers: { authorization: `Bearer ${session.accessToken}`, 'idempotency-key': key },
      });

    const first = await submit();
    expect(first.statusCode).toBe(200);
    const replay = await submit();
    expect(replay.statusCode).toBe(first.statusCode);
    expect(replay.json()).toEqual(first.json());

    expect(first.json()).toMatchObject({ ok: true, outcome: 'valid' });

    // Submitted, not yet confirmed: the admin confirms it later (B-side step, not driven here).
    const row = await ownerPool.query<{ status: string }>(
      `SELECT status FROM delivery.assignments WHERE id = $1`,
      [assignmentId],
    );
    expect(row.rows[0]?.status).toBe('awaiting_confirmation');

    // C6 history shows the stop once it has left 'assigned'.
    const history = await app.inject({
      method: 'GET',
      url: '/v1/driver/deliveries',
      headers: { authorization: `Bearer ${session.accessToken}` },
    });
    expect(history.statusCode).toBe(200);
    expect(history.json<Array<{ id: string }>>().map((s) => s.id)).toContain(assignmentId);
  });

  it('a wrong code is refused and leaves the stop open', async () => {
    const session = (await login()).json<{ accessToken: string }>();
    const openStop = await stopIdFor(ORDER_2);
    const res = await app.inject({
      method: 'POST',
      url: `/v1/driver/deliveries/${openStop}/verification`,
      payload: { code: '000000' },
      headers: {
        authorization: `Bearer ${session.accessToken}`,
        'idempotency-key': `e2e-${randomUUID()}`,
      },
    });
    // C8 answers every outcome with 200; a wrong code is `ok:false, outcome:'invalid'`.
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ ok: false, outcome: 'invalid', attemptsRemaining: 4 });
    const row = await ownerPool.query<{ status: string }>(
      `SELECT status FROM delivery.assignments WHERE id = $1`,
      [openStop],
    );
    expect(row.rows[0]?.status).toBe('assigned');
  });

  async function stopIdFor(orderId: string): Promise<string> {
    const r = await ownerPool.query<{ id: string }>(
      `SELECT id FROM delivery.assignments WHERE order_id = $1 AND driver_id = $2`,
      [orderId, driverId],
    );
    if (!r.rows[0]) throw new Error('no assignment for order');
    return r.rows[0].id;
  }
});
