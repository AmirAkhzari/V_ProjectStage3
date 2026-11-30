import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import {
  attachPgTeardownGuard,
  startPostgresWithRoles,
  type StartedPostgresRoles,
} from '../helpers/containers.js';

/** L-9-5: 0024 idempotency policies fail closed for real roles: SELECT empty, UPDATE/DELETE 0, INSERT 42501. Identity has no DELETE grant; a test-only grant proves the policy still returns 0. */
const T1 = '0a000000-0000-4000-8000-000000000031';
const T2 = '0a000000-0000-4000-8000-000000000032';
const OTHER_SUBJECT = 'subject-other-l95';
const VALID_SUBJECT = 'subject-valid-l95';
const B83_OTHER_KEY = 'l95-b83-other-key-0001';
const B83_VALID_KEY = 'l95-b83-valid-key-0001';
const B27_KEY = 'l95-b27-key-0001';

const SETTINGS_NO_SUBJECT: [string, string][] = [];

describe('L-9-5 idempotency_keys RLS on the real role pools', () => {
  let deps: StartedPostgresRoles;
  let ownerPool: pg.Pool;
  let appPool: pg.Pool;
  let identityPool: pg.Pool;

  const rawTx = async <T>(
    pool: pg.Pool,
    settings: [string, string][],
    fn: (client: pg.Client) => Promise<T>,
  ): Promise<T> => {
    // L-23-1: an "unset" GUC must not depend on which pooled backend served us or on test order (a
    // prior set_config leaves the placeholder defined). Use a fresh connection and prove the GUC is
    // NULL inside the same transaction, before the denied write.
    const subjectUnset = !settings.some(([name]) => name === 'app.subject_id');
    const pooled = subjectUnset ? null : await pool.connect();
    const client = pooled ?? new pg.Client({ connectionString: pool.options.connectionString });
    if (!pooled) await client.connect();
    try {
      await client.query('BEGIN');
      for (const [name, value] of settings) {
        await client.query(`SELECT set_config($1, $2, true)`, [name, value]);
      }
      if (subjectUnset) {
        const check = await client.query<{ unset: boolean }>(
          `SELECT current_setting('app.subject_id', true) IS NULL AS unset`,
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

  const insertKey = (client: pg.Client, scope: string, subject: string) =>
    client.query(
      `INSERT INTO platform.idempotency_keys
         (scope, subject_id, key, request_hash, response, status_code, created_at)
       VALUES ($1, $2, 'l95-insert', 'hash', '{"n":1}', 200, now())`,
      [scope, subject],
    );

  const expectNoRows = async (
    pool: pg.Pool,
    settings: [string, string][],
    scope: string,
  ): Promise<void> => {
    const result = await rawTx(pool, settings, async (client) => {
      const selected = await client.query(
        `SELECT 1 FROM platform.idempotency_keys WHERE scope = $1`,
        [scope],
      );
      const updated = await client.query(
        `UPDATE platform.idempotency_keys SET response = '{}' WHERE scope = $1`,
        [scope],
      );
      return { selected: selected.rowCount, updated: updated.rowCount };
    });
    expect(result).toEqual({ selected: 0, updated: 0 });
  };

  beforeAll(async () => {
    deps = await startPostgresWithRoles();
    ownerPool = new pg.Pool({ connectionString: deps.ownerUrl });
    appPool = new pg.Pool({ connectionString: deps.appUrl });
    identityPool = new pg.Pool({ connectionString: deps.identityUrl });
    for (const pool of [ownerPool, appPool, identityPool]) attachPgTeardownGuard(pool);
    await ownerPool.query(
      `INSERT INTO platform.idempotency_keys
         (scope, subject_id, key, request_hash, response, status_code, created_at)
       VALUES ('B83:driver', $1, $2, 'hash-other', '{"n":"other"}', 200, now()),
              ('B83:driver', $3, $4, 'hash-valid', '{"n":"valid"}', 200, now()),
              ('B27:' || $5, $3, $6, 'hash-b27', '{"n":"b27"}', 200, now())`,
      [OTHER_SUBJECT, B83_OTHER_KEY, VALID_SUBJECT, B83_VALID_KEY, T1, B27_KEY],
    );
  }, 120_000);

  afterAll(async () => {
    for (const pool of [identityPool, appPool, ownerPool]) await pool?.end();
    await deps?.postgres.stop();
  });

  describe('(a) vproject_identity with app.subject_id unset or empty', () => {
    for (const [label, settings] of [
      ['unset', SETTINGS_NO_SUBJECT],
      ['empty', [['app.subject_id', '']] as [string, string][]],
    ] as const) {
      it(`${label}: cannot see, update, delete or insert another subject's B83 row`, async () => {
        if (label === 'unset') {
          await rawTx(identityPool, settings, async (client) => {
            await expectCode(
              client.query(`SELECT current_setting('app.subject_id', false)`),
              '42704',
            );
          });
        }
        await expectNoRows(identityPool, settings, 'B83:driver');
        await rawTx(identityPool, settings, async (client) => {
          await expectCode(insertKey(client, 'B83:driver', OTHER_SUBJECT), '42501');
        });
        const deleteGrant = await ownerPool.query<{ allowed: boolean }>(
          `SELECT has_table_privilege('vproject_identity', 'platform.idempotency_keys', 'DELETE') AS allowed`,
        );
        expect(deleteGrant.rows[0]).toEqual({ allowed: false });
        await ownerPool.query(`GRANT DELETE ON platform.idempotency_keys TO vproject_identity`);
        try {
          const deleted = await rawTx(identityPool, settings, (client) =>
            client.query(`DELETE FROM platform.idempotency_keys WHERE scope = 'B83:driver'`),
          );
          expect(deleted.rowCount).toBe(0);
        } finally {
          await ownerPool.query(
            `REVOKE DELETE ON platform.idempotency_keys FROM vproject_identity`,
          );
        }
      });
    }
  });

  describe('(b) vproject_app, same tenant T1, no subject (subject binding)', () => {
    const expectBlindToT1 = async (settings: [string, string][]): Promise<void> => {
      await rawTx(appPool, settings, async (client) => {
        const platform = await client.query<{ is_platform: string | null }>(
          `SELECT current_setting('app.is_platform', true) AS is_platform`,
        );
        expect(platform.rows[0]?.is_platform).not.toBe('true');
      });
      await expectNoRows(appPool, settings, `B27:${T1}`);
      await rawTx(appPool, settings, async (client) => {
        await expectCode(insertKey(client, `B27:${T1}`, VALID_SUBJECT), '42501');
      });
    };

    for (const [label, settings] of [
      ['unset', [['app.distributor_id', T1]] as [string, string][]],
      [
        'empty',
        [
          ['app.distributor_id', T1],
          ['app.subject_id', ''],
        ] as [string, string][],
      ],
    ] as const) {
      it(`${label}: subject binding hides T1's B27 row`, async () => {
        await expectBlindToT1(settings);
      });
    }

    it("different tenant T2 cannot see, update or insert T1's B27 row (tenant isolation)", async () => {
      await expectBlindToT1([['app.distributor_id', T2]]);
    });

    it('positive control: subject binding plus T1 sees exactly the seeded B27 row', async () => {
      const rows = await rawTx(
        appPool,
        [
          ['app.distributor_id', T1],
          ['app.subject_id', VALID_SUBJECT],
        ],
        async (client) => {
          const result = await client.query<{
            scope: string;
            subject_id: string;
            response: unknown;
          }>(`SELECT scope, subject_id, response FROM platform.idempotency_keys WHERE scope = $1`, [
            `B27:${T1}`,
          ]);
          return result.rows;
        },
      );
      expect(rows).toEqual([
        { scope: `B27:${T1}`, subject_id: VALID_SUBJECT, response: { n: 'b27' } },
      ]);
    });
  });

  describe('(c) vproject_identity with a valid B83 subject', () => {
    it('still sees its own B83 row but neither sees nor updates a B27 row', async () => {
      const valid: [string, string][] = [['app.subject_id', VALID_SUBJECT]];
      const positive = await rawTx(identityPool, valid, async (client) => {
        const result = await client.query<{ scope: string; response: unknown }>(
          `SELECT scope, response FROM platform.idempotency_keys ORDER BY scope`,
        );
        return result.rows;
      });
      expect(positive).toEqual([{ scope: 'B83:driver', response: { n: 'valid' } }]);

      const b27Scope = `B27:${T1}`;
      const negative = await rawTx(identityPool, valid, async (client) => {
        const selected = await client.query(
          `SELECT 1 FROM platform.idempotency_keys WHERE scope = $1`,
          [b27Scope],
        );
        const updated = await client.query(
          `UPDATE platform.idempotency_keys SET response = '{}' WHERE scope = $1`,
          [b27Scope],
        );
        return { selected: selected.rowCount, updated: updated.rowCount };
      });
      expect(negative).toEqual({ selected: 0, updated: 0 });

      const stored = await ownerPool.query<{ response: unknown }>(
        `SELECT response FROM platform.idempotency_keys WHERE scope = $1 AND subject_id = $2 AND key = $3`,
        [b27Scope, VALID_SUBJECT, B27_KEY],
      );
      expect(stored.rows).toEqual([{ response: { n: 'b27' } }]);
    });
  });
});
