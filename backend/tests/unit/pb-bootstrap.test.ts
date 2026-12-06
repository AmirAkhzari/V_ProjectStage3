import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  assertNoSessionEnv,
  FORBIDDEN_SESSION_ENV,
  ROLE_MEMBERSHIP_SQL,
  RUNTIME_ROLE_SETTINGS,
  RUNTIME_ROLES,
  tlsAmbiguityIssue,
} from '../../src/platform/db/migrate.js';

/** PB-1..PB-6, PB-4 and N-36-7, pinned without a database. The PG16 behaviour is in tests/integration. */
const ROOT = join(import.meta.dirname, '../..');
const bootstrap = readFileSync(join(ROOT, 'db/production-bootstrap.sql'), 'utf8');
const roles = readFileSync(join(ROOT, 'db/roles.sql'), 'utf8');
const deploy = readFileSync(join(ROOT, 'docs/DEPLOY_ENV.md'), 'utf8');
const planScript = readFileSync(join(ROOT, 'scripts/migration-plan.mjs'), 'utf8');
const migrateSource = readFileSync(join(ROOT, 'src/platform/db/migrate.ts'), 'utf8');

const norm = (s: string): string => s.replace(/\s+/g, ' ').trim();

/** `ALTER ROLE <name> SET <key> = '<value>';` lines, as a role -> key -> value map. */
function alterSettings(sql: string): Record<string, Record<string, string>> {
  const out: Record<string, Record<string, string>> = {};
  for (const m of sql.matchAll(/ALTER ROLE (\w+)\s+SET (\w+) = '([^']+)';/g)) {
    const [, role, key, value] = m as unknown as [string, string, string, string];
    out[role] = { ...(out[role] ?? {}), [key]: value };
  }
  return out;
}

describe('production-bootstrap.sql (PB-1, C2R-2, A-36-5, PB-2, PB-6)', () => {
  it('starts with ON_ERROR_STOP and ends with the assert block', () => {
    expect(bootstrap.split('\n')[0]).toBe('\\set ON_ERROR_STOP on');
    expect(bootstrap.trimEnd().endsWith('$assert$;\n\nCOMMIT;')).toBe(true);
    expect(bootstrap).toMatch(
      /RAISE EXCEPTION 'production bootstrap assert failed; nothing was committed/,
    );
  });

  it('grants the owner membership with the exact SET-only form, after the roles block and before ownership', () => {
    const grant = bootstrap.indexOf(
      'GRANT vproject_migrator TO CURRENT_USER WITH INHERIT FALSE, SET TRUE;',
    );
    const roleBlock = bootstrap.indexOf('DO $roles$');
    const owner = bootstrap.indexOf('ALTER SCHEMA %I OWNER TO vproject_migrator');
    expect(grant).toBeGreaterThan(roleBlock);
    expect(owner).toBeGreaterThan(grant);
  });

  it('never ALTERs a SUPERUSER, CREATEDB, CREATEROLE, REPLICATION or BYPASSRLS attribute (L-35-10)', () => {
    const alters = bootstrap.split('\n').filter((l) => /ALTER ROLE/.test(l));
    for (const line of alters) {
      expect(line).not.toMatch(
        /\b(NOSUPERUSER|NOCREATEDB|NOCREATEROLE|NOREPLICATION|NOBYPASSRLS)\b/,
      );
    }
  });

  it('runs the migrator-owned statements under SET ROLE vproject_migrator, and resets after', () => {
    const set = bootstrap.indexOf('SET ROLE vproject_migrator;');
    const reset = bootstrap.indexOf('RESET ROLE;');
    expect(set).toBeGreaterThan(0);
    expect(reset).toBeGreaterThan(set);
    const inside = bootstrap.slice(set, reset);
    expect(inside).toMatch(/REVOKE ALL ON SCHEMA public FROM PUBLIC;/);
    expect(inside).toMatch(
      /ALTER DEFAULT PRIVILEGES FOR ROLE vproject_migrator REVOKE ALL ON TABLES/,
    );
    expect(inside).toMatch(/GRANT USAGE ON SCHEMA %I TO vproject_app, vproject_worker/);
  });

  it('uses the membership query from DEPLOY_ENV.md Step 0 verbatim (C2R-1)', () => {
    // A-37-1: the strict allowlist query. The bootstrap's SELECT ... INTO membership_ok must equal the doc's query.
    const inBootstrap = bootstrap.match(/SELECT count\(\*\) FILTER[\s\S]*?;/);
    expect(inBootstrap).not.toBeNull();
    const fromBootstrap = norm(inBootstrap![0].replace('INTO membership_ok', ''));
    expect(fromBootstrap).toContain('a.set_option AND NOT a.inherit_option AND NOT a.admin_option');
    const inDoc = deploy.match(/SELECT count\(\*\) FILTER[\s\S]*?;\n```/);
    expect(inDoc).not.toBeNull();
    expect(norm(inDoc![0].replace(/\n```$/, ''))).toBe(fromBootstrap);
  });

  it('pins the runtime timeouts to RUNTIME_ROLE_SETTINGS, for the bootstrap and roles.sql (PB-6)', () => {
    const fromBootstrap = alterSettings(bootstrap);
    expect(fromBootstrap).toEqual(RUNTIME_ROLE_SETTINGS);
    const fromRoles = alterSettings(roles);
    for (const role of RUNTIME_ROLES) {
      expect(fromRoles[role]).toEqual(RUNTIME_ROLE_SETTINGS[role]);
    }
  });

  it('asserts that no runtime role is a member of any role, and that PUBLIC has no CONNECT or TEMP (PB-2, PB-5)', () => {
    expect(bootstrap).toMatch(/a runtime role .* must not be a member of any role/);
    expect(bootstrap).toMatch(/PUBLIC must have no CONNECT and no TEMP/);
    expect(bootstrap).toMatch(/REVOKE ALL ON DATABASE %I FROM PUBLIC, vproject_app/);
  });

  it('never contains a password, and never shows ALTER ROLE ... PASSWORD (PB-4)', () => {
    expect(bootstrap).not.toMatch(/PASSWORD\s+'/i);
    expect(bootstrap).not.toMatch(/ALTER ROLE[^\n]*PASSWORD/i);
    expect(deploy).not.toMatch(/PASSWORD\s+'/i);
    expect(deploy).not.toMatch(/ALTER ROLE[^\n]*PASSWORD/i);
    expect(deploy).toContain('openssl rand -hex 32');
    expect(deploy).toContain('\\password vproject_app');
    expect(deploy).not.toContain('openssl rand -base64 48');
  });

  it('keeps the dry-run section and log (PB-3)', () => {
    expect(deploy).toMatch(/## Step 1b — Neon throwaway-branch dry run/);
    expect(deploy).toMatch(/\*\*Dry-run log\.\*\*/);
    expect(deploy).toMatch(
      /Grant \*\*nothing\*\* to the migrator or the runtime roles beyond Step 0/,
    );
  });

  it('keeps frozen 0001 and the local roles file unchanged in intent (non-authoritative REVOKE noted)', () => {
    expect(bootstrap).toMatch(/0001_platform_infra\.sql \(frozen, not edited\)/);
  });
});

describe('MR-1 membership and settings SQL (PB-2, PB-5, PB-6)', () => {
  it('checks runtime-to-runtime membership in both directions, transitively', () => {
    expect(ROLE_MEMBERSHIP_SQL).toMatch(/RUNTIME_GRANTED_TO_/);
    expect(ROLE_MEMBERSHIP_SQL).toMatch(/p\.rolname = ANY\(ARRAY\['vproject_app'/);
    expect(ROLE_MEMBERSHIP_SQL).toMatch(/FROM reachable g JOIN pg_roles p/);
  });

  it('fails closed on PUBLIC CONNECT/TEMP, and on a missing runtime setting, when runtime roles exist', () => {
    expect(ROLE_MEMBERSHIP_SQL).toMatch(/PUBLIC_DATABASE_PRIVILEGE:/);
    expect(ROLE_MEMBERSHIP_SQL).toMatch(
      /has_database_privilege\('public', current_database\(\), 'CONNECT'\)/,
    );
    expect(ROLE_MEMBERSHIP_SQL).toMatch(
      /has_database_privilege\('public', current_database\(\), 'TEMP'\)/,
    );
    expect(ROLE_MEMBERSHIP_SQL).toMatch(/SETTING_MISSING:/);
    expect(ROLE_MEMBERSHIP_SQL).toContain("'statement_timeout=15s'");
  });
});

describe('session env refusal (C2R-4)', () => {
  it.each(FORBIDDEN_SESSION_ENV)('refuses %s set in the process environment', (name) => {
    expect(() => assertNoSessionEnv({ [name]: 'x' })).toThrow(
      /must not be set in the process environment/,
    );
  });

  it('allows an empty environment and an unrelated variable', () => {
    expect(() => assertNoSessionEnv({})).not.toThrow();
    expect(() => assertNoSessionEnv({ PATH: '/bin' })).not.toThrow();
  });

  it('both the plan and migrate entrypoints call it', () => {
    expect(planScript).toMatch(/assertNoSessionEnv\(\)/);
    expect(readFileSync(join(ROOT, 'src/platform/db/migrate.ts'), 'utf8')).toMatch(
      /assertNoSessionEnv\(\);/,
    );
  });
});

describe('plan capability schema scope (N-36-7, C2R-3)', () => {
  it('checks definer and sequence privileges in every non-system schema, not a fixed list', () => {
    expect(planScript).not.toMatch(/PRIVILEGE_SCHEMA/);
    const definer = planScript.slice(planScript.indexOf('p.prosecdef'));
    expect(definer).toMatch(
      /left\(n\.nspname, 3\) <> 'pg_' AND n\.nspname <> 'information_schema'/,
    );
    expect(planScript).toMatch(
      /WHERE c\.relkind = 'S' AND left\(n\.nspname, 3\) <> 'pg_' AND n\.nspname <> 'information_schema'/,
    );
  });
});

describe('production-bootstrap.sql transaction, guards and allowlists (A-37-1, A-37-2, C3-1, C3-5)', () => {
  it('owns its transaction: BEGIN after the \\set line, COMMIT last, and the xid self-check is armed', () => {
    const lines = bootstrap.split('\n');
    expect(lines.indexOf('BEGIN;')).toBeGreaterThan(0);
    expect(lines.indexOf('BEGIN;')).toBeLessThan(lines.indexOf('COMMIT;'));
    expect(bootstrap).toContain(
      "set_config('vproject.bootstrap_xid', pg_current_xact_id()::text, true)",
    );
    expect(bootstrap).toContain("current_setting('vproject.bootstrap_xid', true)");
  });

  it('sets createrole_self_grant to empty and pins search_path to the catalogs, both LOCAL', () => {
    expect(bootstrap).toContain("SET LOCAL createrole_self_grant = '';");
    expect(bootstrap).toContain('SET LOCAL search_path = pg_catalog, pg_temp;');
    expect(bootstrap.indexOf('SET LOCAL createrole_self_grant')).toBeLessThan(
      bootstrap.indexOf('-- 1. Roles.'),
    );
  });

  it('allows exactly one membership row of the migrator: the owner, granted by the owner, SET only', () => {
    expect(bootstrap).toContain('count(*) FILTER (WHERE');
    expect(bootstrap).toContain('AND bool_and(');
    expect(bootstrap).toMatch(
      /a\.grantor = \(SELECT oid FROM pg_roles WHERE rolname = current_user\)/,
    );
    expect(bootstrap).toMatch(/a\.set_option AND NOT a\.inherit_option AND NOT a\.admin_option/);
    // The superuser-granted ADMIN-only row (PostgreSQL's record for the creator) is the only other allowed shape.
    expect(bootstrap).toMatch(
      /g\.rolsuper AND NOT a\.set_option AND NOT a\.inherit_option AND a\.admin_option/,
    );
  });

  it('checks the settings allowlist: no database-specific row, and only the three PB-6 keys', () => {
    expect(bootstrap).toContain('has a database-specific setting');
    expect(bootstrap).toMatch(
      /setting_key <> ALL\(ARRAY\['statement_timeout', 'lock_timeout', 'idle_in_transaction_session_timeout'\]\)/,
    );
  });
});

describe('tlsAmbiguityIssue (C3-6)', () => {
  it('accepts one sslmode and refuses a duplicate sslmode or any ssl parameter', () => {
    expect(tlsAmbiguityIssue('postgresql://u@h/db?sslmode=require')).toBeNull();
    expect(tlsAmbiguityIssue('postgresql://u@h/db?sslmode=require&sslmode=disable')).toMatch(
      /exactly once/,
    );
    expect(tlsAmbiguityIssue('postgresql://u@h/db?sslmode=require&ssl=false')).toMatch(
      /ssl parameter/,
    );
    expect(tlsAmbiguityIssue('postgresql://u@h/db?ssl=true')).toMatch(/ssl parameter/);
  });

  it('the plan script and the migrate loader both use the same check', () => {
    expect(planScript).toContain('tlsAmbiguityIssue(url)');
    expect(migrateSource).toContain('tlsAmbiguityIssue(url)');
  });
});
