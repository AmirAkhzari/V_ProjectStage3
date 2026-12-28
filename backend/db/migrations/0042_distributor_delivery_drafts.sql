-- Administrative drafts only; no checkout, capacity, or activation is derived from this table.
CREATE TABLE tenancy.distributor_delivery_drafts (
  distributor_id uuid PRIMARY KEY REFERENCES tenancy.distributors(id),
  delivery_minutes integer NOT NULL CHECK (delivery_minutes BETWEEN 1 AND 1440),
  delivery_fee bigint NOT NULL CHECK (delivery_fee BETWEEN 0 AND 9007199254740991),
  minimum_basket bigint NOT NULL CHECK (minimum_basket BETWEEN 0 AND 9007199254740991),
  revision integer NOT NULL DEFAULT 1 CHECK (revision >= 1),
  updated_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
ALTER TABLE tenancy.distributor_delivery_drafts ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE tenancy.distributor_delivery_drafts FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY delivery_drafts_staff ON tenancy.distributor_delivery_drafts
  USING (
    COALESCE(current_setting('app.subject_type', true), '') = 'staff'
    AND (current_setting('app.is_platform', true) IS NOT DISTINCT FROM 'true'
      OR current_setting('app.distributor_id', true) IS NOT DISTINCT FROM distributor_id::text)
  )
  WITH CHECK (
    COALESCE(current_setting('app.subject_type', true), '') = 'staff'
    AND (current_setting('app.is_platform', true) IS NOT DISTINCT FROM 'true'
      OR current_setting('app.distributor_id', true) IS NOT DISTINCT FROM distributor_id::text)
  );
--> statement-breakpoint
DO $drafts$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vproject_migrator') THEN
    ALTER TABLE tenancy.distributor_delivery_drafts OWNER TO vproject_migrator;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vproject_app') THEN
    GRANT SELECT, INSERT ON tenancy.distributor_delivery_drafts TO vproject_app;
    GRANT UPDATE (delivery_minutes, delivery_fee, minimum_basket, revision, updated_at) ON tenancy.distributor_delivery_drafts TO vproject_app;
  END IF;
END
$drafts$;
--> statement-breakpoint
REVOKE ALL ON TABLE tenancy.distributor_delivery_drafts FROM PUBLIC;
