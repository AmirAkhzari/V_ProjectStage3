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
    ];
    for (const [url, env] of cases) {
      expect(allowMissingRoles(url, 'test', env), `${url} ${JSON.stringify(env)}`).toBe(false);
    }
  });

  it('accepts socket paths but still refuses a remote URL host alongside them (L-32-6)', () => {
    expect(allowMissingRoles('postgres://u:p@db.example.ir/db?host=/tmp', 'test', {})).toBe(false);
    expect(allowMissingRoles('postgresql:///db', 'test', { PGHOST: '/var/run/postgresql' })).toBe(
      true,
    );
    expect(allowMissingRoles('postgres://u:p@127.0.0.1/db?host=/tmp', 'test', {})).toBe(true);
  });

  /** One local entry must not vouch for a remote peer in the same connection string. */
  it('refuses multi-host connection strings', () => {
    for (const url of [
      'postgres://u:p@127.0.0.1,db.example.ir:5432/db',
      'postgres://u:p@localhost,10.0.0.1/db',
      'postgresql:///db?host=127.0.0.1,db.example.ir',
      'postgresql:///db?hostaddr=127.0.0.1,203.0.113.9',
    ]) {
      expect(allowMissingRoles(url, 'test', {}), url).toBe(false);
    }
    expect(allowMissingRoles('postgresql:///db', 'test', { PGHOST: '127.0.0.1,remote' })).toBe(
      false,
    );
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
 * MR1-7: the removed branch was `restricted && allowMissingRoles(...)`, with restricted =
 * production || !isPrivateOrLoopbackHost(host). allowMissingRoles used to delegate to that same
 * predicate, so true implied restricted false — unreachable for EVERY host, i.e. dead, not untested
 * (first block). MR1-2 then admitted unix sockets, whose hostname '' the predicate rejects, so the
 * predicates are no longer nested and the old branch would wrongly refuse a local socket in test.
 * Removing it keeps that target working; production is still refused (second block).
 */
describe('MR1-7: the removed restricted && allowMissingRoles branch is unreachable', () => {
  it('is false for every nodeEnv x host combination', () => {
    const envs = [undefined, '', 'test', 'development', 'staging', 'production'];
    const hosts = [
      '127.0.0.1',
      '127.9.9.9',
      'localhost',
      '[::1]',
      '172.17.0.2',
      '10.1.2.3',
      '192.168.1.10',
      'host.testcontainers.internal',
      'db.example.ir',
    ];
    for (const nodeEnv of envs) {
      for (const host of hosts) {
        const url = `postgres://u:p@${host}:5432/db`;
        const restricted = nodeEnv === 'production' || !isPrivateOrLoopbackHost(host);
        expect(restricted && allowMissingRoles(url, nodeEnv, {}), `${nodeEnv} @ ${host}`).toBe(
          false,
        );
      }
    }
    for (const url of ['postgresql:///db', 'postgres:///db?host=/tmp']) {
      // A socket hostname is '' — not private, so `restricted` is true, yet the bypass is allowed
      // in test. The old branch would have thrown here; it is gone, and production still refuses.
      expect(isPrivateOrLoopbackHost(new URL(url).hostname)).toBe(false);
      expect(allowMissingRoles(url, 'test', {})).toBe(true);
      expect(allowMissingRoles(url, 'production', {})).toBe(false);
    }
  });
});
