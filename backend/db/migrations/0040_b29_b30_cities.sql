-- Shared city reference data. Distribution coverage is deliberately not implied by this table.
CREATE TABLE tenancy.cities (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 200),
  created_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE UNIQUE INDEX cities_name_unique ON tenancy.cities (lower(btrim(name)));
--> statement-breakpoint
ALTER TABLE tenancy.cities ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE tenancy.cities FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY cities_platform_staff ON tenancy.cities
  USING (COALESCE(current_setting('app.subject_type', true), '') = 'staff'
    AND current_setting('app.is_platform', true) IS NOT DISTINCT FROM 'true')
  WITH CHECK (COALESCE(current_setting('app.subject_type', true), '') = 'staff'
    AND current_setting('app.is_platform', true) IS NOT DISTINCT FROM 'true');
--> statement-breakpoint
DO $cities$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vproject_migrator') THEN
    ALTER TABLE tenancy.cities OWNER TO vproject_migrator;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vproject_app') THEN
    GRANT SELECT, INSERT ON tenancy.cities TO vproject_app;
  END IF;
END
$cities$;
--> statement-breakpoint
REVOKE ALL ON TABLE tenancy.cities FROM PUBLIC;
