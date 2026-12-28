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
      permissions: ['distributors.manage', 'distributors.view'],
    },
  ],
  [
    'da1-view',
    {
      sid: 'sid-da1-view',
      role: 'distributor_admin',
      distributorId: DIST_1,
      permissions: ['distributors.view'],
    },
  ],
  [
    'da1-manage-b',
    {
      sid: 'sid-da1-manage-b',
      role: 'distributor_admin',
      distributorId: DIST_1,
      permissions: ['distributors.manage', 'distributors.view'],
    },
  ],
  [
    'da2-manage',
    {
      sid: 'sid-da2-manage',
      role: 'distributor_admin',
      distributorId: DIST_2,
      permissions: ['distributors.manage', 'distributors.view'],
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

describe('B28 service city assignments', () => {
  let roles: StartedPostgresRoles;
  let appPool: pg.Pool;
  let ownerPool: pg.Pool;
  let app: App;
  const city1 = '03000000-0000-4000-8000-000000000001';
  const city2 = '03000000-0000-4000-8000-000000000002';
  const missing = '03000000-0000-4000-8000-000000000003';
  const put = (token: string, id: string, cityIds: unknown, headers: Record<string, string> = {}) =>
    app.inject({
      method: 'PUT',
      url: `/v1/admin/distributors/${id}/cities`,
      headers: { authorization: `Bearer ${token}`, ...headers },
      payload: { cityIds },
    });
  const get = (token: string, id: string) =>
    app.inject({
      method: 'GET',
      url: `/v1/admin/distributors/${id}`,
      headers: { authorization: `Bearer ${token}` },
    });
  beforeAll(async () => {
    roles = await startPostgresWithRoles();
    appPool = new pg.Pool({ connectionString: roles.appUrl });
    ownerPool = new pg.Pool({ connectionString: roles.ownerUrl });
    attachPgTeardownGuard(appPool);
    attachPgTeardownGuard(ownerPool);
    await ownerPool.query(
      "INSERT INTO tenancy.distributors (id,name,status,created_at) VALUES ($1,'One','active',now()),($2,'Two','active',now())",
      [DIST_1, DIST_2],
    );
    await ownerPool.query(
      "INSERT INTO tenancy.cities (id,name) VALUES ($1,'Tehran'),($2,'Shiraz')",
      [city1, city2],
    );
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
  it('replaces and clears assignments atomically and records meaningful changes', async () => {
    const response = await put('da1-manage', DIST_1, [city2, city1]);
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toEqual({ distributorId: DIST_1, cityIds: [city1, city2] });
    expect((await get('da1-view', DIST_1)).json().serviceCities).toEqual([
      { id: city1, name: 'Tehran' },
      { id: city2, name: 'Shiraz' },
    ]);
    expect((await put('da1-manage', DIST_1, [city1, city2])).statusCode).toBe(200);
    const stale = await app.inject({
      method: 'PUT',
      url: `/v1/admin/distributors/${DIST_1}/cities`,
      headers: { authorization: 'Bearer da1-manage' },
      payload: { cityIds: [], expectedCityIds: [] },
    });
    expect(stale.statusCode).toBe(409);
    expect((await put('da1-manage', DIST_1, [city1, missing])).statusCode).toBe(404);
    expect((await get('da1-view', DIST_1)).json().serviceCities).toHaveLength(2);
    expect((await put('da1-manage', DIST_1, [])).statusCode).toBe(200);
    expect((await get('da1-view', DIST_1)).json().serviceCities).toEqual([]);
    expect(
      (
        await ownerPool.query(
          "SELECT count(*)::int AS n FROM platform.audit_log WHERE action = 'distributor_cities_updated'",
        )
      ).rows[0].n,
    ).toBe(2);
  });
  it('checks permission and hides foreign and absent tenants', async () => {
    expect((await put('da1-view', DIST_1, [city1])).statusCode).toBe(403);
    expect((await put('da1-manage', DIST_2, [city1])).statusCode).toBe(404);
    expect((await put('da1-manage', missing, [city1])).statusCode).toBe(404);
    expect((await put('sa', DIST_2, [city2])).statusCode).toBe(200);
    expect((await get('da1-view', DIST_1)).json().serviceCities).toEqual([]);
  });
  it('rejects duplicates, malformed IDs and oversized requests', async () => {
    for (const ids of [[city1, city1], ['not-a-uuid'], Array(501).fill(city1), 'no'])
      expect((await put('da1-manage', DIST_1, ids)).statusCode).toBe(400);
  });
  it('RLS prevents a tenant from reading or writing another tenant assignment', async () => {
    const client = await appPool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        "SELECT set_config('app.subject_type', 'staff', true), set_config('app.distributor_id', $1, true)",
        [DIST_1],
      );
      expect(
        (
          await client.query('SELECT * FROM tenancy.distributor_cities WHERE distributor_id=$1', [
            DIST_2,
          ])
        ).rows,
      ).toHaveLength(0);
      await expect(
        client.query('INSERT INTO tenancy.distributor_cities VALUES ($1,$2)', [DIST_2, city1]),
      ).rejects.toThrow();
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });
});
