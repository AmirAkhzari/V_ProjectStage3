-- Inert publication groundwork: no backfill, runtime grants or publication route.
-- The composite key lets the registry prove an offer belongs to the same distributor and product.
CREATE UNIQUE INDEX distributor_products_registry_reference_key
  ON catalog.distributor_products (id, distributor_id, product_id);
--> statement-breakpoint
CREATE TABLE catalog.managed_offers (
  distributor_id uuid NOT NULL REFERENCES tenancy.distributors(id),
  product_id uuid NOT NULL REFERENCES catalog.products(id),
  offer_id uuid NOT NULL UNIQUE,
  revision integer NOT NULL DEFAULT 1 CHECK (revision >= 1),
  PRIMARY KEY (distributor_id, product_id),
  FOREIGN KEY (offer_id, distributor_id, product_id)
    REFERENCES catalog.distributor_products (id, distributor_id, product_id)
);
--> statement-breakpoint
ALTER TABLE catalog.managed_offers ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE catalog.managed_offers FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
-- No runtime principal can read or change registry records in this phase.
CREATE POLICY managed_offers_closed ON catalog.managed_offers USING (false) WITH CHECK (false);
--> statement-breakpoint
DO $registry$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vproject_migrator') THEN
    ALTER TABLE catalog.managed_offers OWNER TO vproject_migrator;
  END IF;
END
$registry$;
--> statement-breakpoint
REVOKE ALL ON TABLE catalog.managed_offers FROM PUBLIC;
