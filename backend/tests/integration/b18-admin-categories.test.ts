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
      permissions: ['distributors.manage'],
    },
  ],
  [
    'da1-view',
    {
      sid: 'sid-da1-view',
      role: 'distributor_admin',
      distributorId: DIST_1,
      permissions: ['products.view'],
    },
  ],
  [
    'da1-manage-b',
    {
      sid: 'sid-da1-manage-b',
      role: 'distributor_admin',
      distributorId: DIST_1,
      permissions: ['distributors.manage'],
    },
  ],
  [
    'da2-manage',
    {
      sid: 'sid-da2-manage',
      role: 'distributor_admin',
      distributorId: DIST_2,
      permissions: ['distributors.manage'],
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

describe('B18 admin category taxonomy', () => {
  let pgRoles: StartedPostgresRoles;
  let appPool: pg.Pool;
  let ownerPool: pg.Pool;
  let app: App;
  const ids = ['03000000-0000-4000-8000-000000000001', '03000000-0000-4000-8000-000000000002'];

  beforeAll(async () => {
    pgRoles = await startPostgresWithRoles();
    appPool = new pg.Pool({ connectionString: pgRoles.appUrl });
    ownerPool = new pg.Pool({ connectionString: pgRoles.ownerUrl });
    attachPgTeardownGuard(appPool);
    attachPgTeardownGuard(ownerPool);
    await ownerPool.query(
      `INSERT INTO tenancy.distributors (id, name, status, created_at) VALUES ($1, 'One', 'active', now()), ($2, 'Two', 'active', now())`,
      [DIST_1, DIST_2],
    );
    await ownerPool.query(
      `INSERT INTO catalog.categories (id, name, sort, parent_id) VALUES ($1, 'Parent', 1, NULL), ($2, 'Child', 2, $1)`,
      ids,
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
    await pgRoles?.postgres.stop();
  });
  const get = (token: string, query = '') =>
    app.inject({
      method: 'GET',
      url: `/v1/admin/categories${query}`,
      headers: { authorization: `Bearer ${token}` },
    });

  it('lists shared taxonomy for platform and tenant staff, with stable bounded pages', async () => {
    const first = await get('da1-view', '?limit=1');
    expect(first.statusCode, first.body).toBe(200);
    expect(first.json()).toEqual({
      items: [{ id: ids[0], name: 'Parent', slug: null, parentId: null, sort: 1 }],
      hasMore: true,
      nextAfter: ids[0],
    });
    const next = await get('da1-view', `?limit=1&after=${ids[0]}`);
    expect(next.json()).toEqual({
      items: [{ id: ids[1], name: 'Child', slug: null, parentId: ids[0], sort: 2 }],
      hasMore: false,
      nextAfter: null,
    });
    const platform = await get('sa');
    expect(platform.statusCode).toBe(200);
    expect(platform.json().items).toHaveLength(2);
  });

  it('requires products.view and rejects malformed pagination', async () => {
    expect((await get('da1-manage')).statusCode).toBe(403);
    for (const query of ['?limit=0', '?limit=501', '?limit=01', '?after=bad', '?unknown=1']) {
      expect((await get('da1-view', query)).statusCode).toBe(400);
    }
    const noAuth = await app.inject({ method: 'GET', url: '/v1/admin/categories' });
    expect(noAuth.statusCode).toBe(401);
  });

  it('RLS grants no category visibility to a context without a principal and no staff writes', async () => {
    const c = await appPool.connect();
    try {
      await c.query('BEGIN');
      expect((await c.query('SELECT id FROM catalog.categories')).rows).toHaveLength(0);
      await c.query(
        "SELECT set_config('app.subject_type', 'staff', true), set_config('app.is_platform', 'true', true)",
      );
      expect((await c.query('SELECT id FROM catalog.categories')).rows).toHaveLength(2);
      await expect(
        c.query("INSERT INTO catalog.categories (name) VALUES ('no')"),
      ).rejects.toThrow();
    } finally {
      await c.query('ROLLBACK');
      c.release();
    }
  });
});
