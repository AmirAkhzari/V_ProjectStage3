import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp, type App } from '../../src/app.js';
import { parseCorsOrigins } from '../../src/platform/http/cors.js';
import { testConfig } from '../helpers/config.js';

const ADMIN = 'https://admin.example.ir';
const CLIENT = 'https://client.example.ir';
const DRIVER = 'https://driver.example.ir';
const STRANGER = 'https://evil.example.com';

describe('parseCorsOrigins', () => {
  it('returns no origins when unset or blank', () => {
    expect(parseCorsOrigins(undefined)).toEqual([]);
    expect(parseCorsOrigins('   ')).toEqual([]);
  });

  it('accepts a comma list of exact origins, trimming whitespace', () => {
    expect(parseCorsOrigins(` ${ADMIN}, ${CLIENT} ,${DRIVER}`)).toEqual([ADMIN, CLIENT, DRIVER]);
    expect(parseCorsOrigins('http://localhost:5173')).toEqual(['http://localhost:5173']);
  });

  it('refuses wildcards, paths, trailing slashes, and non-URLs', () => {
    expect(() => parseCorsOrigins('*')).toThrow(/"\*" is not allowed/);
    expect(() => parseCorsOrigins(`${ADMIN}/app`)).toThrow(/bare origin/);
    expect(() => parseCorsOrigins(`${ADMIN}/`)).toThrow(/bare origin/);
    expect(() => parseCorsOrigins('admin.example.ir')).toThrow(/not a URL/);
  });
});

describe('CORS on the built app', () => {
  let app: App;

  beforeAll(async () => {
    app = await buildApp({
      config: testConfig({ CORS_ALLOWED_ORIGINS: `${ADMIN},${CLIENT}` }),
      healthChecks: [],
    });
  });

  afterAll(async () => {
    await app.close();
  });

  it('echoes a listed origin on a normal response', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/health',
      headers: { origin: ADMIN },
    });
    expect(res.headers['access-control-allow-origin']).toBe(ADMIN);
    expect(res.headers['vary']).toBe('Origin');
  });

  it('answers a preflight from a listed origin before routing', async () => {
    const res = await app.inject({
      method: 'OPTIONS',
      url: '/v1/driver/deliveries/abc/verification',
      headers: {
        origin: CLIENT,
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'authorization,content-type,idempotency-key',
      },
    });
    expect(res.statusCode).toBe(204);
    expect(res.headers['access-control-allow-origin']).toBe(CLIENT);
    expect(res.headers['access-control-expose-headers']).toBe('Retry-After');
    expect(res.headers['access-control-allow-methods']).toContain('POST');
    expect(res.headers['access-control-allow-headers']).toContain('idempotency-key');
    expect(res.headers['access-control-allow-headers']).toContain('authorization');
    expect(res.headers['access-control-allow-headers']).toContain('x-scope-distributor');
    expect(res.headers['access-control-max-age']).toBe('600');
  });

  it('gives an unlisted origin no CORS headers, on a normal request or a preflight', async () => {
    const plain = await app.inject({
      method: 'GET',
      url: '/health',
      headers: { origin: STRANGER },
    });
    expect(plain.statusCode).toBe(200);
    expect(plain.headers['access-control-allow-origin']).toBeUndefined();

    const preflight = await app.inject({
      method: 'OPTIONS',
      url: '/v1/driver/today',
      headers: { origin: STRANGER, 'access-control-request-method': 'GET' },
    });
    expect(preflight.statusCode).not.toBe(204);
    expect(preflight.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('sends no CORS headers for requests without an Origin (server-to-server)', async () => {
    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
  });
});

describe('CORS disabled when CORS_ALLOWED_ORIGINS is unset', () => {
  it('adds no CORS headers at all', async () => {
    const app = await buildApp({ config: testConfig(), healthChecks: [] });
    try {
      const res = await app.inject({ method: 'GET', url: '/health', headers: { origin: ADMIN } });
      expect(res.headers['access-control-allow-origin']).toBeUndefined();
    } finally {
      await app.close();
    }
  });
});
