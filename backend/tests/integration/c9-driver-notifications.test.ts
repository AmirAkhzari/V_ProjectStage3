import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { buildApp, type App } from '../../src/app.js';
import type { AccessTokenVerifier } from '../../src/platform/auth/jwt.js';
import type {
  SessionAuthority,
  SessionSnapshot,
} from '../../src/platform/auth/sessionAuthority.js';
import { withTenant } from '../../src/platform/db/tenant.js';
import { testConfig } from '../helpers/config.js';
import {
  attachPgTeardownGuard,
  startPostgresWithRoles,
  type StartedPostgresRoles,
} from '../helpers/containers.js';

const DRIVER_A = '05000000-0000-4000-8000-0000000000a1';
const DRIVER_B = '05000000-0000-4000-8000-0000000000b1';
const DIST_A = '05000000-0000-4000-8000-0000000000d1';
const DIST_B = '05000000-0000-4000-8000-0000000000d2';

const NOTE_A_OLD = '06000000-0000-4000-8000-0000000000a1';
const NOTE_A_NEW = '06000000-0000-4000-8000-0000000000a2';
const NOTE_A_READ = '06000000-0000-4000-8000-0000000000a3';
const NOTE_B = '06000000-0000-4000-8000-0000000000b1';

interface Principal {
  sid: string;
  accountId: string;
  distributorId: string;
}

const PRINCIPALS = new Map<string, Principal>([
  ['tok-a', { sid: 'sid-a', accountId: DRIVER_A, distributorId: DIST_A }],
  ['tok-b', { sid: 'sid-b', accountId: DRIVER_B, distributorId: DIST_B }],
]);

const verifier: AccessTokenVerifier = {
  verify: (token) => {
    const principal = PRINCIPALS.get(token);
    if (!principal) return Promise.reject(new Error('unknown token'));
    return Promise.resolve({
      sub: principal.accountId,
      typ: 'driver',
      sid: principal.sid,
      sv: 0,
    });
  },
};

function snapshotOf(principal: Principal): SessionSnapshot {
  return {
    sid: principal.sid,
    accountId: principal.accountId,
    typ: 'driver',
    familyId: `family-${principal.sid}`,
    sessionVersion: 0,
    accountStatus: 'active',
    revokedAt: null,
    distributorId: principal.distributorId,
    staffRole: null,
    permissions: [],
    mustChangePassword: false,
  };
}

const authority: SessionAuthority = {
  hasPgFallback: true,
  check: (sid) => {
    const principal = [...PRINCIPALS.values()].find((row) => row.sid === sid);
    if (!principal) return Promise.resolve({ status: 'unknown' });
    return Promise.resolve({ status: 'active', row: snapshotOf(principal) });
  },
  rememberLive: () => Promise.resolve(),
  deny: () => Promise.resolve(),
  invalidateLive: () => Promise.resolve(),
  breakerState: () => 'closed',
  pgFallbackTotal: () => 0,
  pgLookupsFor: () => 0,
};

describe('C9/C10 driver notifications (real RLS)', () => {
  let pgRoles: StartedPostgresRoles;
  let ownerPool: pg.Pool;
  let appPool: pg.Pool;
  let app: App;

  beforeAll(async () => {
    pgRoles = await startPostgresWithRoles();
    ownerPool = new pg.Pool({ connectionString: pgRoles.ownerUrl });
    appPool = new pg.Pool({ connectionString: pgRoles.appUrl });
    attachPgTeardownGuard(ownerPool);
    attachPgTeardownGuard(appPool);
    await ownerPool.query(
      `INSERT INTO tenancy.distributors (id, name, status, created_at) VALUES
         ($1, 'پخش الف', 'active', now()),
         ($2, 'پخش ب', 'active', now())`,
      [DIST_A, DIST_B],
    );
    await ownerPool.query(
      `INSERT INTO notification.driver_notifications
         (id, driver_id, kind, title, body, delivery_id, created_at, read_at) VALUES
         ($1, $5, 'task_assigned', 'مسیر جدید', 'دو توقف', NULL, now() - interval '2 hours', NULL),
         ($2, $5, 'route_updated', 'ترتیب مسیر', 'ترتیب عوض شد', NULL, now() - interval '1 hour', NULL),
         ($3, $5, 'instruction', 'یادداشت', 'یادداشت پخش', NULL, now() - interval '3 hours', now()),
         ($4, $6, 'task_assigned', 'کار راننده ب', 'بدنه', NULL, now(), NULL)`,
      [NOTE_A_OLD, NOTE_A_NEW, NOTE_A_READ, NOTE_B, DRIVER_A, DRIVER_B],
    );
    app = await buildApp({
      config: testConfig(),
      healthChecks: [],
      verifier,
      sessionAuthority: authority,
      appDb: appPool,
    });
  }, 180_000);

  afterAll(async () => {
    await app.close();
    await ownerPool.end();
    await appPool.end();
    await pgRoles.postgres.stop();
  });

  const list = (token: string) =>
    app.inject({
      method: 'GET',
      url: '/v1/driver/notifications',
      headers: { authorization: `Bearer ${token}` },
    });
  const read = (token: string, payload?: object) =>
    app.inject({
      method: 'POST',
      url: '/v1/driver/notifications/read',
      headers: { authorization: `Bearer ${token}` },
      ...(payload === undefined ? {} : { payload }),
    });
  const unread = async (id: string) =>
    (
      await ownerPool.query<{ read_at: Date | null }>(
        `SELECT read_at FROM notification.driver_notifications WHERE id = $1`,
        [id],
      )
    ).rows[0]?.read_at ?? null;

  it('lists only the token driver rows, newest first, with no-store', async () => {
    const response = await list('tok-a');
    expect(response.statusCode, response.body).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    const body = response.json() as { id: string; readAt: string | null }[];
    expect(body.map((row) => row.id)).toEqual([NOTE_A_NEW, NOTE_A_OLD, NOTE_A_READ]);
    expect(body[2]?.readAt).toEqual(expect.any(String));
    expect(body[0]?.readAt).toBeNull();
    const other = await list('tok-b').then((r) => r.json() as { id: string }[]);
    expect(other.map((row) => row.id)).toEqual([NOTE_B]);
  });

  it('marks every unread row of the token driver only', async () => {
    const response = await read('tok-a');
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toEqual({ updated: 2 });
    expect(await unread(NOTE_A_NEW)).not.toBeNull();
    expect(await unread(NOTE_A_OLD)).not.toBeNull();
    expect(await unread(NOTE_B)).toBeNull();
  });

  it('cannot mark another driver row by id', async () => {
    const response = await read('tok-b', { ids: [NOTE_A_OLD, NOTE_B] });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toEqual({ updated: 1 });
    expect(await unread(NOTE_B)).not.toBeNull();
  });

  it('keeps the app role read-and-stamp only', async () => {
    await expect(
      withTenant(appPool, { subjectType: 'driver', driverId: DRIVER_A }, async (tx) => {
        await tx.client.query(
          `UPDATE notification.driver_notifications SET title = 'tamper' WHERE id = $1`,
          [NOTE_A_NEW],
        );
      }),
    ).rejects.toThrow(/permission denied/i);
    await expect(
      withTenant(appPool, { subjectType: 'driver', driverId: DRIVER_A }, async (tx) => {
        await tx.client.query(
          `INSERT INTO notification.driver_notifications (id, driver_id, kind, title, body, created_at)
           VALUES ($1, $2, 'instruction', 't', 'b', now())`,
          [randomUUID(), DRIVER_A],
        );
      }),
    ).rejects.toThrow(/permission denied/i);
    const untouched = await ownerPool.query<{ title: string }>(
      `SELECT title FROM notification.driver_notifications WHERE id = $1`,
      [NOTE_A_NEW],
    );
    expect(untouched.rows[0]?.title).toBe('ترتیب مسیر');
  });
});
