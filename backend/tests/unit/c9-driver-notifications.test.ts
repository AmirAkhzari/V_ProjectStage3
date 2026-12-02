import { describe, expect, it } from 'vitest';
import { buildApp, type App } from '../../src/app.js';
import { testConfig } from '../helpers/config.js';
import { fakeTenantPool, gucValue } from '../helpers/fakeTenantPool.js';
import { allowAllSessionAuthority } from '../helpers/sessionAuthority.js';

const ACCOUNT_ID = '01000000-0000-4000-8000-0000000000c9';
const SID = '01000000-0000-4000-8000-0000000000e9';
const NOTIFICATION_ID = '01000000-0000-4000-8000-0000000000f9';

type Row = Record<string, unknown>;
type InjectResponse = Awaited<ReturnType<App['inject']>>;

const rows: Row[] = [
  {
    id: NOTIFICATION_ID,
    kind: 'task_assigned',
    title: 'مسیر جدید',
    body: 'دو توقف به مسیر امروز اضافه شد',
    delivery_id: null,
    created_at: new Date('2026-11-24T08:00:00.000Z'),
    read_at: null,
  },
];

interface HarnessOptions {
  typ?: 'driver' | 'staff';
  rows?: Row[];
  updated?: number;
  withAppDb?: boolean;
}

async function withApp(
  options: HarnessOptions,
  run: (context: {
    pool: ReturnType<typeof fakeTenantPool>;
    list: () => Promise<InjectResponse>;
    read: (payload?: object) => Promise<InjectResponse>;
  }) => Promise<void>,
) {
  const typ = options.typ ?? 'driver';
  const pool = fakeTenantPool((sql) => {
    if (sql.includes('SELECT id, kind, title')) return { rows: options.rows ?? rows };
    if (sql.includes('UPDATE notification.driver_notifications')) {
      return { rows: [], rowCount: options.updated ?? 2 };
    }
    return { rows: [] };
  });
  const built = await buildApp({
    config: testConfig(),
    healthChecks: [],
    verifier: {
      verify: () => Promise.resolve({ sub: ACCOUNT_ID, typ, sid: SID, sv: 0 }),
    },
    sessionAuthority: allowAllSessionAuthority(typ, {
      accountId: ACCOUNT_ID,
      distributorId: '01000000-0000-4000-8000-0000000000d9',
    }),
    ...(options.withAppDb === false ? {} : { appDb: pool.pool }),
  });
  const list = () =>
    built.inject({
      method: 'GET',
      url: '/v1/driver/notifications',
      headers: { authorization: 'Bearer tok' },
    });
  const read = (payload?: object) =>
    built.inject({
      method: 'POST',
      url: '/v1/driver/notifications/read',
      headers: { authorization: 'Bearer tok' },
      ...(payload === undefined ? {} : { payload }),
    });
  try {
    await run({ pool, list, read });
  } finally {
    await built.close();
  }
}

describe('C9 GET /v1/driver/notifications', () => {
  it('lists the driver rows as ISO timestamps with no-store and a bounded limit', async () => {
    await withApp({}, async ({ pool, list }) => {
      const response = await list();
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json()).toEqual([
        {
          id: NOTIFICATION_ID,
          kind: 'task_assigned',
          title: 'مسیر جدید',
          body: 'دو توقف به مسیر امروز اضافه شد',
          deliveryId: null,
          createdAt: '2026-11-24T08:00:00.000Z',
          readAt: null,
        },
      ]);
      expect(response.headers['cache-control']).toBe('no-store');
      expect(gucValue(pool.queries, 'app.driver_id')).toBe(ACCOUNT_ID);
      const select = pool.queries.find((query) => query.sql.includes('SELECT id, kind, title'));
      expect(select?.params).toEqual([50]);
    });
  });

  it('returns an empty array and requires a driver token', async () => {
    await withApp({ rows: [] }, async ({ list }) => {
      const response = await list();
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual([]);
    });
    await withApp({ typ: 'staff' }, async ({ list }) => {
      const response = await list();
      expect(response.statusCode).toBe(401);
      expect(response.json()).toMatchObject({ error: { code: 'TOKEN_TYPE_MISMATCH' } });
    });
    await withApp({ withAppDb: false }, async ({ list }) => {
      const response = await list();
      expect(response.statusCode).toBe(503);
      expect(response.json()).toMatchObject({ error: { code: 'SERVICE_UNAVAILABLE' } });
    });
  });
});

describe('C10 POST /v1/driver/notifications/read', () => {
  it('treats a missing body and {ids: null} as every unread row', async () => {
    await withApp({}, async ({ pool, read }) => {
      const missing = await read();
      expect(missing.statusCode, missing.body).toBe(200);
      expect(missing.json()).toEqual({ updated: 2 });
      const explicit = await read({ ids: null });
      expect(explicit.json()).toEqual({ updated: 2 });
      const updates = pool.queries.filter((query) =>
        query.sql.includes('UPDATE notification.driver_notifications'),
      );
      expect(updates.map((query) => query.params?.[0])).toEqual([null, null]);
    });
  });

  it('passes an id list through and accepts an empty list as zero updates', async () => {
    await withApp({ updated: 1 }, async ({ pool, read }) => {
      const response = await read({ ids: [NOTIFICATION_ID] });
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json()).toEqual({ updated: 1 });
      const update = pool.queries.find((query) =>
        query.sql.includes('UPDATE notification.driver_notifications'),
      );
      expect(update?.params?.[0]).toEqual([NOTIFICATION_ID]);
    });
    await withApp({ updated: 0 }, async ({ read }) => {
      const response = await read({ ids: [] });
      expect(response.json()).toEqual({ updated: 0 });
    });
  });

  it('rejects a malformed id or an extra key with 400 before the update', async () => {
    await withApp({}, async ({ pool, read }) => {
      for (const payload of [{ ids: ['not-a-uuid'] }, { ids: null, driverId: ACCOUNT_ID }]) {
        const response = await read(payload);
        expect(response.statusCode).toBe(400);
        expect(response.json()).toMatchObject({ error: { code: 'VALIDATION_FAILED' } });
      }
      expect(
        pool.queries.some((query) =>
          query.sql.includes('UPDATE notification.driver_notifications'),
        ),
      ).toBe(false);
    });
  });
});
