import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { resolve } from 'node:path';
import { pino } from 'pino';
import pg from 'pg';
import { chromium, type Browser } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp, type App } from '../../src/app.js';
import type { OtpAuthRuntime } from '../../src/modules/identity/application/otpAuth.js';
import { PgRefreshTokenStore } from '../../src/modules/identity/infra/crypto/pgRefreshStore.js';
import { PgSessionStore } from '../../src/modules/identity/infra/session/pgSessionStore.js';
import { FakeSmsProvider } from '../../src/modules/notification/infra/sms/fakeSmsProvider.js';
import { EddsaAccessTokenService, generateEd25519Key } from '../../src/platform/auth/eddsa.js';
import { assertRedisForAuthIssuance } from '../../src/platform/auth/failClosed.js';
import { RedisPgSessionAuthority } from '../../src/platform/auth/sessionAuthority.js';
import { TEST_OTP_HMAC_KEY } from '../../src/platform/config.js';
import { pinoOptions } from '../../src/platform/logger.js';
import { createRedis } from '../../src/platform/redis.js';
import { testConfig } from '../helpers/config.js';
import {
  attachPgTeardownGuard,
  startPostgresWithRoles,
  startRedis,
  type StartedPostgresRoles,
  type StartedTestRedis,
} from '../helpers/containers.js';

const SHOP = 'aa000000-0000-4000-8000-000000000001';
const PRIMARY = 'aa000000-0000-4000-8000-000000000002';
const OTHER = 'aa000000-0000-4000-8000-000000000003';
const OFFER = 'aa000000-0000-4000-8000-000000000004';
const PHONE = '+989120000099';

// Explicit opt-in: never runs in the normal unit/integration project or against real services.
describe('browser: OTP login and distributor catalog search', () => {
  let pgRoles: StartedPostgresRoles;
  let redisBox: StartedTestRedis;
  let owner: pg.Pool;
  let appPool: pg.Pool;
  let identity: pg.Pool;
  let redis: ReturnType<typeof createRedis>;
  let app: App;
  let browser: Browser;
  let vite: ChildProcess;
  let afterRespond: Promise<void> = Promise.resolve();
  const sms = new FakeSmsProvider({ capture: true });
  const clientDir = resolve(import.meta.dirname, '../../../Client-App-FrontEnd');
  const clientUrl = 'http://127.0.0.1:18443';

  beforeAll(async () => {
    pgRoles = await startPostgresWithRoles();
    redisBox = await startRedis();
    owner = new pg.Pool({ connectionString: pgRoles.ownerUrl });
    appPool = new pg.Pool({ connectionString: pgRoles.appUrl });
    identity = new pg.Pool({ connectionString: pgRoles.identityUrl });
    for (const pool of [owner, appPool, identity]) attachPgTeardownGuard(pool);
    await owner.query(
      `INSERT INTO tenancy.distributors (id, name, status, created_at) VALUES ($1, 'Search Primary', 'active', now()), ($2, 'Search Other', 'active', now())`,
      [PRIMARY, OTHER],
    );
    await owner.query(
      `INSERT INTO identity.accounts (id, typ, phone, status, session_version, must_change_password, created_at) VALUES ($1, 'shopkeeper', $2, 'active', 0, false, now())`,
      [SHOP, PHONE],
    );
    await owner.query(
      `INSERT INTO customers.shopkeepers (id, account_id, phone, name, primary_distributor_id, status, created_at) VALUES ($1, $1, $2, 'Search Shop', $3, 'active', now())`,
      [SHOP, PHONE, PRIMARY],
    );
    await owner.query(
      `INSERT INTO catalog.distributor_products (id, distributor_id, name, brand, sku, price_per_case, stock_in_cases, is_published) VALUES ($1, $2, 'Journey Unique Tea', 'Journey Brand', 'JOURNEY-1', 125000, 10, true)`,
      [OFFER, PRIMARY],
    );

    redis = createRedis(redisBox.getConnectionUrl());
    await redis.connect();
    const authority = new RedisPgSessionAuthority(redis, new PgSessionStore(identity));
    const jwt = new EddsaAccessTokenService({
      iss: 'vproject',
      activeKid: 'k1',
      keys: [await generateEd25519Key('k1')],
    });
    const log = pino(pinoOptions({ LOG_LEVEL: 'silent' }));
    const store = new PgRefreshTokenStore(identity, {
      onSidsRevoked: (sids) => authority.deny(sids),
      log,
    });
    const otpAuth: OtpAuthRuntime = {
      identityPool: identity,
      redis,
      jwt,
      authority,
      store,
      sms,
      log,
      pepper: TEST_OTP_HMAC_KEY,
      budget: { hour: 0, day: 0, skipBudget: true },
      runAfterRespond: (fn) => {
        afterRespond = Promise.resolve(fn());
      },
    };
    app = await buildApp({
      config: testConfig(),
      healthChecks: [],
      verifier: jwt,
      sessionAuthority: authority,
      assertIssuance: () => assertRedisForAuthIssuance(redis),
      appDb: appPool,
      otpAuth,
    });
    const backendUrl = await app.listen({ host: '127.0.0.1', port: 0 });
    vite = spawn(
      process.execPath,
      [
        resolve(clientDir, 'node_modules/vite/bin/vite.js'),
        '--host',
        '127.0.0.1',
        '--port',
        '18443',
        '--strictPort',
      ],
      {
        cwd: clientDir,
        env: { ...process.env, VITE_API_MODE: 'http', VITE_DEV_API_TARGET: backendUrl },
        stdio: 'ignore',
      },
    );
    const deadline = Date.now() + 60_000;
    let ready = false;
    while (Date.now() < deadline && !ready) {
      if (vite.exitCode !== null) throw new Error('Vite exited before startup');
      try {
        ready = (await fetch(clientUrl)).status === 200;
      } catch {
        // The server is still starting.
      }
      if (!ready) await new Promise((resolveWait) => setTimeout(resolveWait, 200));
    }
    if (!ready) throw new Error('Vite did not become ready');
    const executablePath = process.env['BROWSER_EXECUTABLE_PATH'];
    browser = await chromium.launch({
      headless: true,
      ...(executablePath ? { executablePath } : {}),
    });
  }, 180_000);

  afterAll(async () => {
    await browser?.close();
    if (vite && vite.exitCode === null) {
      vite.kill('SIGTERM');
      await once(vite, 'exit');
    }
    await app?.close();
    await redis?.quit().catch(() => redis?.disconnect());
    await Promise.all([identity?.end(), appPool?.end(), owner?.end()]);
    await redisBox?.stop();
    await pgRoles?.postgres.stop();
  });

  it('signs in with the real OTP route and displays a real catalog offer', async () => {
    const page = await browser.newPage();
    // Keep diagnostics intentionally limited to test-only front-end failures: never print
    // response bodies, storage, headers, form values, or the captured OTP.
    const failures: string[] = [];
    const remember = (message: string) => {
      if (failures.length < 30) failures.push(message.slice(0, 500));
    };
    const localAssetPath = (url: string) => {
      try {
        const parsed = new URL(url);
        return parsed.origin === clientUrl && !parsed.pathname.startsWith('/v1/')
          ? parsed.pathname
          : null;
      } catch {
        return null;
      }
    };
    page.on('pageerror', (error) => remember(`pageerror: ${error.name}`));
    page.on('requestfailed', (request) => {
      const path = localAssetPath(request.url());
      if (path) remember(`requestfailed: ${path} ${request.failure()?.errorText ?? 'unknown'}`);
    });
    page.on('response', (response) => {
      const path = localAssetPath(response.url());
      if (path && response.status() >= 400) remember(`response: ${path} ${response.status()}`);
    });
    try {
      const navigation = await page.goto(`${clientUrl}/login`);
      expect(navigation?.status()).toBe(200);
      await page.getByPlaceholder('مثلا ۰۹۱۲۳۴۵۶۷۸۹').fill('09120000099');
      const sendResponse = page.waitForResponse(
        (res) => res.url().endsWith('/auth/otp/send') && res.request().method() === 'POST',
      );
      await page.getByRole('button', { name: 'ادامه', exact: true }).click();
      expect((await sendResponse).status()).toBe(200);
      await page.waitForURL('**/otp');
      await expect
        .poll(async () => {
          await afterRespond;
          return sms.outbox.length;
        })
        .toBeGreaterThan(0);
      const code = sms.outbox.at(-1)?.code;
      expect(code).toMatch(/^\d{6}$/);
      await page.getByRole('textbox', { name: 'رقم 1' }).fill(code!);
      await page.getByRole('button', { name: 'تایید شماره موبایل' }).click();
      await page.waitForURL('**/addresses');
      await page.goto(`${clientUrl}/search`);
      const search = page.getByPlaceholder(/جستجو در/);
      await search.waitFor();
      const responsePromise = page.waitForResponse(
        (response) =>
          response.url().includes(`/distributors/${PRIMARY}/catalog`) &&
          response.request().method() === 'GET' &&
          response.status() === 200,
      );
      await search.fill('Unique Tea');
      const response = await responsePromise;
      const body = (await response.json()) as { products: Array<{ id: string; name: string }> };
      expect(body.products).toContainEqual(
        expect.objectContaining({ id: OFFER, name: 'Journey Unique Tea' }),
      );
      await page.getByRole('button', { name: /Journey Unique Tea/ }).waitFor();
      const foreignStatus = await page.evaluate(async (other) => {
        const bundle = JSON.parse(localStorage.getItem('visitor:http:v1') ?? '{}') as {
          accessToken?: string;
        };
        const res = await fetch(`/v1/app/distributors/${other}/catalog`, {
          headers: { Authorization: `Bearer ${bundle.accessToken}` },
        });
        return res.status;
      }, OTHER);
      expect(foreignStatus).toBe(403);
    } catch (error) {
      let state: { path: string; readyState: string; rootChildren: number } | string;
      try {
        state = {
          path: new URL(page.url()).pathname,
          readyState: String(await page.evaluate('document.readyState')),
          rootChildren: await page.locator('#root > *').count(),
        };
      } catch {
        state = 'page state unavailable';
      }
      const message = error instanceof Error ? `${error.name}: ${error.message}` : 'unknown error';
      throw new Error(
        `Browser journey failed: ${message}\nDiagnostics: ${JSON.stringify({ state, failures })}`,
        { cause: error },
      );
    } finally {
      await page.close();
    }
  }, 60_000);
});
