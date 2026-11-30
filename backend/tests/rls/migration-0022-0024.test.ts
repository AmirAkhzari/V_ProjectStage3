import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { MIGRATIONS_FOLDER } from '../../src/platform/db/migrate.js';
import { withTenant } from '../../src/platform/db/tenant.js';
import {
  attachPgTeardownGuard,
  startPostgresWithRolesThrough,
  type StartedPostgresRoles,
} from '../helpers/containers.js';

/** PR1b up-test: real 0022 cluster, owner-seeded rows, then 0023 once and 0024 twice (re-runnable). Neither migration is modified. */
const T1 = '0a000000-0000-4000-8000-000000000001';
const SK_CHOSEN = '0b000000-0000-4000-8000-000000000001';
const SK_EMPTY = '0b000000-0000-4000-8000-000000000002';
const SUB = '0c000000-0000-4000-8000-000000000001';
const PAY = '0d000000-0000-4000-8000-000000000001';
const B27_SUBJECT = 'staff-migration-0023';
const B83_SUBJECT = 'driver-migration-0023';
const B27_KEY = 'b27-stored-key-0023-0001';
const B83_KEY = 'b83-stored-key-0023-0001';
const B27_BODY = { id: T1, name: 'پخش مهاجرت', status: 'active' };
const B83_BODY = { driverId: '0e000000-0000-4000-8000-000000000001', wasLocked: true };

const migrationSql = (file: string): string => readFileSync(join(MIGRATIONS_FOLDER, file), 'utf8');

describe('FIX PR1b migration 0022 -> 0024 with existing rows', () => {
  let deps: StartedPostgresRoles;
  let ownerPool: pg.Pool;
  let appPool: pg.Pool;
  let identityPool: pg.Pool;

  const counts = async (): Promise<Record<string, number>> => {
    const result = await ownerPool.query<{
      shopkeepers: string;
      subscriptions: string;
      payments: string;
      idempotency_keys: string;
    }>(
      `SELECT
         (SELECT count(*) FROM customers.shopkeepers)::text AS shopkeepers,
         (SELECT count(*) FROM membership.subscriptions)::text AS subscriptions,
         (SELECT count(*) FROM payment.payments)::text AS payments,
         (SELECT count(*) FROM platform.idempotency_keys)::text AS idempotency_keys`,
    );
    const row = result.rows[0] as unknown as Record<string, string>;
    return Object.fromEntries(Object.entries(row).map(([k, v]) => [k, Number(v)]));
  };

  const blobs = async (): Promise<{ scope: string; response: string }[]> =>
    (
      await ownerPool.query<{ scope: string; response: string }>(
        `SELECT scope, response::text AS response FROM platform.idempotency_keys
          ORDER BY scope, subject_id, key`,
      )
    ).rows;

  beforeAll(async () => {
    deps = await startPostgresWithRolesThrough('0022_s12_a15_payments');
    ownerPool = new pg.Pool({ connectionString: deps.ownerUrl });
    appPool = new pg.Pool({ connectionString: deps.appUrl });
    identityPool = new pg.Pool({ connectionString: deps.identityUrl });
    for (const pool of [ownerPool, appPool, identityPool]) attachPgTeardownGuard(pool);
    await ownerPool.query(
      `INSERT INTO customers.shopkeepers
         (id, account_id, phone, name, primary_distributor_id, status, created_at)
       VALUES ($1, gen_random_uuid(), '09120000220a', 'فروشگاه انتخاب‌شده', $3, 'active', now()),
              ($2, gen_random_uuid(), '09120000220b', 'فروشگاه بدون نماینده', NULL, 'active', now())`,
      [SK_CHOSEN, SK_EMPTY, T1],
    );
    await ownerPool.query(
      `INSERT INTO membership.subscriptions
         (id, shopkeeper_id, plan, amount, starts_at, expires_at, created_at)
       VALUES ($1, $2, 'pro', 1490000, now(), now() + interval '30 days', now())`,
      [SUB, SK_CHOSEN],
    );
    await ownerPool.query(
      `INSERT INTO payment.payments
         (id, shopkeeper_id, kind, amount, status, provider, idempotency_key,
          authority, redirect_url, paid_at, created_at, updated_at)
       VALUES ($1, $2, 'subscription', 1490000, 'pending', 'mock', 'migration-0023-payment-01',
               NULL, NULL, NULL, now(), now())`,
      [PAY, SK_CHOSEN],
    );
    await ownerPool.query(
      `INSERT INTO platform.idempotency_keys
         (scope, subject_id, key, request_hash, response, status_code, created_at)
       VALUES ('B27:' || $1, $2, $3, 'hash-b27', $4, 200, now()),
              ('B83:driver', $5, $6, 'hash-b83', $7, 200, now())`,
      [
        T1,
        B27_SUBJECT,
        B27_KEY,
        JSON.stringify(B27_BODY),
        B83_SUBJECT,
        B83_KEY,
        JSON.stringify(B83_BODY),
      ],
    );
  }, 180_000);

  afterAll(async () => {
    for (const pool of [identityPool, appPool, ownerPool]) await pool?.end();
    await deps?.postgres.stop();
  });

  it('keeps rows and stored bodies, turns FORCE RLS on, and narrows the app grants', async () => {
    const countsBefore = await counts();
    const blobsBefore = await blobs();
    const forceBefore = await ownerPool.query<{ relforcerowsecurity: boolean }>(
      `SELECT relforcerowsecurity FROM pg_class WHERE oid = 'platform.idempotency_keys'::regclass`,
    );
    expect(forceBefore.rows[0]).toEqual({ relforcerowsecurity: false });
    expect(countsBefore).toEqual({
      shopkeepers: 2,
      subscriptions: 1,
      payments: 1,
      idempotency_keys: 2,
    });

    await ownerPool.query(migrationSql('0023_fix_pr1_containment.sql'));

    expect(await counts()).toEqual(countsBefore);
    expect(await blobs()).toEqual(blobsBefore);
    const forceAfter = await ownerPool.query<{ relforcerowsecurity: boolean }>(
      `SELECT relforcerowsecurity FROM pg_class WHERE oid = 'platform.idempotency_keys'::regclass`,
    );
    expect(forceAfter.rows[0]).toEqual({ relforcerowsecurity: true });

    // 0022's app self-grants are gone: no INSERT on payments/subscriptions, and payments UPDATE is
    // only the three columns A15's dormant writer set.
    const inserts = await ownerPool.query<{ table: string; insert: boolean }>(
      `SELECT t AS table, has_table_privilege('vproject_app', t, 'INSERT') AS insert
         FROM unnest(ARRAY['payment.payments', 'membership.subscriptions']) t
        ORDER BY t`,
    );
    expect(inserts.rows).toEqual([
      { table: 'membership.subscriptions', insert: false },
      { table: 'payment.payments', insert: false },
    ]);
    const paymentColumns = await ownerPool.query<{ column_name: string; allowed: boolean }>(
      `SELECT column_name, has_column_privilege('vproject_app', 'payment.payments', column_name, 'UPDATE') AS allowed
         FROM information_schema.columns
        WHERE table_schema = 'payment' AND table_name = 'payments'
        ORDER BY column_name`,
    );
    expect(paymentColumns.rows.filter((row) => row.allowed).map((row) => row.column_name)).toEqual([
      'authority',
      'redirect_url',
      'updated_at',
    ]);
  });

  const replayB27 = async (): Promise<void> => {
    const appRow = (distributorId: string | undefined, platform: boolean) =>
      withTenant(
        appPool,
        {
          subjectType: 'staff',
          ...(distributorId !== undefined ? { distributorId } : {}),
          ...(platform ? { isPlatform: true } : {}),
        },
        async (tx) => {
          await tx.client.query(`SELECT set_config('app.subject_id', $1, true)`, [B27_SUBJECT]);
          const result = await tx.client.query<{ response: unknown }>(
            `SELECT response FROM platform.idempotency_keys
              WHERE scope = $1 AND subject_id = $2 AND key = $3`,
            [`B27:${T1}`, B27_SUBJECT, B27_KEY],
          );
          return result.rows;
        },
      );

    expect(await appRow(T1, false)).toEqual([{ response: B27_BODY }]);
    expect(await appRow(undefined, true)).toEqual([{ response: B27_BODY }]);
  };

  const replayB83 = async (): Promise<void> => {
    const driverRow = await withTenant(identityPool, { subjectType: 'staff' }, async (tx) => {
      await tx.client.query(`SELECT set_config('app.subject_id', $1, true)`, [B83_SUBJECT]);
      const result = await tx.client.query<{ response: unknown }>(
        `SELECT response FROM platform.idempotency_keys
          WHERE scope = 'B83:driver' AND subject_id = $1 AND key = $2`,
        [B83_SUBJECT, B83_KEY],
      );
      return result.rows;
    });
    expect(driverRow).toEqual([{ response: B83_BODY }]);
  };

  it('still replays both stored keys under the runtime roles after 0023', async () => {
    await replayB27();
    await replayB83();
  });

  it('re-applies 0024 and keeps rows, blobs, one trigger, and both replays', async () => {
    const countsBefore = await counts();
    const blobsBefore = await blobs();

    await ownerPool.query(migrationSql('0024_fix_guard_fail_closed.sql'));
    await ownerPool.query(migrationSql('0024_fix_guard_fail_closed.sql'));

    expect(await counts()).toEqual(countsBefore);
    expect(await blobs()).toEqual(blobsBefore);
    const triggerCount = await ownerPool.query<{ count: string }>(
      `SELECT count(*)::text AS count
         FROM pg_trigger t
         JOIN pg_class c ON c.oid = t.tgrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'customers' AND c.relname = 'shopkeepers'
          AND t.tgname = 'shopkeepers_guard_self_write' AND NOT t.tgisinternal`,
    );
    expect(triggerCount.rows[0]?.count).toBe('1');

    await replayB27();
    await replayB83();
  });
});
