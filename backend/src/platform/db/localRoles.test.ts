import { describe, expect, it } from 'vitest';
import {
  allowMissingRoles,
  assertLocalRolesTarget,
  isPrivateOrLoopbackHost,
  LocalRolesError,
} from './localRoles.js';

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
      expect(allowMissingRoles(`postgres://u:p@${host}:5432/db`, 'test', {})).toBe(true);
    }
    expect(allowMissingRoles('postgres:///db?host=/var/run/postgresql', 'test', {})).toBe(true);
    expect(allowMissingRoles('postgresql:///db', 'test', {})).toBe(true);
    // L-32-6: a socket path is local; a remote URL host alongside it still refuses (table below).
    expect(allowMissingRoles('postgresql:///db', 'test', { PGHOST: '/var/run/postgresql' })).toBe(
      true,
    );
    expect(allowMissingRoles('postgres://u:p@127.0.0.1/db?host=/tmp', 'test', {})).toBe(true);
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

  /** Every host-ish input must be local: `hostaddr` is the address dialled, so it cannot be masked. */
  it('refuses a remote host, hostaddr or PGHOST even when another input is local', () => {
    const cases: [string, Record<string, string>][] = [
      ['postgres://u:p@127.0.0.1/db?host=db.example.ir', {}],
      ['postgres://u:p@127.0.0.1/db?hostaddr=203.0.113.9', {}],
      ['postgres:///db?host=/tmp&hostaddr=203.0.113.9', {}],
      ['postgres://u:p@db.example.ir/db?host=/tmp', {}],
      ['postgres://u:p@127.0.0.1/db', { PGHOST: 'db.example.ir' }],
      ['postgres://u:p@127.0.0.1/db', { PGHOSTADDR: '203.0.113.9' }],
      ['postgresql:///db', { PGHOST: '10.1.2.3' }],
      // One local entry must not vouch for a remote peer in the same multi-host string.
      ['postgres://u:p@127.0.0.1,db.example.ir:5432/db', {}],
      ['postgres://u:p@localhost,10.0.0.1/db', {}],
      ['postgresql:///db?host=127.0.0.1,db.example.ir', {}],
      ['postgresql:///db?hostaddr=127.0.0.1,203.0.113.9', {}],
      ['postgresql:///db', { PGHOST: '127.0.0.1,remote' }],
    ];
    for (const [url, env] of cases) {
      expect(allowMissingRoles(url, 'test', env), `${url} ${JSON.stringify(env)}`).toBe(false);
    }
  });

  it('accepts the whole 127/8 loopback range but no other private range', () => {
    expect(allowMissingRoles('postgres://u:p@127.5.6.7/db', 'test', {})).toBe(true);
    expect(allowMissingRoles('postgres://u:p@::1/db', 'test', {})).toBe(false); // unbracketed IPv6 is not a valid URL host
    expect(allowMissingRoles('postgres://u:p@[::1]/db', 'test', {})).toBe(true);
    expect(allowMissingRoles('postgres://u:p@128.0.0.1/db', 'test', {})).toBe(false);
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

/**
 * MR1-7 / A-32-2: `restricted` is now simply !allowMissingRoles(...), so the old
 * `restricted && allowMissingRoles(...)` branch is false BY CONSTRUCTION rather than by two host
 * predicates happening to nest. What still needs proving is the case that broke the nesting: a unix
 * socket has hostname '', which isPrivateOrLoopbackHost rejects, yet the bypass must work in test.
 */
describe('MR1-7: a local socket bypasses in test, and production still refuses', () => {
  it('allows the socket in test and refuses it in production', () => {
    for (const url of ['postgresql:///db', 'postgres:///db?host=/tmp']) {
      expect(isPrivateOrLoopbackHost(new URL(url).hostname)).toBe(false);
      expect(allowMissingRoles(url, 'test', {})).toBe(true);
      expect(allowMissingRoles(url, 'production', {})).toBe(false);
      // restricted && allowMissingRoles is a contradiction for every input.
      expect(!allowMissingRoles(url, 'test', {}) && allowMissingRoles(url, 'test', {})).toBe(false);
    }
  });
});
