-- B13 replay rows belong to the caller and the exact selected tenant (or platform scope).
DO $b13$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vproject_app') THEN
    EXECUTE $policy$
      CREATE POLICY idempotency_keys_product_create ON platform.idempotency_keys
      TO vproject_app
      USING (
        subject_id <> ''
        AND current_setting('app.subject_id', true) IS NOT DISTINCT FROM subject_id
        AND COALESCE(current_setting('app.subject_type', true), 'none') = 'staff'
        AND (
          (COALESCE(current_setting('app.is_platform', true), 'off') = 'true'
            AND scope = 'B13:platform')
          OR (
            current_setting('app.distributor_id', true) IS DISTINCT FROM NULL
            AND current_setting('app.distributor_id', true) IS DISTINCT FROM ''
            AND scope LIKE 'B13:%'
            AND current_setting('app.distributor_id', true) IS NOT DISTINCT FROM substring(scope FROM 5)
          )
        )
      )
      WITH CHECK (
        subject_id <> ''
        AND current_setting('app.subject_id', true) IS NOT DISTINCT FROM subject_id
        AND COALESCE(current_setting('app.subject_type', true), 'none') = 'staff'
        AND (
          (COALESCE(current_setting('app.is_platform', true), 'off') = 'true'
            AND scope = 'B13:platform')
          OR (
            current_setting('app.distributor_id', true) IS DISTINCT FROM NULL
            AND current_setting('app.distributor_id', true) IS DISTINCT FROM ''
            AND scope LIKE 'B13:%'
            AND current_setting('app.distributor_id', true) IS NOT DISTINCT FROM substring(scope FROM 5)
          )
        )
      )
    $policy$;
  END IF;
END
$b13$;
