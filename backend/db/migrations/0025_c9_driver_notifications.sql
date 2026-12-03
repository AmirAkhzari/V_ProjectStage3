-- C9/C10: driver notifications. Read/owned by the driver through `app.driver_id`; the app role
-- may only stamp `read_at` (no INSERT, no body UPDATE — producers arrive with the delivery slices).
CREATE TABLE "notification"."driver_notifications" (
	"id" uuid PRIMARY KEY NOT NULL,
	"driver_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"title" text NOT NULL,
	"body" text NOT NULL,
	"delivery_id" uuid,
	"created_at" timestamp with time zone NOT NULL,
	"read_at" timestamp with time zone
);
--> statement-breakpoint
CREATE INDEX "driver_notifications_driver_created_idx" ON "notification"."driver_notifications" USING btree ("driver_id", "created_at");
--> statement-breakpoint
ALTER TABLE "notification"."driver_notifications" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "notification"."driver_notifications" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY driver_notifications_tenant ON "notification"."driver_notifications"
  USING (
    current_setting('app.is_platform', true) = 'true'
    OR driver_id = NULLIF(current_setting('app.driver_id', true), '')::uuid
  )
  WITH CHECK (
    current_setting('app.is_platform', true) = 'true'
    OR driver_id = NULLIF(current_setting('app.driver_id', true), '')::uuid
  );
--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vproject_migrator') THEN
    ALTER TABLE notification.driver_notifications OWNER TO vproject_migrator;
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vproject_app') THEN
    GRANT USAGE ON SCHEMA notification TO vproject_app;
    GRANT SELECT ON TABLE notification.driver_notifications TO vproject_app;
    GRANT UPDATE (read_at) ON TABLE notification.driver_notifications TO vproject_app;
  END IF;
END
$$;
--> statement-breakpoint
REVOKE ALL ON TABLE "notification"."driver_notifications" FROM PUBLIC;
