-- B9/B10/B61-B67/B81: admin driver management, routing, dispatch, order transitions and
-- delivery cancellation. Builds on 0026/0027/0029 without widening driver or plan privileges:
--   * driver profile/vehicle/password_updated_at live on identity.driver_credentials (identity-only);
--   * vproject_app gets INSERT and routing/cancellation column UPDATE on delivery.assignments plus
--     cancel_reason UPDATE on ordering.orders, guarded by staff-only RESTRICTIVE policy and trigger;
--   * verification_code remains ungranted for direct SELECT/UPDATE and is mutated only via
--     vproject_migrator SECURITY DEFINER helpers that enforce staff/platform + distributor scope.
ALTER TABLE "identity"."driver_credentials" ADD COLUMN "name" text;--> statement-breakpoint
ALTER TABLE "identity"."driver_credentials" ADD COLUMN "vehicle_type" text;--> statement-breakpoint
ALTER TABLE "identity"."driver_credentials" ADD COLUMN "vehicle_plate" text;--> statement-breakpoint
ALTER TABLE "identity"."driver_credentials" ADD COLUMN "password_updated_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "ordering"."orders" ADD COLUMN "cancel_reason" text;--> statement-breakpoint
ALTER TABLE "delivery"."assignments" ADD COLUMN "assigned_by" uuid;--> statement-breakpoint
ALTER TABLE "delivery"."assignments" ADD COLUMN "assigned_by_name" text;--> statement-breakpoint
ALTER TABLE "delivery"."assignments" ADD COLUMN "cancelled_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "delivery"."assignments" ADD COLUMN "cancelled_by" uuid;--> statement-breakpoint
ALTER TABLE "delivery"."assignments" ADD COLUMN "cancelled_by_name" text;--> statement-breakpoint
ALTER TABLE "delivery"."assignments" ADD COLUMN "cancel_reason" text;--> statement-breakpoint
ALTER TABLE "delivery"."assignments" DROP CONSTRAINT "assignments_closed_reason_check";--> statement-breakpoint
ALTER TABLE "delivery"."assignments" ADD CONSTRAINT "assignments_closed_reason_check" CHECK ("closed_reason" IS NULL OR "closed_reason" IN ('order_cancelled', 'reassigned', 'unassigned', 'admin_cancelled'));--> statement-breakpoint
CREATE UNIQUE INDEX "assignments_active_order_unique" ON "delivery"."assignments" ("order_id") WHERE "status" IN ('assigned', 'awaiting_confirmation');--> statement-breakpoint

CREATE OR REPLACE FUNCTION delivery.assignments_guard_staff_write()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, delivery, pg_temp
AS $guard$
DECLARE
  is_platform boolean := COALESCE(current_setting('app.is_platform', true), 'off') = 'true';
  is_staff boolean := COALESCE(current_setting('app.subject_type', true), 'none') = 'staff';
  is_system boolean := COALESCE(current_setting('app.subject_type', true), 'none') = 'system';
BEGIN
  IF current_user <> 'vproject_app' THEN
    RETURN NEW;
  END IF;
  IF is_platform OR is_staff OR is_system THEN
    RETURN NEW;
  END IF;
  IF NEW.sequence IS DISTINCT FROM OLD.sequence
     OR NEW.assigned_by IS DISTINCT FROM OLD.assigned_by
     OR NEW.assigned_by_name IS DISTINCT FROM OLD.assigned_by_name
     OR NEW.closed_reason IS DISTINCT FROM OLD.closed_reason
     OR NEW.cancelled_at IS DISTINCT FROM OLD.cancelled_at
     OR NEW.cancelled_by IS DISTINCT FROM OLD.cancelled_by
     OR NEW.cancelled_by_name IS DISTINCT FROM OLD.cancelled_by_name
     OR NEW.cancel_reason IS DISTINCT FROM OLD.cancel_reason
     OR NEW.status = 'cancelled' THEN
    RAISE EXCEPTION 'assignment routing and cancellation are not writable outside staff context'
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$guard$;--> statement-breakpoint
REVOKE ALL ON FUNCTION delivery.assignments_guard_staff_write() FROM PUBLIC;--> statement-breakpoint
CREATE TRIGGER assignments_guard_staff_write
  BEFORE UPDATE OF status, sequence, assigned_by, assigned_by_name, closed_reason, cancelled_at, cancelled_by, cancelled_by_name, cancel_reason ON delivery.assignments
  FOR EACH ROW
  EXECUTE FUNCTION delivery.assignments_guard_staff_write();--> statement-breakpoint

CREATE OR REPLACE FUNCTION delivery.ensure_verification_code(p_assignment_id uuid, p_code text)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, delivery, pg_temp
AS $fn$
DECLARE
  is_platform boolean := COALESCE(current_setting('app.is_platform', true), 'off') = 'true';
  is_staff boolean := COALESCE(current_setting('app.subject_type', true), 'none') = 'staff';
  v_dist uuid;
BEGIN
  IF NOT (is_platform OR is_staff) THEN
    RAISE EXCEPTION 'staff context required for delivery verification code mutation'
      USING ERRCODE = '42501';
  END IF;
  IF p_code IS NULL OR p_code !~ '^[0-9]{6}$' THEN
    RAISE EXCEPTION 'verification code must be 6 digits'
      USING ERRCODE = '22023';
  END IF;
  IF NOT is_platform THEN
    BEGIN
      v_dist := NULLIF(current_setting('app.distributor_id'), '')::uuid;
    EXCEPTION WHEN undefined_object THEN
      v_dist := NULL;
    END;
    IF v_dist IS NULL THEN
      RAISE EXCEPTION 'distributor scope required for delivery verification code mutation'
        USING ERRCODE = '42501';
    END IF;
  END IF;
  UPDATE delivery.assignments
     SET verification_code = COALESCE(verification_code, p_code),
         updated_at = now()
   WHERE id = p_assignment_id
     AND (is_platform OR distributor_id = v_dist)
     AND status IN ('assigned', 'awaiting_confirmation');
  RETURN FOUND;
END;
$fn$;--> statement-breakpoint
REVOKE ALL ON FUNCTION delivery.ensure_verification_code(uuid, text) FROM PUBLIC;--> statement-breakpoint

CREATE OR REPLACE FUNCTION delivery.revoke_verification_code(p_assignment_id uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, delivery, pg_temp
AS $fn$
DECLARE
  is_platform boolean := COALESCE(current_setting('app.is_platform', true), 'off') = 'true';
  is_staff boolean := COALESCE(current_setting('app.subject_type', true), 'none') = 'staff';
  v_dist uuid;
BEGIN
  IF NOT (is_platform OR is_staff) THEN
    RAISE EXCEPTION 'staff context required for delivery verification code mutation'
      USING ERRCODE = '42501';
  END IF;
  IF NOT is_platform THEN
    BEGIN
      v_dist := NULLIF(current_setting('app.distributor_id'), '')::uuid;
    EXCEPTION WHEN undefined_object THEN
      v_dist := NULL;
    END;
    IF v_dist IS NULL THEN
      RAISE EXCEPTION 'distributor scope required for delivery verification code mutation'
        USING ERRCODE = '42501';
    END IF;
  END IF;
  UPDATE delivery.assignments
     SET verification_code = NULL,
         updated_at = now()
   WHERE id = p_assignment_id
     AND (is_platform OR distributor_id = v_dist);
  RETURN FOUND;
END;
$fn$;--> statement-breakpoint
REVOKE ALL ON FUNCTION delivery.revoke_verification_code(uuid) FROM PUBLIC;--> statement-breakpoint

DO $b61$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vproject_migrator') THEN
    ALTER FUNCTION delivery.assignments_guard_staff_write() OWNER TO vproject_migrator;
    ALTER FUNCTION delivery.ensure_verification_code(uuid, text) OWNER TO vproject_migrator;
    ALTER FUNCTION delivery.revoke_verification_code(uuid) OWNER TO vproject_migrator;
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vproject_app') THEN
    EXECUTE $p$CREATE POLICY assignments_staff_insert ON "delivery"."assignments"
      AS RESTRICTIVE
      FOR INSERT
      TO vproject_app
      WITH CHECK (
        COALESCE(current_setting('app.is_platform', true), 'off') = 'true'
        OR COALESCE(current_setting('app.subject_type', true), 'none') = 'staff'
      )$p$;

    GRANT INSERT ON TABLE delivery.assignments TO vproject_app;
    GRANT UPDATE (sequence, assigned_by, assigned_by_name, closed_reason, cancelled_at, cancelled_by, cancelled_by_name, cancel_reason)
      ON TABLE delivery.assignments TO vproject_app;
    GRANT UPDATE (cancel_reason) ON TABLE ordering.orders TO vproject_app;
    GRANT EXECUTE ON FUNCTION delivery.ensure_verification_code(uuid, text) TO vproject_app;
    GRANT EXECUTE ON FUNCTION delivery.revoke_verification_code(uuid) TO vproject_app;

    EXECUTE $p$DROP POLICY IF EXISTS idempotency_keys_delivery_ops ON platform.idempotency_keys$p$;
    EXECUTE $p$CREATE POLICY idempotency_keys_delivery_ops ON platform.idempotency_keys
      TO vproject_app
      USING (
        (scope LIKE 'B9:%' OR scope LIKE 'B10:%' OR scope LIKE 'B67:%' OR scope LIKE 'B81:%')
        AND subject_id <> ''
        AND current_setting('app.subject_id', true) IS NOT DISTINCT FROM subject_id
        AND COALESCE(current_setting('app.subject_type', true), 'none') = 'staff'
        AND (
          COALESCE(current_setting('app.is_platform', true), 'off') = 'true'
          OR (
            current_setting('app.distributor_id', true) IS DISTINCT FROM ''
            AND NOT (current_setting('app.distributor_id', true) IS NOT DISTINCT FROM NULL)
          )
        )
      )
      WITH CHECK (
        (scope LIKE 'B9:%' OR scope LIKE 'B10:%' OR scope LIKE 'B67:%' OR scope LIKE 'B81:%')
        AND subject_id <> ''
        AND current_setting('app.subject_id', true) IS NOT DISTINCT FROM subject_id
        AND COALESCE(current_setting('app.subject_type', true), 'none') = 'staff'
        AND (
          COALESCE(current_setting('app.is_platform', true), 'off') = 'true'
          OR (
            current_setting('app.distributor_id', true) IS DISTINCT FROM ''
            AND NOT (current_setting('app.distributor_id', true) IS NOT DISTINCT FROM NULL)
          )
        )
      )$p$;
  END IF;
END
$b61$;
