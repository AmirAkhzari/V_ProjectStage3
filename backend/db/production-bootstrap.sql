\set ON_ERROR_STOP on
-- Production role/schema bootstrap for a hosted Postgres (Neon and equivalents). Bootstrap v2 (C3).
--
-- HOW TO RUN (PB-1)
--   As the database OWNER, a NON-superuser with CREATEROLE. Never as a superuser, never as vproject_migrator:
--     psql "<owner url>" -v ON_ERROR_STOP=1 -1 -f db/production-bootstrap.sql
--   The file owns its transaction (BEGIN ... COMMIT below), so it is atomic with or without -1. Any failure,
--   including the final assert, commits nothing. A-37-2: the final assert also checks that the whole run took
--   place in the single transaction that began at BEGIN (pg_current_xact_id() is unchanged).
--   Run it once before `db:migrate` and once after (the schemas exist then). Re-running is safe.
--   Set passwords separately, with `\password`. Never put a password in this file. See DEPLOY_ENV.md.
--
-- WHY THIS FILE EXISTS
--   `db/roles.sql` and `db/local-grants.sql` are local-only by design: `assertLocalRolesTarget`
--   (src/platform/db/localRoles.ts) refuses NODE_ENV=production and non-local hosts. So nothing else in the
--   repo creates the roles or the schema USAGE grants on a hosted database. Without those grants the
--   migrations succeed and the API still cannot read.
--
-- WHAT IT DOES, IN ORDER
--   1. Roles: created if absent. NOINHERIT is re-asserted every run. A non-superuser owner cannot ALTER
--      SUPERUSER, CREATEDB, CREATEROLE, REPLICATION or BYPASSRLS (it fails even when the value already
--      matches), so those are never ALTERed here. If one is wrong, the final assert names it.
--   2. Membership (C2R-2): the owner gets vproject_migrator WITH INHERIT FALSE, SET TRUE. That is what lets it
--      SET ROLE vproject_migrator below, and it is the only grant to the migrator this file makes.
--   3. Database (PB-5): PUBLIC, and the four roles, lose every database privilege (CONNECT, CREATE, TEMP); then
--      CONNECT goes back to the four roles and CREATE to the migrator. TEMP stays with nobody.
--   4. Runtime settings (PB-6): ALTER ROLE ... SET timeouts, re-applied every run.
--   5. Ownership and grants: schemas are owned by the migrator. The migrator-owned objects and grants are made
--      under SET ROLE vproject_migrator (the owner cannot GRANT on schemas it no longer owns).
--   6. Final assert: raises unless everything above is exactly as intended (membership, attributes, owners,
--      USAGE, database privileges, runtime settings).
--
-- NOTE ON db/migrations/0001_platform_infra.sql (frozen, not edited): its REVOKE statements on `public` and
-- the default privileges run as the migrator. They are NON-AUTHORITATIVE. This file's REVOKEs in steps 3 and 5
-- are the authoritative ones, and the final assert checks their result.

BEGIN;
-- A-37-2: remember this transaction's id. The final assert compares it with pg_current_xact_id() again.
SELECT set_config('vproject.bootstrap_xid', pg_current_xact_id()::text, true);
-- A-37-1: CREATE ROLE by the owner must not record a self-grant (PG16 createrole_self_grant), or the owner
-- would gain an inheriting membership of every role it creates. C3-5: resolve names only in catalogs.
SET LOCAL createrole_self_grant = '';
SET LOCAL search_path = pg_catalog, pg_temp;

-- 1. Roles.
DO $roles$
DECLARE
  r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['vproject_migrator', 'vproject_app', 'vproject_worker', 'vproject_identity', 'vproject_plan'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('CREATE ROLE %I LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOINHERIT NOBYPASSRLS', r);
    END IF;
    EXECUTE format('ALTER ROLE %I NOINHERIT', r);
  END LOOP;
END
$roles$;

-- 2. Membership. Must come before step 5 (SET ROLE). Creates no migrator privilege beyond SET.
GRANT vproject_migrator TO CURRENT_USER WITH INHERIT FALSE, SET TRUE;

-- 3. Database-level privileges. PUBLIC's implicit CONNECT and TEMP are removed; the owner is unaffected.
DO $db$
BEGIN
  EXECUTE format('REVOKE ALL ON DATABASE %I FROM PUBLIC, vproject_app, vproject_worker, vproject_identity, vproject_migrator, vproject_plan',
                 current_database());
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO vproject_app, vproject_worker, vproject_identity, vproject_migrator, vproject_plan',
                 current_database());
  EXECUTE format('GRANT CREATE ON DATABASE %I TO vproject_migrator', current_database());
END
$db$;

-- 4. Runtime settings (PB-6). ALTER ROLE ... SET is cluster-wide for the role. The MR-1 preflight reads the
--    same values from pg_db_role_setting (src/platform/db/migrate.ts, RUNTIME_ROLE_SETTINGS).
--    Runtime statement_timeout must stay below the Vercel function maxDuration (DEPLOY_ENV.md).
ALTER ROLE vproject_app      SET statement_timeout = '15s';
ALTER ROLE vproject_app      SET lock_timeout = '5s';
ALTER ROLE vproject_app      SET idle_in_transaction_session_timeout = '30s';
ALTER ROLE vproject_identity SET statement_timeout = '15s';
ALTER ROLE vproject_identity SET lock_timeout = '5s';
ALTER ROLE vproject_identity SET idle_in_transaction_session_timeout = '30s';
ALTER ROLE vproject_worker   SET statement_timeout = '60s';
ALTER ROLE vproject_worker   SET lock_timeout = '5s';
ALTER ROLE vproject_worker   SET idle_in_transaction_session_timeout = '30s';
ALTER ROLE vproject_migrator SET statement_timeout = '15min';
ALTER ROLE vproject_migrator SET lock_timeout = '10s';
ALTER ROLE vproject_migrator SET idle_in_transaction_session_timeout = '60s';

-- 5a. Ownership, as the owner (it still owns public and new schemas; the membership above allows the move).
--     A schema already owned by the migrator is left alone, so the owner never needs ownership it no longer has.
DO $owners$
DECLARE
  s text;
BEGIN
  FOR s IN SELECT nspname FROM pg_namespace
            WHERE nspname IN ('public', 'tenancy', 'customers', 'catalog', 'ordering', 'delivery', 'payment',
                              'membership', 'marketing', 'notification', 'reporting', 'platform', 'identity')
            ORDER BY nspname
  LOOP
    IF (SELECT pg_get_userbyid(nspowner) FROM pg_namespace WHERE nspname = s) <> 'vproject_migrator' THEN
      EXECUTE format('ALTER SCHEMA %I OWNER TO vproject_migrator', s);
    END IF;
  END LOOP;
END
$owners$;

-- 5b. Migrator-owned grants and revokes, made as the migrator.
SET ROLE vproject_migrator;

-- vproject_plan (PB-plan): reads the migration journal for `db:plan` and nothing else. Granted here, as the migrator
-- (the journal's owner), only when the journal exists, so run 1 (before migrate) skips it and run 2 adds it.
-- Granted only when the migrator owns the schema and the journal. If another role applied the migrations, the grant is
-- skipped and `db:plan` then fails with permission denied on the journal (it never silently passes).
DO $plan$
BEGIN
  -- Catalog lookups only: to_regclass() would need USAGE on the drizzle schema, which the migrator may not have.
  IF EXISTS (SELECT 1 FROM pg_namespace n WHERE n.nspname = 'drizzle' AND pg_get_userbyid(n.nspowner) = 'vproject_migrator')
     AND EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                  WHERE n.nspname = 'drizzle' AND c.relname = '__drizzle_migrations' AND c.relkind = 'r'
                    AND pg_get_userbyid(c.relowner) = 'vproject_migrator') THEN
    GRANT USAGE ON SCHEMA drizzle TO vproject_plan;
    GRANT SELECT ON TABLE drizzle.__drizzle_migrations TO vproject_plan;
  END IF;
END
$plan$;

-- 0001 creates objects in `public`. PUBLIC may not create there, and may not read the migrator's future objects.
REVOKE ALL ON SCHEMA public FROM PUBLIC;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE vproject_migrator REVOKE ALL ON TABLES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE vproject_migrator REVOKE ALL ON SEQUENCES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE vproject_migrator REVOKE ALL ON FUNCTIONS FROM PUBLIC;

-- Schema USAGE. Mirrors db/local-grants.sql, skipping schemas that do not exist yet, so the same file works
-- before and after the migrations. `identity` is excluded from the app and worker grants: the app role must
-- never reach identity.* (0002 / AppSec).
DO $schemas$
DECLARE
  s text;
BEGIN
  FOR s IN SELECT nspname FROM pg_namespace
            WHERE nspname IN ('tenancy', 'customers', 'catalog', 'ordering', 'delivery', 'payment',
                              'membership', 'marketing', 'notification', 'reporting', 'platform')
            ORDER BY nspname
  LOOP
    EXECUTE format('GRANT USAGE ON SCHEMA %I TO vproject_app, vproject_worker', s);
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'identity') THEN
    GRANT USAGE ON SCHEMA identity TO vproject_identity;
  END IF;
END
$schemas$;

RESET ROLE;

-- 6. Final assert. Collects every mismatch, then raises once. Under -1 the raise rolls the whole file back.
DO $assert$
DECLARE
  roles text[] := ARRAY['vproject_migrator', 'vproject_app', 'vproject_worker', 'vproject_identity', 'vproject_plan'];
  app_schemas text[] := ARRAY['tenancy', 'customers', 'catalog', 'ordering', 'delivery', 'payment',
                              'membership', 'marketing', 'notification', 'reporting', 'platform'];
  problems text[] := ARRAY[]::text[];
  membership_ok boolean;
  rec record;
  s text;
  r text;
BEGIN
  -- A-37-2: the whole file ran in the transaction that began at BEGIN.
  -- IS DISTINCT FROM: an unset GUC (NULL) is "distinct", so it fails closed (scripts/check-sql-guards.mjs).
  IF current_setting('vproject.bootstrap_xid', true) IS DISTINCT FROM pg_current_xact_id()::text THEN
    problems := array_append(problems, 'transaction: the bootstrap did not run in a single transaction');
  END IF;

  -- A-37-1 / N-37-6: the allowlist, in BOTH directions. A row that touches a vproject role (granted to it, or to
  -- another role) is allowed only if it matches the predicate below, which is MEMBERSHIP_ALLOWED_SQL in
  -- src/platform/db/migrate.ts (the preflight runs the same text). Allowed: the creator's ADMIN-only row on a
  -- vproject role, granted by a superuser; and the owner's SET-only row on vproject_migrator, granted by the owner.
  -- The owner is the database owner. Exactly one owner row must exist.
  SELECT NOT EXISTS (SELECT 1 FROM pg_auth_members a
                       JOIN pg_roles r ON r.oid = a.roleid
                       JOIN pg_roles m ON m.oid = a.member
                       JOIN pg_roles g ON g.oid = a.grantor
                      WHERE (r.rolname = ANY(ARRAY['vproject_migrator', 'vproject_app', 'vproject_worker', 'vproject_identity', 'vproject_plan']) OR m.rolname = ANY(ARRAY['vproject_migrator', 'vproject_app', 'vproject_worker', 'vproject_identity', 'vproject_plan']))
                        AND NOT ((a.admin_option AND NOT a.inherit_option AND NOT a.set_option AND g.rolsuper AND r.rolname = ANY(ARRAY['vproject_migrator', 'vproject_app', 'vproject_worker', 'vproject_identity', 'vproject_plan']) AND NOT m.rolname = ANY(ARRAY['vproject_migrator', 'vproject_app', 'vproject_worker', 'vproject_identity', 'vproject_plan']) AND a.member = (SELECT datdba FROM pg_database WHERE datname = current_database())) OR (r.rolname = 'vproject_migrator' AND a.set_option AND NOT a.inherit_option AND NOT a.admin_option AND a.grantor = a.member AND NOT m.rolname = ANY(ARRAY['vproject_migrator', 'vproject_app', 'vproject_worker', 'vproject_identity', 'vproject_plan']) AND a.member = (SELECT datdba FROM pg_database WHERE datname = current_database()))))
         AND (SELECT count(*) FROM pg_auth_members a JOIN pg_roles r ON r.oid = a.roleid
               WHERE r.rolname = 'vproject_migrator'
                 AND a.member = (SELECT datdba FROM pg_database WHERE datname = current_database())
                 AND a.grantor = a.member AND a.set_option AND NOT a.inherit_option AND NOT a.admin_option) = 1
    INTO membership_ok;
  IF NOT membership_ok THEN
    problems := array_append(problems, 'membership: a vproject role may hold only the owner''s SET-only row on vproject_migrator and the creator''s ADMIN-only rows granted by a superuser; anything else is refused (DEPLOY_ENV.md Step 0)');
  END IF;

  -- Role attributes: all five exist, can log in, and have no superuser/createdb/createrole/replication/bypassrls.
  -- NOINHERIT on all five.
  IF (SELECT count(*) FROM pg_roles WHERE rolname = ANY(roles)) <> 5 THEN
    problems := array_append(problems, 'roles: one of the five vproject roles is missing');
  END IF;
  FOR rec IN SELECT rolname, rolcanlogin, rolsuper, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls, rolinherit,
                    rolvaliduntil
               FROM pg_roles WHERE rolname = ANY(roles)
  LOOP
    IF NOT rec.rolcanlogin OR rec.rolsuper OR rec.rolcreatedb OR rec.rolcreaterole OR rec.rolreplication
       OR rec.rolbypassrls OR rec.rolinherit THEN
      problems := array_append(problems, format('attributes: %s must be LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT', rec.rolname));
    END IF;
    -- N-37-2: a password validity date in the past makes the role unusable without anyone noticing.
    IF rec.rolvaliduntil IS NOT NULL AND rec.rolvaliduntil < now() THEN
      problems := array_append(problems, format('attributes: %s has a VALID UNTIL in the past (%s)', rec.rolname, rec.rolvaliduntil));
    END IF;
  END LOOP;

  -- PB-2: a runtime role is a member of NO role. The allowlist above also covers this and the reverse direction
  -- (a role granted to a runtime role); this check keeps the PB-2 message for the common case.
  IF EXISTS (SELECT 1 FROM pg_auth_members m JOIN pg_roles mr ON mr.oid = m.member
              WHERE mr.rolname = ANY(ARRAY['vproject_app', 'vproject_worker', 'vproject_identity', 'vproject_plan'])) THEN
    problems := array_append(problems, 'membership: a runtime or plan role (vproject_app, vproject_worker, vproject_identity, vproject_plan) must not be a member of any role');
  END IF;

  -- vproject_plan: no data access, no write, no schema USAGE on an application or identity schema, no database CREATE.
  IF EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
              WHERE n.nspname = ANY(array_append(app_schemas, 'identity')) AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
                AND (has_table_privilege('vproject_plan', c.oid, 'SELECT')
                  OR has_table_privilege('vproject_plan', c.oid, 'INSERT')
                  OR has_table_privilege('vproject_plan', c.oid, 'UPDATE')
                  OR has_table_privilege('vproject_plan', c.oid, 'DELETE')
                  OR has_table_privilege('vproject_plan', c.oid, 'TRUNCATE'))) THEN
    problems := array_append(problems, 'plan: vproject_plan can read or write an application or identity table');
  END IF;
  IF EXISTS (SELECT 1 FROM pg_namespace n
              WHERE n.nspname = ANY(array_append(app_schemas, 'identity'))
                AND has_schema_privilege('vproject_plan', n.oid, 'USAGE')) THEN
    problems := array_append(problems, 'plan: vproject_plan has USAGE on an application or identity schema');
  END IF;
  IF has_database_privilege('vproject_plan', current_database(), 'CREATE') THEN
    problems := array_append(problems, 'plan: vproject_plan has CREATE on the database');
  END IF;

  -- Ownership: public, every application schema and identity (when present) belong to the migrator.
  FOR rec IN SELECT n.nspname, pg_get_userbyid(n.nspowner) AS owner FROM pg_namespace n
              WHERE n.nspname = ANY(array_append(array_append(app_schemas, 'public'), 'identity'))
  LOOP
    IF rec.owner <> 'vproject_migrator' THEN
      problems := array_append(problems, format('owner: schema %s is owned by %s, not vproject_migrator', rec.nspname, rec.owner));
    END IF;
  END LOOP;

  -- USAGE: app and worker on every existing application schema; identity on identity and platform only (A-38-1:
  -- frozen 0002:232 and 0011:13 grant platform); the app and worker roles never on identity.
  FOREACH s IN ARRAY app_schemas LOOP
    IF EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = s) THEN
      IF NOT has_schema_privilege('vproject_app', s, 'USAGE') OR NOT has_schema_privilege('vproject_worker', s, 'USAGE') THEN
        problems := array_append(problems, format('usage: vproject_app and vproject_worker need USAGE on %s', s));
      END IF;
    END IF;
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'identity') THEN
    IF NOT has_schema_privilege('vproject_identity', 'identity', 'USAGE') THEN
      problems := array_append(problems, 'usage: vproject_identity needs USAGE on identity');
    END IF;
    IF has_schema_privilege('vproject_app', 'identity', 'USAGE') OR has_schema_privilege('vproject_worker', 'identity', 'USAGE') THEN
      problems := array_append(problems, 'usage: the app and worker roles must NOT have USAGE on identity');
    END IF;
  END IF;

  -- N-37-2: app and worker hold USAGE on the intended application schemas and nothing else (public included);
  -- identity holds USAGE on identity and platform only. A schema added by hand, for example drizzle, is refused.
  FOR rec IN SELECT r.rolname, n.nspname FROM pg_roles r CROSS JOIN pg_namespace n
              WHERE r.rolname = ANY(ARRAY['vproject_app', 'vproject_worker', 'vproject_identity'])
                AND left(n.nspname, 3) <> 'pg_' AND n.nspname <> 'information_schema'
                AND has_schema_privilege(r.rolname, n.nspname, 'USAGE')
                AND NOT n.nspname = ANY(CASE WHEN r.rolname = 'vproject_identity' THEN ARRAY['identity', 'platform'] ELSE app_schemas END)
  LOOP
    problems := array_append(problems, format('usage: %s has USAGE on %s, which is not an intended schema', rec.rolname, rec.nspname));
  END LOOP;
  -- N-37-2: PUBLIC has no USAGE on schema public (an inherited USAGE would reach it too).
  IF has_schema_privilege('public', 'public', 'USAGE') THEN
    problems := array_append(problems, 'usage: PUBLIC must have no USAGE on schema public');
  END IF;

  -- Database (PB-5): PUBLIC has no CONNECT and no TEMP; the four roles have CONNECT and no TEMP; the migrator has CREATE.
  IF has_database_privilege('public', current_database(), 'CONNECT') OR has_database_privilege('public', current_database(), 'TEMP') THEN
    problems := array_append(problems, 'database: PUBLIC must have no CONNECT and no TEMP on this database');
  END IF;
  FOREACH r IN ARRAY roles LOOP
    IF NOT has_database_privilege(r, current_database(), 'CONNECT') OR has_database_privilege(r, current_database(), 'TEMP') THEN
      problems := array_append(problems, format('database: %s must have CONNECT and no TEMP', r));
    END IF;
  END LOOP;
  IF NOT has_database_privilege('vproject_migrator', current_database(), 'CREATE') THEN
    problems := array_append(problems, 'database: vproject_migrator must have CREATE');
  END IF;
  IF has_schema_privilege('public', 'public', 'CREATE') THEN
    problems := array_append(problems, 'database: PUBLIC must not have CREATE on schema public');
  END IF;

  -- Runtime settings (PB-6): these must be present on each role (contains; the values are the contract).
  FOR rec IN SELECT * FROM (VALUES
      ('vproject_app',      ARRAY['statement_timeout=15s', 'lock_timeout=5s', 'idle_in_transaction_session_timeout=30s']),
      ('vproject_identity', ARRAY['statement_timeout=15s', 'lock_timeout=5s', 'idle_in_transaction_session_timeout=30s']),
      ('vproject_worker',   ARRAY['statement_timeout=60s', 'lock_timeout=5s', 'idle_in_transaction_session_timeout=30s']),
      ('vproject_migrator', ARRAY['statement_timeout=15min', 'lock_timeout=10s', 'idle_in_transaction_session_timeout=60s'])
    ) AS v(role_name, expected)
  LOOP
    IF NOT COALESCE((SELECT s.setconfig FROM pg_db_role_setting s JOIN pg_roles p ON p.oid = s.setrole
                      WHERE s.setdatabase = 0 AND p.rolname = rec.role_name), ARRAY[]::text[]) @> rec.expected THEN
      problems := array_append(problems, format('settings: %s must have %s', rec.role_name, array_to_string(rec.expected, ', ')));
    END IF;
  END LOOP;

  -- C3-1: the four roles carry ONLY the three PB-6 keys, and only the cluster-wide (setdatabase = 0) row. A
  -- per-database override (ALTER ROLE ... IN DATABASE) or an extra key (search_path, role, ...) is refused.
  FOR rec IN SELECT r.rolname, s.setdatabase, split_part(c, '=', 1) AS setting_key
               FROM pg_db_role_setting s
               JOIN pg_roles r ON r.oid = s.setrole
               CROSS JOIN LATERAL unnest(COALESCE(s.setconfig, ARRAY[]::text[])) AS c
              WHERE r.rolname = ANY(roles)
  LOOP
    IF rec.setdatabase <> 0 THEN
      problems := array_append(problems, format('settings: %s has a database-specific setting (ALTER ROLE ... IN DATABASE); remove it', rec.rolname));
    ELSIF rec.setting_key <> ALL(ARRAY['statement_timeout', 'lock_timeout', 'idle_in_transaction_session_timeout']) THEN
      problems := array_append(problems, format('settings: %s has an unexpected setting %s; remove it (ALTER ROLE ... RESET)', rec.rolname, rec.setting_key));
    END IF;
  END LOOP;

  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION 'production bootstrap assert failed; nothing was committed: %', array_to_string(problems, ' | ')
      USING ERRCODE = 'check_violation';
  END IF;
END
$assert$;

COMMIT;
