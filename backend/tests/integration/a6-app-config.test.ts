import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { buildApp, type App } from '../../src/app.js';
import { PgSessionStore } from '../../src/modules/identity/infra/session/pgSessionStore.js';
import { EddsaAccessTokenService, generateEd25519Key } from '../../src/platform/auth/eddsa.js';
import {
  fallbackPoolOptions,
  RedisPgSessionAuthority,
} from '../../src/platform/auth/sessionAuthority.js';
import { createRedis } from '../../src/platform/redis.js';
import { testConfig } from '../helpers/config.js';
import {
  attachPgTeardownGuard,
  startPostgresWithRoles,
  startRedis,
  type StartedPostgresRoles,
  type StartedTestRedis,
} from '../helpers/containers.js';

const DIST_1 = '01000000-0000-4000-8000-000000000001';
const SHOP_FREE = '06000000-0000-4000-8000-00000000000a';
const SHOP_FREE_SHARED = '06000000-0000-4000-8000-00000000000e';
const SHOP_PRO = '06000000-0000-4000-8000-00000000000b';
const SHOP_BLOCKED = '06000000-0000-4000-8000-00000000000c';
const SHOP_MISSING = '06000000-0000-4000-8000-0000000000ff';
const STAFF_ID = '06000000-0000-4000-8000-0000000000d1';
const DRIVER_ID = '06000000-0000-4000-8000-0000000000d2';

const LIVE_EXPIRY = new Date('2030-06-01T00:00:00.000Z');
const PAST_EXPIRY = new Date('2020-06-01T00:00:00.000Z');

describe('A6 GET /v1/app/config (PG 16 + Redis 7)', () => {
  let pgRoles: StartedPostgresRoles;
  let redisBox: StartedTestRedis;
  let ownerPool: pg.Pool;
  let appPool: pg.Pool;
  let identityPool: pg.Pool;
  let redis: ReturnType<typeof createRedis>;
  let authority: RedisPgSessionAuthority;
  let jwt: EddsaAccessTokenService;
  let app: App;

  let freeToken: string;
  let freeSharedToken: string;
  let proToken: string;
  let blockedToken: string;
  let missingToken: string;
  let revokedToken: string;
  let staffToken: string;
  let driverToken: string;

  async function seedActiveSession(
    accountId: string,
    typ: 'shopkeeper' | 'staff' | 'driver',
    did?: string,
  ): Promise<{ token: string; sid: string }> {
    const sid = randomUUID();
    const familyId = randomUUID();
    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);
    await ownerPool.query(
      `INSERT INTO identity.sessions
         (sid, account_id, typ, family_id, created_at, last_used_at, absolute_expires_at)
       VALUES ($1, $2, $3, $4, now(), now(), $5)`,
      [sid, accountId, typ, familyId, expiresAt],
    );
    const token = await jwt.sign({
      sub: accountId,
      typ,
      sid,
      sv: 0,
      ...(did ? { did } : {}),
    });
    return { token, sid };
  }

  beforeAll(async () => {
    pgRoles = await startPostgresWithRoles();
    redisBox = await startRedis();
    ownerPool = new pg.Pool({ connectionString: pgRoles.ownerUrl, max: 2 });
    appPool = new pg.Pool({ connectionString: pgRoles.appUrl, max: 4 });
    identityPool = new pg.Pool(fallbackPoolOptions(pgRoles.identityUrl));
    attachPgTeardownGuard(ownerPool);
    attachPgTeardownGuard(appPool);
    attachPgTeardownGuard(identityPool);

    redis = createRedis(redisBox.getConnectionUrl());
    await redis.connect();
    authority = new RedisPgSessionAuthority(redis, new PgSessionStore(identityPool));
    const key = await generateEd25519Key('k1');
    jwt = new EddsaAccessTokenService({ iss: 'vproject', activeKid: 'k1', keys: [key] });

    for (const [id, typ, phone] of [
      [SHOP_FREE, 'shopkeeper', '+989120000101'],
      [SHOP_FREE_SHARED, 'shopkeeper', '+989120000107'],
      [SHOP_PRO, 'shopkeeper', '+989120000102'],
      [SHOP_BLOCKED, 'shopkeeper', '+989120000103'],
      [SHOP_MISSING, 'shopkeeper', '+989120000104'],
      [STAFF_ID, 'staff', '+989120000105'],
      [DRIVER_ID, 'driver', '+989120000106'],
    ] as const) {
      await ownerPool.query(
        `INSERT INTO identity.accounts (id, typ, phone, status, session_version, must_change_password, created_at)
         VALUES ($1, $2, $3, 'active', 0, false, now())`,
        [id, typ, phone],
      );
    }

    await ownerPool.query(
      `INSERT INTO identity.staff_memberships (account_id, role, distributor_id, permissions)
       VALUES ($1, 'distributor_admin', $2, ARRAY['distributors.view']::text[])`,
      [STAFF_ID, DIST_1],
    );
    await ownerPool.query(
      `INSERT INTO identity.driver_credentials (account_id, distributor_id, password_hash)
       VALUES ($1, $2, 'x')`,
      [DRIVER_ID, DIST_1],
    );

    await ownerPool.query(
      `INSERT INTO customers.shopkeepers
         (id, account_id, phone, name, primary_distributor_id, status, created_at)
       VALUES ($1, $1, '09120000101', 'فروشگاه آزاد', NULL, 'active', now()),
              ($2, $2, '09120000107', 'فروشگاه مشترک', $5, 'active', now()),
              ($3, $3, '09120000102', 'فروشگاه پرو', $5, 'active', now()),
              ($4, $4, '09120000103', 'فروشگاه مسدود', $5, 'blocked', now())`,
      [SHOP_FREE, SHOP_FREE_SHARED, SHOP_PRO, SHOP_BLOCKED, DIST_1],
    );

    await ownerPool.query(
      `INSERT INTO membership.subscriptions
         (id, shopkeeper_id, plan, amount, starts_at, expires_at, created_at)
       VALUES ($1, $3, 'pro', 1490000, $5::timestamptz - interval '30 days', $5, now() - interval '30 days'),
              ($2, $4, 'pro', 1490000, $6::timestamptz - interval '30 days', $6, now() - interval '30 days')`,
      [
        '06000000-0000-4000-8000-000000000101',
        '06000000-0000-4000-8000-000000000102',
        SHOP_PRO,
        SHOP_FREE,
        LIVE_EXPIRY,
        PAST_EXPIRY,
      ],
    );

    freeToken = (await seedActiveSession(SHOP_FREE, 'shopkeeper')).token;
    freeSharedToken = (await seedActiveSession(SHOP_FREE_SHARED, 'shopkeeper')).token;
    proToken = (await seedActiveSession(SHOP_PRO, 'shopkeeper')).token;
    blockedToken = (await seedActiveSession(SHOP_BLOCKED, 'shopkeeper')).token;
    missingToken = (await seedActiveSession(SHOP_MISSING, 'shopkeeper')).token;
    const rev = await seedActiveSession(SHOP_FREE, 'shopkeeper');
    revokedToken = rev.token;
    await ownerPool.query(
      `UPDATE identity.sessions SET revoked_at = now(), revoke_reason = 'logout' WHERE sid = $1`,
      [rev.sid],
    );
    await authority.deny([rev.sid]);

    staffToken = (await seedActiveSession(STAFF_ID, 'staff')).token;
    driverToken = (await seedActiveSession(DRIVER_ID, 'driver', DRIVER_ID)).token;

    app = await buildApp({
      config: testConfig({
        DATABASE_URL_APP: pgRoles.appUrl,
        REDIS_URL: redisBox.getConnectionUrl(),
      }),
      healthChecks: [],
      verifier: jwt,
      sessionAuthority: authority,
      appDb: appPool,
    });
  }, 180_000);

  afterAll(async () => {
    await app?.close();
    await redis?.quit().catch(() => redis.disconnect());
    await appPool?.end();
    await identityPool?.end();
    await ownerPool?.end();
    await redisBox?.stop();
    await pgRoles?.postgres.stop();
  });

  function expectConfigHeaders(headers: Record<string, unknown>, reqId?: string) {
    expect(headers['cache-control']).toBe('private, no-store');
    expect(headers['x-content-type-options']).toBe('nosniff');
    expect(headers['content-type']).toMatch(/^application\/json/);
    if (reqId) {
      expect(headers['x-request-id']).toBe(reqId);
    } else {
      expect(typeof headers['x-request-id']).toBe('string');
      expect((headers['x-request-id'] as string).length).toBeGreaterThanOrEqual(8);
    }
  }

  it('returns 200 with exact allowlisted shape for free and pro shopkeepers', async () => {
    const freeRes = await app.inject({
      method: 'GET',
      url: '/v1/app/config',
      headers: { authorization: `Bearer ${freeToken}`, 'x-request-id': 'a6-int-free' },
    });
    expect(freeRes.statusCode, freeRes.body).toBe(200);
    expectConfigHeaders(freeRes.headers, 'a6-int-free');
    expect(freeRes.json()).toEqual({
      minOrder: 500_000,
      walletMin: 10_000,
      walletMax: 10_000_000,
      proMonthlyPrice: 1_490_000,
      cities: [],
      categories: [],
      banners: [],
      entitlement: {
        plan: 'free',
        primaryDistributorId: null,
        subscriptionExpiresAt: null,
      },
    });

    const proRes = await app.inject({
      method: 'GET',
      url: '/v1/app/config',
      headers: { authorization: `Bearer ${proToken}`, 'x-request-id': 'a6-int-pro' },
    });
    expect(proRes.statusCode, proRes.body).toBe(200);
    expectConfigHeaders(proRes.headers, 'a6-int-pro');
    expect(proRes.json()).toEqual({
      minOrder: 500_000,
      walletMin: 10_000,
      walletMax: 10_000_000,
      proMonthlyPrice: 1_490_000,
      cities: [],
      categories: [],
      banners: [],
      entitlement: {
        plan: 'pro',
        primaryDistributorId: DIST_1,
        subscriptionExpiresAt: LIVE_EXPIRY.toISOString(),
      },
    });
  });

  it('returns 401 when unauthenticated, invalid token, revoked session, or cross-subject JWT', async () => {
    for (const headers of [
      {},
      { authorization: 'Bearer not-a-jwt' },
      { authorization: `Bearer ${revokedToken}` },
      { authorization: `Bearer ${staffToken}` },
      { authorization: `Bearer ${driverToken}` },
    ]) {
      const res = await app.inject({ method: 'GET', url: '/v1/app/config', headers });
      expect(res.statusCode).toBe(401);
      expectConfigHeaders(res.headers);
    }
  });

  it('isolates entitlement across shopkeepers and ignores/rejects spoofed identity params', async () => {
    const asFree = await app.inject({
      method: 'GET',
      url: `/v1/app/config?userId=${SHOP_PRO}`,
      headers: {
        authorization: `Bearer ${freeToken}`,
        'x-scope-distributor': DIST_1,
        'x-shopkeeper-id': SHOP_PRO,
      },
    });
    expect(asFree.statusCode).toBe(200);
    expect(asFree.json().entitlement).toEqual({
      plan: 'free',
      primaryDistributorId: null,
      subscriptionExpiresAt: null,
    });

    const sharedFree = await app.inject({
      method: 'GET',
      url: `/v1/app/config?userId=${SHOP_PRO}`,
      headers: { authorization: `Bearer ${freeSharedToken}` },
    });
    expect(sharedFree.statusCode).toBe(200);
    expect(sharedFree.json().entitlement).toEqual({
      plan: 'free',
      primaryDistributorId: DIST_1,
      subscriptionExpiresAt: null,
    });

    for (const key of ['shopkeeperId', 'distributorId', 'driverId']) {
      const rejected = await app.inject({
        method: 'GET',
        url: `/v1/app/config?${key}=${SHOP_PRO}`,
        headers: { authorization: `Bearer ${freeToken}` },
      });
      expect(rejected.statusCode).toBe(400);
      expect(rejected.json()).toMatchObject({ error: { code: 'VALIDATION_FAILED' } });
      expectConfigHeaders(rejected.headers);
    }
  });

  it('returns uniform 404 for missing and inactive shopkeeper rows', async () => {
    const missing = await app.inject({
      method: 'GET',
      url: '/v1/app/config',
      headers: { authorization: `Bearer ${missingToken}`, 'x-request-id': 'a6-int-404-a' },
    });
    const blocked = await app.inject({
      method: 'GET',
      url: '/v1/app/config',
      headers: { authorization: `Bearer ${blockedToken}`, 'x-request-id': 'a6-int-404-b' },
    });
    expect(missing.statusCode).toBe(404);
    expect(blocked.statusCode).toBe(404);
    expect(missing.body).toBe(blocked.body);
    expect(missing.json()).toEqual({ error: { code: 'NOT_FOUND', message: 'Resource not found' } });
    expectConfigHeaders(missing.headers, 'a6-int-404-a');
    expectConfigHeaders(blocked.headers, 'a6-int-404-b');
  });

  it('returns 503 with security headers when appDb is missing', async () => {
    const noDbApp = await buildApp({
      config: testConfig({ REDIS_URL: redisBox.getConnectionUrl() }),
      healthChecks: [],
      verifier: jwt,
      sessionAuthority: authority,
    });
    try {
      const res = await noDbApp.inject({
        method: 'GET',
        url: '/v1/app/config',
        headers: { authorization: `Bearer ${proToken}`, 'x-request-id': 'a6-int-503' },
      });
      expect(res.statusCode).toBe(503);
      expect(res.json()).toMatchObject({ error: { code: 'SERVICE_UNAVAILABLE' } });
      expectConfigHeaders(res.headers, 'a6-int-503');
    } finally {
      await noDbApp.close();
    }
  });
});
