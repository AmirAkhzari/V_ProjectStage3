import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { withTenant } from '../../src/platform/db/tenant.js';
import { PgIdempotencyStore } from '../../src/platform/http/idempotencyPg.js';
import type { IdempotencyClaim } from '../../src/platform/http/idempotency.js';
import {
  attachPgTeardownGuard,
  startPostgresWithRoles,
  type StartedPostgresRoles,
} from '../helpers/containers.js';

/**
 * C8 race: a driver submits a delivery code with one Idempotency-Key, many times at once.
 *
 * Production runs `PgIdempotencyStore.claim` inside the driver's own tenant transaction (0028 binds
 * the row to `C8:<driver_id>`). Each claim here is a separate transaction on its own connection, so
 * the INSERT … ON CONFLICT race is real. The in-memory store is a test seam and is not used.
 */

const DRIVER_A = '07000000-0000-4000-8000-0000000003a1';
const DRIVER_B = '07000000-0000-4000-8000-0000000003b1';
const CONCURRENCY = 40;

const scopeOf = (driverId: string): string => `C8:${driverId}`;

describe('C8 idempotent claim under concurrency (Postgres, app role, 0028 policy)', () => {
  let deps: StartedPostgresRoles;
  let appPool: pg.Pool;
  let ownerPool: pg.Pool;
  let store: PgIdempotencyStore;

  beforeAll(async () => {
    deps = await startPostgresWithRoles();
    // Enough connections that the concurrent claims really overlap (the default pool is 10).
    appPool = new pg.Pool({ connectionString: deps.appUrl, max: CONCURRENCY });
    ownerPool = new pg.Pool({ connectionString: deps.ownerUrl, max: 4 });
    attachPgTeardownGuard(appPool);
    attachPgTeardownGuard(ownerPool);
    store = new PgIdempotencyStore(appPool);
  });

  afterAll(async () => {
    await appPool?.end();
    await ownerPool?.end();
  });

  /** One claim in its own driver tenant transaction, exactly as submitDeliveryCode does it. */
  function claimAs(driverId: string, key: string, hash: string): Promise<IdempotencyClaim> {
    return withTenant(appPool, { subjectType: 'driver', driverId }, (tx) =>
      store.claim(scopeOf(driverId), driverId, key, hash, tx.client),
    );
  }

  /** Releases all claims at once, so the INSERTs really race. */
  function startTogether<T>(
    n: number,
    fn: (i: number) => Promise<T>,
  ): Promise<PromiseSettledResult<T>[]> {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const runs = Array.from({ length: n }, (_, i) => gate.then(() => fn(i)));
    release();
    return Promise.allSettled(runs);
  }

  function fulfilled<T>(results: PromiseSettledResult<T>[]): T[] {
    return results.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []));
  }

  it('lets exactly one of many simultaneous first claims through; every other one sees in_progress', async () => {
    const key = 'race-first-claim-0001';
    const results = await startTogether(CONCURRENCY, () => claimAs(DRIVER_A, key, 'hash-A'));

    expect(results.filter((r) => r.status === 'rejected')).toEqual([]);
    const claims = fulfilled(results);
    expect(claims.filter((c) => c.status === 'claimed')).toHaveLength(1);
    expect(claims.filter((c) => c.status === 'in_progress')).toHaveLength(CONCURRENCY - 1);

    const rows = await ownerPool.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM platform.idempotency_keys WHERE scope = $1 AND key = $2`,
      [scopeOf(DRIVER_A), key],
    );
    expect(rows.rows[0]?.n).toBe('1');
  });

  it('after completion, every concurrent retry replays the stored response and nobody re-claims', async () => {
    const key = 'race-replay-0002';
    const first = await claimAs(DRIVER_A, key, 'hash-R');
    expect(first.status).toBe('claimed');

    const record = {
      requestHash: 'hash-R',
      statusCode: 200,
      response: { outcome: 'verified', n: 1 },
    };
    await withTenant(appPool, { subjectType: 'driver', driverId: DRIVER_A }, (tx) =>
      store.complete(scopeOf(DRIVER_A), DRIVER_A, key, record, tx.client),
    );

    const results = await startTogether(CONCURRENCY, () => claimAs(DRIVER_A, key, 'hash-R'));
    const claims = fulfilled(results);
    expect(claims).toHaveLength(CONCURRENCY);
    expect(claims.filter((c) => c.status === 'claimed')).toHaveLength(0);
    for (const c of claims) {
      expect(c).toEqual({ status: 'completed', record });
    }
  });

  it('a different body hash under the same key cannot start a second execution while one is in flight', async () => {
    const key = 'race-mixed-hash-0003';
    const results = await startTogether(CONCURRENCY, (i) =>
      claimAs(DRIVER_A, key, i % 2 === 0 ? 'hash-X' : 'hash-Y'),
    );
    const claims = fulfilled(results);
    expect(claims).toHaveLength(CONCURRENCY);
    expect(claims.filter((c) => c.status === 'claimed')).toHaveLength(1);
  });

  it('a stale in-progress row is taken over by exactly one of many simultaneous claimers', async () => {
    const key = 'race-takeover-0004';
    expect((await claimAs(DRIVER_A, key, 'hash-T')).status).toBe('claimed');

    // Simulate a crashed request: age the in-progress row past the 30 s takeover window.
    await ownerPool.query(
      `UPDATE platform.idempotency_keys SET created_at = now() - interval '60 seconds'
        WHERE scope = $1 AND key = $2`,
      [scopeOf(DRIVER_A), key],
    );

    const results = await startTogether(CONCURRENCY, () => claimAs(DRIVER_A, key, 'hash-T2'));
    const claims = fulfilled(results);
    expect(claims).toHaveLength(CONCURRENCY);
    expect(claims.filter((c) => c.status === 'claimed')).toHaveLength(1);
  });

  it('a driver cannot claim or replay a key under another driver scope (0028 policy)', async () => {
    const key = 'race-cross-driver-0005';
    expect((await claimAs(DRIVER_A, key, 'hash-C')).status).toBe('claimed');

    // Driver B's tenant tries to read/claim A's scope and subject. RLS must refuse, not return A's row.
    await expect(
      withTenant(appPool, { subjectType: 'driver', driverId: DRIVER_B }, (tx) =>
        store.claim(scopeOf(DRIVER_A), DRIVER_A, key, 'hash-C', tx.client),
      ),
    ).rejects.toThrow();
  });
});
