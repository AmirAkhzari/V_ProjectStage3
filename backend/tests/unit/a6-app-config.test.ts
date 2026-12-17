import { ESLint } from 'eslint';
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

type ShopRow = { status: string; primary_distributor_id: string | null };
type ExpiryRow = { expires_at: Date };

const poolOf = (
  shops: readonly ShopRow[],
  expiries: readonly ExpiryRow[] = [],
  failErr?: unknown,
) =>
  ({
    connect: async () => ({
      query: async (sql: string) => {
        if (failErr && sql.startsWith('SELECT status')) throw failErr;
        if (!sql.startsWith('SELECT')) return { rows: [] };
        return { rows: /membership\.subscriptions/.test(sql) ? expiries : shops };
      },
      release: () => undefined,
    }),
  }) as unknown as pg.Pool;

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

const authority = allowAllSessionAuthority('shopkeeper', { accountId: ACCOUNT_ID });
const logCapture = () => {
  let raw = '';
  const stream = new Writable({ write: (c, _e, cb) => ((raw += String(c)), cb()) });
  const entries = () =>
    raw
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .filter((e) => e['msg'] === 'app_config');
  return { stream, raw: () => raw, entries };
};

const expectHeaders = (headers: Record<string, unknown>, reqId?: string) => {
  expect(headers['cache-control']).toBe('private, no-store');
  expect(headers['x-content-type-options']).toBe('nosniff');
  expect(headers['content-type']).toMatch(/^application\/json/);
  expect(reqId ? headers['x-request-id'] === reqId : Boolean(headers['x-request-id'])).toBe(true);
};

const getCfg = (a: App, headers: Record<string, string> = AUTH, url = '/v1/app/config') =>
  a.inject({ method: 'GET', url, headers });

describe('A6 schema, constants, single-owner price, and boundary lint', () => {
  it('pins server constants, Option A empty lists, and single-owner proMonthlyPrice', () => {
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
    expect(createMembershipApi().monthlyPrice).toBe(PRO_MONTHLY_PRICE_TOMAN);
    expect(createMembershipApi().monthlyPrice).toBe(1_490_000);
    for (const rel of ['src/platform/settings/appConfig.ts', 'src/http/appConfig.routes.ts']) {
      expect(readFileSync(join(root, rel), 'utf8')).not.toMatch(/1_?490_?000/);
    }
  });

  it('enforces flat .strict() response shape and hardened https:// or / banner URLs', () => {
    const valid = {
      ...APP_CONFIG_STATIC_DEFAULTS,
      proMonthlyPrice: 1_490_000,
      plan: 'free' as const,
      primaryDistributorId: null,
      subscriptionExpiresAt: null,
    };
    expect(appConfigResponseSchema.safeParse(valid).success).toBe(true);
    for (const k of [
      'brandName',
      'supportPhone',
      'DEMO_OTP',
      'featureFlags',
      'env',
      'entitlement',
    ]) {
      expect(appConfigResponseSchema.safeParse({ ...valid, [k]: 'x' }).success, k).toBe(false);
    }

    const bannerOk = (extra: Record<string, unknown>) =>
      configBannerSchema.safeParse({ id: 'b-1', title: 't', subtitle: 's', ...extra }).success;
    expect(isSafeAppUrl('https://cdn.example.ir/banners/1.png')).toBe(true);
    expect(isSafeAppUrl('/offers/spring')).toBe(true);
    expect(bannerOk({ imageUrl: 'https://cdn.example.ir/b.png', linkUrl: '/deals' })).toBe(true);

    for (const bad of [
      'javascript:alert(1)',
      'JAVASCRIPT:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'http://insecure.example.ir/b.png',
      '//evil.example.ir/phish',
      ' https://cdn.example.ir/b.png',
      '/good\nhttps://evil.example',
      'https://cdn.example.ir/a\\b',
      '/offers\\test',
      'https://cdn.example.ir/%5Cevil',
      '/offers/%5cpath',
      'https://user:pass@cdn.example.ir/b.png',
      'https://user@cdn.example.ir/b.png',
      '',
    ]) {
      expect(isSafeAppUrl(bad), bad).toBe(false);
      expect(bannerOk({ imageUrl: bad })).toBe(false);
      expect(bannerOk({ linkUrl: bad })).toBe(false);
    }
  });

  it('A-46-2: blocks non-composite src/http files from module api.ts and appConfig from events.ts', async () => {
    const eslint = new ESLint({ cwd: root });
    const [groupRes] = await eslint.lintText(
      "import { createMembershipApi } from '../modules/membership/api.js';\nexport const m = createMembershipApi();\n",
      { filePath: join(root, 'src/http/group.ts') },
    );
    expect(groupRes?.messages.some((m) => m.ruleId === 'boundaries/dependencies')).toBe(true);

    const [eventsRes] = await eslint.lintText(
      "import type { MembershipEvent } from '../modules/membership/events.js';\nexport type E = MembershipEvent;\n",
      { filePath: join(root, 'src/http/appConfig.routes.ts') },
    );
    expect(eventsRes?.messages.some((m) => m.ruleId === 'boundaries/dependencies')).toBe(true);
  }, 30_000); // ESLint's first type-aware lint can be slow alongside container integration tests.
});

describe('A6 GET /v1/app/config HTTP unit behavior', () => {
  let app: App | undefined;
  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  const appOf = (shops: readonly ShopRow[], expiries: readonly ExpiryRow[] = [], log?: Writable) =>
    buildApp({
      config: testConfig({ LOG_LEVEL: 'info' }),
      healthChecks: [],
      verifier,
      sessionAuthority: authority,
      appDb: poolOf(shops, expiries),
      ...(log ? { logDestination: log } : {}),
    });

  it('returns 200 with flat allowlisted shape, headers, and safe log fields', async () => {
    const logs = logCapture();
    const expiresAt = new Date('2030-01-01T00:00:00.000Z');
    app = await appOf(
      [{ status: 'active', primary_distributor_id: DIST_ID }],
      [{ expires_at: expiresAt }],
      logs.stream,
    );

    const res = await getCfg(app, { ...AUTH, 'x-request-id': 'req-a6-unit-200' });
    expect(res.statusCode, res.body).toBe(200);
    expectHeaders(res.headers, 'req-a6-unit-200');
    expect(res.json()).toEqual({
      minOrder: 500_000,
      walletMin: 10_000,
      walletMax: 10_000_000,
      proMonthlyPrice: 1_490_000,
      cities: [],
      categories: [],
      banners: [],
      plan: 'pro',
      primaryDistributorId: DIST_ID,
      subscriptionExpiresAt: expiresAt.toISOString(),
    });
    expect(logs.entries()).toHaveLength(1);
    expect(logs.entries()[0]).toMatchObject({
      operationId: 'A6',
      sub: ACCOUNT_ID,
      outcome: 'ok',
      plan: 'pro',
    });
    expect(logs.raw()).not.toContain('good-token');
  });

  it('rejects unauthenticated, cross-subject, and spoofed-identity requests', async () => {
    app = await appOf([{ status: 'active', primary_distributor_id: DIST_ID }]);
    for (const headers of [
      {},
      { authorization: 'Bearer bad-token' },
      { authorization: 'Bearer staff-token' },
      { authorization: 'Bearer driver-token' },
    ]) {
      const res = await getCfg(app, headers);
      expect(res.statusCode).toBe(401);
      expectHeaders(res.headers);
    }

    const jwt = new EddsaAccessTokenService({
      iss: 'vproject',
      activeKid: 'k1',
      keys: [await generateEd25519Key('k1')],
    });
    const eddsaApp = await buildApp({
      config: testConfig(),
      healthChecks: [],
      verifier: jwt,
      sessionAuthority: authority,
      appDb: poolOf([{ status: 'active', primary_distributor_id: null }]),
    });
    try {
      for (const typ of ['staff', 'driver'] as const) {
        const tok = await jwt.sign({
          sub: ACCOUNT_ID,
          typ,
          sid: 'sid-1',
          sv: 0,
          ...(typ === 'driver' ? { did: 'drv-1' } : {}),
        });
        const res = await getCfg(eddsaApp, { authorization: `Bearer ${tok}` });
        expect(res.statusCode).toBe(401);
        expect(res.json()).toMatchObject({ error: { code: 'UNAUTHENTICATED' } });
      }
    } finally {
      await eddsaApp.close();
    }

    for (const k of ['shopkeeperId', 'distributorId', 'driverId']) {
      const bad = await getCfg(app, AUTH, `/v1/app/config?${k}=${ACCOUNT_ID}`);
      expect(bad.statusCode).toBe(400);
      expect(bad.json()).toMatchObject({ error: { code: 'VALIDATION_FAILED' } });
    }
    const scoped = await getCfg(app, {
      ...AUTH,
      'x-scope-distributor': '01000000-0000-4000-8000-000000000099',
    });
    expect(scoped.json()).toEqual((await getCfg(app)).json());
  });

  it('returns uniform 404 for missing/inactive shopkeepers and 503 with safe logs on DB failure', async () => {
    for (const rows of [[], [{ status: 'blocked', primary_distributor_id: null }]]) {
      app = await appOf(rows);
      const res = await getCfg(app);
      expect(res.statusCode).toBe(404);
      expect(res.json()).toEqual({ error: { code: 'NOT_FOUND', message: 'Resource not found' } });
      expectHeaders(res.headers);
      await app.close();
      app = undefined;
    }

    const noPoolApp = await buildApp({
      config: testConfig(),
      healthChecks: [],
      verifier,
      sessionAuthority: authority,
    });
    const r503 = await getCfg(noPoolApp);
    expect(r503.statusCode).toBe(503);
    expect(r503.headers['retry-after']).toBe('5');
    expectHeaders(r503.headers);
    await noPoolApp.close();

    for (const [err, errName, pgCode] of [
      [new Error('relation "customers.shopkeepers" does not exist'), 'Error', undefined],
      [Object.assign(new Error('connection failure'), { code: '08006' }), 'Error', '08006'],
      [Object.assign(new Error('statement timeout'), { code: '57014' }), 'AppError', undefined],
    ] as const) {
      const logs = logCapture();
      const errApp = await buildApp({
        config: testConfig({ LOG_LEVEL: 'warn' }),
        healthChecks: [],
        verifier,
        sessionAuthority: authority,
        appDb: poolOf([], [], err),
        logDestination: logs.stream,
      });
      const res = await getCfg(errApp);
      expect(res.statusCode).toBe(503);
      expect(res.headers['retry-after']).toBe('5');
      expect(res.body).not.toContain('shopkeepers');
      expect(res.json()).toEqual({
        error: {
          code: 'SERVICE_UNAVAILABLE',
          message: 'Service temporarily unavailable',
          details: { retryAfter: 5 },
        },
      });
      expect(logs.entries()[0]).toMatchObject({
        operationId: 'A6',
        sub: ACCOUNT_ID,
        outcome: 'unavailable',
        errName,
        ...(pgCode ? { pgCode } : {}),
      });
      expect(logs.raw()).not.toContain('shopkeepers');
      expect(logs.raw()).not.toContain('connection failure');
      expect(logs.raw()).not.toContain('statement timeout');
      await errApp.close();
    }
  });
});
