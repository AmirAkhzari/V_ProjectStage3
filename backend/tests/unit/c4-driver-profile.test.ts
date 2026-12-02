import { describe, expect, it } from 'vitest';
import { buildApp, type App } from '../../src/app.js';
import type { DriverAuthRuntime } from '../../src/modules/identity/application/driverAuth.js';
import { testConfig } from '../helpers/config.js';
import { fakeTenantPool, gucValue } from '../helpers/fakeTenantPool.js';
import { allowAllSessionAuthority } from '../helpers/sessionAuthority.js';

const ACCOUNT_ID = '01000000-0000-4000-8000-0000000000c4';
const SID = '01000000-0000-4000-8000-0000000000e4';
const DIST = '01000000-0000-4000-8000-0000000000d4';

type Row = Record<string, unknown>;
type InjectResponse = Awaited<ReturnType<App['inject']>>;

const driverRow: Row = {
  id: ACCOUNT_ID,
  username: 'drv-c4',
  phone: '+989120000004',
  distributor_id: DIST,
};

interface HarnessOptions {
  typ?: 'driver' | 'staff' | 'shopkeeper';
  driverRows?: Row[];
  distributorRows?: Row[];
  distributorId?: string | null;
  withAppDb?: boolean;
  withoutRuntime?: boolean;
}

async function withApp(
  options: HarnessOptions,
  run: (context: {
    identity: ReturnType<typeof fakeTenantPool>;
    app: ReturnType<typeof fakeTenantPool>;
    me: () => Promise<InjectResponse>;
  }) => Promise<void>,
) {
  const typ = options.typ ?? 'driver';
  const identity = fakeTenantPool((sql) => ({
    rows: sql.includes('identity.accounts') ? (options.driverRows ?? [driverRow]) : [],
  }));
  const appPool = fakeTenantPool((sql) => ({
    rows: sql.includes('tenancy.distributors')
      ? (options.distributorRows ?? [{ name: 'پخش الف' }])
      : [],
  }));
  const built = await buildApp({
    config: testConfig(),
    healthChecks: [],
    verifier: {
      verify: () => Promise.resolve({ sub: ACCOUNT_ID, typ, sid: SID, sv: 0 }),
    },
    sessionAuthority: allowAllSessionAuthority(typ, {
      accountId: ACCOUNT_ID,
      distributorId: options.distributorId === undefined ? DIST : options.distributorId,
    }),
    ...(options.withoutRuntime
      ? {}
      : { driverAuth: { identityPool: identity.pool } as unknown as DriverAuthRuntime }),
    ...(options.withAppDb === false ? {} : { appDb: appPool.pool }),
  });
  const me = () =>
    built.inject({
      method: 'GET',
      url: '/v1/driver/me',
      headers: { authorization: 'Bearer tok' },
    });
  try {
    await run({ identity, app: appPool, me });
  } finally {
    await built.close();
  }
}

describe('C4 GET /v1/driver/me', () => {
  it('returns the strict profile with the tenant name and no-store', async () => {
    await withApp({}, async ({ me }) => {
      const response = await me();
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json()).toEqual({
        id: ACCOUNT_ID,
        username: 'drv-c4',
        name: null,
        phone: '+989120000004',
        distributorId: DIST,
        distributorName: 'پخش الف',
        distributorPhone: null,
        vehicle: null,
      });
      expect(response.headers['cache-control']).toBe('no-store');
    });
  });

  it('scopes both reads to the session driver and distributor, never to the request', async () => {
    await withApp({}, async ({ identity, app, me }) => {
      const response = await me();
      expect(response.statusCode).toBe(200);
      expect(gucValue(identity.queries, 'app.driver_id')).toBe(ACCOUNT_ID);
      expect(gucValue(identity.queries, 'app.distributor_id')).toBe(DIST);
      expect(gucValue(app.queries, 'app.distributor_id')).toBe(DIST);
      const select = identity.queries.find((query) => query.sql.includes('identity.accounts'));
      expect(select?.params).toEqual([ACCOUNT_ID]);
    });
  });

  it('is 404 when the credential row is missing and 404 without a session distributor', async () => {
    await withApp({ driverRows: [] }, async ({ app, me }) => {
      const response = await me();
      expect(response.statusCode).toBe(404);
      expect(response.json()).toMatchObject({ error: { code: 'NOT_FOUND' } });
      expect(response.headers['cache-control']).toBe('no-store');
      // The distributor read is skipped once the driver row is absent.
      expect(app.queries.some((query) => query.sql.includes('tenancy.distributors'))).toBe(false);
    });
    await withApp({ distributorId: null }, async ({ me }) => {
      const response = await me();
      expect(response.statusCode).toBe(404);
    });
  });

  it('keeps distributorName null when the row is invisible or the app pool is absent', async () => {
    await withApp({ distributorRows: [] }, async ({ me }) => {
      expect((await me()).json()).toMatchObject({ distributorName: null });
    });
    await withApp({ withAppDb: false }, async ({ me }) => {
      const response = await me();
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ distributorName: null });
    });
  });

  it('requires a driver token and fails closed without the identity pool', async () => {
    await withApp({ typ: 'staff' }, async ({ me }) => {
      const response = await me();
      expect(response.statusCode).toBe(401);
      expect(response.json()).toMatchObject({ error: { code: 'TOKEN_TYPE_MISMATCH' } });
    });
    await withApp({ withoutRuntime: true }, async ({ me }) => {
      const response = await me();
      expect(response.statusCode).toBe(503);
      expect(response.json()).toMatchObject({ error: { code: 'SERVICE_UNAVAILABLE' } });
    });
  });
});
