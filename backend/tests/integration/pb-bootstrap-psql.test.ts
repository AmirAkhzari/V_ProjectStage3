import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';

/**
 * R1-1 / N-37-7 / N-37-8: the bootstrap run through the REAL psql binary, not the in-process runner. Exit codes,
 * and the committed state after a forced assert failure, with -1 and without. Role names are rewritten per run
 * (the cluster is shared); every other byte of the shipped file is what psql runs.
 *
 * The owner logs in with a random per-run password passed in PGPASSWORD (the child environment), never in the URL.
 */
const here = dirname(fileURLToPath(import.meta.url));
const SHIPPED = readFileSync(join(here, '../../db/production-bootstrap.sql'), 'utf8');

/** psql on PATH, or undefined. CI runners ship postgresql-client; without it the suite is skipped, loudly. */
function findPsql(): string | undefined {
  const probe = spawnSync('psql', ['--version'], { encoding: 'utf8' });
  return probe.status === 0 ? 'psql' : undefined;
}
const PSQL = findPsql();
// N-38-1 / C4-1: fail closed in CI. A CI run with no psql must fail, never report green with the suite skipped.
if (PSQL === undefined && process.env['CI']) {
  throw new Error(
    'pb-bootstrap-psql: psql is not on PATH and CI is set; the real-psql suite cannot be skipped in CI',
  );
}
if (PSQL === undefined) {
  console.warn(
    'pb-bootstrap-psql: psql is not on PATH; the real-psql tests are SKIPPED outside CI.',
  );
}

const suffix = randomUUID().replace(/-/g, '').slice(0, 10);
const prefix = `pq${suffix}_`;
const rename = (sql: string): string => sql.replaceAll('vproject_', prefix);
const ROLE = (name: string): string => `${prefix}${name}`;
const OWNER = `${prefix}owner`;
const OTHER = `${prefix}other`;
const DATABASE = `pq_${suffix}`;
const OWNER_PASSWORD = randomUUID();

let container: StartedPostgreSqlContainer | undefined;
let adminUrl: string;
let dbUrl: string;
let ownerUrl: string;
let workDir: string;

async function asAdmin<T>(sql: string, fn?: (c: pg.Client) => Promise<T>): Promise<T | undefined> {
  const root = new pg.Client({ connectionString: adminUrl });
  await root.connect();
  try {
    await root.query(sql);
    return fn ? await fn(root) : undefined;
  } finally {
    await root.end();
  }
}

async function onDatabase(sql: string): Promise<void> {
  const client = new pg.Client({ connectionString: dbUrl });
  await client.connect();
  try {
    await client.query(sql);
  } finally {
    await client.end();
  }
}

/** The file as psql sees it, with the given variant applied to the (renamed) text. */
function writeFile(name: string, text: string): string {
  const path = join(workDir, name);
  writeFileSync(path, text);
  return path;
}

interface PsqlRun {
  status: number | null;
  stderr: string;
}

/** Runs the real psql binary. `oneTx` adds -1. Only PGPASSWORD is set; no PG* host, user or option variables. */
function runPsql(file: string, oneTx: boolean): PsqlRun {
  const args = ['-X', '-v', 'ON_ERROR_STOP=1', ...(oneTx ? ['-1'] : []), '-f', file, ownerUrl];
  const result = spawnSync(PSQL as string, args, {
    encoding: 'utf8',
    env: { PATH: process.env['PATH'] ?? '', HOME: workDir, PGPASSWORD: OWNER_PASSWORD },
  });
  return { status: result.status, stderr: result.stderr };
}

/** Reads the three facts a partial or a rolled-back run leaves behind. */
async function committedState(): Promise<{
  workerTimeout: string | null;
  publicConnect: boolean;
  otherMember: boolean;
}> {
  const client = new pg.Client({ connectionString: dbUrl });
  await client.connect();
  try {
    const timeout = await client.query<{ setconfig: string[] | null }>(
      `SELECT s.setconfig FROM pg_db_role_setting s JOIN pg_roles r ON r.oid = s.setrole
        WHERE s.setdatabase = 0 AND r.rolname = $1`,
      [ROLE('worker')],
    );
    const connect = await client.query<{ ok: boolean }>(
      `SELECT has_database_privilege('public', current_database(), 'CONNECT') AS ok`,
    );
    const other = await client.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM pg_auth_members a JOIN pg_roles m ON m.oid = a.member WHERE m.rolname = $1`,
      [OTHER],
    );
    const setconfig = timeout.rows[0]?.setconfig ?? [];
    return {
      workerTimeout: setconfig.find((c) => c.startsWith('statement_timeout=')) ?? null,
      publicConnect: connect.rows[0]?.ok === true,
      otherMember: Number(other.rows[0]?.n ?? '0') > 0,
    };
  } finally {
    await client.end();
  }
}

/** Forces the membership assert to refuse: a plain foreign member of the migrator. Plus two markers that a
 * committed partial run would change: the worker timeout (rewritten to 60s) and PUBLIC's CONNECT (revoked). */
async function arrangeForcedFailure(): Promise<void> {
  await asAdmin(`CREATE ROLE ${OTHER} NOLOGIN`);
  await asAdmin(`GRANT ${ROLE('migrator')} TO ${OTHER} WITH INHERIT FALSE, SET TRUE`);
  await asAdmin(`ALTER ROLE ${ROLE('worker')} SET statement_timeout = '999s'`);
  await onDatabase(`GRANT CONNECT ON DATABASE ${DATABASE} TO PUBLIC`);
}

async function disarm(): Promise<void> {
  await asAdmin(`REVOKE ${ROLE('migrator')} FROM ${OTHER}`);
  await asAdmin(`DROP ROLE IF EXISTS ${OTHER}`);
}

beforeAll(async () => {
  if (PSQL === undefined) return;
  const external = process.env['TEST_PG_ADMIN_URL'];
  if (external) {
    adminUrl = external;
  } else {
    container = await new PostgreSqlContainer('postgres:16-alpine').start();
    adminUrl = container.getConnectionUri();
  }
  workDir = mkdtempSync(join(tmpdir(), 'pq-bootstrap-'));
  await asAdmin(
    `CREATE ROLE ${OWNER} LOGIN NOSUPERUSER CREATEROLE NOCREATEDB NOREPLICATION NOBYPASSRLS PASSWORD '${OWNER_PASSWORD}'`,
  );
  await asAdmin(`CREATE DATABASE ${DATABASE} OWNER ${OWNER}`);
  const url = new URL(adminUrl);
  url.pathname = `/${DATABASE}`;
  dbUrl = url.toString();
  const owner = new URL(dbUrl);
  owner.username = OWNER;
  owner.password = '';
  ownerUrl = owner.toString();
}, 180_000);

afterAll(async () => {
  if (PSQL === undefined) return;
  await asAdmin(`DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`).catch(() => {});
  for (const role of [
    OWNER,
    OTHER,
    ROLE('migrator'),
    ROLE('app'),
    ROLE('worker'),
    ROLE('identity'),
  ]) {
    await asAdmin(`DROP ROLE IF EXISTS ${role}`).catch(() => {});
  }
  await container?.stop();
});

const describePsql = PSQL === undefined ? describe.skip : describe;

describePsql('real psql on the shipped bootstrap file (R1-1, N-37-7, N-37-8)', () => {
  const shipped = (): string => rename(SHIPPED);

  it('psql -v ON_ERROR_STOP=1 -f: a clean run exits 0, and a second run exits 0 (idempotent)', () => {
    const file = writeFile('shipped.sql', shipped());
    expect(runPsql(file, false).status).toBe(0);
    expect(runPsql(file, false).status).toBe(0);
  }, 120_000);

  it('psql -1: a clean run exits 0, and prints exactly the two WARNINGs (N-37-8)', () => {
    const file = writeFile('shipped.sql', shipped());
    const run = runPsql(file, true);
    expect(run.status).toBe(0);
    expect(run.stderr.match(/WARNING:/g)?.length ?? 0).toBe(2);
    expect(run.stderr).toMatch(/there is already a transaction in progress/);
    expect(run.stderr).toMatch(/there is no transaction in progress/);
  }, 120_000);

  it('a forced assert failure exits non-zero and commits nothing, with -1 and without -1', async () => {
    const file = writeFile('shipped.sql', shipped());
    for (const oneTx of [true, false]) {
      await arrangeForcedFailure();
      const before = await committedState();
      const run = runPsql(file, oneTx);
      expect(run.status).not.toBe(0);
      expect(run.stderr).toMatch(/nothing was committed/);
      expect(await committedState()).toEqual(before);
      expect(before.workerTimeout).toBe('statement_timeout=999s');
      expect(before.publicConnect).toBe(true);
      await disarm();
    }
    expect(runPsql(file, false).status).toBe(0);
    expect((await committedState()).workerTimeout).toBe('statement_timeout=60s');
  }, 240_000);

  it('the file owns its transaction: with BEGIN/COMMIT removed, the same failure leaves partial work (the test would catch that)', async () => {
    // The shipped file must contain the explicit transaction. Without it, a run that is not wrapped in -1 leaves the
    // early statements committed, which the atomicity test above would then report.
    expect(SHIPPED).toMatch(/^BEGIN;$/m);
    expect(SHIPPED).toMatch(/^COMMIT;$/m);
    const mutant = shipped()
      .replace(/^BEGIN;\s*$/m, '')
      .replace(/^COMMIT;\s*$/m, '');
    const file = writeFile('no-begin-commit.sql', mutant);
    await arrangeForcedFailure();
    const run = runPsql(file, false);
    expect(run.status).not.toBe(0);
    expect((await committedState()).workerTimeout).toBe('statement_timeout=60s');
    await disarm();
    expect(runPsql(writeFile('shipped.sql', shipped()), false).status).toBe(0);
  }, 240_000);

  it('the xid tripwire: a COMMIT in the middle of the file is refused; a self-compare would let it through', async () => {
    const anchor = '\n-- 1. Roles.';
    const midCommit = shipped().replace(anchor, `\nCOMMIT;\nBEGIN;${anchor}`);
    const run = runPsql(writeFile('mid-commit.sql', midCommit), false);
    expect(run.status).not.toBe(0);
    expect(run.stderr).toMatch(/did not run in a single transaction/);

    // The control: the same mutation, with the tripwire reverted to a self-compare, exits 0. So a revert of the real
    // check would make the test above fail.
    const selfCompare = midCommit.replace(
      "current_setting('vproject.bootstrap_xid', true) IS DISTINCT FROM pg_current_xact_id()::text",
      'pg_current_xact_id()::text IS DISTINCT FROM pg_current_xact_id()::text',
    );
    expect(selfCompare).not.toBe(midCommit);
    expect(runPsql(writeFile('self-compare.sql', selfCompare), false).status).toBe(0);
    expect(runPsql(writeFile('shipped.sql', shipped()), false).status).toBe(0);
  }, 240_000);
});
