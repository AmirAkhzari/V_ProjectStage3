-- Production role/schema bootstrap for a hosted Postgres (Neon and equivalents).
--
-- WHY THIS FILE EXISTS
-- `db/roles.sql` and `db/local-grants.sql` are local-only by design: `assertLocalRolesTarget`
-- (src/platform/db/localRoles.ts) hard-fails when NODE_ENV=production, and again when the target
-- host is not loopback/Testcontainers. So `db:migrate --apply-roles` can never target a hosted
-- database, and nothing else in the repo establishes the roles or the schema USAGE grants there.
-- Without those grants the migrations succeed and the API still cannot read: `vproject_app` ends up
-- with no USAGE on membership/catalog/payment/marketing/reporting, and `SHOP_ACCESS_SELECT`
-- (src/modules/tenancy/application/shopAccess.ts) fails with `permission denied for schema membership`.
-- CI never catches this because the test harness always applies local-grants.sql.
--
-- HOW TO RUN
-- Connect as the database OWNER (not as vproject_migrator) and run this file TWICE:
--   1. before `db:migrate` — creates the roles and the database-level privileges;
--   2. after  `db:migrate` — the schemas now exist, so the USAGE/ownership grants apply.
-- It is idempotent, so re-running is safe.
--
-- NO PASSWORDS ARE STORED HERE (AppSec H-1). Set them from the secret manager, once, per role:
--   ALTER ROLE vproject_app      LOGIN PASSWORD '<from secret manager>';
--   ALTER ROLE vproject_identity LOGIN PASSWORD '<from secret manager>';
--   ALTER ROLE vproject_worker   LOGIN PASSWORD '<from secret manager>';
--   ALTER ROLE vproject_migrator LOGIN PASSWORD '<from secret manager>';
-- Give each role its own password. The API must connect as vproject_app / vproject_identity:
-- the RESTRICTIVE policies in 0029 are scoped `TO vproject_app`, so connecting as the owner
-- silently removes the "a driver never marks their own delivery delivered" invariant.

DO $roles$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vproject_migrator') THEN
    CREATE ROLE vproject_migrator LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOINHERIT;
  ELSE
    ALTER ROLE vproject_migrator NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vproject_app') THEN
    CREATE ROLE vproject_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOINHERIT NOBYPASSRLS;
  ELSE
    ALTER ROLE vproject_app NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vproject_worker') THEN
    CREATE ROLE vproject_worker LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOINHERIT NOBYPASSRLS;
  ELSE
    ALTER ROLE vproject_worker NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vproject_identity') THEN
    CREATE ROLE vproject_identity LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOINHERIT NOBYPASSRLS;
  ELSE
    ALTER ROLE vproject_identity NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  END IF;
END
$roles$;

-- Database-level: the migrator creates the schemas, so it needs CREATE; the rest only connect.
DO $db$
BEGIN
  EXECUTE format(
    'GRANT CONNECT ON DATABASE %I TO vproject_app, vproject_worker, vproject_identity, vproject_migrator',
    current_database()
  );
  EXECUTE format('GRANT CREATE ON DATABASE %I TO vproject_migrator', current_database());
END
$db$;

-- 0001 creates objects in `public`; without ownership it fails with
-- `permission denied for schema public` when run as vproject_migrator.
ALTER SCHEMA public OWNER TO vproject_migrator;--> statement-breakpoint
REVOKE ALL ON SCHEMA public FROM PUBLIC;--> statement-breakpoint
REVOKE CREATE ON SCHEMA public FROM PUBLIC;--> statement-breakpoint

-- Future objects owned by the migrator must not be readable by PUBLIC.
ALTER DEFAULT PRIVILEGES FOR ROLE vproject_migrator REVOKE ALL ON TABLES FROM PUBLIC;--> statement-breakpoint
ALTER DEFAULT PRIVILEGES FOR ROLE vproject_migrator REVOKE ALL ON SEQUENCES FROM PUBLIC;--> statement-breakpoint
ALTER DEFAULT PRIVILEGES FOR ROLE vproject_migrator REVOKE ALL ON FUNCTIONS FROM PUBLIC;--> statement-breakpoint

-- Schema-level. Mirrors db/local-grants.sql, but skips schemas that do not exist yet so the same
-- file works before and after the migrations. `identity` is deliberately excluded from the app and
-- worker grants: the app role must never reach identity.* (0002 / AppSec).
DO $schemas$
DECLARE
  s text;
BEGIN
  FOR s IN
    SELECT nspname FROM pg_namespace
     WHERE nspname IN ('tenancy', 'customers', 'catalog', 'ordering', 'delivery', 'payment',
                       'membership', 'marketing', 'notification', 'reporting', 'platform')
     ORDER BY nspname
  LOOP
    EXECUTE format('ALTER SCHEMA %I OWNER TO vproject_migrator', s);
    EXECUTE format('GRANT USAGE ON SCHEMA %I TO vproject_app, vproject_worker', s);
  END LOOP;

  IF EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'identity') THEN
    ALTER SCHEMA identity OWNER TO vproject_migrator;
    GRANT USAGE ON SCHEMA identity TO vproject_identity;
  END IF;
END
$schemas$;

-- Optional hardening, left OFF by default for hosted providers: roles.sql also runs
--   REVOKE ALL ON DATABASE <db> FROM PUBLIC;
-- which removes the implicit CONNECT every other role has. On Neon that can affect provider
-- management roles, so decide it deliberately rather than inheriting it from the local script.
