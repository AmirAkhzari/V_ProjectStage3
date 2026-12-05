-- MR-1: fail-closed role invariants, asserted after every earlier migration has run.
--
-- WHY: 0001/0002/0005-0012 read the bypass GUC as
--   allow_missing boolean := current_setting('vproject.allow_missing_roles', true) = 'on';
-- With the GUC unset that expression is NULL, not false, so their `IF ... AND NOT allow_missing`
-- guard evaluates to NULL and never raises. Verified on PG16: the guard is skipped and the
-- migration "succeeds" while every role-guarded GRANT inside it is silently omitted. Ten frozen
-- files carry that pattern; they stay byte-identical (see tests/unit/migration-immutability.test.ts)
-- and this forward migration is what makes the end state fail closed.
--
-- The ONLY bypass is an explicit 'on'. COALESCE turns unset into 'off'; '' is not 'on' either.
-- migrate.ts additionally refuses the bypass in production and on any non-local target.
--
-- Idempotent: this block only reads catalogs, so applying it twice is clean.

DO $mr1$
DECLARE
  -- Read once through COALESCE so every test below is a non-NULL boolean.
  bypass boolean := COALESCE(current_setting('vproject.allow_missing_roles', true), 'off') = 'on';
  app_roles text[] := ARRAY['vproject_app', 'vproject_identity', 'vproject_worker'];
  all_roles text[] := ARRAY['vproject_app', 'vproject_identity', 'vproject_worker', 'vproject_migrator'];
  missing text;
  violations text := '';
  r record;
  db_owner oid;
BEGIN
  IF bypass THEN
    RAISE NOTICE 'MR-1: role invariants bypassed (vproject.allow_missing_roles=on); local/test only';
    RETURN;
  END IF;

  -- 1. Every vproject_* role must exist. Fail closed on the first missing one.
  missing := (
    SELECT string_agg(want, ' ' ORDER BY want)
      FROM unnest(all_roles) AS want
     WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = want)
  );
  IF missing IS NOT NULL THEN
    RAISE EXCEPTION 'MR-1: required database roles are missing: % (provision them before migrate)', missing
      USING ERRCODE = '42501';
  END IF;

  db_owner := (SELECT datdba FROM pg_database WHERE datname = current_database());

  -- 2. The three runtime roles must be unprivileged and must not be able to reach owner power.
  FOR r IN
    SELECT oid, rolname, rolsuper, rolbypassrls, rolcreaterole
      FROM pg_roles
     WHERE rolname = ANY(app_roles)
     ORDER BY rolname
  LOOP
    IF r.rolsuper THEN
      violations := violations || ' ' || r.rolname || ':SUPERUSER';
    END IF;
    IF r.rolbypassrls THEN
      violations := violations || ' ' || r.rolname || ':BYPASSRLS';
    END IF;
    IF r.rolcreaterole THEN
      violations := violations || ' ' || r.rolname || ':CREATEROLE';
    END IF;

    -- Owning an RLS table lets the role ALTER/DROP its policies, so ownership defeats RLS.
    IF EXISTS (
      SELECT 1 FROM pg_class c
       WHERE c.relowner = r.oid AND c.relkind IN ('r', 'p') AND c.relrowsecurity
    ) THEN
      violations := violations || ' ' || r.rolname || ':OWNS_RLS_TABLE';
    END IF;

    -- Transitive membership: a grant through an intermediate role is the same escalation.
    IF EXISTS (
      WITH RECURSIVE reachable AS (
        SELECT m.roleid FROM pg_auth_members m WHERE m.member = r.oid
        UNION
        SELECT m.roleid FROM pg_auth_members m JOIN reachable g ON m.member = g.roleid
      )
      SELECT 1 FROM reachable g
       WHERE g.roleid = db_owner
          OR g.roleid = (SELECT oid FROM pg_roles WHERE rolname = 'vproject_migrator')
    ) THEN
      violations := violations || ' ' || r.rolname || ':MEMBER_OF_OWNER_OR_MIGRATOR';
    END IF;
  END LOOP;

  -- 3. The migrator owns the schema, so it must not be a superuser either.
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vproject_migrator' AND rolsuper) THEN
    violations := violations || ' vproject_migrator:SUPERUSER';
  END IF;

  IF violations <> '' THEN
    RAISE EXCEPTION 'MR-1: role invariants violated:%', violations
      USING ERRCODE = '42501';
  END IF;
END
$mr1$;
