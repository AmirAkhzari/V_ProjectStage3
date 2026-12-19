-- B18: staff may read the shared category taxonomy, never modify it in this slice.
CREATE POLICY categories_staff_read ON catalog.categories
  FOR SELECT
  USING (
    COALESCE(current_setting('app.subject_type', true), '') = 'staff'
    AND (
      COALESCE(current_setting('app.is_platform', true), '') = 'true'
      OR (current_setting('app.distributor_id', true) IS DISTINCT FROM NULL AND current_setting('app.distributor_id', true) IS DISTINCT FROM '')
    )
  );
