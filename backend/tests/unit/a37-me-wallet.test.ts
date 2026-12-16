import { Writable } from 'node:stream';
import type pg from 'pg';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp, type App } from '../../src/app.js';
import {
  mapWalletTransaction,
  parseNonNegativeSafeInt,
  parseSignedSafeInt,
} from '../../src/modules/payment/application/getMyWallet.js';
import { appWalletResponseSchema } from '../../src/modules/payment/http/app.routes.js';
import type { AccessTokenVerifier } from '../../src/platform/auth/jwt.js';
import { testConfig } from '../helpers/config.js';
import { fakeTenantPool } from '../helpers/fakeTenantPool.js';
import { allowAllSessionAuthority } from '../helpers/sessionAuthority.js';

const [SHOP_1, LEDGER_1, LEDGER_2, PAY_1, ORD_1] = [
  '11111111-1111-4000-8000-000000000001',
  '22222222-2222-4000-8000-000000000001',
  '22222222-2222-4000-8000-000000000002',
  '33333333-3333-4000-8000-000000000001',
  '44444444-4444-4000-8000-000000000001',
] as const;

const verifier: AccessTokenVerifier = {
  verify: (t) =>
    t === 'tok'
      ? Promise.resolve({ sub: SHOP_1, typ: 'shopkeeper' as const, sid: 'sid-1', sv: 0 })
      : t === 'staff-tok'
        ? Promise.resolve({ sub: SHOP_1, typ: 'staff' as const, sid: 'sid-s', sv: 0 })
        : Promise.reject(new Error('bad token')),
};

describe('A37 unit: wallet helpers, strict response schema, and auth/HTTP edge cases', () => {
  const apps: App[] = [];
  afterEach(async () => {
    while (apps.length) await apps.pop()!.close();
  });

  it('guards non-negative and signed safe integers and rejects unknown ledger kinds', () => {
    expect(parseNonNegativeSafeInt('5000000000')).toBe(5_000_000_000);
    expect(() => parseNonNegativeSafeInt(-1)).toThrow();
    expect(() => parseNonNegativeSafeInt('9007199254740992')).toThrow();

    expect(parseSignedSafeInt('-3000000000')).toBe(-3_000_000_000);
    expect(parseSignedSafeInt('8000000000')).toBe(8_000_000_000);
    expect(() => parseSignedSafeInt(0)).toThrow();

    expect(() =>
      mapWalletTransaction({
        id: LEDGER_1,
        amount: 100,
        kind: 'invalid_kind',
        note: null,
        payment_id: null,
        order_id: null,
        created_at: new Date('2026-12-16T08:00:00.000Z'),
      }),
    ).toThrow();
  });

  it('returns balance + transactions matching strict schema with no-store headers and safe empty state', async () => {
    let emptyAccount = false;
    const tenant = fakeTenantPool((sql) => {
      if (sql.includes('FROM customers.shopkeepers')) return { rows: [{ status: 'active' }] };
      if (sql.includes('FROM payment.wallet_accounts')) {
        return { rows: emptyAccount ? [] : [{ balance: '5000000000' }] };
      }
      if (sql.includes('FROM payment.wallet_ledger')) {
        return emptyAccount
          ? { rows: [] }
          : {
              rows: [
                {
                  id: LEDGER_2,
                  amount: '-3000000000',
                  kind: 'order',
                  note: null,
                  payment_id: null,
                  order_id: ORD_1,
                  created_at: new Date('2026-12-16T09:00:00.000Z'),
                },
                {
                  id: LEDGER_1,
                  amount: '8000000000',
                  kind: 'topup',
                  note: 'شارژ کیف پول',
                  payment_id: PAY_1,
                  order_id: null,
                  created_at: new Date('2026-12-16T08:00:00.000Z'),
                },
              ],
            };
      }
      return { rows: [] };
    });

    const app = await buildApp({
      config: testConfig(),
      healthChecks: [],
      verifier,
      sessionAuthority: allowAllSessionAuthority('shopkeeper', { accountId: SHOP_1 }),
      appDb: tenant.pool,
    });
    apps.push(app);

    const res = await app.inject({
      method: 'GET',
      url: '/v1/app/me/wallet',
      headers: { authorization: 'Bearer tok' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBe('private, no-store');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    const body = appWalletResponseSchema.parse(res.json());
    expect(body).toEqual({
      balance: 5_000_000_000,
      transactions: [
        {
          id: LEDGER_2,
          amount: -3_000_000_000,
          kind: 'order',
          status: 'success',
          note: null,
          paymentId: null,
          orderId: ORD_1,
          createdAt: '2026-12-16T09:00:00.000Z',
        },
        {
          id: LEDGER_1,
          amount: 8_000_000_000,
          kind: 'topup',
          status: 'success',
          note: 'شارژ کیف پول',
          paymentId: PAY_1,
          orderId: null,
          createdAt: '2026-12-16T08:00:00.000Z',
        },
      ],
    });

    emptyAccount = true;
    const emptyRes = await app.inject({
      method: 'GET',
      url: '/v1/app/me/wallet',
      headers: { authorization: 'Bearer tok' },
    });
    expect(emptyRes.statusCode).toBe(200);
    expect(emptyRes.json()).toEqual({ balance: 0, transactions: [] });
  });

  it('404s blocked/missing shopkeepers, 401s non-shopkeeper/anonymous callers, and 503s on DB failure', async () => {
    const blockedPool = fakeTenantPool((sql) =>
      sql.includes('FROM customers.shopkeepers') ? { rows: [{ status: 'blocked' }] } : { rows: [] },
    );
    const logs: string[] = [];
    const app = await buildApp({
      config: testConfig({ LOG_LEVEL: 'info' }),
      logDestination: new Writable({
        write(chunk, _enc, cb) {
          logs.push(chunk.toString('utf8'));
          cb();
        },
      }),
      healthChecks: [],
      verifier,
      sessionAuthority: allowAllSessionAuthority('shopkeeper', { accountId: SHOP_1 }),
      appDb: blockedPool.pool,
    });
    apps.push(app);

    const blocked = await app.inject({
      method: 'GET',
      url: '/v1/app/me/wallet',
      headers: { authorization: 'Bearer tok' },
    });
    expect(blocked.statusCode).toBe(404);

    const anon = await app.inject({ method: 'GET', url: '/v1/app/me/wallet' });
    expect(anon.statusCode).toBe(401);

    const staff = await app.inject({
      method: 'GET',
      url: '/v1/app/me/wallet',
      headers: { authorization: 'Bearer staff-tok' },
    });
    expect(staff.statusCode).toBe(401);

    const noDbApp = await buildApp({
      config: testConfig(),
      healthChecks: [],
      verifier,
      sessionAuthority: allowAllSessionAuthority('shopkeeper', { accountId: SHOP_1 }),
    });
    apps.push(noDbApp);
    const noDb = await noDbApp.inject({
      method: 'GET',
      url: '/v1/app/me/wallet',
      headers: { authorization: 'Bearer tok' },
    });
    expect(noDb.statusCode).toBe(503);
    expect(noDb.headers['retry-after']).toBe('5');

    const failPool = {
      connect: () =>
        Promise.reject(Object.assign(new Error('conn refused'), { code: 'ECONNREFUSED' })),
    } as unknown as pg.Pool;
    const failApp = await buildApp({
      config: testConfig(),
      healthChecks: [],
      verifier,
      sessionAuthority: allowAllSessionAuthority('shopkeeper', { accountId: SHOP_1 }),
      appDb: failPool,
    });
    apps.push(failApp);
    const failRes = await failApp.inject({
      method: 'GET',
      url: '/v1/app/me/wallet',
      headers: { authorization: 'Bearer tok' },
    });
    expect(failRes.statusCode).toBe(503);
    expect(failRes.headers['retry-after']).toBe('5');
  });
});
