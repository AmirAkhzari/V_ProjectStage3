import { describe, expect, it } from 'vitest';
import { buildApp, type App } from '../../src/app.js';
import type { DriverAuthRuntime } from '../../src/modules/identity/application/driverAuth.js';
import type { SessionAuthority } from '../../src/platform/auth/sessionAuthority.js';
import { testConfig } from '../helpers/config.js';
import { allowAllSessionAuthority } from '../helpers/sessionAuthority.js';

const ACCOUNT_ID = '01000000-0000-4000-8000-0000000000c3';
const SID = '01000000-0000-4000-8000-0000000000e3';

type Seen = { sid: string; typ: string };
type LogoutSid = (sid: string, expectedTyp: string) => Promise<{ revoked: boolean }>;
type InjectResponse = Awaited<ReturnType<App['inject']>>;

interface HarnessOptions {
  typ?: 'driver' | 'staff' | 'shopkeeper';
  logoutSid?: LogoutSid;
  mustChangePassword?: boolean;
  revoked?: boolean;
  withoutRuntime?: boolean;
}

interface Context {
  seen: Seen[];
  logout: (payload?: object, authorization?: string | null) => Promise<InjectResponse>;
}

/** Builds the app for one case and always closes it, so no case leaks a listener into another. */
async function withApp(options: HarnessOptions, run: (context: Context) => Promise<void>) {
  const seen: Seen[] = [];
  const typ = options.typ ?? 'driver';
  const logoutSid: LogoutSid =
    options.logoutSid ??
    ((sid, expectedTyp) => {
      seen.push({ sid, typ: expectedTyp });
      return Promise.resolve({ revoked: true });
    });
  const authority: SessionAuthority = options.revoked
    ? {
        ...allowAllSessionAuthority(typ, { accountId: ACCOUNT_ID }),
        check: () => Promise.resolve({ status: 'revoked', reason: 'logout' }),
      }
    : allowAllSessionAuthority(typ, {
        accountId: ACCOUNT_ID,
        mustChangePassword: options.mustChangePassword ?? false,
        distributorId: '01000000-0000-4000-8000-0000000000d1',
      });
  const app = await buildApp({
    config: testConfig(),
    healthChecks: [],
    verifier: {
      verify: () => Promise.resolve({ sub: ACCOUNT_ID, typ, sid: SID, sv: 0 }),
    },
    sessionAuthority: authority,
    ...(options.withoutRuntime
      ? {}
      : {
          driverAuth: {
            store: { logoutSid },
            clock: () => new Date(),
          } as unknown as DriverAuthRuntime,
        }),
  });
  const logout = (payload?: object, authorization: string | null = 'Bearer tok') =>
    app.inject({
      method: 'POST',
      url: '/v1/driver/auth/logout',
      ...(authorization === null ? {} : { headers: { authorization } }),
      ...(payload === undefined ? {} : { payload }),
    });
  try {
    await run({ seen, logout });
  } finally {
    await app.close();
  }
}

describe('C3 POST /v1/driver/auth/logout', () => {
  it('answers the contract LogoutResponse and revokes by the token sid, not the body', async () => {
    await withApp({}, async ({ seen, logout }) => {
      const first = await logout();
      expect(first.statusCode, first.body).toBe(200);
      expect(first.json()).toEqual({ status: 'ok' });
      const empty = await logout({});
      expect(empty.statusCode, empty.body).toBe(200);
      expect(seen).toEqual([
        { sid: SID, typ: 'driver' },
        { sid: SID, typ: 'driver' },
      ]);
    });
  });

  it('rejects any body field with 422 before the store', async () => {
    await withApp({}, async ({ seen, logout }) => {
      const rejected = await logout({ refreshToken: 'x'.repeat(43) });
      expect(rejected.statusCode).toBe(422);
      expect(rejected.json()).toMatchObject({ error: { code: 'VALIDATION_FAILED' } });
      expect(seen).toHaveLength(0);
    });
  });

  it('requires a driver token: no token, staff and shopkeeper never revoke', async () => {
    await withApp({}, async ({ seen, logout }) => {
      const anonymous = await logout(undefined, null);
      expect(anonymous.statusCode).toBe(401);
      expect(anonymous.json()).toMatchObject({ error: { code: 'UNAUTHENTICATED' } });
      expect(seen).toHaveLength(0);
    });
    for (const typ of ['staff', 'shopkeeper'] as const) {
      await withApp({ typ }, async ({ seen, logout }) => {
        const response = await logout();
        expect(response.statusCode, response.body).toBe(401);
        expect(response.json()).toMatchObject({ error: { code: 'TOKEN_TYPE_MISMATCH' } });
        expect(seen).toHaveLength(0);
      });
    }
  });

  it('P3-6d: a must-change driver is 403 PASSWORD_CHANGE_REQUIRED on C3', async () => {
    await withApp({ mustChangePassword: true }, async ({ seen, logout }) => {
      const response = await logout();
      expect(response.statusCode).toBe(403);
      expect(response.json()).toMatchObject({ error: { code: 'PASSWORD_CHANGE_REQUIRED' } });
      expect(seen).toHaveLength(0);
    });
  });

  it('a revoked session is 401 SESSION_REVOKED', async () => {
    await withApp({ revoked: true }, async ({ logout }) => {
      const response = await logout();
      expect(response.statusCode).toBe(401);
      expect(response.json()).toMatchObject({ error: { code: 'SESSION_REVOKED' } });
    });
  });

  it('maps a missing runtime or a store fault to 503 and keeps other faults internal', async () => {
    await withApp({ withoutRuntime: true }, async ({ logout }) => {
      const response = await logout();
      expect(response.statusCode).toBe(503);
      expect(response.json()).toMatchObject({ error: { code: 'SERVICE_UNAVAILABLE' } });
    });
    const lock = Object.assign(new Error('lock'), { code: '55P03' });
    await withApp({ logoutSid: () => Promise.reject(lock) }, async ({ logout }) => {
      const response = await logout();
      expect(response.statusCode).toBe(503);
    });
    const down = Object.assign(new Error('down'), { code: 'ECONNREFUSED' });
    await withApp({ logoutSid: () => Promise.reject(down) }, async ({ logout }) => {
      const response = await logout();
      expect(response.statusCode).toBe(503);
    });
    await withApp({ logoutSid: () => Promise.reject(new Error('boom')) }, async ({ logout }) => {
      const response = await logout();
      expect(response.statusCode).toBe(500);
      expect(response.json()).toMatchObject({ error: { code: 'INTERNAL' } });
    });
  });
});
