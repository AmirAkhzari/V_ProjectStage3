import { describe, expect, it } from 'vitest';
import { buildApp, type App } from '../../src/app.js';
import type { DriverAuthRuntime } from '../../src/modules/identity/application/driverAuth.js';
import type { PasswordHasher } from '../../src/modules/identity/application/ports.js';
import type { SessionAuthority } from '../../src/platform/auth/sessionAuthority.js';
import { testConfig } from '../helpers/config.js';
import { fakeTenantPool, gucValue } from '../helpers/fakeTenantPool.js';
import { allowAllSessionAuthority } from '../helpers/sessionAuthority.js';

const STAFF_ID = '07000000-0000-4000-8000-0000000000b1';
const DIST_A = '07000000-0000-4000-8000-0000000000d1';
const DIST_B = '07000000-0000-4000-8000-0000000000d2';
const DRIVER_ID = '07000000-0000-4000-8000-0000000000c1';

type Row = Record<string, unknown>;
type InjectResponse = Awaited<ReturnType<App['inject']>>;

function driverRow(overrides: Row = {}): Row {
  return {
    id: DRIVER_ID,
    distributor_id: DIST_A,
    username: 'ali.rezaei',
    name: 'علی رضایی',
    phone: '+989121234567',
    vehicle_type: 'نیسان',
    vehicle_plate: '۲۲ ب ۳۶۵ ایران ۶۸',
    status: 'active',
    created_at: new Date('2026-12-01T08:00:00.000Z'),
    password_updated_at: new Date('2026-12-02T08:00:00.000Z'),
    last_login_at: new Date('2026-12-03T08:00:00.000Z'),
    ...overrides,
  };
}

interface HarnessOptions {
  drivers?: Row[];
  distributorName?: string;
  permissions?: readonly string[];
  role?: 'distributor_admin' | 'super_admin';
  distributorId?: string | null;
  withAppDb?: boolean;
  withDriverAuth?: boolean;
  uniqueConflict?: 'username' | 'phone' | null;
}

async function withApp(
  options: HarnessOptions,
  run: (ctx: {
    app: App;
    inject: (
      method: 'GET' | 'POST' | 'PATCH',
      url: string,
      payload?: unknown,
    ) => Promise<InjectResponse>;
    appQueries: { sql: string; params?: readonly unknown[] | undefined }[];
    idQueries: { sql: string; params?: readonly unknown[] | undefined }[];
    deniedSids: string[];
    hashed: string[];
  }) => Promise<void>,
) {
  const drivers = options.drivers ?? [driverRow()];
  const deniedSids: string[] = [];
  const pendingDenies: string[] = [];
  const hashed: string[] = [];

  const appDb = fakeTenantPool((sql) => {
    if (sql.includes('FROM tenancy.distributors')) {
      return {
        rows:
          options.distributorName === ''
            ? []
            : [{ id: DIST_A, name: options.distributorName ?? 'پخش البرز' }],
      };
    }
    if (sql.includes('FROM delivery.assignments')) {
      return {
        rows: [{ driver_id: DRIVER_ID, total: 4, remaining: 2, awaiting: 1, confirmed: 1 }],
      };
    }
    return { rows: [] };
  });

  const identityPool = fakeTenantPool((sql, params) => {
    if (sql.includes('INSERT INTO identity.accounts')) {
      if (options.uniqueConflict === 'username') {
        throw Object.assign(new Error('duplicate'), {
          code: '23505',
          constraint: 'accounts_username_norm_unique',
        });
      }
      if (options.uniqueConflict === 'phone') {
        throw Object.assign(new Error('duplicate'), {
          code: '23505',
          constraint: 'accounts_phone_unique',
        });
      }
      const created = driverRow({
        id: params?.[0],
        phone: params?.[1],
        username: params?.[2],
        status: params?.[3],
      });
      drivers.push(created);
      return { rows: [] };
    }
    if (sql.includes('INSERT INTO identity.driver_credentials')) {
      const target = drivers.find((d) => d['id'] === params?.[0]);
      if (target) {
        target['distributor_id'] = params?.[1];
        target['name'] = params?.[4];
        target['vehicle_type'] = params?.[5];
        target['vehicle_plate'] = params?.[6];
        target['password_updated_at'] = params?.[7];
      }
      return { rows: [] };
    }
    if (sql.includes('FROM identity.accounts a') && sql.includes('FOR UPDATE OF a, c')) {
      const id = params?.[0];
      const match = drivers.find((d) => d['id'] === id);
      return { rows: match ? [{ ...match }] : [] };
    }
    if (sql.includes('FROM identity.accounts a') && sql.includes('WHERE a.id = $1')) {
      const id = params?.[0];
      const match = drivers.find((d) => d['id'] === id);
      return { rows: match ? [{ ...match }] : [] };
    }
    if (sql.includes('FROM identity.accounts a') && sql.includes("WHERE a.typ = 'driver'")) {
      return { rows: drivers.map((d) => ({ ...d })) };
    }
    if (sql.includes('FROM identity.sessions') && sql.includes('revoked_at IS NULL')) {
      return { rows: [{ sid: 'drv-sid-1', family_id: 'drv-fam-1' }] };
    }
    if (sql.includes('INSERT INTO identity.pending_session_denies')) {
      const raw = params?.[0];
      const sids = Array.isArray(raw) ? (raw as string[]) : typeof raw === 'string' ? [raw] : [];
      for (const s of sids) {
        if (!pendingDenies.includes(s)) pendingDenies.push(s);
      }
      return { rows: [] };
    }
    if (sql.includes('FROM identity.pending_session_denies')) {
      return { rows: pendingDenies.map((sid) => ({ sid })) };
    }
    if (sql.includes('UPDATE identity.pending_session_denies')) {
      pendingDenies.length = 0;
      return { rows: [] };
    }
    if (sql.includes('identity.lookup_account_scope')) {
      return { rows: [{ distributor_id: DIST_A }] };
    }
    if (sql.includes('UPDATE identity.accounts') && sql.includes('SET phone')) {
      const target = drivers.find((d) => d['id'] === params?.[0]);
      if (target) {
        if (params?.[1]) target['phone'] = params[1];
        if (params?.[2]) target['username'] = params[2];
        if (params?.[3]) target['status'] = params[3];
      }
      return { rows: [] };
    }
    if (sql.includes('UPDATE identity.driver_credentials') && sql.includes('vehicle_type')) {
      const target = drivers.find((d) => d['id'] === params?.[0]);
      if (target) {
        if (params?.[1]) target['name'] = params[1];
        if (params?.[2] === true) {
          target['vehicle_type'] = params?.[3];
          target['vehicle_plate'] = params?.[4];
        }
      }
      return { rows: [] };
    }
    return { rows: [] };
  });

  const baseAuthority = allowAllSessionAuthority('staff', {
    accountId: STAFF_ID,
    distributorId: options.distributorId === undefined ? DIST_A : options.distributorId,
    staffRole: options.role ?? 'distributor_admin',
    permissions: options.permissions ?? ['drivers.view', 'drivers.manage'],
  });
  const sessionAuthority: SessionAuthority = {
    ...baseAuthority,
    deny: (sids) => {
      deniedSids.push(...sids);
      return Promise.resolve();
    },
  };

  const hasher: PasswordHasher = {
    hash: (plain) => {
      hashed.push(plain);
      return Promise.resolve(`$argon2id$mock$${plain}`);
    },
    verify: () => Promise.resolve(true),
  };

  const basePool = identityPool.pool;
  const identityPoolWithQuery = {
    connect: () => basePool.connect(),
    query: (sql: string, params?: readonly unknown[]) =>
      basePool
        .connect()
        .then((c) =>
          (
            c as unknown as { query: (s: string, p?: readonly unknown[]) => Promise<unknown> }
          ).query(sql, params),
        ),
  };

  const driverAuth =
    options.withDriverAuth === false
      ? undefined
      : ({
          identityPool: identityPoolWithQuery,
          hasher,
          authority: sessionAuthority,
          log: { error: () => undefined },
          breachedPassword: (pw: string) => pw === 'breached1234',
        } as unknown as DriverAuthRuntime);

  const app = await buildApp({
    config: testConfig(),
    healthChecks: [],
    verifier: {
      verify: () => Promise.resolve({ sub: STAFF_ID, typ: 'staff', sid: 'sid-drv', sv: 0 }),
    },
    sessionAuthority,
    ...(options.withAppDb === false ? {} : { appDb: appDb.pool }),
    ...(driverAuth ? { driverAuth } : {}),
  });

  const inject = (method: 'GET' | 'POST' | 'PATCH', url: string, payload?: unknown) =>
    app.inject({
      method,
      url,
      headers: {
        authorization: 'Bearer tok',
        ...(payload !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(payload !== undefined ? { payload: payload as Record<string, unknown> } : {}),
    });

  try {
    await run({
      app,
      inject,
      appQueries: appDb.queries,
      idQueries: identityPool.queries,
      deniedSids,
      hashed,
    });
  } finally {
    await app.close();
  }
}

describe('B61/B62 GET /v1/admin/drivers', () => {
  it('lists drivers with distributorName, today stats, and no-store', async () => {
    await withApp({}, async ({ inject, idQueries }) => {
      const res = await inject('GET', `/v1/admin/drivers?active=true&distributorId=${DIST_A}`);
      expect(res.statusCode).toBe(200);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.json()).toEqual([
        {
          id: DRIVER_ID,
          distributorId: DIST_A,
          username: 'ali.rezaei',
          name: 'علی رضایی',
          phone: '+989121234567',
          vehicle: { type: 'نیسان', plate: '۲۲ ب ۳۶۵ ایران ۶۸' },
          active: true,
          createdAt: '2026-12-01T08:00:00.000Z',
          lastLoginAt: '2026-12-03T08:00:00.000Z',
          passwordUpdatedAt: '2026-12-02T08:00:00.000Z',
          distributorName: 'پخش البرز',
          today: { total: 4, remaining: 2, awaiting: 1, confirmed: 1 },
        },
      ]);
      expect(gucValue(idQueries, 'app.distributor_id')).toBe(DIST_A);
    });
  });

  it('rejects bad query filters with 400 and enforces drivers.view / missing pools', async () => {
    await withApp({}, async ({ inject }) => {
      expect((await inject('GET', '/v1/admin/drivers?active=maybe')).statusCode).toBe(400);
      expect((await inject('GET', '/v1/admin/drivers?distributorId=bad')).statusCode).toBe(400);
    });
    await withApp({ permissions: ['orders.view'] }, async ({ inject }) => {
      expect((await inject('GET', '/v1/admin/drivers')).statusCode).toBe(403);
    });
    await withApp({ withAppDb: false }, async ({ inject }) => {
      expect((await inject('GET', '/v1/admin/drivers')).statusCode).toBe(503);
    });
  });

  it('B62 returns 404 for unknown/non-UUID driver and 200 for own driver', async () => {
    await withApp({}, async ({ inject }) => {
      expect((await inject('GET', `/v1/admin/drivers/${DRIVER_ID}`)).statusCode).toBe(200);
      expect(
        (await inject('GET', '/v1/admin/drivers/07000000-0000-4000-8000-00000000ffff')).statusCode,
      ).toBe(404);
      expect((await inject('GET', '/v1/admin/drivers/not-a-uuid')).statusCode).toBe(404);
    });
  });
});

describe('B63 POST /v1/admin/drivers', () => {
  it('creates a driver with normalized phone, hashed password, and audit', async () => {
    await withApp({ drivers: [] }, async ({ inject, hashed, idQueries }) => {
      const res = await inject('POST', '/v1/admin/drivers', {
        distributorId: DIST_A,
        name: 'رضا محمدی',
        username: 'Reza.Mohammadi',
        phone: '09123334455',
        vehicle: { type: 'وانت', plate: '۱۱ الف ۲۲۲ ایران ۱۱' },
        active: true,
        password: 'StrongPass99!',
      });
      expect(res.statusCode).toBe(200);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.json()).toMatchObject({
        distributorId: DIST_A,
        username: 'reza.mohammadi',
        name: 'رضا محمدی',
        phone: '+989123334455',
        vehicle: { type: 'وانت', plate: '۱۱ الف ۲۲۲ ایران ۱۱' },
        active: true,
      });
      expect(hashed).toEqual(['StrongPass99!']);
      expect(idQueries.some((q) => q.sql.includes("'driver_created'"))).toBe(true);
    });
  });

  it('rejects foreign distributorId for DA (403) and enforces password/username rules', async () => {
    await withApp({ drivers: [] }, async ({ inject }) => {
      const foreign = await inject('POST', '/v1/admin/drivers', {
        distributorId: DIST_B,
        name: 'رضا محمدی',
        username: 'reza.m',
        phone: '09123334455',
        vehicle: null,
        active: true,
        password: 'StrongPass99!',
      });
      expect(foreign.statusCode).toBe(403);

      const shortPw = await inject('POST', '/v1/admin/drivers', {
        distributorId: DIST_A,
        name: 'رضا محمدی',
        username: 'reza.m',
        phone: '09123334455',
        vehicle: null,
        active: true,
        password: 'short',
      });
      expect(shortPw.statusCode).toBe(422);
      expect(shortPw.json()).toMatchObject({ error: { code: 'PASSWORD_TOO_SHORT' } });

      const breached = await inject('POST', '/v1/admin/drivers', {
        distributorId: DIST_A,
        name: 'رضا محمدی',
        username: 'reza.m',
        phone: '09123334455',
        vehicle: null,
        active: true,
        password: 'breached1234',
      });
      expect(breached.statusCode).toBe(422);
      expect(breached.json()).toMatchObject({ error: { code: 'PASSWORD_BREACHED' } });

      const badUsername = await inject('POST', '/v1/admin/drivers', {
        distributorId: DIST_A,
        name: 'رضا محمدی',
        username: '1bad',
        phone: '09123334455',
        vehicle: null,
        active: true,
        password: 'StrongPass99!',
      });
      expect(badUsername.statusCode).toBe(400);
      expect(badUsername.json()).toMatchObject({ error: { code: 'USERNAME_INVALID' } });
    });

    await withApp({ drivers: [], uniqueConflict: 'username' }, async ({ inject }) => {
      const taken = await inject('POST', '/v1/admin/drivers', {
        distributorId: DIST_A,
        name: 'رضا محمدی',
        username: 'reza.m',
        phone: '09123334455',
        vehicle: null,
        active: true,
        password: 'StrongPass99!',
      });
      expect(taken.statusCode).toBe(409);
      expect(taken.json()).toMatchObject({ error: { code: 'USERNAME_TAKEN' } });
    });

    await withApp({ drivers: [], role: 'super_admin', distributorId: null }, async ({ inject }) => {
      const missingDist = await inject('POST', '/v1/admin/drivers', {
        name: 'رضا محمدی',
        username: 'reza.m',
        phone: '09123334455',
        vehicle: null,
        active: true,
        password: 'StrongPass99!',
      });
      expect(missingDist.statusCode).toBe(400);
    });
  });
});

describe('B64 PATCH /v1/admin/drivers/{id} and B65 POST /v1/admin/drivers/{id}/password', () => {
  it('B64 edits profile and deactivation revokes sessions & denies live authority', async () => {
    await withApp({}, async ({ inject, deniedSids, idQueries }) => {
      const res = await inject('PATCH', `/v1/admin/drivers/${DRIVER_ID}`, {
        active: false,
      });
      expect(res.statusCode).toBe(200);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.json()).toMatchObject({ id: DRIVER_ID, active: false });
      expect(deniedSids).toEqual(['drv-sid-1']);
      expect(idQueries.some((q) => q.params?.includes('driver_deactivated'))).toBe(true);
    });
  });

  it('B65 resets driver password, sets must_change_password, revokes sessions, and audits', async () => {
    await withApp({}, async ({ inject, deniedSids, hashed, idQueries }) => {
      const res = await inject('POST', `/v1/admin/drivers/${DRIVER_ID}/password`, {
        password: 'NewDriverPass88!',
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ passwordUpdatedAt: expect.any(String) });
      expect(hashed).toEqual(['NewDriverPass88!']);
      expect(deniedSids).toEqual(['drv-sid-1']);
      expect(idQueries.some((q) => q.sql.includes('must_change_password = true'))).toBe(true);
      expect(idQueries.some((q) => q.sql.includes("'driver_password_reset'"))).toBe(true);
    });

    await withApp({}, async ({ inject }) => {
      const shortRes = await inject('POST', `/v1/admin/drivers/${DRIVER_ID}/password`, {
        password: '1234567',
      });
      expect(shortRes.statusCode).toBe(422);
      expect(shortRes.json()).toMatchObject({ error: { code: 'PASSWORD_TOO_SHORT' } });
    });

    await withApp({ permissions: ['drivers.view'] }, async ({ inject }) => {
      const denied = await inject('POST', `/v1/admin/drivers/${DRIVER_ID}/password`, {
        password: 'NewDriverPass88!',
      });
      expect(denied.statusCode).toBe(403);
    });
  });
});
