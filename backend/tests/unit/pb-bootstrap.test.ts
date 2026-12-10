import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  assertNoSessionEnv,
  FORBIDDEN_SESSION_ENV,
  ROLE_MEMBERSHIP_SQL,
  RUNTIME_ROLE_SETTINGS,
  APP_SCHEMAS,
  IDENTITY_USAGE_SCHEMAS,
  MEMBERSHIP_ALLOWED_SQL,
  MEMBERSHIP_ROLES,
  RUNTIME_ROLES,
  RUNTIME_SETTING_KEYS,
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

  it('the bootstrap membership SELECT is the DEPLOY_ENV.md Step 0 query, verbatim (A-37-1, N-37-6)', () => {
    const inBootstrap = bootstrap.match(
      /SELECT NOT EXISTS \(SELECT 1 FROM pg_auth_members[\s\S]*?INTO membership_ok;/,
    );
    expect(inBootstrap).not.toBeNull();
    const fromBootstrap = norm(inBootstrap![0].replace('INTO membership_ok;', ';')).replace(
      / ;$/,
      ';',
    );
    const inDoc = deploy.match(/SELECT NOT EXISTS \(SELECT 1 FROM pg_auth_members[\s\S]*?;\n```/);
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
    expect(bootstrap).toMatch(/a runtime or plan role .* must not be a member of any role/);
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

  it('one predicate for both directions: the bootstrap and the preflight carry MEMBERSHIP_ALLOWED_SQL (N-37-6, R1-2)', () => {
    expect(norm(bootstrap)).toContain(norm(MEMBERSHIP_ALLOWED_SQL));
    expect(ROLE_MEMBERSHIP_SQL).toContain(MEMBERSHIP_ALLOWED_SQL);
    expect(bootstrap).toContain('in BOTH directions');
    expect(bootstrap).toMatch(
      /\(r\.rolname = ANY\(ARRAY\[[^\]]*\]\) OR m\.rolname = ANY\(ARRAY\[[^\]]*\]\)\)/,
    );
    expect(bootstrap).toContain(
      'a.member = (SELECT datdba FROM pg_database WHERE datname = current_database())',
    );
    expect(MEMBERSHIP_ROLES).toEqual([
      'vproject_migrator',
      'vproject_app',
      'vproject_worker',
      'vproject_identity',
      'vproject_plan',
    ]);
  });

  it('the preflight reports every membership and settings finding with its own prefix (R1-2, R1-3)', () => {
    expect(ROLE_MEMBERSHIP_SQL).toContain("'MEMBERSHIP_NOT_ALLOWED:'");
    expect(ROLE_MEMBERSHIP_SQL).toContain("'SETTING_NOT_ALLOWED:'");
    expect(ROLE_MEMBERSHIP_SQL).toContain("'SETTING_DATABASE:'");
    expect(ROLE_MEMBERSHIP_SQL).toContain(
      "split_part(c, '=', 1) <> ALL(ARRAY['statement_timeout', 'lock_timeout', 'idle_in_transaction_session_timeout'])",
    );
    expect(RUNTIME_SETTING_KEYS).toEqual([
      'statement_timeout',
      'lock_timeout',
      'idle_in_transaction_session_timeout',
    ]);
  });

  it('the tripwire compares the recorded xid with the current one, never a self-compare (R1-1)', () => {
    expect(bootstrap).toContain(
      "current_setting('vproject.bootstrap_xid', true) IS DISTINCT FROM pg_current_xact_id()::text",
    );
    expect(bootstrap).not.toMatch(
      /pg_current_xact_id\(\)::text IS DISTINCT FROM pg_current_xact_id/,
    );
  });

  it('A-38-1: the bootstrap and the preflight share one USAGE allowlist (app schemas; identity gets platform)', () => {
    const appList = bootstrap.match(/app_schemas text\[\] := ARRAY\[([^\]]*)\]/);
    expect(appList).not.toBeNull();
    const fromBootstrap = [...appList![1]!.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]);
    expect(fromBootstrap).toEqual([...APP_SCHEMAS]);
    expect(bootstrap).toContain("THEN ARRAY['identity', 'platform'] ELSE app_schemas END");
    expect(IDENTITY_USAGE_SCHEMAS).toEqual(['identity', 'platform']);
    expect(ROLE_MEMBERSHIP_SQL).toContain("THEN ARRAY['identity', 'platform'] ELSE");
  });

  it('the final assert carries the N-37-2 checks: schema USAGE, PUBLIC on public, past VALID UNTIL', () => {
    expect(bootstrap).toContain('has USAGE on %s, which is not an intended schema');
    expect(bootstrap).toContain('PUBLIC must have no USAGE on schema public');
    expect(bootstrap).toContain('has a VALID UNTIL in the past');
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

  it('the plan script and the migrate loader both use the same check, each naming its own variable (N-37-9)', () => {
    expect(planScript).toContain("tlsAmbiguityIssue(url, 'MIGRATION_PLAN_DATABASE_URL')");
    expect(migrateSource).toContain("tlsAmbiguityIssue(url, 'MIGRATION_DATABASE_URL')");
    expect(
      tlsAmbiguityIssue('postgresql://u@h/db?ssl=true', 'MIGRATION_PLAN_DATABASE_URL'),
    ).toMatch(/^production MIGRATION_PLAN_DATABASE_URL /);
  });

  it('refuses sslrootcert, sslcert, sslkey and uselibpqcompat in any case, and percent-encoded (R1-4)', () => {
    const encodeFirst = (name: string): string =>
      `%${name.charCodeAt(0).toString(16).toUpperCase()}${name.slice(1)}`;
    for (const name of ['sslrootcert', 'sslcert', 'sslkey', 'uselibpqcompat']) {
      const variants = [
        name,
        name.toUpperCase(),
        name.charAt(0).toUpperCase() + name.slice(1),
        encodeFirst(name),
        encodeFirst(name).toUpperCase(),
      ];
      for (const variant of variants) {
        const issue = tlsAmbiguityIssue(`postgresql://u@h/db?sslmode=require&${variant}=/x`);
        expect(issue, variant).toMatch(/must not use the/);
      }
    }
  });

  it('refuses a duplicate sslmode in any case, and a percent-encoded one (R1-4)', () => {
    expect(tlsAmbiguityIssue('postgresql://u@h/db?sslmode=require&SSLMODE=disable')).toMatch(
      /exactly once/,
    );
    expect(tlsAmbiguityIssue('postgresql://u@h/db?sslmode=require&%73slmode=disable')).toMatch(
      /exactly once/,
    );
    expect(
      tlsAmbiguityIssue('postgresql://u@h/db?sslmode=verify-full&application_name=x'),
    ).toBeNull();
  });
});
