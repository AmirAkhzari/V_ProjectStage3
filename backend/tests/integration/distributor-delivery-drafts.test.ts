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
      permissions: ['distributors.view'],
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

describe('B27 distributor delivery drafts', () => {
  let roles: StartedPostgresRoles;
  let appPool: pg.Pool;
  let ownerPool: pg.Pool;
  let app: App;
  const draft = { revision: 0, deliveryMinutes: 45, deliveryFee: 12000, minimumBasket: 500000 };
  const put = (token: string, id: string, payload: unknown, key?: string) =>
    app.inject({
      method: 'PUT',
      url: `/v1/admin/distributors/${id}`,
      headers: { authorization: `Bearer ${token}`, ...(key ? { 'idempotency-key': key } : {}) },
      payload: payload as Record<string, unknown>,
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
      "INSERT INTO tenancy.distributors (id,name,status,created_at) VALUES ($1,'One','active',now()),($2,'Two','paused',now())",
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
  it('saves an isolated draft, audits once on replay, and leaves live status and catalog untouched', async () => {
    const key = 'delivery-draft-idempotency-01';
    const response = await put('da1-manage', DIST_1, { name: 'One', deliveryDraft: draft }, key);
    expect(response.statusCode, response.body).toBe(200);
    expect(
      (await put('da1-manage', DIST_1, { name: 'One', deliveryDraft: draft }, key)).statusCode,
    ).toBe(200);
    const own = await get('da1-view', DIST_1);
    expect(own.statusCode, own.body).toBe(200);
    expect(own.json().deliveryDraft).toEqual({ ...draft, revision: 1 });
    expect(
      (await ownerPool.query('SELECT status FROM tenancy.distributors WHERE id=$1', [DIST_1]))
        .rows[0].status,
    ).toBe('active');
    expect(
      (await ownerPool.query('SELECT count(*)::int AS n FROM catalog.distributor_products')).rows[0]
        .n,
    ).toBe(0);
    expect(
      (
        await ownerPool.query(
          "SELECT count(*)::int AS n FROM platform.audit_log WHERE action='delivery_draft_updated'",
        )
      ).rows[0].n,
    ).toBe(1);
  });
  it('rejects stale drafts and names, foreign tenants, and missing permission', async () => {
    expect(
      (await put('da1-manage', DIST_1, { name: 'One', deliveryDraft: draft })).statusCode,
    ).toBe(409);
    expect(
      (await put('da1-manage', DIST_1, { name: 'Old', deliveryDraft: { ...draft, revision: 1 } }))
        .statusCode,
    ).toBe(409);
    expect(
      (await put('da1-manage', DIST_2, { name: 'Two', deliveryDraft: draft })).statusCode,
    ).toBe(404);
    expect(
      (await put('da1-view', DIST_1, { name: 'One', deliveryDraft: { ...draft, revision: 1 } }))
        .statusCode,
    ).toBe(403);
    expect((await get('da1-view', DIST_2)).statusCode).toBe(404);
    expect((await get('da1-view', DIST_1)).json().deliveryDraft).toEqual({ ...draft, revision: 1 });
  });
  it('serializes concurrent updates so only one revision succeeds', async () => {
    const payload = { name: 'One', deliveryDraft: { ...draft, revision: 1, deliveryFee: 0 } };
    const responses = await Promise.all([
      put('da1-manage', DIST_1, payload),
      put('da1-manage-b', DIST_1, payload),
    ]);
    expect(responses.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    expect((await get('da1-view', DIST_1)).json().deliveryDraft).toEqual({
      ...draft,
      revision: 2,
      deliveryFee: 0,
    });
  });
  it('rejects malformed drafts and does not allow changing name and settings together', async () => {
    for (const candidate of [
      { ...draft, revision: -1 },
      { ...draft, revision: 2, deliveryMinutes: 0 },
      { ...draft, revision: 2, deliveryFee: -1 },
      { ...draft, revision: 2, status: 'active' },
    ])
      expect(
        (await put('da1-manage', DIST_1, { name: 'One', deliveryDraft: candidate })).statusCode,
      ).toBe(400);
    expect(
      (await put('da1-manage', DIST_1, { name: 'New', deliveryDraft: { ...draft, revision: 2 } }))
        .statusCode,
    ).toBe(409);
    expect(
      (await ownerPool.query('SELECT name FROM tenancy.distributors WHERE id=$1', [DIST_1])).rows[0]
        .name,
    ).toBe('One');
  });
  it('rejects idempotency-key reuse with changed draft values', async () => {
    const key = 'delivery-draft-idempotency-01';
    const response = await put(
      'da1-manage',
      DIST_1,
      { name: 'One', deliveryDraft: { ...draft, deliveryFee: 1 } },
      key,
    );
    expect(response.statusCode).toBe(422);
    expect((await get('da1-view', DIST_1)).json().deliveryDraft).toEqual({
      ...draft,
      revision: 2,
      deliveryFee: 0,
    });
  });
  it('refuses anonymous, identity spoofing, and client-supplied price keys', async () => {
    expect(
      (
        await app.inject({
          method: 'PUT',
          url: `/v1/admin/distributors/${DIST_1}`,
          payload: { name: 'One', deliveryDraft: { ...draft, revision: 2 } },
        })
      ).statusCode,
    ).toBe(401);
    for (const payload of [
      { name: 'One', deliveryDraft: { ...draft, revision: 2, distributorId: DIST_2 } },
      { name: 'One', deliveryDraft: { ...draft, revision: 2, price: 1 } },
      { name: 'One', deliveryDraft: { ...draft, revision: 2, total: 1 } },
      { name: 'One', deliveryDraft: { ...draft, revision: 2 }, status: 'active' },
    ])
      expect((await put('da1-manage', DIST_1, payload)).statusCode).toBe(400);
    const spoof = await app.inject({
      method: 'PUT',
      url: `/v1/admin/distributors/${DIST_2}`,
      headers: { authorization: 'Bearer da1-manage', 'x-scope-distributor': DIST_2 },
      payload: { name: 'Two', deliveryDraft: draft },
    });
    expect(spoof.statusCode).toBeGreaterThanOrEqual(400);
    expect((await get('da1-view', DIST_1)).json().deliveryDraft).toEqual({
      ...draft,
      revision: 2,
      deliveryFee: 0,
    });
  });
  it('database policies deny shopkeepers and drivers even with platform and distributor settings', async () => {
    const client = await appPool.connect();
    try {
      for (const subject of ['shopkeeper', 'driver']) {
        await client.query('BEGIN');
        await client.query(
          "SELECT set_config('app.subject_type', $1, true), set_config('app.is_platform', 'true', true), set_config('app.distributor_id', $2, true)",
          [subject, DIST_1],
        );
        expect(
          (await client.query('SELECT * FROM tenancy.distributor_delivery_drafts')).rows,
        ).toHaveLength(0);
        expect(
          (
            await client.query(
              'UPDATE tenancy.distributor_delivery_drafts SET delivery_fee=0 WHERE distributor_id=$1',
              [DIST_1],
            )
          ).rowCount,
        ).toBe(0);
        await client.query('ROLLBACK');
      }
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });
  it('database policies prevent foreign tenant reads and writes', async () => {
    const client = await appPool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        "SELECT set_config('app.subject_type', 'staff', true), set_config('app.distributor_id', $1, true)",
        [DIST_2],
      );
      expect(
        (
          await client.query(
            'SELECT * FROM tenancy.distributor_delivery_drafts WHERE distributor_id=$1',
            [DIST_1],
          )
        ).rows,
      ).toHaveLength(0);
      expect(
        (
          await client.query(
            'UPDATE tenancy.distributor_delivery_drafts SET delivery_fee=0 WHERE distributor_id=$1',
            [DIST_1],
          )
        ).rowCount,
      ).toBe(0);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });
});
