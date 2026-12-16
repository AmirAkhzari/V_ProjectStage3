import { describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app.js';
import {
  DEFAULT_DEV_CORS_ORIGINS,
  parseCorsAllowedOrigins,
  resolveCorsAllowedOrigins,
} from '../../src/platform/http/cors.js';
import { productionApiConfig, testConfig } from '../helpers/config.js';

describe('CORS allowlist and preflight handling', () => {
  it('parses valid comma-separated origins and rejects wildcards, paths, or invalid URLs', () => {
    expect(parseCorsAllowedOrigins(undefined)).toEqual([]);
    expect(parseCorsAllowedOrigins('')).toEqual([]);
    expect(
      parseCorsAllowedOrigins(' https://app.example.ir , https://admin.example.ir:8443/ '),
    ).toEqual(['https://app.example.ir', 'https://admin.example.ir:8443']);

    expect(parseCorsAllowedOrigins('*')).toBeNull();
    expect(parseCorsAllowedOrigins('https://app.example.ir/v1')).toBeNull();
    expect(parseCorsAllowedOrigins('https://app.example.ir?x=1')).toBeNull();
    expect(parseCorsAllowedOrigins('ftp://app.example.ir')).toBeNull();
    expect(parseCorsAllowedOrigins('not-a-url')).toBeNull();
  });

  it('defaults to local frontend origins outside production and fails closed in production', () => {
    const dev = resolveCorsAllowedOrigins(undefined, 'development');
    for (const origin of DEFAULT_DEV_CORS_ORIGINS) {
      expect(dev.has(origin)).toBe(true);
    }
    expect(resolveCorsAllowedOrigins(undefined, 'production').size).toBe(0);
    expect(() => productionApiConfig({ CORS_ALLOWED_ORIGINS: '*' })).toThrow(
      /CORS_ALLOWED_ORIGINS/,
    );
  });

  it('answers preflight OPTIONS cleanly for allowed SPA origins and omits headers for disallowed origins', async () => {
    const app = await buildApp({
      config: testConfig({
        CORS_ALLOWED_ORIGINS: 'https://client.example.ir,https://admin.example.ir',
      }),
      healthChecks: [],
    });
    try {
      const preflight = await app.inject({
        method: 'OPTIONS',
        url: '/v1/admin/deliveries',
        headers: {
          origin: 'https://admin.example.ir',
          'access-control-request-method': 'POST',
          'access-control-request-headers':
            'Authorization, Content-Type, Idempotency-Key, X-Scope-Distributor',
        },
      });
      expect(preflight.statusCode).toBe(204);
      expect(preflight.headers['access-control-allow-origin']).toBe('https://admin.example.ir');
      expect(preflight.headers['access-control-allow-headers']).toContain('X-Scope-Distributor');
      expect(preflight.headers['access-control-allow-headers']).toContain('Idempotency-Key');
      expect(preflight.headers['vary']).toContain('Origin');

      const deniedPreflight = await app.inject({
        method: 'OPTIONS',
        url: '/v1/admin/deliveries',
        headers: {
          origin: 'https://evil.example.ir',
          'access-control-request-method': 'POST',
        },
      });
      expect(deniedPreflight.statusCode).toBe(204);
      expect(deniedPreflight.headers['access-control-allow-origin']).toBeUndefined();

      const allowedGet = await app.inject({
        method: 'GET',
        url: '/health',
        headers: { origin: 'https://client.example.ir' },
      });
      expect(allowedGet.statusCode).toBe(200);
      expect(allowedGet.headers['access-control-allow-origin']).toBe('https://client.example.ir');
      expect(allowedGet.headers['access-control-expose-headers']).toContain('Retry-After');
    } finally {
      await app.close();
    }
  });
});
