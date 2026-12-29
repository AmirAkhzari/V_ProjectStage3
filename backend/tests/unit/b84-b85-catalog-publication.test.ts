import { describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app.js';
import { testConfig } from '../helpers/config.js';
import { allowAllSessionAuthority } from '../helpers/sessionAuthority.js';

const distId = '02000000-0000-4000-8000-000000000001';
const prodId = '03000000-0000-4000-8000-000000000001';
const staffId = '06000000-0000-4000-8000-000000000001';

async function makeApp(
  opts: {
    permissions?: readonly string[];
    staffRole?: 'super_admin' | 'distributor_admin';
    distributorId?: string | null;
  } = {},
) {
  const role = opts.staffRole ?? 'distributor_admin';
  return buildApp({
    config: testConfig(),
    healthChecks: [],
    verifier: {
      verify: () => Promise.resolve({ sub: staffId, typ: 'staff', sid: 'sid-pub-1', sv: 0 }),
    },
    sessionAuthority: allowAllSessionAuthority('staff', {
      accountId: staffId,
      staffRole: role,
      distributorId: role === 'super_admin' ? null : (opts.distributorId ?? distId),
      permissions: opts.permissions ?? ['catalog.publish'],
    }),
  });
}

describe('B84 / B85 catalog publication routes', () => {
  it('requires authentication and catalog.publish permission', async () => {
    const app = await makeApp({ permissions: ['products.manage', 'stock.manage'] });
    try {
      const unauth = await app.inject({ method: 'GET', url: '/v1/admin/catalog/publications' });
      expect(unauth.statusCode).toBe(401);

      const forbiddenGet = await app.inject({
        method: 'GET',
        url: '/v1/admin/catalog/publications',
        headers: { authorization: 'Bearer tok' },
      });
      expect(forbiddenGet.statusCode).toBe(403);

      const forbiddenPost = await app.inject({
        method: 'POST',
        url: '/v1/admin/catalog/publications',
        headers: {
          authorization: 'Bearer tok',
          'idempotency-key': 'pub-key-123456789012',
        },
        payload: {
          action: 'publish',
          productId: prodId,
          productRevision: 1,
          stockRevision: 1,
          offerRevision: null,
        },
      });
      expect(forbiddenPost.statusCode).toBe(403);
    } finally {
      await app.close();
    }
  });

  it('rejects unscoped super_admin, missing/invalid idempotency key, and missing appDb', async () => {
    const saApp = await makeApp({ staffRole: 'super_admin', distributorId: null });
    try {
      const unscoped = await saApp.inject({
        method: 'POST',
        url: '/v1/admin/catalog/publications',
        headers: {
          authorization: 'Bearer tok',
          'idempotency-key': 'pub-key-123456789012',
        },
        payload: {
          action: 'publish',
          productId: prodId,
          productRevision: 1,
          stockRevision: 1,
          offerRevision: null,
        },
      });
      expect(unscoped.statusCode).toBe(403);
    } finally {
      await saApp.close();
    }

    const daApp = await makeApp();
    try {
      const missingKey = await daApp.inject({
        method: 'POST',
        url: '/v1/admin/catalog/publications',
        headers: { authorization: 'Bearer tok' },
        payload: {
          action: 'publish',
          productId: prodId,
          productRevision: 1,
          stockRevision: 1,
          offerRevision: null,
        },
      });
      expect(missingKey.statusCode).toBe(400);
      expect(missingKey.json()).toMatchObject({ error: { code: 'IDEMPOTENCY_KEY_REQUIRED' } });

      const shortKey = await daApp.inject({
        method: 'POST',
        url: '/v1/admin/catalog/publications',
        headers: {
          authorization: 'Bearer tok',
          'idempotency-key': 'short',
        },
        payload: {},
      });
      expect(shortKey.statusCode).toBe(400);

      const unavailableGet = await daApp.inject({
        method: 'GET',
        url: '/v1/admin/catalog/publications',
        headers: { authorization: 'Bearer tok' },
      });
      expect(unavailableGet.statusCode).toBe(503);

      const unavailablePost = await daApp.inject({
        method: 'POST',
        url: '/v1/admin/catalog/publications',
        headers: {
          authorization: 'Bearer tok',
          'idempotency-key': 'pub-key-123456789012',
        },
        payload: {
          action: 'publish',
          productId: prodId,
          productRevision: 1,
          stockRevision: 1,
          offerRevision: null,
        },
      });
      expect(unavailablePost.statusCode).toBe(503);
    } finally {
      await daApp.close();
    }
  });
});
