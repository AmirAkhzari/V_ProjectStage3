-- City assignment is setup data only. It does not activate a distributor or enable ordering.
CREATE TABLE tenancy.distributor_cities (
  distributor_id uuid NOT NULL REFERENCES tenancy.distributors(id),
  city_id uuid NOT NULL REFERENCES tenancy.cities(id),
  PRIMARY KEY (distributor_id, city_id)
);
--> statement-breakpoint
ALTER TABLE tenancy.distributor_cities ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE tenancy.distributor_cities FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY distributor_cities_staff ON tenancy.distributor_cities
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
-- Reference names are visible to scoped staff; city mutation remains platform-only.
CREATE POLICY cities_scoped_staff_read ON tenancy.cities FOR SELECT
  USING (
    COALESCE(current_setting('app.subject_type', true), '') = 'staff'
    AND current_setting('app.distributor_id', true) IS DISTINCT FROM NULL
    AND current_setting('app.distributor_id', true) IS DISTINCT FROM ''
  );
--> statement-breakpoint
DO $coverage$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vproject_migrator') THEN
    ALTER TABLE tenancy.distributor_cities OWNER TO vproject_migrator;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vproject_app') THEN
    GRANT SELECT, INSERT, DELETE ON tenancy.distributor_cities TO vproject_app;
  END IF;
END
$coverage$;
--> statement-breakpoint
REVOKE ALL ON TABLE tenancy.distributor_cities FROM PUBLIC;
