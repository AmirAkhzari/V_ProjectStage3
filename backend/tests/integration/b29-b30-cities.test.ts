import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { buildApp, type App } from '../../src/app.js';
import { SUPER_ADMIN_PERMISSIONS } from '../../src/modules/identity/domain/permissions.js';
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

const DIST_1 = '02000000-0000-4000-8000-000000000001';
const DIST_2 = '02000000-0000-4000-8000-000000000002';

interface Principal {
  sid: string;
  role: 'distributor_admin' | 'super_admin';
  distributorId: string | null;
  permissions: readonly string[];
}

const PRINCIPALS = new Map<string, Principal>([
  [
    'da1-manage',
    {
      sid: 'sid-da1-manage',
      role: 'distributor_admin',
      distributorId: DIST_1,
      permissions: ['stock.manage', 'stock.view'],
    },
  ],
  [
    'da1-view',
    {
      sid: 'sid-da1-view',
      role: 'distributor_admin',
      distributorId: DIST_1,
      permissions: ['stock.view'],
    },
  ],
  [
    'da1-manage-b',
    {
      sid: 'sid-da1-manage-b',
      role: 'distributor_admin',
      distributorId: DIST_1,
      permissions: ['stock.manage', 'stock.view'],
    },
  ],
  [
    'da2-manage',
    {
      sid: 'sid-da2-manage',
      role: 'distributor_admin',
      distributorId: DIST_2,
      permissions: ['stock.manage', 'stock.view'],
    },
  ],
  [
    'sa',
    {
      sid: 'sid-sa',
      role: 'super_admin',
      distributorId: null,
      permissions: SUPER_ADMIN_PERMISSIONS,
    },
  ],
]);

function snapshotOf(principal: Principal): SessionSnapshot {
  return {
    sid: principal.sid,
    accountId: `staff-${principal.sid}`,
    typ: 'staff',
    familyId: `family-${principal.sid}`,
    sessionVersion: 0,
    accountStatus: 'active',
    revokedAt: null,
    distributorId: principal.distributorId,
    staffRole: principal.role,
    permissions: principal.permissions,
    mustChangePassword: false,
  };
}

const verifier: AccessTokenVerifier = {
  verify: (token) => {
    const principal = PRINCIPALS.get(token);
    if (!principal) return Promise.reject(new Error('unknown token'));
    return Promise.resolve({
      sub: `staff-${principal.sid}`,
      typ: 'staff',
      sid: principal.sid,
      sv: 0,
    });
  },
};

const authority: SessionAuthority = {
  hasPgFallback: true,
  check: (sid) => {
    for (const principal of PRINCIPALS.values()) {
      if (principal.sid === sid) {
        return Promise.resolve({ status: 'active', row: snapshotOf(principal) });
      }
    }
    return Promise.resolve({ status: 'revoked', reason: 'missing' });
  },
  rememberLive: () => Promise.resolve(),
  deny: () => Promise.resolve(),
  invalidateLive: () => Promise.resolve(),
  breakerState: () => 'closed',
  pgFallbackTotal: () => 0,
  pgLookupsFor: () => 0,
};

describe('B29/B30 shared city reference', () => {
  let roles: StartedPostgresRoles;
  let appPool: pg.Pool;
  let ownerPool: pg.Pool;
  let app: App;
  const req = (method: 'GET' | 'POST', token: string, payload?: unknown, query = '') =>
    app.inject({
      method,
      url: `/v1/admin/cities${query}`,
      headers: { authorization: `Bearer ${token}` },
      ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
    });
  beforeAll(async () => {
    roles = await startPostgresWithRoles();
    appPool = new pg.Pool({ connectionString: roles.appUrl });
    ownerPool = new pg.Pool({ connectionString: roles.ownerUrl });
    attachPgTeardownGuard(appPool);
    attachPgTeardownGuard(ownerPool);
    app = await buildApp({
      config: testConfig(),
      healthChecks: [],
      verifier,
      sessionAuthority: authority,
      appDb: appPool,
    });
  });
  afterAll(async () => {
    await app?.close();
    await appPool?.end();
    await ownerPool?.end();
    await roles?.postgres.stop();
  });
  it('requires settings permission and platform scope', async () => {
    expect((await req('GET', 'da1-manage')).statusCode).toBe(403);
    expect((await req('POST', 'da1-manage', { name: 'City' })).statusCode).toBe(403);
    expect((await app.inject({ method: 'GET', url: '/v1/admin/cities' })).statusCode).toBe(401);
  });
  it('creates a city once, audits it, and reads pages', async () => {
    const first = await req('POST', 'sa', { name: '  Tehran  ' });
    expect(first.statusCode, first.body).toBe(200);
    expect(first.json().name).toBe('Tehran');
    expect((await req('POST', 'sa', { name: 'TEHRAN' })).statusCode).toBe(409);
    expect((await req('POST', 'sa', { name: 'Shiraz' })).statusCode).toBe(200);
    const p1 = (await req('GET', 'sa', undefined, '?limit=1')).json();
    expect(p1.items).toHaveLength(1);
    expect(p1.hasMore).toBe(true);
    const p2 = (await req('GET', 'sa', undefined, `?limit=1&after=${p1.nextAfter}`)).json();
    expect(p2.items).toHaveLength(1);
    expect(p2.hasMore).toBe(false);
    expect(p2.items[0].id).not.toBe(p1.items[0].id);
    expect(
      (
        await ownerPool.query(
          "SELECT count(*)::int AS n FROM platform.audit_log WHERE action = 'city_created'",
        )
      ).rows[0].n,
    ).toBe(2);
  });
  it('rejects malformed names, client supplied fields and invalid pagination', async () => {
    for (const payload of [
      { name: '' },
      { name: 'a\nb' },
      { name: 'City', id: DIST_1 },
      { name: 1 },
    ])
      expect((await req('POST', 'sa', payload)).statusCode).toBe(400);
    for (const query of ['?limit=0', '?limit=501', '?after=bad', '?other=x'])
      expect((await req('GET', 'sa', undefined, query)).statusCode).toBe(400);
  });
  it('RLS permits staff reference reads but blocks writes and hides cities from shopkeepers', async () => {
    const client = await appPool.connect();
    try {
      for (const type of ['staff', 'shopkeeper']) {
        await client.query('BEGIN');
        await client.query(
          "SELECT set_config('app.subject_type', $1, true), set_config('app.distributor_id', $2, true)",
          [type, DIST_1],
        );
        expect((await client.query('SELECT * FROM tenancy.cities')).rows).toHaveLength(
          type === 'staff' ? 2 : 0,
        );
        await expect(
          client.query("INSERT INTO tenancy.cities (name) VALUES ('Forbidden')"),
        ).rejects.toThrow();
        await client.query('ROLLBACK');
      }
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });
});
