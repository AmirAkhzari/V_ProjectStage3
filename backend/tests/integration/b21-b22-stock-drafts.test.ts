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

describe('B21/B22 scoped unpublished stock drafts', () => {
  let roles: StartedPostgresRoles;
  let appPool: pg.Pool;
  let ownerPool: pg.Pool;
  let app: App;
  const [global, own, foreign, race] = [
    '03000000-0000-4000-8000-000000000001',
    '03000000-0000-4000-8000-000000000002',
    '03000000-0000-4000-8000-000000000003',
    '03000000-0000-4000-8000-000000000004',
  ];
  const req = (
    method: 'GET' | 'PUT',
    token: string,
    payload?: unknown,
    query = '',
    headers: Record<string, string> = {},
  ) =>
    app.inject({
      method,
      url: `/v1/admin/stock${query}`,
      headers: { authorization: `Bearer ${token}`, ...headers },
      ...(payload === undefined ? {} : { payload: payload as Record<string, unknown>[] }),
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
    await ownerPool.query(
      `INSERT INTO catalog.products (id, owner_distributor_id, name, brand, sku, category, sub_category, size, image_url, price, units_per_case, min_order_qty) VALUES
      ($1, NULL, 'Global', 'B', 'G', 'C', 'C', 'S', '/x', 1000, 1, 1),
      ($2, $5, 'Own', 'B', 'O', 'C', 'C', 'S', '/x', 1000, 1, 1),
      ($3, $6, 'Foreign', 'B', 'F', 'C', 'C', 'S', '/x', 1000, 1, 1),
      ($4, NULL, 'Race', 'B', 'R', 'C', 'C', 'S', '/x', 1000, 1, 1)`,
      [global, own, foreign, race, DIST_1, DIST_2],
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
  it('creates scoped drafts but never publishes an A19 offer', async () => {
    const saved = await req('PUT', 'da1-manage', [
      { productId: global, revision: 0, available: true, cartonsLeft: 4, priceOverride: 1200 },
    ]);
    expect(saved.statusCode, saved.body).toBe(200);
    expect(saved.json().items).toEqual([
      {
        distributorId: DIST_1,
        productId: global,
        available: true,
        cartonsLeft: 4,
        priceOverride: 1200,
        revision: 1,
      },
    ]);
    expect(
      (await ownerPool.query('SELECT count(*)::int AS n FROM catalog.distributor_products')).rows[0]
        .n,
    ).toBe(0);
    const list = await req('GET', 'da1-view');
    expect(list.statusCode).toBe(200);
    expect(list.json().items).toHaveLength(1);
    expect((await req('GET', 'da2-manage')).json().items).toHaveLength(0);
    expect((await req('GET', 'sa')).statusCode).toBe(403);
    expect(
      (await req('GET', 'sa', undefined, '', { 'x-scope-distributor': DIST_1 })).json().items,
    ).toHaveLength(1);
    expect(
      (await req('PUT', 'da1-view', [{ productId: global, revision: 1, cartonsLeft: 5 }]))
        .statusCode,
    ).toBe(403);
  });
  it('previews scoped draft facts without writing a live offer', async () => {
    const missing = (await req('GET', 'da1-view')).json().items[0].preview;
    expect(missing).toEqual({
      productRevision: 1,
      stockRevision: 1,
      productActive: true,
      effectivePrice: 1200,
      available: true,
      categoryMapping: 'missing',
    });
    await ownerPool.query("INSERT INTO catalog.categories (name) VALUES ('C')");
    expect((await req('GET', 'da1-view')).json().items[0].preview.categoryMapping).toBe('matched');
    await ownerPool.query("INSERT INTO catalog.categories (name) VALUES ('C')");
    expect((await req('GET', 'da1-view')).json().items[0].preview.categoryMapping).toBe(
      'ambiguous',
    );
    expect((await req('GET', 'da2-manage')).json().items).toHaveLength(0);
    expect(
      (await ownerPool.query('SELECT count(*)::int AS n FROM catalog.distributor_products')).rows[0]
        .n,
    ).toBe(0);
  });
  it('updates a partial draft, clears an override, and rejects stale writes', async () => {
    const saved = await req('PUT', 'da1-manage', [
      { productId: global, revision: 1, priceOverride: null, cartonsLeft: 8 },
    ]);
    expect(saved.statusCode, saved.body).toBe(200);
    expect(saved.json().items[0]).toEqual({
      distributorId: DIST_1,
      productId: global,
      available: true,
      cartonsLeft: 8,
      revision: 2,
    });
    expect(
      (await req('PUT', 'da1-manage', [{ productId: global, revision: 1, cartonsLeft: 1 }]))
        .statusCode,
    ).toBe(409);
    expect((await req('GET', 'da1-view')).json().items[0].cartonsLeft).toBe(8);
    expect(
      (
        await ownerPool.query(
          "SELECT count(*)::int AS n FROM platform.audit_log WHERE action = 'stock_draft_updated'",
        )
      ).rows[0].n,
    ).toBe(2);
  });
  it('rolls back a whole batch when a product is foreign or missing', async () => {
    const result = await req('PUT', 'da1-manage', [
      { productId: own, revision: 0, cartonsLeft: 3 },
      { productId: foreign, revision: 0, cartonsLeft: 3 },
    ]);
    expect(result.statusCode).toBe(404);
    expect(
      (
        await ownerPool.query(
          'SELECT count(*)::int AS n FROM catalog.stock_drafts WHERE product_id = $1',
          [own],
        )
      ).rows[0].n,
    ).toBe(0);
  });
  it('permits one of two concurrent creates and refuses the stale one', async () => {
    const patch = [{ productId: race, revision: 0, cartonsLeft: 2 }];
    const both = await Promise.all([
      req('PUT', 'da1-manage', patch),
      req('PUT', 'da1-manage', patch),
    ]);
    expect(both.map((r) => r.statusCode).sort()).toEqual([200, 409]);
  });
  it('rejects client-selected scope, duplicate rows and invalid values', async () => {
    for (const payload of [
      [{ productId: own, revision: 0, cartonsLeft: -1 }],
      [{ productId: own, revision: 0, priceOverride: 0 }],
      [{ productId: own, revision: 0, available: true, distributorId: DIST_2 }],
      [{ productId: own, revision: 0, available: true, isPublished: true }],
      [
        { productId: own, revision: 0, available: true },
        { productId: own, revision: 0, available: false },
      ],
    ])
      expect((await req('PUT', 'da1-manage', payload)).statusCode).toBe(400);
  });
  it('database RLS blocks foreign product inserts and nonstaff reads', async () => {
    const c = await appPool.connect();
    try {
      await c.query('BEGIN');
      await c.query(
        "SELECT set_config('app.subject_type', 'staff', true), set_config('app.distributor_id', $1, true)",
        [DIST_1],
      );
      await expect(
        c.query('INSERT INTO catalog.stock_drafts (distributor_id, product_id) VALUES ($1,$2)', [
          DIST_1,
          foreign,
        ]),
      ).rejects.toThrow();
      await c.query('ROLLBACK');
      await c.query('BEGIN');
      await c.query(
        "SELECT set_config('app.subject_type', 'shopkeeper', true), set_config('app.distributor_id', $1, true)",
        [DIST_1],
      );
      expect((await c.query('SELECT * FROM catalog.stock_drafts')).rows).toHaveLength(0);
    } finally {
      await c.query('ROLLBACK');
      c.release();
    }
  });
});
