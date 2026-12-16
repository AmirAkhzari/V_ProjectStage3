import { randomUUID } from 'node:crypto';
import { jwtVerify } from 'jose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { buildApp, type App } from '../../src/app.js';
import { PgSessionStore } from '../../src/modules/identity/infra/session/pgSessionStore.js';
import {
  EddsaAccessTokenService,
  generateEd25519Key,
  type Ed25519SigningKey,
} from '../../src/platform/auth/eddsa.js';
import type { AccessTokenVerifier, SubjectType } from '../../src/platform/auth/jwt.js';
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
  let key: Ed25519SigningKey;
  let jwt: EddsaAccessTokenService;
  let app: App;

  let freeToken: string;
  let freeSharedToken: string;
  let proToken: string;
  let blockedToken: string;
  let missingToken: string;
  let revokedToken: string;
  let staffToken: string;
  let staffSid: string;
  let driverToken: string;

  async function seedSession(
    accountId: string,
    typ: 'shopkeeper' | 'staff' | 'driver',
    did?: string,
  ) {
    const sid = randomUUID();
    await ownerPool.query(
      `INSERT INTO identity.sessions (sid, account_id, typ, family_id, created_at, last_used_at, absolute_expires_at)
       VALUES ($1, $2, $3, $4, now(), now(), $5)`,
      [sid, accountId, typ, randomUUID(), new Date(Date.now() + 86_400_000)],
    );
    return {
      token: await jwt.sign({ sub: accountId, typ, sid, sv: 0, ...(did ? { did } : {}) }),
      sid,
    };
  }

  beforeAll(async () => {
    pgRoles = await startPostgresWithRoles();
    redisBox = await startRedis();
    ownerPool = new pg.Pool({ connectionString: pgRoles.ownerUrl, max: 2 });
    appPool = new pg.Pool({ connectionString: pgRoles.appUrl, max: 4 });
    identityPool = new pg.Pool(fallbackPoolOptions(pgRoles.identityUrl));
    [ownerPool, appPool, identityPool].forEach(attachPgTeardownGuard);

    redis = createRedis(redisBox.getConnectionUrl());
    await redis.connect();
    authority = new RedisPgSessionAuthority(redis, new PgSessionStore(identityPool));
    key = await generateEd25519Key('k1');
    jwt = new EddsaAccessTokenService({ iss: 'vproject', activeKid: 'k1', keys: [key] });

    await ownerPool.query(
      `INSERT INTO identity.accounts (id, typ, phone, status, session_version, must_change_password, created_at)
       VALUES ($1,'shopkeeper','+989120000101','active',0,false,now()), ($2,'shopkeeper','+989120000107','active',0,false,now()),
              ($3,'shopkeeper','+989120000102','active',0,false,now()), ($4,'shopkeeper','+989120000103','active',0,false,now()),
              ($5,'shopkeeper','+989120000104','active',0,false,now()), ($6,'staff','+989120000105','active',0,false,now()),
              ($7,'driver','+989120000106','active',0,false,now())`,
      [SHOP_FREE, SHOP_FREE_SHARED, SHOP_PRO, SHOP_BLOCKED, SHOP_MISSING, STAFF_ID, DRIVER_ID],
    );
    await ownerPool.query(
      `INSERT INTO identity.staff_memberships (account_id, role, distributor_id, permissions)
       VALUES ($1, 'distributor_admin', $2, ARRAY['distributors.view']::text[])`,
      [STAFF_ID, DIST_1],
    );
    await ownerPool.query(
      `INSERT INTO identity.driver_credentials (account_id, distributor_id, password_hash) VALUES ($1, $2, 'x')`,
      [DRIVER_ID, DIST_1],
    );
    await ownerPool.query(
      `INSERT INTO customers.shopkeepers (id, account_id, phone, name, primary_distributor_id, status, created_at)
       VALUES ($1,$1,'09120000101','فروشگاه آزاد',NULL,'active',now()), ($2,$2,'09120000107','فروشگاه مشترک',$5,'active',now()),
              ($3,$3,'09120000102','فروشگاه پرو',$5,'active',now()), ($4,$4,'09120000103','فروشگاه مسدود',$5,'blocked',now())`,
      [SHOP_FREE, SHOP_FREE_SHARED, SHOP_PRO, SHOP_BLOCKED, DIST_1],
    );
    await ownerPool.query(
      `INSERT INTO membership.subscriptions (id, shopkeeper_id, plan, amount, starts_at, expires_at, created_at)
       VALUES ($1,$3,'pro',1490000,$5::timestamptz - interval '30 days',$5,now()-interval '30 days'),
              ($2,$4,'pro',1490000,$6::timestamptz - interval '30 days',$6,now()-interval '30 days')`,
      [
        '06000000-0000-4000-8000-000000000101',
        '06000000-0000-4000-8000-000000000102',
        SHOP_PRO,
        SHOP_FREE,
        LIVE_EXPIRY,
        PAST_EXPIRY,
      ],
    );

    freeToken = (await seedSession(SHOP_FREE, 'shopkeeper')).token;
    freeSharedToken = (await seedSession(SHOP_FREE_SHARED, 'shopkeeper')).token;
    proToken = (await seedSession(SHOP_PRO, 'shopkeeper')).token;
    blockedToken = (await seedSession(SHOP_BLOCKED, 'shopkeeper')).token;
    missingToken = (await seedSession(SHOP_MISSING, 'shopkeeper')).token;
    const rev = await seedSession(SHOP_FREE, 'shopkeeper');
    revokedToken = rev.token;
    await ownerPool.query(
      `UPDATE identity.sessions SET revoked_at = now(), revoke_reason = 'logout' WHERE sid = $1`,
      [rev.sid],
    );
    await authority.deny([rev.sid]);
    ({ token: staffToken, sid: staffSid } = await seedSession(STAFF_ID, 'staff'));
    driverToken = (await seedSession(DRIVER_ID, 'driver', DRIVER_ID)).token;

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

  const req = (token?: string, url = '/v1/app/config', extraHeaders: Record<string, string> = {}) =>
    app.inject({
      method: 'GET',
      url,
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...extraHeaders },
    });

  function expectConfigHeaders(headers: Record<string, unknown>, reqId?: string) {
    expect(headers['cache-control']).toBe('private, no-store');
    expect(headers['x-content-type-options']).toBe('nosniff');
    expect(headers['content-type']).toMatch(/^application\/json/);
    if (reqId) expect(headers['x-request-id']).toBe(reqId);
    else expect(String(headers['x-request-id'] ?? '').length).toBeGreaterThanOrEqual(8);
  }

  it('returns 200 with flat allowlisted shape for free and pro shopkeepers', async () => {
    const base = {
      minOrder: 500_000,
      walletMin: 10_000,
      walletMax: 10_000_000,
      proMonthlyPrice: 1_490_000,
      cities: [],
      categories: [],
      banners: [],
    };
    const freeRes = await req(freeToken, '/v1/app/config', { 'x-request-id': 'a6-int-free' });
    expect(freeRes.statusCode, freeRes.body).toBe(200);
    expectConfigHeaders(freeRes.headers, 'a6-int-free');
    expect(freeRes.json()).toEqual({
      ...base,
      plan: 'free',
      primaryDistributorId: null,
      subscriptionExpiresAt: null,
    });

    const proRes = await req(proToken, '/v1/app/config', { 'x-request-id': 'a6-int-pro' });
    expect(proRes.statusCode, proRes.body).toBe(200);
    expectConfigHeaders(proRes.headers, 'a6-int-pro');
    expect(proRes.json()).toEqual({
      ...base,
      plan: 'pro',
      primaryDistributorId: DIST_1,
      subscriptionExpiresAt: LIVE_EXPIRY.toISOString(),
    });
  });

  it('returns 401 UNAUTHENTICATED for missing/invalid/revoked/cross-aud and TOKEN_TYPE_MISMATCH for aud=app typ=staff', async () => {
    for (const [tok, code] of [
      [undefined, 'UNAUTHENTICATED'],
      ['bad-jwt', 'UNAUTHENTICATED'],
      [revokedToken, 'SESSION_REVOKED'],
      [staffToken, 'UNAUTHENTICATED'],
      [driverToken, 'UNAUTHENTICATED'],
    ] as const) {
      const res = await req(tok);
      expect(res.statusCode).toBe(401);
      expect(res.json()).toMatchObject({ error: { code } });
      expectConfigHeaders(res.headers);
    }

    const appAudSigner = new EddsaAccessTokenService({
      iss: 'vproject',
      activeKid: 'k1',
      keys: [key],
      audience: 'app',
    });
    const staffWithAppAud = await appAudSigner.sign({
      sub: STAFF_ID,
      typ: 'staff',
      sid: staffSid,
      sv: 0,
    });
    const audOnlyVerifier: AccessTokenVerifier = {
      verify: async (token) => {
        const { payload } = await jwtVerify(token, key.publicKey, {
          issuer: 'vproject',
          audience: 'app',
        });
        return {
          sub: payload.sub as string,
          typ: payload['typ'] as SubjectType,
          sid: payload['sid'] as string,
          sv: payload['sv'] as number,
        };
      },
    };
    const typApp = await buildApp({
      config: testConfig({
        DATABASE_URL_APP: pgRoles.appUrl,
        REDIS_URL: redisBox.getConnectionUrl(),
      }),
      healthChecks: [],
      verifier: audOnlyVerifier,
      sessionAuthority: authority,
      appDb: appPool,
    });
    try {
      const res = await typApp.inject({
        method: 'GET',
        url: '/v1/app/config',
        headers: { authorization: `Bearer ${staffWithAppAud}` },
      });
      expect(res.statusCode).toBe(401);
      expect(res.json()).toMatchObject({ error: { code: 'TOKEN_TYPE_MISMATCH' } });
      expectConfigHeaders(res.headers);
    } finally {
      await typApp.close();
    }
  });

  it('isolates entitlement across shopkeepers and ignores/rejects spoofed identity params', async () => {
    const sharedFree = await req(freeSharedToken, `/v1/app/config?userId=${SHOP_PRO}`, {
      'x-scope-distributor': DIST_1,
      'x-shopkeeper-id': SHOP_PRO,
    });
    expect(sharedFree.statusCode).toBe(200);
    expect(sharedFree.json()).toMatchObject({
      plan: 'free',
      primaryDistributorId: DIST_1,
      subscriptionExpiresAt: null,
    });
    for (const k of ['shopkeeperId', 'distributorId', 'driverId']) {
      const bad = await req(freeToken, `/v1/app/config?${k}=${SHOP_PRO}`);
      expect(bad.statusCode).toBe(400);
      expectConfigHeaders(bad.headers);
    }
  });

  it('returns 404 byte-identical to A7 for missing/inactive shopkeepers and 503 with Retry-After on missing appDb', async () => {
    for (const [tok, reqId] of [
      [missingToken, 'a6-int-404-missing'],
      [blockedToken, 'a6-int-404-blocked'],
    ] as const) {
      const a6 = await req(tok, '/v1/app/config', { 'x-request-id': reqId });
      const a7 = await req(tok, '/v1/app/me', { 'x-request-id': reqId });
      expect(a6.statusCode).toBe(404);
      expect(a7.statusCode).toBe(404);
      expect(a6.body).toBe(a7.body);
      expectConfigHeaders(a6.headers, reqId);
    }

    const noDb = await buildApp({
      config: testConfig({ REDIS_URL: redisBox.getConnectionUrl() }),
      healthChecks: [],
      verifier: jwt,
      sessionAuthority: authority,
    });
    try {
      const res = await noDb.inject({
        method: 'GET',
        url: '/v1/app/config',
        headers: { authorization: `Bearer ${proToken}`, 'x-request-id': 'a6-int-503' },
      });
      expect(res.statusCode).toBe(503);
      expect(res.headers['retry-after']).toBe('5');
      expect(res.json()).toMatchObject({ error: { code: 'SERVICE_UNAVAILABLE' } });
      expectConfigHeaders(res.headers, 'a6-int-503');
    } finally {
      await noDb.close();
    }
  });
});
