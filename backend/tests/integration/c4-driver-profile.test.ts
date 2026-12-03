import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { buildApp, type App } from '../../src/app.js';
import type { DriverAuthRuntime } from '../../src/modules/identity/application/driverAuth.js';
import type { AccessTokenVerifier } from '../../src/platform/auth/jwt.js';
import type {
  SessionAuthority,
  SessionSnapshot,
} from '../../src/platform/auth/sessionAuthority.js';
import { testConfig } from '../helpers/config.js';
import {
  attachPgTeardownGuard,
  startPostgresWithRoles,
  type StartedPostgresRoles,
} from '../helpers/containers.js';

const DIST_A = '03000000-0000-4000-8000-0000000000a1';
const DIST_B = '03000000-0000-4000-8000-0000000000b1';
const DIST_GONE = '03000000-0000-4000-8000-0000000000ff';

const DRIVER_A = '04000000-0000-4000-8000-0000000000a1';
const DRIVER_B = '04000000-0000-4000-8000-0000000000b1';
const DRIVER_NO_CRED = '04000000-0000-4000-8000-0000000000c1';
const DRIVER_ORPHAN = '04000000-0000-4000-8000-0000000000d1';
const DRIVER_STALE = '04000000-0000-4000-8000-0000000000e1';

/** Token → the driver session the fake authority would carry. */
interface Principal {
  sid: string;
  accountId: string;
  distributorId: string | null;
  typ: 'driver' | 'staff';
}

const PRINCIPALS = new Map<string, Principal>([
  ['tok-a', { sid: 'sid-a', accountId: DRIVER_A, distributorId: DIST_A, typ: 'driver' }],
  ['tok-b', { sid: 'sid-b', accountId: DRIVER_B, distributorId: DIST_B, typ: 'driver' }],
  [
    'tok-no-cred',
    { sid: 'sid-no-cred', accountId: DRIVER_NO_CRED, distributorId: DIST_A, typ: 'driver' },
  ],
  [
    'tok-orphan',
    { sid: 'sid-orphan', accountId: DRIVER_ORPHAN, distributorId: DIST_GONE, typ: 'driver' },
  ],
  // A stale session that claims DIST_B while the credential row says DIST_A.
  [
    'tok-stale',
    { sid: 'sid-stale', accountId: DRIVER_STALE, distributorId: DIST_B, typ: 'driver' },
  ],
  ['tok-staff', { sid: 'sid-staff', accountId: DRIVER_A, distributorId: DIST_A, typ: 'staff' }],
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
    familyId: `family-${principal.accountId}`,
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

describe('C4 GET /v1/driver/me (real RLS)', () => {
  let pgRoles: StartedPostgresRoles;
  let identityPool: pg.Pool;
  let ownerPool: pg.Pool;
  let appPool: pg.Pool;
  let app: App;

  async function seedDriver(
    accountId: string,
    username: string,
    options: { distributorId?: string | null; phone?: string | null } = {},
  ): Promise<void> {
    await ownerPool.query(
      `INSERT INTO identity.accounts
         (id, typ, phone, username_norm, status, session_version, must_change_password, created_at)
       VALUES ($1, 'driver', $2, $3, 'active', 0, false, now())`,
      [accountId, options.phone ?? '+989120000000', username],
    );
    if (options.distributorId) {
      await ownerPool.query(
        `INSERT INTO identity.driver_credentials (account_id, distributor_id, password_hash)
         VALUES ($1, $2, 'argon2id$test$unused')`,
        [accountId, options.distributorId],
      );
    }
  }

  beforeAll(async () => {
    pgRoles = await startPostgresWithRoles();
    identityPool = new pg.Pool({ connectionString: pgRoles.identityUrl });
    ownerPool = new pg.Pool({ connectionString: pgRoles.ownerUrl });
    appPool = new pg.Pool({ connectionString: pgRoles.appUrl });
    attachPgTeardownGuard(identityPool);
    attachPgTeardownGuard(ownerPool);
    attachPgTeardownGuard(appPool);
    await ownerPool.query(
      `INSERT INTO tenancy.distributors (id, name, status, created_at)
       VALUES ($1, 'پخش الف', 'active', now()), ($2, 'پخش ب', 'active', now())`,
      [DIST_A, DIST_B],
    );
    await seedDriver(DRIVER_A, 'drv-a', { distributorId: DIST_A, phone: '+989120000001' });
    await seedDriver(DRIVER_B, 'drv-b', { distributorId: DIST_B, phone: '+989120000002' });
    await seedDriver(DRIVER_NO_CRED, 'drv-nocred', { phone: '+989120000003' });
    await seedDriver(DRIVER_ORPHAN, 'drv-orphan', {
      distributorId: DIST_GONE,
      phone: '+989120000004',
    });
    await seedDriver(DRIVER_STALE, 'drv-stale', { distributorId: DIST_A, phone: '+989120000005' });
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
    await identityPool.end();
    await ownerPool.end();
    await appPool.end();
    await pgRoles.postgres.stop();
  });

  const me = (token: string) =>
    app.inject({
      method: 'GET',
      url: '/v1/driver/me',
      headers: { authorization: `Bearer ${token}` },
    });

  it('returns the driver row with its own distributor name and no-store', async () => {
    const response = await me('tok-a');
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toEqual({
      id: DRIVER_A,
      username: 'drv-a',
      name: null,
      phone: '+989120000001',
      distributorId: DIST_A,
      distributorName: 'پخش الف',
      distributorPhone: null,
      vehicle: null,
    });
    expect(response.headers['cache-control']).toBe('no-store');
  });

  it('reads only the token subject: two drivers never see each other', async () => {
    const b = await me('tok-b');
    expect(b.statusCode, b.body).toBe(200);
    expect(b.json()).toMatchObject({ id: DRIVER_B, username: 'drv-b', distributorId: DIST_B });
    expect(b.json().distributorName).toBe('پخش ب');
    const a = await me('tok-a').then((response) => response.json());
    expect(a.distributorName).toBe('پخش الف');
  });

  it('is 404 without a credential row and when a stale session tenant hides it', async () => {
    for (const token of ['tok-no-cred', 'tok-stale']) {
      const response = await me(token);
      expect(response.statusCode, response.body).toBe(404);
      expect(response.json()).toMatchObject({ error: { code: 'NOT_FOUND' } });
      expect(response.headers['cache-control']).toBe('no-store');
    }
  });

  it('keeps distributorName null when the distributor row does not exist', async () => {
    const response = await me('tok-orphan');
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toMatchObject({ distributorName: null });
  });

  it('rejects a staff token', async () => {
    const response = await me('tok-staff');
    expect(response.statusCode).toBe(401);
  });

  it('keeps unknown-row bodies and headers uniform with a random-id miss', async () => {
    const random = randomUUID();
    const unknown = await app.inject({
      method: 'GET',
      url: '/v1/driver/me',
      headers: { authorization: `Bearer ${random}` },
    });
    expect(unknown.statusCode).toBe(401);
    expect(unknown.json()).toMatchObject({ error: { code: 'UNAUTHENTICATED' } });
  });
});
