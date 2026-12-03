import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { buildApp, type App } from '../../src/app.js';
import type { AccessTokenVerifier } from '../../src/platform/auth/jwt.js';
import type {
  SessionAuthority,
  SessionSnapshot,
} from '../../src/platform/auth/sessionAuthority.js';
import { PRO_MONTHLY_PRICE_TOMAN } from '../../src/modules/membership/domain/plan.js';
import { testConfig } from '../helpers/config.js';
import {
  attachPgTeardownGuard,
  startPostgresWithRoles,
  type StartedPostgresRoles,
} from '../helpers/containers.js';

const SHOP_A = '08000000-0000-4000-8000-00000000000a';
const SHOP_B = '08000000-0000-4000-8000-00000000000b';
const SHOP_D = '08000000-0000-4000-8000-00000000000d';

interface Principal {
  sid: string;
  accountId: string;
  status: 'active' | 'inactive';
  typ?: 'shopkeeper' | 'staff';
}

const PRINCIPALS = new Map<string, Principal>([
  ['tok-a', { sid: 'sid-a', accountId: SHOP_A, status: 'active' }],
  ['tok-b', { sid: 'sid-b', accountId: SHOP_B, status: 'active' }],
  ['tok-d', { sid: 'sid-d', accountId: SHOP_D, status: 'active' }],
  ['tok-inactive', { sid: 'sid-inactive', accountId: SHOP_A, status: 'inactive' }],
  ['tok-staff', { sid: 'sid-staff', accountId: SHOP_A, status: 'active', typ: 'staff' }],
]);

const verifier: AccessTokenVerifier = {
  verify: (token) => {
    const principal = PRINCIPALS.get(token);
    if (!principal) return Promise.reject(new Error('unknown token'));
    return Promise.resolve({
      sub: principal.accountId,
      typ: principal.typ ?? 'shopkeeper',
      sid: principal.sid,
      sv: 0,
    });
  },
};

function snapshotOf(principal: Principal): SessionSnapshot {
  return {
    sid: principal.sid,
    accountId: principal.accountId,
    typ: principal.typ ?? 'shopkeeper',
    familyId: `family-${principal.sid}`,
    sessionVersion: 0,
    accountStatus: principal.status,
    revokedAt: null,
    distributorId: null,
    staffRole: null,
    permissions: [],
    mustChangePassword: false,
  };
}

const authority: SessionAuthority = {
  hasPgFallback: true,
  check: (sid) => {
    for (const principal of PRINCIPALS.values()) {
      if (principal.sid !== sid) continue;
      if (principal.status !== 'active') {
        return Promise.resolve({ status: 'inactive' as const, row: snapshotOf(principal) });
      }
      return Promise.resolve({ status: 'active' as const, row: snapshotOf(principal) });
    }
    return Promise.resolve({ status: 'revoked' as const, reason: 'missing' });
  },
  rememberLive: () => Promise.resolve(),
  deny: () => Promise.resolve(),
  invalidateLive: () => Promise.resolve(),
  breakerState: () => 'closed',
  pgFallbackTotal: () => 0,
  pgLookupsFor: () => 0,
};

const NOT_FOUND = { error: { code: 'NOT_FOUND', message: 'Resource not found' } };

describe('A34 payment read', () => {
  let pgRoles: StartedPostgresRoles;
  let appPool: pg.Pool;
  let ownerPool: pg.Pool;
  let app: App;

  beforeAll(async () => {
    pgRoles = await startPostgresWithRoles();
    appPool = new pg.Pool({ connectionString: pgRoles.appUrl, max: 4 });
    ownerPool = new pg.Pool({ connectionString: pgRoles.ownerUrl, max: 2 });
    attachPgTeardownGuard(appPool);
    attachPgTeardownGuard(ownerPool);
    await ownerPool.query(
      `INSERT INTO customers.shopkeepers
         (id, account_id, phone, name, primary_distributor_id, status, created_at)
       VALUES ($1, $1, '09120000008a', 'فروشگاه الف', NULL, 'active', now()),
              ($2, $2, '09120000008b', 'فروشگاه ب', NULL, 'active', now()),
              ($3, $3, '09120000008d', 'فروشگاه د', NULL, 'blocked', now())`,
      [SHOP_A, SHOP_B, SHOP_D],
    );
    app = await buildApp({
      config: testConfig(),
      healthChecks: [],
      verifier,
      sessionAuthority: authority,
      appDb: appPool,
    });
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    await appPool?.end();
    await ownerPool?.end();
    await pgRoles?.postgres.stop();
  });

  const auth = (token: string) => ({ authorization: `Bearer ${token}` });
  const read = (token: string, id: string) =>
    app.inject({ method: 'GET', url: `/v1/app/payments/${id}`, headers: auth(token) });
  const newIntent = async (token: string, key: string) => {
    const response = await app.inject({
      method: 'POST',
      url: '/v1/app/me/subscription/checkout',
      headers: { ...auth(token), 'idempotency-key': key },
    });
    expect(response.statusCode, response.body).toBe(200);
    return response.json().paymentId as string;
  };

  it('reads the signed-in shop payment in the contract vocabulary', async () => {
    const id = await newIntent('tok-a', 'a34-read-key-000001');
    const response = await read('tok-a', id);
    expect(response.statusCode, response.body).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    const body = response.json();
    expect(body).toMatchObject({
      id,
      kind: 'subscription',
      amount: PRO_MONTHLY_PRICE_TOMAN,
      status: 'pending',
    });
    expect(body.createdAt).toBe(new Date(body.createdAt).toISOString());
    // The stored vocabulary (`paid`/`cancelled`) must never leak onto the wire.
    expect(Object.keys(body).sort()).toEqual(['amount', 'createdAt', 'id', 'kind', 'status']);
  });

  it("answers one 404 for another shop's, an unknown and a malformed id", async () => {
    const id = await newIntent('tok-a', 'a34-read-key-000002');
    for (const [label, token, probe] of [
      ['foreign', 'tok-b', id],
      ['unknown', 'tok-a', randomUUID()],
      ['malformed', 'tok-a', 'not-a-uuid'],
    ] as const) {
      const response = await read(token, probe);
      expect(response.statusCode, label).toBe(404);
      expect(response.json()).toEqual(NOT_FOUND);
      expect(response.headers['cache-control']).toBe('no-store');
    }
  });

  it('answers the same 404 for a blocked shop reading its own payment', async () => {
    const own = await ownerPool.query<{ id: string }>(
      `SELECT p.id FROM payment.payments AS p WHERE p.shopkeeper_id = $1 LIMIT 1`,
      [SHOP_D],
    );
    // Seed one row directly: a blocked shop must not be able to obtain one through A15 either.
    const id =
      own.rows[0]?.id ??
      (
        await ownerPool.query<{ id: string }>(
          `INSERT INTO payment.payments
             (id, shopkeeper_id, kind, amount, status, provider, idempotency_key, created_at, updated_at)
           VALUES ($1, $2, 'subscription', $3, 'pending', 'mock', 'a34-blocked-key-1', now(), now())
           RETURNING id`,
          [randomUUID(), SHOP_D, PRO_MONTHLY_PRICE_TOMAN],
        )
      ).rows[0]!.id;
    expect((await read('tok-d', id)).statusCode).toBe(404);
  });

  it('refuses anonymous, staff and inactive sessions', async () => {
    const id = await newIntent('tok-a', 'a34-read-key-000003');

    const anonymous = await app.inject({ method: 'GET', url: `/v1/app/payments/${id}` });
    expect(anonymous.statusCode).toBe(401);
    expect(anonymous.headers['cache-control']).toBe('no-store');

    const staff = await read('tok-staff', id);
    expect(staff.statusCode).toBe(401);
    expect(staff.json()).toMatchObject({ error: { code: 'TOKEN_TYPE_MISMATCH' } });

    const inactive = await read('tok-inactive', id);
    expect(inactive.statusCode).toBe(401);
    expect(inactive.json()).toMatchObject({ error: { code: 'SESSION_REVOKED' } });
  });

  it('reports a settled payment as the contract status `success`', async () => {
    const id = await newIntent('tok-a', 'a34-read-key-000004');
    const started = await app.inject({
      method: 'POST',
      url: `/v1/app/payments/${id}/start`,
      headers: { ...auth('tok-a'), 'idempotency-key': 'a34-start-key-000001' },
    });
    expect(started.statusCode, started.body).toBe(200);
    const settled = await app.inject({
      method: 'POST',
      url: '/v1/payments/callback/mock',
      payload: { authority: started.json().authority, outcome: 'ok' },
    });
    expect(settled.statusCode, settled.body).toBe(200);

    const response = await read('tok-a', id);
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toMatchObject({ id, status: 'success' });
  });
});
