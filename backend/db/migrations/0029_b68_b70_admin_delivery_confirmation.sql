-- B68/B69/B70: the admin half of the proof-of-delivery loop. C8 (0027/0028) lets a driver move a
-- task to `awaiting_confirmation`, but nothing could decide it, so no order ever reached
-- `delivered`. This adds exactly the visibility, the columns and the grants that decision needs.
--
-- The invariant the whole feature rests on is "a driver never marks their own delivery delivered".
-- Column grants alone cannot express that (the app role is shared by every subject type), so the
-- two RESTRICTIVE policies below carry it: they AND with the existing permissive tenant policies
-- instead of replacing them, and every branch is NULL when its GUC is unset, so writes fail closed.
ALTER TABLE "delivery"."assignments" ADD COLUMN "confirmed_by" uuid;--> statement-breakpoint
ALTER TABLE "delivery"."assignments" ADD COLUMN "confirmed_by_name" text;--> statement-breakpoint
ALTER TABLE "delivery"."assignments" ADD COLUMN "rejected_by" uuid;--> statement-breakpoint
ALTER TABLE "delivery"."assignments" ADD COLUMN "rejected_by_name" text;--> statement-breakpoint
COMMENT ON COLUMN delivery.assignments.confirmed_by_name IS
  'Actor label snapshot at decision time (the staff role, like platform.audit_log.actor_name); identity has no display-name column yet.';--> statement-breakpoint
COMMENT ON COLUMN delivery.assignments.rejected_by_name IS
  'Actor label snapshot at decision time (the staff role, like platform.audit_log.actor_name); identity has no display-name column yet.';--> statement-breakpoint
-- B68 lists a whole tenant's queue. 0026 indexed driver_id and order_id only.
CREATE INDEX "assignments_distributor_idx" ON "delivery"."assignments" USING btree ("distributor_id");--> statement-breakpoint
-- `assignments_tenant` (0026) admits the platform scope or the task's own driver, so a distributor
-- admin could not see the queue it is supposed to decide. This adds exactly the visibility the
-- admin panel assumes: a staff member in one tenant sees that tenant's assignments. It is
-- permissive, so the driver branch keeps governing driver tokens untouched.
CREATE POLICY assignments_staff_tenant ON "delivery"."assignments"
  USING (
    current_setting('app.is_platform', true) = 'true'
    OR (
      current_setting('app.subject_type', true) = 'staff'
      AND distributor_id = NULLIF(current_setting('app.distributor_id', true), '')::uuid
    )
  )
  WITH CHECK (
    current_setting('app.is_platform', true) = 'true'
    OR (
      current_setting('app.subject_type', true) = 'staff'
      AND distributor_id = NULLIF(current_setting('app.distributor_id', true), '')::uuid
    )
  );--> statement-breakpoint
-- Role-scoped DDL is guarded exactly as in 0027/0028: a role-less migrate (`db:migrate` without
-- --apply-roles, and the health suite's no-roles opt-out) must still apply this file cleanly.
DO $b68$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vproject_app') THEN
    -- The decision columns are granted to the shared app role, so without this a driver could stamp
    -- its own row `confirmed` and skip the admin entirely. A driver may still drive C8 (assigned ->
    -- awaiting_confirmation, attempts, lock); it may never reach a decided state or write a decision
    -- column. Staff and platform pass through unchanged.
    EXECUTE $p$CREATE POLICY assignments_driver_no_decision ON "delivery"."assignments"
      AS RESTRICTIVE
      FOR UPDATE
      TO vproject_app
      USING (true)
      WITH CHECK (
        current_setting('app.is_platform', true) = 'true'
        OR current_setting('app.subject_type', true) IN ('staff', 'system')
        OR (
          current_setting('app.subject_type', true) = 'driver'
          AND status NOT IN ('confirmed', 'rejected')
          AND confirmed_at IS NULL
          AND rejected_at IS NULL
          AND rejection_reason IS NULL
          AND confirmed_by IS NULL
          AND confirmed_by_name IS NULL
          AND rejected_by IS NULL
          AND rejected_by_name IS NULL
        )
      )$p$;

    -- B69 moves the order to `delivered`. `orders_tenant` (0026) scopes by distributor only, and a
    -- driver token also carries app.distributor_id, so the new UPDATE (status) grant must not become
    -- a driver's way to rewrite its own order. Only staff/platform may UPDATE an order at all.
    EXECUTE $p$CREATE POLICY orders_staff_update ON "ordering"."orders"
      AS RESTRICTIVE
      FOR UPDATE
      TO vproject_app
      USING (
        current_setting('app.is_platform', true) = 'true'
        OR current_setting('app.subject_type', true) = 'staff'
      )
      WITH CHECK (
        current_setting('app.is_platform', true) = 'true'
        OR current_setting('app.subject_type', true) = 'staff'
      )$p$;

    -- 0027 already granted UPDATE (status, submitted_at, updated_at, verification_attempts,
    -- verification_locked_until). Only the decision columns are added; still no INSERT/DELETE,
    -- no code writes and no reassignment (sequence/driver_id stay out of reach until B10/B66).
    GRANT UPDATE (confirmed_at, rejected_at, rejection_reason, confirmed_by, confirmed_by_name, rejected_by, rejected_by_name)
      ON TABLE delivery.assignments TO vproject_app;
    -- B69's only order write. No other order column moves from the delivery module.
    GRANT UPDATE (status) ON TABLE ordering.orders TO vproject_app;

    -- B69/B70 are idempotent writes. 0023 binds every app-role key row to a reviewed scope prefix;
    -- this adds the two admin decision prefixes. Unlike B27 the scope carries a delivery id, not a
    -- distributor id, so the tenant binding is the staff GUC plus the row's own subject: the
    -- delivery read is RLS-scoped and runs *before* the claim, so a foreign id is a 404 with no key
    -- row written. Permissive, like 0023/0028: it only widens the staff tenant transaction's reach.
    EXECUTE $p$DROP POLICY IF EXISTS idempotency_keys_delivery_admin ON platform.idempotency_keys$p$;
    EXECUTE $p$CREATE POLICY idempotency_keys_delivery_admin ON platform.idempotency_keys
      TO vproject_app
      USING (
        (scope LIKE 'B69:%' OR scope LIKE 'B70:%')
        AND subject_id = NULLIF(current_setting('app.subject_id', true), '')
        AND current_setting('app.subject_type', true) = 'staff'
        AND (
          current_setting('app.is_platform', true) = 'true'
          OR NULLIF(current_setting('app.distributor_id', true), '') IS NOT NULL
        )
      )
      WITH CHECK (
        (scope LIKE 'B69:%' OR scope LIKE 'B70:%')
        AND subject_id = NULLIF(current_setting('app.subject_id', true), '')
        AND current_setting('app.subject_type', true) = 'staff'
        AND (
          current_setting('app.is_platform', true) = 'true'
          OR NULLIF(current_setting('app.distributor_id', true), '') IS NOT NULL
        )
      )$p$;
  END IF;
END
$b68$;
