-- Product edits apply only to the editable master record, never to live offers.
ALTER TABLE catalog.products ADD COLUMN revision integer NOT NULL DEFAULT 1 CHECK (revision >= 1);
--> statement-breakpoint
CREATE POLICY products_staff_update ON catalog.products FOR UPDATE USING (
  COALESCE(current_setting('app.subject_type', true), '') = 'staff'
  AND (COALESCE(current_setting('app.is_platform', true), '') = 'true'
    OR (owner_distributor_id IS NOT NULL
      AND current_setting('app.distributor_id', true) IS NOT DISTINCT FROM owner_distributor_id::text))
) WITH CHECK (
  COALESCE(current_setting('app.subject_type', true), '') = 'staff'
  AND (COALESCE(current_setting('app.is_platform', true), '') = 'true'
    OR (owner_distributor_id IS NOT NULL
      AND current_setting('app.distributor_id', true) IS NOT DISTINCT FROM owner_distributor_id::text))
);
--> statement-breakpoint
DO $b14$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vproject_app') THEN
    GRANT UPDATE (name, brand, sku, category, sub_category, size, image_url, description,
      price, original, units_per_case, min_order_qty, active, revision) ON catalog.products TO vproject_app;
  END IF;
END
$b14$;
