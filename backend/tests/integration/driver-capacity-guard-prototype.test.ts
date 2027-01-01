import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import {
  attachPgTeardownGuard,
  startPostgresWithRoles,
  type StartedPostgresRoles,
} from '../helpers/containers.js';

/**
 * Disposable, owner-role-only locking experiment. This does not exercise application
 * routes, actual schema, RLS, authorization, payment, stock or deployed writers.
 * It is not evidence that the proposed capacity design is ready for production.
 */
describe('driver capacity guard experiment (PG16, test-only schema)', () => {
  let deps: StartedPostgresRoles;
  let pool: pg.Pool;

  beforeAll(async () => {
    deps = await startPostgresWithRoles();
    pool = new pg.Pool({ connectionString: deps.ownerUrl, max: 4 });
    attachPgTeardownGuard(pool);
    await pool.query(`
      CREATE SCHEMA capacity_guard_experiment;
      CREATE TABLE capacity_guard_experiment.guards (
        distributor_id text PRIMARY KEY
      );
      CREATE TABLE capacity_guard_experiment.obligations (
        order_id text PRIMARY KEY,
        distributor_id text NOT NULL REFERENCES capacity_guard_experiment.guards(distributor_id),
        driver_id text NOT NULL
      );
      INSERT INTO capacity_guard_experiment.guards VALUES ('dist');
    `);
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    await deps?.postgres.stop();
  });

  it('blocks a competing transaction and its retry sees the last unit already taken', async () => {
    const first = await pool.connect();
    const second = await pool.connect();
    try {
      await first.query('BEGIN');
      await second.query('BEGIN');
      await first.query("SET LOCAL statement_timeout = '5s'");
      await second.query("SET LOCAL lock_timeout = '500ms'");
      await second.query("SET LOCAL statement_timeout = '5s'");
      await first.query(
        "SELECT distributor_id FROM capacity_guard_experiment.guards WHERE distributor_id = 'dist' FOR UPDATE",
      );
      expect(
        (await first.query('SELECT order_id FROM capacity_guard_experiment.obligations')).rowCount,
      ).toBe(0);
      await first.query(
        "INSERT INTO capacity_guard_experiment.obligations VALUES ('order-a', 'dist', 'driver')",
      );

      // The first transaction deliberately stays open until the competing guard lock times out.
      await expect(
        second.query(
          "SELECT distributor_id FROM capacity_guard_experiment.guards WHERE distributor_id = 'dist' FOR UPDATE",
        ),
      ).rejects.toMatchObject({ code: '55P03' });
      await second.query('ROLLBACK');
      await first.query('COMMIT');

      await second.query('BEGIN');
      await second.query("SET LOCAL statement_timeout = '5s'");
      await second.query(
        "SELECT distributor_id FROM capacity_guard_experiment.guards WHERE distributor_id = 'dist' FOR UPDATE",
      );
      const existing = await second.query<{ order_id: string }>(
        "SELECT order_id FROM capacity_guard_experiment.obligations WHERE distributor_id = 'dist' AND driver_id = 'driver'",
      );
      // Test fixture limit is one: the retry must not insert a second obligation.
      expect(existing.rows).toEqual([{ order_id: 'order-a' }]);
      await second.query('COMMIT');
      expect(
        (await pool.query('SELECT order_id FROM capacity_guard_experiment.obligations')).rows,
      ).toEqual([{ order_id: 'order-a' }]);
    } finally {
      await first.query('ROLLBACK').catch(() => {});
      await second.query('ROLLBACK').catch(() => {});
      first.release();
      second.release();
    }
  });

  it('rolls back an obligation and releases the guard after a failed transaction', async () => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SET LOCAL statement_timeout = '5s'");
      await client.query(
        "SELECT distributor_id FROM capacity_guard_experiment.guards WHERE distributor_id = 'dist' FOR UPDATE",
      );
      await client.query(
        "INSERT INTO capacity_guard_experiment.obligations VALUES ('rolled-back', 'dist', 'driver')",
      );
      await client.query('ROLLBACK');
      expect(
        (
          await pool.query(
            "SELECT order_id FROM capacity_guard_experiment.obligations WHERE order_id = 'rolled-back'",
          )
        ).rowCount,
      ).toBe(0);
      const other = await pool.connect();
      try {
        await other.query('BEGIN');
        await other.query("SET LOCAL lock_timeout = '500ms'");
        expect(
          (
            await other.query(
              "SELECT distributor_id FROM capacity_guard_experiment.guards WHERE distributor_id = 'dist' FOR UPDATE",
            )
          ).rowCount,
        ).toBe(1);
        await other.query('ROLLBACK');
      } finally {
        await other.query('ROLLBACK').catch(() => {});
        other.release();
      }
    } finally {
      await client.query('ROLLBACK').catch(() => {});
      client.release();
    }
  });
});
