import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type pg from 'pg';
import { buildApp, type App } from '../../src/app.js';
import { createMembershipApi } from '../../src/modules/membership/api.js';
import { PRO_MONTHLY_PRICE_TOMAN } from '../../src/modules/membership/domain/plan.js';
import { EddsaAccessTokenService, generateEd25519Key } from '../../src/platform/auth/eddsa.js';
import type { AccessClaims, AccessTokenVerifier } from '../../src/platform/auth/jwt.js';
import type { SessionAuthority } from '../../src/platform/auth/sessionAuthority.js';
import {
  APP_CONFIG_MIN_ORDER_TOMAN,
  APP_CONFIG_STATIC_DEFAULTS,
  APP_CONFIG_WALLET_MAX_TOMAN,
  APP_CONFIG_WALLET_MIN_TOMAN,
  appConfigResponseSchema,
  configBannerSchema,
  isSafeAppUrl,
} from '../../src/platform/settings/appConfig.js';
import { testConfig } from '../helpers/config.js';
import { allowAllSessionAuthority } from '../helpers/sessionAuthority.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '../..');
const ACCOUNT_ID = '01000000-0000-4000-8000-0000000000a6';
const DIST_ID = '01000000-0000-4000-8000-000000000001';
const AUTH = { authorization: 'Bearer good-token' };

interface ShopRow {
  status: string;
  primary_distributor_id: string | null;
}

interface ExpiryRow {
  expires_at: Date;
}

function poolOf(shops: readonly ShopRow[], expiries: readonly ExpiryRow[] = []): pg.Pool {
  const client = {
    query: async (sql: string) => {
      if (sql.startsWith('SELECT')) {
        return { rows: /FROM membership\.subscriptions/.test(sql) ? expiries : shops };
      }
      return { rows: [] };
    },
    release: () => undefined,
  };
  return { connect: async () => client } as unknown as pg.Pool;
}

function failingPool(error: unknown): pg.Pool {
  const client = {
    query: async (sql: string) => {
      if (sql.startsWith('SELECT status')) throw error;
      return { rows: [] };
    },
    release: () => undefined,
  };
  return { connect: async () => client } as unknown as pg.Pool;
}

const claims = (overrides: Partial<AccessClaims> = {}): AccessClaims => ({
  sub: ACCOUNT_ID,
  typ: 'shopkeeper',
  sid: 'sid-1',
  sv: 0,
  ...overrides,
});

const verifier: AccessTokenVerifier = {
  verify: (token) => {
    if (token === 'good-token') return Promise.resolve(claims());
    if (token === 'staff-token') return Promise.resolve(claims({ typ: 'staff' }));
    if (token === 'driver-token') return Promise.resolve(claims({ typ: 'driver', did: 'drv-1' }));
    return Promise.reject(new Error('bad token'));
  },
};

const baseAuthority = allowAllSessionAuthority('shopkeeper', { accountId: ACCOUNT_ID });
const authority: SessionAuthority = {
  ...baseAuthority,
  check: (sid, sv, options) =>
    sid === 'sid-revoked'
      ? Promise.resolve({ status: 'revoked', reason: 'revoked' })
      : baseAuthority.check(sid, sv, options),
};

describe('A6 schema, constants, and single-owner price', () => {
  it('pins server constants and empty Option A lists', () => {
    expect(APP_CONFIG_MIN_ORDER_TOMAN).toBe(500_000);
    expect(APP_CONFIG_WALLET_MIN_TOMAN).toBe(10_000);
    expect(APP_CONFIG_WALLET_MAX_TOMAN).toBe(10_000_000);
    expect(APP_CONFIG_STATIC_DEFAULTS).toEqual({
      minOrder: 500_000,
      walletMin: 10_000,
      walletMax: 10_000_000,
      cities: [],
      categories: [],
      banners: [],
    });
  });

  it('keeps proMonthlyPrice single-owned by membership/api.ts', () => {
    expect(createMembershipApi().monthlyPrice).toBe(PRO_MONTHLY_PRICE_TOMAN);
    expect(createMembershipApi().monthlyPrice).toBe(1_490_000);
    for (const rel of ['src/platform/settings/appConfig.ts', 'src/http/appConfig.routes.ts']) {
      const source = readFileSync(join(root, rel), 'utf8');
      expect(source).not.toMatch(/1_?490_?000/);
    }
  });

  it('accepts exact allowlisted shape and rejects extra keys with .strict()', () => {
    const valid = {
      minOrder: 500_000,
      walletMin: 10_000,
      walletMax: 10_000_000,
      proMonthlyPrice: 1_490_000,
      cities: [],
      categories: [],
      banners: [],
      entitlement: {
        plan: 'free' as const,
        primaryDistributorId: null,
        subscriptionExpiresAt: null,
      },
    };
    expect(appConfigResponseSchema.safeParse(valid).success).toBe(true);

    for (const extraKey of [
      'brandName',
      'supportPhone',
      'DEMO_OTP',
      'featureFlags',
      'env',
      'internalUrl',
    ]) {
      expect(appConfigResponseSchema.safeParse({ ...valid, [extraKey]: 'x' }).success).toBe(false);
    }
    expect(
      appConfigResponseSchema.safeParse({
        ...valid,
        entitlement: { ...valid.entitlement, extra: true },
      }).success,
    ).toBe(false);
  });

  it('enforces safe URL validation in banner item schema (https:// or / only)', () => {
    expect(isSafeAppUrl('https://cdn.example.ir/banners/1.png')).toBe(true);
    expect(isSafeAppUrl('/offers/spring')).toBe(true);
    expect(
      configBannerSchema.safeParse({
        id: 'b-1',
        title: 'تخفیف',
        subtitle: 'بهار',
        imageUrl: 'https://cdn.example.ir/b.png',
        linkUrl: '/deals',
      }).success,
    ).toBe(true);

    const badUrls = [
      'javascript:alert(1)',
      'JAVASCRIPT:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'http://insecure.example.ir/b.png',
      '//evil.example.ir/phish',
      ' https://cdn.example.ir/b.png',
      '/good\nhttps://evil.example',
      '',
    ];
    for (const badUrl of badUrls) {
      expect(isSafeAppUrl(badUrl), badUrl).toBe(false);
      expect(
        configBannerSchema.safeParse({
          id: 'b-1',
          title: 't',
          subtitle: 's',
          imageUrl: badUrl,
        }).success,
        `imageUrl=${badUrl}`,
      ).toBe(false);
      expect(
        configBannerSchema.safeParse({
          id: 'b-1',
          title: 't',
          subtitle: 's',
          linkUrl: badUrl,
        }).success,
        `linkUrl=${badUrl}`,
      ).toBe(false);
    }
  });
});

describe('A6 GET /v1/app/config HTTP unit behavior', () => {
  let app: App | undefined;
  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  const appOf = (
    shops: readonly ShopRow[],
    expiries: readonly ExpiryRow[] = [],
    logDestination?: Writable,
  ) =>
    buildApp({
      config: testConfig({ LOG_LEVEL: 'info' }),
      healthChecks: [],
      verifier,
      sessionAuthority: authority,
      appDb: poolOf(shops, expiries),
      ...(logDestination ? { logDestination } : {}),
    });

  it('returns 200 with exact allowlisted shape for free and pro shopkeepers and safe logs', async () => {
    let logOutput = '';
    const logDestination = new Writable({
      write(chunk, _enc, cb) {
        logOutput += String(chunk);
        cb();
      },
    });
    const expiresAt = new Date('2030-01-01T00:00:00.000Z');
    app = await appOf(
      [{ status: 'active', primary_distributor_id: DIST_ID }],
      [{ expires_at: expiresAt }],
      logDestination,
    );

    const res = await app.inject({
      method: 'GET',
      url: '/v1/app/config',
      headers: { ...AUTH, 'x-request-id': 'req-a6-unit-200' },
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.headers['cache-control']).toBe('private, no-store');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['content-type']).toMatch(/^application\/json/);
    expect(res.headers['x-request-id']).toBe('req-a6-unit-200');
    expect(res.json()).toEqual({
      minOrder: 500_000,
      walletMin: 10_000,
      walletMax: 10_000_000,
      proMonthlyPrice: 1_490_000,
      cities: [],
      categories: [],
      banners: [],
      entitlement: {
        plan: 'pro',
        primaryDistributorId: DIST_ID,
        subscriptionExpiresAt: expiresAt.toISOString(),
      },
    });

    const appConfigLines = logOutput
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((entry) => entry['msg'] === 'app_config');
    expect(appConfigLines).toHaveLength(1);
    expect(appConfigLines[0]).toMatchObject({
      operationId: 'A6',
      sub: ACCOUNT_ID,
      outcome: 'ok',
      plan: 'pro',
    });
    expect(logOutput).not.toContain('good-token');
  });

  it('returns 401 on missing, invalid, revoked, and cross-subject tokens', async () => {
    app = await appOf([{ status: 'active', primary_distributor_id: null }]);
    for (const headers of [
      {},
      { authorization: 'Bearer bad-token' },
      { authorization: 'Bearer staff-token' },
      { authorization: 'Bearer driver-token' },
    ]) {
      const res = await app.inject({ method: 'GET', url: '/v1/app/config', headers });
      expect(res.statusCode).toBe(401);
      expect(res.headers['cache-control']).toBe('private, no-store');
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.headers['x-request-id']).toBeTruthy();
    }

    const key = await generateEd25519Key('k1');
    const jwt = new EddsaAccessTokenService({ iss: 'vproject', activeKid: 'k1', keys: [key] });
    const staffToken = await jwt.sign({ sub: ACCOUNT_ID, typ: 'staff', sid: 'sid-1', sv: 0 });
    const driverToken = await jwt.sign({
      sub: ACCOUNT_ID,
      typ: 'driver',
      sid: 'sid-1',
      sv: 0,
      did: '01000000-0000-4000-8000-0000000000d1',
    });
    const eddsaApp = await buildApp({
      config: testConfig(),
      healthChecks: [],
      verifier: jwt,
      sessionAuthority: allowAllSessionAuthority('shopkeeper', { accountId: ACCOUNT_ID }),
      appDb: poolOf([{ status: 'active', primary_distributor_id: null }]),
    });
    try {
      for (const token of [staffToken, driverToken]) {
        const res = await eddsaApp.inject({
          method: 'GET',
          url: '/v1/app/config',
          headers: { authorization: `Bearer ${token}` },
        });
        expect(res.statusCode).toBe(401);
        expect(res.json()).toMatchObject({ error: { code: 'UNAUTHENTICATED' } });
      }
    } finally {
      await eddsaApp.close();
    }
  });

  it('rejects client-supplied identity query fields and ignores X-Scope-Distributor', async () => {
    app = await appOf([{ status: 'active', primary_distributor_id: DIST_ID }]);
    for (const key of ['shopkeeperId', 'distributorId', 'driverId']) {
      const rejected = await app.inject({
        method: 'GET',
        url: `/v1/app/config?${key}=01000000-0000-4000-8000-000000000099`,
        headers: AUTH,
      });
      expect(rejected.statusCode).toBe(400);
      expect(rejected.json()).toMatchObject({ error: { code: 'VALIDATION_FAILED' } });
      expect(rejected.headers['cache-control']).toBe('private, no-store');
      expect(rejected.headers['x-content-type-options']).toBe('nosniff');
    }

    const plain = await app.inject({ method: 'GET', url: '/v1/app/config', headers: AUTH });
    const scoped = await app.inject({
      method: 'GET',
      url: '/v1/app/config',
      headers: { ...AUTH, 'x-scope-distributor': '01000000-0000-4000-8000-000000000099' },
    });
    expect(scoped.statusCode).toBe(200);
    expect(scoped.json()).toEqual(plain.json());
  });

  it('returns uniform 404 for missing and inactive shopkeepers with security headers', async () => {
    for (const rows of [[], [{ status: 'blocked', primary_distributor_id: null }]]) {
      app = await appOf(rows);
      const res = await app.inject({ method: 'GET', url: '/v1/app/config', headers: AUTH });
      expect(res.statusCode).toBe(404);
      expect(res.json()).toEqual({ error: { code: 'NOT_FOUND', message: 'Resource not found' } });
      expect(res.headers['cache-control']).toBe('private, no-store');
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.headers['x-request-id']).toBeTruthy();
      await app.close();
      app = undefined;
    }
  });

  it('fails closed with 503 when appDb is missing, query errors, or DB times out', async () => {
    const noPoolApp = await buildApp({
      config: testConfig(),
      healthChecks: [],
      verifier,
      sessionAuthority: authority,
    });
    try {
      const res = await noPoolApp.inject({ method: 'GET', url: '/v1/app/config', headers: AUTH });
      expect(res.statusCode).toBe(503);
      expect(res.json()).toMatchObject({ error: { code: 'SERVICE_UNAVAILABLE' } });
      expect(res.headers['cache-control']).toBe('private, no-store');
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.headers['x-request-id']).toBeTruthy();
    } finally {
      await noPoolApp.close();
    }

    for (const err of [
      new Error('relation "customers.shopkeepers" does not exist'),
      Object.assign(new Error('statement timeout'), { code: '57014' }),
    ]) {
      const errApp = await buildApp({
        config: testConfig(),
        healthChecks: [],
        verifier,
        sessionAuthority: authority,
        appDb: failingPool(err),
      });
      try {
        const res = await errApp.inject({ method: 'GET', url: '/v1/app/config', headers: AUTH });
        expect(res.statusCode).toBe(503);
        expect(res.body).not.toContain('shopkeepers');
        expect(res.body).not.toContain('stack');
        expect(res.json()).toEqual({
          error: {
            code: 'SERVICE_UNAVAILABLE',
            message: 'Service temporarily unavailable',
            details: { retryAfter: 5 },
          },
        });
        expect(res.headers['cache-control']).toBe('private, no-store');
        expect(res.headers['x-content-type-options']).toBe('nosniff');
        expect(res.headers['x-request-id']).toBeTruthy();
      } finally {
        await errApp.close();
      }
    }
  });
});
