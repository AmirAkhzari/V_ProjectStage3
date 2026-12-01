-- FIX-0024: forward-only fix for Finding B (fail-open) and Finding A (not re-runnable) in
-- 0023's customers.shopkeepers_guard_self_write(). 0001-0023 are untouched.
-- Idempotent (safe to apply twice: CREATE OR REPLACE plus DROP TRIGGER IF EXISTS) and no data is
-- touched. An unset or empty app.subject_type/app.is_platform GUC is read as '' and denied.
CREATE OR REPLACE FUNCTION customers.shopkeepers_guard_self_write()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, customers, pg_temp
AS $guard24$
DECLARE
  -- Read once, so every condition below is a non-NULL boolean (Finding B: an unset GUC used to
  -- make `NOT (NULL AND ...)` NULL, which skipped the check and let a raw app connection write).
  v_subject text := COALESCE(current_setting('app.subject_type', true), '');
  v_platform text := COALESCE(current_setting('app.is_platform', true), '');
BEGIN
  -- The migrator, the test owner and any other role keep their existing behaviour.
  IF current_user <> 'vproject_app' THEN
    RETURN NEW;
  END IF;
  -- B35/B36 and the platform scope are the operational writers.
  IF v_platform = 'true' OR v_subject = 'staff' THEN
    RETURN NEW;
  END IF;
  IF NEW.status IS DISTINCT FROM OLD.status THEN
    RAISE EXCEPTION 'shopkeeper status is not writable in shop context'
      USING ERRCODE = '42501';
  END IF;
  -- A16 may make the one-time choice from NULL, but may never move a chosen shop. Written
  -- positively: an unset or empty subject GUC is '' and falls through to the denial (fail closed).
  IF NEW.primary_distributor_id IS DISTINCT FROM OLD.primary_distributor_id THEN
    IF v_subject = 'shopkeeper'
       AND OLD.primary_distributor_id IS NULL
       AND NEW.primary_distributor_id IS NOT NULL THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'shopkeeper primary distributor is not writable in shop context'
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$guard24$;

-- No other role executes the trigger function directly; the trigger itself still fires.
REVOKE ALL ON FUNCTION customers.shopkeepers_guard_self_write() FROM PUBLIC;

DO $fix0024owner$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vproject_migrator') THEN
    ALTER FUNCTION customers.shopkeepers_guard_self_write() OWNER TO vproject_migrator;
  END IF;
END
$fix0024owner$;

-- Re-runnable (Finding A). Drizzle applies a migration in one transaction, so there is no window
-- without the trigger. The definition is identical to 0023's.
DROP TRIGGER IF EXISTS shopkeepers_guard_self_write ON customers.shopkeepers;
CREATE TRIGGER shopkeepers_guard_self_write
  BEFORE UPDATE OF status, primary_distributor_id ON customers.shopkeepers
  FOR EACH ROW
  EXECUTE FUNCTION customers.shopkeepers_guard_self_write();

COMMENT ON FUNCTION customers.shopkeepers_guard_self_write() IS
  'FIX-0024: a shop context (subject_type ''shopkeeper'') may set its primary distributor once, from NULL to non-NULL; status is never writable there. Staff and platform keep B35/B36, and an unset or empty subject_type/is_platform GUC is treated as '''' and denied (fail closed).';
