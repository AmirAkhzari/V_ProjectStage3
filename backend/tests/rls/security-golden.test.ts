import { readFileSync, writeFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import {
  attachPgTeardownGuard,
  startPostgresWithRoles,
  type StartedPostgresRoles,
} from '../helpers/containers.js';

/** PR1b golden snapshot of 0024: CI (PG16) fails on any policy/grant/trigger/guard-body mismatch. Regenerate only with UPDATE_SECURITY_GOLDEN=1. */
const GOLDEN = new URL('../fixtures/security-golden-0024.json', import.meta.url);

interface Snapshot {
  policies: string[];
  tableGrants: string[];
  columnGrants: string[];
  triggers: string[];
  guardFunction: string[];
  rls: string[];
}

const SYSTEM_SCHEMAS = `('pg_catalog', 'information_schema')`;
const line = (...parts: unknown[]): string => parts.map((part) => part ?? '').join('|');

describe('PR1b golden snapshot: 0024 policies, grants, triggers', () => {
  let deps: StartedPostgresRoles;
  let ownerPool: pg.Pool;

  const collect = async (): Promise<Snapshot> => {
    const policies = await ownerPool.query<Record<string, string>>(
      `SELECT schemaname, tablename, policyname, permissive,
              array_to_string(roles, ',') AS roles, cmd, qual, with_check
         FROM pg_policies
        WHERE schemaname NOT IN ${SYSTEM_SCHEMAS}
        ORDER BY schemaname, tablename, policyname`,
    );
    const tableGrants = await ownerPool.query<Record<string, string>>(
      `WITH grants AS (
         SELECT n.nspname AS schema, c.relname AS table_name,
                CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END AS grantee,
                a.privilege_type, a.is_grantable
           FROM pg_class c
           JOIN pg_namespace n ON n.oid = c.relnamespace
           CROSS JOIN LATERAL aclexplode(c.relacl) a
          WHERE n.nspname NOT IN ${SYSTEM_SCHEMAS} AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
            AND a.grantee <> c.relowner
       )
       SELECT schema, table_name, grantee,
              string_agg(privilege_type || CASE WHEN is_grantable THEN '*' ELSE '' END, ','
                         ORDER BY privilege_type) AS privileges
         FROM grants
        GROUP BY schema, table_name, grantee
        ORDER BY schema, table_name, grantee`,
    );
    const columnGrants = await ownerPool.query<Record<string, string>>(
      `WITH grants AS (
         SELECT n.nspname AS schema, c.relname AS table_name, att.attname AS column_name,
                CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END AS grantee,
                a.privilege_type, a.is_grantable
           FROM pg_attribute att
           JOIN pg_class c ON c.oid = att.attrelid
           JOIN pg_namespace n ON n.oid = c.relnamespace
           CROSS JOIN LATERAL aclexplode(att.attacl) a
          WHERE n.nspname NOT IN ${SYSTEM_SCHEMAS} AND c.relkind = 'r'
            AND att.attnum > 0 AND NOT att.attisdropped
            AND a.grantee <> c.relowner
       )
       SELECT schema, table_name, column_name, grantee,
              string_agg(privilege_type || CASE WHEN is_grantable THEN '*' ELSE '' END, ','
                         ORDER BY privilege_type) AS privileges
         FROM grants
        GROUP BY schema, table_name, column_name, grantee
        ORDER BY schema, table_name, column_name, grantee`,
    );
    const triggers = await ownerPool.query<Record<string, string | boolean | null>>(
      `SELECT n.nspname AS schema, c.relname AS table_name, t.tgname,
              t.tgenabled, t.tgqual, p.proname, p.prosecdef,
              pg_get_userbyid(p.proowner) AS owner, array_to_string(p.proconfig, ',') AS proconfig
         FROM pg_trigger t
         JOIN pg_class c ON c.oid = t.tgrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
         JOIN pg_proc p ON p.oid = t.tgfoid
        WHERE NOT t.tgisinternal AND n.nspname NOT IN ${SYSTEM_SCHEMAS}
        ORDER BY n.nspname, c.relname, t.tgname`,
    );
    const rls = await ownerPool.query<Record<string, string | boolean | null>>(
      `SELECT n.nspname AS schema, c.relname AS table_name,
              c.relrowsecurity, c.relforcerowsecurity
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname NOT IN ${SYSTEM_SCHEMAS} AND n.nspname NOT LIKE 'pg\\_%'
          AND c.relkind IN ('r', 'p')
        ORDER BY n.nspname, c.relname`,
    );
    const guardFunction = await ownerPool.query<Record<string, string | boolean | null>>(
      `SELECT n.nspname AS schema, p.proname, p.prosecdef,
              pg_get_userbyid(p.proowner) AS owner,
              array_to_string(p.proconfig, ',') AS proconfig, p.prokind AS proseckind,
              md5(p.prosrc) AS prosrc_md5, p.prosrc
         FROM pg_proc p
         JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'customers' AND p.proname = 'shopkeepers_guard_self_write'`,
    );

    return {
      policies: policies.rows.map((row) =>
        line(
          row['schemaname'],
          row['tablename'],
          row['policyname'],
          row['permissive'],
          row['roles'],
          row['cmd'],
          row['qual'],
          row['with_check'],
        ),
      ),
      tableGrants: tableGrants.rows.map((row) =>
        line(row['schema'], row['table_name'], row['grantee'], row['privileges']),
      ),
      columnGrants: columnGrants.rows.map((row) =>
        line(
          row['schema'],
          row['table_name'],
          row['column_name'],
          row['grantee'],
          row['privileges'],
        ),
      ),
      triggers: triggers.rows.map((row) =>
        line(
          row['schema'],
          row['table_name'],
          row['tgname'],
          row['tgenabled'],
          row['tgqual'],
          row['proname'],
          row['prosecdef'],
          row['owner'],
          row['proconfig'],
        ),
      ),
      guardFunction: guardFunction.rows.map((row) =>
        line(
          row['schema'],
          row['proname'],
          row['prosecdef'],
          row['owner'],
          row['proconfig'],
          row['proseckind'],
          row['prosrc_md5'],
          row['prosrc'],
        ),
      ),
      rls: rls.rows.map((row) =>
        line(row['schema'], row['table_name'], row['relrowsecurity'], row['relforcerowsecurity']),
      ),
    };
  };

  /** Every grantee, by role name (PUBLIC for grantee 0), that holds UPDATE on customers.shopkeepers at table or column level. The relation owner is excluded by OID: owner rights are expected and its name differs between local and CI. */
  const updateHolders = async (): Promise<string[]> => {
    const result = await ownerPool.query<{ grantee: string }>(
      `SELECT DISTINCT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END AS grantee
         FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a
        WHERE c.oid = 'customers.shopkeepers'::regclass
          AND a.privilege_type = 'UPDATE' AND a.grantee <> c.relowner
       UNION
       SELECT DISTINCT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END
         FROM pg_class c
         JOIN pg_attribute att ON att.attrelid = c.oid
         CROSS JOIN LATERAL aclexplode(att.attacl) a
        WHERE c.oid = 'customers.shopkeepers'::regclass
          AND att.attnum > 0 AND NOT att.attisdropped
          AND a.privilege_type = 'UPDATE' AND a.grantee <> c.relowner
       ORDER BY 1`,
    );
    return result.rows.map((row) => row.grantee);
  };

  beforeAll(async () => {
    deps = await startPostgresWithRoles();
    ownerPool = new pg.Pool({ connectionString: deps.ownerUrl });
    attachPgTeardownGuard(ownerPool);
    const version = (
      await ownerPool.query<{ v: string }>(`SELECT current_setting('server_version_num') AS v`)
    ).rows[0]!.v;
    if (Math.floor(Number(version) / 10_000) !== 16) {
      throw new Error(
        `security golden is generated on PostgreSQL 16 (CI uses postgres:16-alpine); got ${version}`,
      );
    }
  }, 120_000);

  afterAll(async () => {
    await ownerPool?.end();
    await deps?.postgres.stop();
  });

  it('matches the committed golden fixture', async () => {
    const snapshot = await collect();
    const serialized = `${JSON.stringify(snapshot, null, 2)}\n`;
    if (process.env['UPDATE_SECURITY_GOLDEN'] === '1') writeFileSync(GOLDEN, serialized);
    expect(serialized).toBe(readFileSync(GOLDEN, 'utf8'));
    expect(snapshot.policies.length).toBeGreaterThan(20);
    expect(snapshot.guardFunction).toHaveLength(1);
  });

  it('pins the PR9-1 substitute: only the app role may UPDATE customers.shopkeepers', async () => {
    // The guard returns NEW for every role but vproject_app (PR9-1 denylist), so this pin over every
    // role is what keeps the denylist safe: any other role with UPDATE (table or column) bypasses it.
    // The relation owner is excluded because owner rights are expected.
    expect(await updateHolders()).toEqual(['vproject_app']);
  });

  it('detects an UPDATE grant to any other role (mutation proof for the pin)', async () => {
    await ownerPool.query(`DROP ROLE IF EXISTS pr23_tmp_role`);
    try {
      await ownerPool.query(`CREATE ROLE pr23_tmp_role NOLOGIN`);
      await ownerPool.query(`GRANT UPDATE (name) ON customers.shopkeepers TO pr23_tmp_role`);
      expect(await updateHolders()).toContain('pr23_tmp_role');
    } finally {
      await ownerPool
        .query(`REVOKE UPDATE (name) ON customers.shopkeepers FROM pr23_tmp_role`)
        .catch(() => {});
      await ownerPool.query(`DROP ROLE IF EXISTS pr23_tmp_role`);
    }
  });

  it('pins the guard as SECURITY INVOKER with a pg_catalog-first search_path', async () => {
    const rows = await ownerPool.query<{
      prosecdef: boolean;
      proconfig: string[] | null;
      proseckind: string;
      owner: string;
    }>(
      `SELECT p.prosecdef, p.proconfig, p.prokind AS proseckind, pg_get_userbyid(p.proowner) AS owner
         FROM pg_proc p
         JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'customers' AND p.proname = 'shopkeepers_guard_self_write'`,
    );
    expect(rows.rows).toHaveLength(1);
    const guard = rows.rows[0]!;
    expect(guard.prosecdef).toBe(false);
    expect(guard.proseckind).toBe('f');
    expect(guard.owner).toBe('vproject_migrator');
    const searchPath = (guard.proconfig ?? []).find((entry) => entry.startsWith('search_path='));
    expect(searchPath).toBeDefined();
    expect(searchPath!.slice('search_path='.length).split(',')[0]!.trim()).toBe('pg_catalog');
  });
});
