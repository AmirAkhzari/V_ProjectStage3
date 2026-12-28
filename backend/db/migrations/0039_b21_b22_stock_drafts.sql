-- Unpublished admin stock drafts are deliberately separate from the A19 live offer read model.
CREATE TABLE catalog.stock_drafts (
  distributor_id uuid NOT NULL REFERENCES tenancy.distributors(id),
  product_id uuid NOT NULL REFERENCES catalog.products(id),
  available boolean NOT NULL DEFAULT false,
  price_override bigint CHECK (price_override IS NULL OR (price_override > 0 AND price_override <= 9007199254740991)),
  cartons_left integer NOT NULL DEFAULT 0 CHECK (cartons_left >= 0),
  revision integer NOT NULL DEFAULT 1 CHECK (revision >= 1),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (distributor_id, product_id)
);
--> statement-breakpoint
ALTER TABLE catalog.stock_drafts ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE catalog.stock_drafts FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY stock_drafts_staff ON catalog.stock_drafts
  USING (
    COALESCE(current_setting('app.subject_type', true), 'none') = 'staff'
    AND current_setting('app.distributor_id', true) IS NOT DISTINCT FROM distributor_id::text
  )
  WITH CHECK (
    COALESCE(current_setting('app.subject_type', true), 'none') = 'staff'
    AND current_setting('app.distributor_id', true) IS NOT DISTINCT FROM distributor_id::text
    AND EXISTS (SELECT 1 FROM catalog.products p WHERE p.id = stock_drafts.product_id)
  );
--> statement-breakpoint
DO $stock$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vproject_migrator') THEN
    ALTER TABLE catalog.stock_drafts OWNER TO vproject_migrator;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vproject_app') THEN
    GRANT SELECT, INSERT ON catalog.stock_drafts TO vproject_app;
    GRANT UPDATE (available, price_override, cartons_left, revision, updated_at) ON catalog.stock_drafts TO vproject_app;
  END IF;
END
$stock$;
--> statement-breakpoint
REVOKE ALL ON TABLE catalog.stock_drafts FROM PUBLIC;
