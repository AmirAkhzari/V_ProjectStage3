-- A19 (PR-A): catalog.categories and catalog.distributor_products read model + FORCE RLS.
-- Shopkeepers read only published offers scoped by app.catalog_scope ('all' or 'primary').
-- Admin master catalog.products / distributor_pricing tables are deferred to admin slices.

CREATE SCHEMA IF NOT EXISTS catalog;

CREATE TABLE catalog.categories (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  slug text UNIQUE,
  parent_id uuid NULL REFERENCES catalog.categories(id),
  sort integer NOT NULL DEFAULT 0
);

CREATE TABLE catalog.distributor_products (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  distributor_id uuid NOT NULL REFERENCES tenancy.distributors(id),
  product_id uuid NULL,
  barcode text NULL,
  name text NOT NULL,
  brand text,
  size text,
  category_id uuid NULL REFERENCES catalog.categories(id),
  sub_category text,
  sku text,
  image_url text,
  price_per_case bigint NOT NULL CHECK (price_per_case > 0),
  compare_at_price bigint NULL CHECK (compare_at_price IS NULL OR compare_at_price > price_per_case),
  stock_in_cases integer NOT NULL DEFAULT 0 CHECK (stock_in_cases >= 0),
  min_order_qty integer NOT NULL DEFAULT 1 CHECK (min_order_qty >= 1),
  units_per_case integer NOT NULL DEFAULT 1 CHECK (units_per_case >= 1),
  available boolean NOT NULL DEFAULT true,
  is_published boolean NOT NULL DEFAULT false,
  updated_at timestamp with time zone NOT NULL DEFAULT now()
);

CREATE INDEX distributor_products_dist_published_idx
  ON catalog.distributor_products USING btree (distributor_id, is_published);

CREATE UNIQUE INDEX distributor_products_dist_barcode_unique
  ON catalog.distributor_products (distributor_id, barcode)
  WHERE barcode IS NOT NULL;

ALTER TABLE catalog.categories ENABLE ROW LEVEL SECURITY;
ALTER TABLE catalog.categories FORCE ROW LEVEL SECURITY;

CREATE POLICY categories_shopkeeper_read ON catalog.categories
  FOR SELECT
  USING (
    current_setting('app.shopkeeper_id', true) IS DISTINCT FROM NULL
    AND current_setting('app.shopkeeper_id', true) IS DISTINCT FROM ''
  );

ALTER TABLE catalog.distributor_products ENABLE ROW LEVEL SECURITY;
ALTER TABLE catalog.distributor_products FORCE ROW LEVEL SECURITY;

CREATE POLICY distributor_products_shopkeeper_read ON catalog.distributor_products
  FOR SELECT
  USING (
    is_published = true
    AND EXISTS (SELECT 1 FROM tenancy.distributors d WHERE d.id = distributor_id AND d.status = 'active')
    AND current_setting('app.shopkeeper_id', true) IS DISTINCT FROM NULL
    AND current_setting('app.shopkeeper_id', true) IS DISTINCT FROM ''
    AND (
      COALESCE(current_setting('app.catalog_scope', true), 'none') = 'all'
      OR (
        COALESCE(current_setting('app.catalog_scope', true), 'none') = 'primary'
        AND current_setting('app.primary_distributor_id', true) IS NOT DISTINCT FROM distributor_id::text
      )
    )
  );

DO $a19$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vproject_migrator') THEN
    ALTER TABLE catalog.categories OWNER TO vproject_migrator;
    ALTER TABLE catalog.distributor_products OWNER TO vproject_migrator;
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vproject_app') THEN
    GRANT USAGE ON SCHEMA catalog TO vproject_app;
    GRANT SELECT ON TABLE
      catalog.categories,
      catalog.distributor_products
      TO vproject_app;
  END IF;
END
$a19$;

REVOKE ALL ON TABLE catalog.categories FROM PUBLIC;
REVOKE ALL ON TABLE catalog.distributor_products FROM PUBLIC;
