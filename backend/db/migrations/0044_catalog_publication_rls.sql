-- Safe Publication RLS policies and least-privilege runtime grants for B84/B85.
DROP POLICY IF EXISTS managed_offers_closed ON catalog.managed_offers;
--> statement-breakpoint
CREATE POLICY managed_offers_staff ON catalog.managed_offers
  USING (
    current_setting('app.subject_type', true) IS NOT DISTINCT FROM 'staff'
    AND current_setting('app.distributor_id', true) IS NOT DISTINCT FROM distributor_id::text
  )
  WITH CHECK (
    current_setting('app.subject_type', true) IS NOT DISTINCT FROM 'staff'
    AND current_setting('app.distributor_id', true) IS NOT DISTINCT FROM distributor_id::text
  );
--> statement-breakpoint
CREATE POLICY distributor_products_staff ON catalog.distributor_products
  USING (
    current_setting('app.subject_type', true) IS NOT DISTINCT FROM 'staff'
    AND current_setting('app.distributor_id', true) IS NOT DISTINCT FROM distributor_id::text
  )
  WITH CHECK (
    current_setting('app.subject_type', true) IS NOT DISTINCT FROM 'staff'
    AND current_setting('app.distributor_id', true) IS NOT DISTINCT FROM distributor_id::text
  );
--> statement-breakpoint
CREATE POLICY idempotency_keys_catalog_pub ON platform.idempotency_keys
  USING (
    current_setting('app.subject_type', true) IS NOT DISTINCT FROM 'staff'
    AND scope IS NOT DISTINCT FROM ('CATPUB:' || current_setting('app.distributor_id', true))
    AND subject_id IS NOT DISTINCT FROM current_setting('app.subject_id', true)
  )
  WITH CHECK (
    current_setting('app.subject_type', true) IS NOT DISTINCT FROM 'staff'
    AND scope IS NOT DISTINCT FROM ('CATPUB:' || current_setting('app.distributor_id', true))
    AND subject_id IS NOT DISTINCT FROM current_setting('app.subject_id', true)
  );
--> statement-breakpoint
DO $pub$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vproject_app') THEN
    GRANT SELECT, INSERT ON catalog.managed_offers TO vproject_app;
    GRANT UPDATE (offer_id, revision) ON catalog.managed_offers TO vproject_app;
    GRANT SELECT, INSERT ON catalog.distributor_products TO vproject_app;
    GRANT UPDATE (
      name,
      brand,
      sku,
      size,
      image_url,
      category_id,
      sub_category,
      price_per_case,
      compare_at_price,
      stock_in_cases,
      min_order_qty,
      units_per_case,
      available,
      is_published,
      updated_at
    ) ON catalog.distributor_products TO vproject_app;
    GRANT UPDATE (name) ON catalog.categories TO vproject_app;
  END IF;
END
$pub$;
