-- Master products are drafts/catalog records, not published distributor offers.
CREATE TABLE catalog.products (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_distributor_id uuid REFERENCES tenancy.distributors(id),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  brand text NOT NULL CHECK (length(brand) BETWEEN 1 AND 200),
  sku text NOT NULL CHECK (length(sku) BETWEEN 1 AND 200),
  category text NOT NULL CHECK (length(category) BETWEEN 1 AND 200),
  sub_category text NOT NULL CHECK (length(sub_category) BETWEEN 1 AND 200),
  size text NOT NULL CHECK (length(size) BETWEEN 1 AND 200),
  image_url text NOT NULL CHECK (length(image_url) BETWEEN 1 AND 2048),
  description text CHECK (length(description) <= 4000),
  price bigint NOT NULL CHECK (price > 0 AND price <= 9007199254740991),
  original bigint CHECK (original IS NULL OR (original > price AND original <= 9007199254740991)),
  units_per_case integer NOT NULL CHECK (units_per_case > 0),
  min_order_qty integer NOT NULL CHECK (min_order_qty > 0),
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
ALTER TABLE catalog.products ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE catalog.products FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY products_staff_read ON catalog.products FOR SELECT USING (
  COALESCE(current_setting('app.subject_type', true), '') = 'staff'
  AND (COALESCE(current_setting('app.is_platform', true), '') = 'true'
    OR (current_setting('app.distributor_id', true) IS DISTINCT FROM NULL
      AND current_setting('app.distributor_id', true) IS DISTINCT FROM ''
      AND (owner_distributor_id IS NULL OR current_setting('app.distributor_id', true) IS NOT DISTINCT FROM owner_distributor_id::text)))
);
--> statement-breakpoint
CREATE POLICY products_staff_insert ON catalog.products FOR INSERT WITH CHECK (
  COALESCE(current_setting('app.subject_type', true), '') = 'staff'
  AND ((COALESCE(current_setting('app.is_platform', true), '') = 'true'
      AND owner_distributor_id IS NULL)
    OR (current_setting('app.distributor_id', true) IS DISTINCT FROM NULL
      AND current_setting('app.distributor_id', true) IS DISTINCT FROM ''
      AND current_setting('app.distributor_id', true) IS NOT DISTINCT FROM owner_distributor_id::text))
);
--> statement-breakpoint
DO $products$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vproject_migrator') THEN
    ALTER TABLE catalog.products OWNER TO vproject_migrator;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vproject_app') THEN
    GRANT SELECT, INSERT ON TABLE catalog.products TO vproject_app;
  END IF;
END
$products$;
--> statement-breakpoint
REVOKE ALL ON TABLE catalog.products FROM PUBLIC;
