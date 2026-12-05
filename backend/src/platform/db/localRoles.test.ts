import { describe, expect, it } from 'vitest';
import { allowMissingRoles, assertLocalRolesTarget, LocalRolesError } from './localRoles.js';

describe('assertLocalRolesTarget', () => {
  it('allows loopback outside production', () => {
    expect(() =>
      assertLocalRolesTarget('postgres://u:p@127.0.0.1:5432/db', 'development'),
    ).not.toThrow();
    expect(() => assertLocalRolesTarget('postgres://u:p@localhost:5432/db', 'test')).not.toThrow();
  });

  it('allows Testcontainers private hosts in test', () => {
    expect(() => assertLocalRolesTarget('postgres://u:p@172.17.0.2:5432/db', 'test')).not.toThrow();
  });

  it('hard-fails in production even on localhost', () => {
    expect(() => assertLocalRolesTarget('postgres://u:p@127.0.0.1:5432/db', 'production')).toThrow(
      LocalRolesError,
    );
  });

  it('hard-fails a remote host in development', () => {
    expect(() =>
      assertLocalRolesTarget('postgres://u:p@db.example.ir:5432/db', 'development'),
    ).toThrow(LocalRolesError);
  });
});

describe('allowMissingRoles', () => {
  it('is true only in NODE_ENV=test on loopback or a unix socket (MR1-2)', () => {
    for (const host of ['127.0.0.1', 'localhost', '[::1]']) {
      expect(allowMissingRoles(`postgres://u:p@${host}:5432/db`, 'test')).toBe(true);
    }
    expect(allowMissingRoles('postgres:///db?host=/var/run/postgresql', 'test')).toBe(true);
    expect(allowMissingRoles('postgresql:///db', 'test')).toBe(true);
  });

  /** MR1-2: these hosts were accepted via isPrivateOrLoopbackHost; a bridge IP is now refused. */
  it('is false for a docker-bridge IP or testcontainers.internal even in test', () => {
    expect(allowMissingRoles('postgres://u:p@172.17.0.2:5432/db', 'test')).toBe(false);
    expect(allowMissingRoles('postgres://u:p@host.testcontainers.internal:5432/db', 'test')).toBe(
      false,
    );
    expect(allowMissingRoles('postgres://u:p@10.1.2.3:5432/db', 'test')).toBe(false);
    expect(allowMissingRoles('postgres://u:p@192.168.1.10:5432/db', 'test')).toBe(false);
  });

  /** The parameter defaults to process.env.NODE_ENV, so unset must be exercised through the env. */
  it('is false when NODE_ENV is unset, empty or staging, even on loopback', () => {
    const url = 'postgres://u:p@127.0.0.1:5432/db';
    const saved = process.env['NODE_ENV'];
    try {
      delete process.env['NODE_ENV'];
      expect(allowMissingRoles(url)).toBe(false);
      for (const env of ['', 'staging', 'production', 'development']) {
        process.env['NODE_ENV'] = env;
        expect(allowMissingRoles(url), `NODE_ENV=${JSON.stringify(env)}`).toBe(false);
      }
    } finally {
      if (saved === undefined) delete process.env['NODE_ENV'];
      else process.env['NODE_ENV'] = saved;
    }
  });

  it('resolves ?host= before the URL host, so a remote override is refused', () => {
    expect(allowMissingRoles('postgres://u:p@127.0.0.1/db?host=db.example.ir', 'test')).toBe(false);
    expect(allowMissingRoles('postgres://u:p@db.example.ir/db?host=/tmp', 'test')).toBe(true);
  });

  it('is false in development even on loopback or private IPs', () => {
    expect(allowMissingRoles('postgres://u:p@127.0.0.1:5432/db', 'development')).toBe(false);
    expect(allowMissingRoles('postgres://u:p@172.17.0.2:5432/db', 'development')).toBe(false);
    expect(allowMissingRoles('postgres://u:p@192.168.1.10:5432/db', 'development')).toBe(false);
  });

  it('is false in production even on loopback', () => {
    expect(allowMissingRoles('postgres://u:p@127.0.0.1:5432/db', 'production')).toBe(false);
  });

  it('is false for a remote host even in test', () => {
    expect(allowMissingRoles('postgres://u:p@db.example.ir:5432/db', 'test')).toBe(false);
  });
});
