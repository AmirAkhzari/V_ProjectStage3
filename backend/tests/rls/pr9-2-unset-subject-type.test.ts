import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import {
  attachPgTeardownGuard,
  startPostgresWithRoles,
  type StartedPostgresRoles,
} from '../helpers/containers.js';

/** PR9-2: with app.subject_type truly unset (raw vproject_app connection, never withTenant/as()), every shop write fails closed. The row is SELECTed in the same tx first, so a 0-row UPDATE cannot be a false pass. */
const T1 = '0a000000-0000-4000-8000-000000000021';
const T2 = '0a000000-0000-4000-8000-000000000022';
const SK_CHOSEN = '0b000000-0000-4000-8000-000000000021';
const SK_EMPTY = '0b000000-0000-4000-8000-000000000022';

describe('PR9-2 shopkeepers guard with app.subject_type unset', () => {
  let deps: StartedPostgresRoles;
  let ownerPool: pg.Pool;
  let appPool: pg.Pool;

  const rawTx = async <T>(
    shopkeeperId: string,
    subjectType: string | undefined,
    fn: (client: pg.Client) => Promise<T>,
  ): Promise<T> => {
    // L-23-1: an "unset" subject_type must not depend on which pooled backend served us or on test
    // order (a prior set_config leaves the placeholder defined). Use a fresh connection and prove
    // the GUC is NULL inside the same transaction, before the denied write.
    const unset = subjectType === undefined;
    const pooled = unset ? null : await appPool.connect();
    const client = pooled ?? new pg.Client({ connectionString: deps.appUrl });
    if (!pooled) await client.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SELECT set_config('app.shopkeeper_id', $1, true)`, [shopkeeperId]);
      if (subjectType !== undefined) {
        await client.query(`SELECT set_config('app.subject_type', $1, true)`, [subjectType]);
      } else {
        const check = await client.query<{ unset: boolean }>(
          `SELECT current_setting('app.subject_type', true) IS NULL AS unset`,
        );
        expect(check.rows[0]).toEqual({ unset: true });
      }
      return await fn(client);
    } finally {
      await client.query('ROLLBACK').catch(() => {});
      if (pooled) pooled.release();
      else await client.end();
    }
  };

  const expectCode = (run: Promise<unknown>, code: string) =>
    expect(run).rejects.toMatchObject({ code });

  const visibleThenDenied = async (
    shopkeeperId: string,
    subjectType: string | undefined,
    sql: string,
    params: unknown[],
  ): Promise<void> => {
    await rawTx(shopkeeperId, subjectType, async (client) => {
      const seen = await client.query<{ id: string }>(
        `SELECT id::text AS id FROM customers.shopkeepers WHERE id = $1`,
        [shopkeeperId],
      );
      expect(seen.rows, `row not visible for ${shopkeeperId}`).toEqual([{ id: shopkeeperId }]);
      await expectCode(client.query(sql, params), '42501');
    });
  };

  beforeAll(async () => {
    deps = await startPostgresWithRoles();
    ownerPool = new pg.Pool({ connectionString: deps.ownerUrl });
    appPool = new pg.Pool({ connectionString: deps.appUrl });
    attachPgTeardownGuard(ownerPool);
    attachPgTeardownGuard(appPool);
    await ownerPool.query(
      `INSERT INTO customers.shopkeepers
         (id, account_id, phone, name, primary_distributor_id, status, created_at)
       VALUES ($1, gen_random_uuid(), '09120000221a', 'فروشگاه با نماینده', $3, 'active', now()),
              ($2, gen_random_uuid(), '09120000221b', 'فروشگاه بدون نماینده', NULL, 'active', now())`,
      [SK_CHOSEN, SK_EMPTY, T1],
    );
  }, 120_000);

  afterAll(async () => {
    await appPool?.end();
    await ownerPool?.end();
    await deps?.postgres.stop();
  });

  it('leaves app.subject_type truly unset and app.is_platform not true', async () => {
    await rawTx(SK_CHOSEN, undefined, async (client) => {
      await expectCode(client.query(`SELECT current_setting('app.subject_type', false)`), '42704');
    });
    await rawTx(SK_CHOSEN, undefined, async (client) => {
      const settings = await client.query<{
        subject_type: string | null;
        is_platform: string | null;
      }>(
        `SELECT current_setting('app.subject_type', true) AS subject_type,
                current_setting('app.is_platform', true) AS is_platform`,
      );
      expect(settings.rows[0]?.subject_type ?? '').toBe('');
      expect(settings.rows[0]?.is_platform).not.toBe('true');
    });
  });

  it('rejects status and chosen-primary writes when subject_type is unset', async () => {
    await visibleThenDenied(
      SK_CHOSEN,
      undefined,
      `UPDATE customers.shopkeepers SET status = 'blocked' WHERE id = $1`,
      [SK_CHOSEN],
    );
    await visibleThenDenied(
      SK_CHOSEN,
      undefined,
      `UPDATE customers.shopkeepers SET primary_distributor_id = $2 WHERE id = $1`,
      [SK_CHOSEN, T2],
    );
  });

  it('rejects the first-choice write from NULL when subject_type is unset', async () => {
    await visibleThenDenied(
      SK_EMPTY,
      undefined,
      `UPDATE customers.shopkeepers SET primary_distributor_id = $2 WHERE id = $1`,
      [SK_EMPTY, T2],
    );
  });

  it('rejects all three writes when subject_type is the empty string', async () => {
    await visibleThenDenied(
      SK_CHOSEN,
      '',
      `UPDATE customers.shopkeepers SET status = 'blocked' WHERE id = $1`,
      [SK_CHOSEN],
    );
    await visibleThenDenied(
      SK_CHOSEN,
      '',
      `UPDATE customers.shopkeepers SET primary_distributor_id = $2 WHERE id = $1`,
      [SK_CHOSEN, T2],
    );
    await visibleThenDenied(
      SK_EMPTY,
      '',
      `UPDATE customers.shopkeepers SET primary_distributor_id = $2 WHERE id = $1`,
      [SK_EMPTY, T2],
    );
  });
});
