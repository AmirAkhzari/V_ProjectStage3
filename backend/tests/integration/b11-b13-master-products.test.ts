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
      permissions: ['products.manage', 'products.view'],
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
      permissions: ['products.manage', 'products.view'],
    },
  ],
  [
    'da2-manage',
    {
      sid: 'sid-da2-manage',
      role: 'distributor_admin',
      distributorId: DIST_2,
      permissions: ['products.manage', 'products.view'],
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

describe('B11/B12/B13 master products', () => {
  let roles: StartedPostgresRoles;
  let appPool: pg.Pool;
  let ownerPool: pg.Pool;
  let app: App;
  const body = {
    name: 'Tea',
    brand: 'Brand',
    sku: 'SKU1',
    category: 'Drinks',
    subCategory: 'Tea',
    size: '500g',
    img: '/tea.png',
    price: 1000,
    original: 1200,
    unitsPerCarton: 12,
    minOrderQty: 1,
    active: true,
  };
  const request = (
    method: 'GET' | 'POST' | 'PUT',
    url: string,
    token: string,
    payload?: unknown,
    key = 'product-create-key-0001',
  ) =>
    app.inject({
      method,
      url: `/v1/admin${url}`,
      headers: {
        authorization: `Bearer ${token}`,
        ...(method === 'POST' ? { 'idempotency-key': key } : {}),
      },
      ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
    });
  beforeAll(async () => {
    roles = await startPostgresWithRoles();
    appPool = new pg.Pool({ connectionString: roles.appUrl });
    ownerPool = new pg.Pool({ connectionString: roles.ownerUrl });
    attachPgTeardownGuard(appPool);
    attachPgTeardownGuard(ownerPool);
    await ownerPool.query(
      `INSERT INTO tenancy.distributors (id, name, status, created_at) VALUES ($1, 'One', 'active', now()), ($2, 'Two', 'active', now())`,
      [DIST_1, DIST_2],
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
  it('creates a tenant product with transactional audit and idempotent replay, but no client offer', async () => {
    const first = await request('POST', '/products', 'da1-manage', body);
    expect(first.statusCode, first.body).toBe(200);
    const item = first.json();
    expect(item).toMatchObject({
      name: 'Tea',
      ownerDistributorId: DIST_1,
      price: 1000,
      original: 1200,
      disc: 17,
    });
    const replay = await request('POST', '/products', 'da1-manage', body);
    expect(replay.json()).toEqual(item);
    const reused = await request('POST', '/products', 'da1-manage', { ...body, name: 'Other' });
    expect(reused.statusCode).toBe(422);
    expect(
      (await ownerPool.query('SELECT count(*)::int AS n FROM catalog.products')).rows[0].n,
    ).toBe(1);
    expect(
      (
        await ownerPool.query(
          "SELECT count(*)::int AS n FROM platform.audit_log WHERE action = 'product_created'",
        )
      ).rows[0].n,
    ).toBe(1);
    expect(
      (await ownerPool.query('SELECT count(*)::int AS n FROM catalog.distributor_products')).rows[0]
        .n,
    ).toBe(0);
    const own = await request('GET', `/products/${item.id}`, 'da1-view');
    expect(own.json()).toEqual(item);
    const other = await request('GET', `/products/${item.id}`, 'da2-manage');
    const missing = await request(
      'GET',
      '/products/00000000-0000-4000-8000-000000000099',
      'da2-manage',
    );
    expect(other.statusCode).toBe(404);
    expect(other.body).toBe(missing.body);
  });
  it('shares platform products while isolating other tenant products', async () => {
    const global = await request(
      'POST',
      '/products',
      'sa',
      { ...body, name: 'Global' },
      'product-create-key-0002',
    );
    expect(global.statusCode, global.body).toBe(200);
    expect(global.json().ownerDistributorId).toBeNull();
    const own = await request('GET', '/products?limit=1', 'da1-view');
    expect(own.statusCode).toBe(200);
    expect(own.json().hasMore).toBe(true);
    const next = await request(
      'GET',
      `/products?limit=1&after=${own.json().nextAfter}`,
      'da1-view',
    );
    expect(next.json().items).toHaveLength(1);
    expect(next.json().hasMore).toBe(false);
    const foreign = await request('GET', '/products', 'da2-manage');
    expect(foreign.json().items.map((p: { name: string }) => p.name)).toEqual(['Global']);
    const platform = await request('GET', '/products', 'sa');
    expect(platform.json().items).toHaveLength(2);
  });
  it('rejects invalid input, unsafe image URLs, unknown fields, and missing permission', async () => {
    for (const invalid of [
      { ...body, price: 0 },
      { ...body, original: 999 },
      { ...body, img: 'javascript:alert(1)' },
      { ...body, ownerDistributorId: DIST_2 },
    ]) {
      expect(
        (await request('POST', '/products', 'da1-manage', invalid, 'product-create-key-0003'))
          .statusCode,
      ).toBe(400);
    }
    expect((await request('POST', '/products', 'da1-view', body)).statusCode).toBe(403);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/v1/admin/products',
          headers: { authorization: 'Bearer da1-manage' },
          payload: body,
        })
      ).statusCode,
    ).toBe(400);
  });
  it('updates only owned masters, audits once, and rejects stale versions without changing offers', async () => {
    const items = (await request('GET', '/products', 'da1-manage')).json().items as Array<{
      id: string;
      name: string;
      revision: number;
    }>;
    const own = items.find((p) => p.name === 'Tea')!;
    const global = items.find((p) => p.name === 'Global')!;
    expect(own.revision).toBe(1);
    const payload = { ...body, name: 'Edited tea', price: 1100, revision: own.revision };
    const edited = await request('PUT', `/products/${own.id}`, 'da1-manage', payload);
    expect(edited.statusCode, edited.body).toBe(200);
    expect(edited.json()).toMatchObject({
      name: 'Edited tea',
      price: 1100,
      revision: 2,
      ownerDistributorId: DIST_1,
    });
    expect((await request('PUT', `/products/${own.id}`, 'da1-manage', payload)).statusCode).toBe(
      409,
    );
    expect((await request('PUT', `/products/${own.id}`, 'da2-manage', payload)).statusCode).toBe(
      404,
    );
    expect((await request('PUT', `/products/${global.id}`, 'da1-manage', payload)).statusCode).toBe(
      404,
    );
    expect((await request('PUT', `/products/${own.id}`, 'da1-view', payload)).statusCode).toBe(403);
    expect(
      (
        await request('PUT', `/products/${own.id}`, 'da1-manage', {
          ...payload,
          revision: 2,
          ownerDistributorId: DIST_2,
        })
      ).statusCode,
    ).toBe(400);
    expect((await request('GET', `/products/${own.id}`, 'da1-view')).json()).toMatchObject({
      name: 'Edited tea',
      revision: 2,
    });
    expect(
      (
        await ownerPool.query(
          "SELECT count(*)::int AS n FROM platform.audit_log WHERE action = 'product_updated'",
        )
      ).rows[0].n,
    ).toBe(1);
    expect(
      (await ownerPool.query('SELECT count(*)::int AS n FROM catalog.distributor_products')).rows[0]
        .n,
    ).toBe(0);
    const platformUpdate = await request('PUT', `/products/${global.id}`, 'sa', {
      ...body,
      name: 'Global edited',
      revision: 1,
    });
    expect(platformUpdate.statusCode, platformUpdate.body).toBe(200);
    expect(platformUpdate.json().revision).toBe(2);
  });

  it('refuses direct owner reassignment even to a privileged tenant', async () => {
    const client = await appPool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        "SELECT set_config('app.subject_type', 'staff', true), set_config('app.is_platform', 'true', true)",
      );
      await expect(
        client.query('UPDATE catalog.products SET owner_distributor_id = $1', [DIST_2]),
      ).rejects.toThrow();
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });

  it('binds idempotency rows to both staff subject and tenant scope', async () => {
    const client = await appPool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        "SELECT set_config('app.subject_type', 'staff', true), set_config('app.subject_id', 'staff-sid-da1-manage', true), set_config('app.distributor_id', $1, true)",
        [DIST_2],
      );
      const hidden = await client.query(
        'SELECT scope FROM platform.idempotency_keys WHERE scope = $1',
        [`B13:${DIST_1}`],
      );
      expect(hidden.rows).toHaveLength(0);
      await expect(
        client.query(
          "INSERT INTO platform.idempotency_keys (scope, subject_id, key, request_hash, created_at) VALUES ($1, 'staff-sid-da1-manage', 'cross-tenant-key', 'hash', now())",
          [`B13:${DIST_1}`],
        ),
      ).rejects.toThrow();
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });
  it('denies writes and reads to unscoped or shopkeeper database contexts', async () => {
    const client = await appPool.connect();
    try {
      await client.query('BEGIN');
      expect((await client.query('SELECT id FROM catalog.products')).rows).toHaveLength(0);
      await client.query(
        "SELECT set_config('app.subject_type', 'shopkeeper', true), set_config('app.distributor_id', $1, true)",
        [DIST_1],
      );
      expect((await client.query('SELECT id FROM catalog.products')).rows).toHaveLength(0);
      await expect(client.query('DELETE FROM catalog.products')).rejects.toThrow();
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });
});
