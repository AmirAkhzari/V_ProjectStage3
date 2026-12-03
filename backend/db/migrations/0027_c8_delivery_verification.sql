-- C7/C8: per-assignment delivery verification. The code reaches the customer with the order and
-- the driver submits it once; attempts and the 15-minute lock live on the row so a restart cannot
-- reset them. The app role may stamp only the columns below: no INSERT/DELETE and no code writes.
ALTER TABLE "delivery"."assignments" ADD COLUMN "verification_code" text;--> statement-breakpoint
ALTER TABLE "delivery"."assignments" ADD COLUMN "verification_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "delivery"."assignments" ADD COLUMN "verification_locked_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "delivery"."assignments" ADD CONSTRAINT "assignments_verification_attempts_check" CHECK ("verification_attempts" >= 0);--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vproject_app') THEN
    GRANT UPDATE (status, submitted_at, updated_at, verification_attempts, verification_locked_until)
      ON TABLE delivery.assignments TO vproject_app;
  END IF;
END
$$;
