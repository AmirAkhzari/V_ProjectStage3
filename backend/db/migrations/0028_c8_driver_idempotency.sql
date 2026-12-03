-- C8: submitting the delivery code is idempotent, and 0023 binds every app-role idempotency row to
-- a reviewed scope prefix. This adds the driver-bound prefix: the row's scope and its subject must
-- both equal `app.driver_id`, so a driver can neither plant a key for another driver nor replay it.
-- Permissive, like 0023's policies: it only widens what the driver's own tenant transaction may
-- write, and every condition is NULL when the GUC is unset, so the write still fails closed.
DO $idem$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vproject_app') THEN
    EXECUTE $p$DROP POLICY IF EXISTS idempotency_keys_driver ON platform.idempotency_keys$p$;
    EXECUTE $p$CREATE POLICY idempotency_keys_driver ON platform.idempotency_keys
      TO vproject_app
      USING (
        scope = 'C8:' || NULLIF(current_setting('app.driver_id', true), '')
        AND subject_id = NULLIF(current_setting('app.driver_id', true), '')
      )
      WITH CHECK (
        scope = 'C8:' || NULLIF(current_setting('app.driver_id', true), '')
        AND subject_id = NULLIF(current_setting('app.driver_id', true), '')
      )$p$;
  END IF;
END
$idem$;
