-- Delivery slots, slot reservations, checkout order writes, and order payment intents.
CREATE TABLE delivery.slot_configs (
  distributor_id uuid PRIMARY KEY REFERENCES tenancy.distributors(id),
  days jsonb NOT NULL DEFAULT '{}'::jsonb,
  capacity_per_slot integer NOT NULL DEFAULT 20 CHECK (capacity_per_slot >= 1),
  holidays jsonb NOT NULL DEFAULT '[]'::jsonb,
  updated_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
ALTER TABLE delivery.slot_configs ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE delivery.slot_configs FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY slot_configs_staff ON delivery.slot_configs
  USING (
    current_setting('app.subject_type', true) IS NOT DISTINCT FROM 'staff'
    AND current_setting('app.distributor_id', true) IS NOT DISTINCT FROM distributor_id::text
  )
  WITH CHECK (
    current_setting('app.subject_type', true) IS NOT DISTINCT FROM 'staff'
    AND current_setting('app.distributor_id', true) IS NOT DISTINCT FROM distributor_id::text
  );
--> statement-breakpoint
CREATE POLICY slot_configs_shopkeeper_read ON delivery.slot_configs
  FOR SELECT
  USING (current_setting('app.subject_type', true) IS NOT DISTINCT FROM 'shopkeeper');
--> statement-breakpoint
CREATE TABLE delivery.slot_reservations (
  distributor_id uuid NOT NULL REFERENCES tenancy.distributors(id),
  delivery_date date NOT NULL,
  delivery_slot text NOT NULL,
  reserved_count integer NOT NULL DEFAULT 0 CHECK (reserved_count >= 0),
  PRIMARY KEY (distributor_id, delivery_date, delivery_slot)
);
--> statement-breakpoint
ALTER TABLE delivery.slot_reservations ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE delivery.slot_reservations FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY slot_reservations_staff_read ON delivery.slot_reservations
  FOR SELECT
  USING (
    current_setting('app.subject_type', true) IS NOT DISTINCT FROM 'staff'
    AND current_setting('app.distributor_id', true) IS NOT DISTINCT FROM distributor_id::text
  );
--> statement-breakpoint
CREATE POLICY slot_reservations_shopkeeper ON delivery.slot_reservations
  USING (current_setting('app.subject_type', true) IS NOT DISTINCT FROM 'shopkeeper')
  WITH CHECK (current_setting('app.subject_type', true) IS NOT DISTINCT FROM 'shopkeeper');
--> statement-breakpoint
ALTER TABLE ordering.orders
  ADD COLUMN IF NOT EXISTS address_id uuid NULL,
  ADD COLUMN IF NOT EXISTS coupon_code text NULL,
  ADD COLUMN IF NOT EXISTS payment_method text NOT NULL DEFAULT 'gateway';
--> statement-breakpoint
CREATE POLICY orders_shopkeeper_insert ON ordering.orders
  FOR INSERT
  WITH CHECK (
    current_setting('app.subject_type', true) IS NOT DISTINCT FROM 'shopkeeper'
    AND shopkeeper_id IS NOT NULL
    AND current_setting('app.shopkeeper_id', true) IS NOT DISTINCT FROM shopkeeper_id::text
  );
--> statement-breakpoint
CREATE POLICY orders_shopkeeper_update ON ordering.orders
  FOR UPDATE
  USING (
    current_setting('app.subject_type', true) IS NOT DISTINCT FROM 'shopkeeper'
    AND shopkeeper_id IS NOT NULL
    AND current_setting('app.shopkeeper_id', true) IS NOT DISTINCT FROM shopkeeper_id::text
  )
  WITH CHECK (
    current_setting('app.subject_type', true) IS NOT DISTINCT FROM 'shopkeeper'
    AND shopkeeper_id IS NOT NULL
    AND current_setting('app.shopkeeper_id', true) IS NOT DISTINCT FROM shopkeeper_id::text
  );
--> statement-breakpoint
CREATE POLICY order_items_shopkeeper_insert ON ordering.order_items
  FOR INSERT
  WITH CHECK (
    current_setting('app.subject_type', true) IS NOT DISTINCT FROM 'shopkeeper'
    AND EXISTS (
      SELECT 1 FROM ordering.orders o
      WHERE o.id = order_items.order_id
        AND o.shopkeeper_id IS NOT NULL
        AND current_setting('app.shopkeeper_id', true) IS NOT DISTINCT FROM o.shopkeeper_id::text
    )
  );
--> statement-breakpoint
CREATE POLICY distributor_products_shopkeeper_reserve ON catalog.distributor_products
  FOR UPDATE
  USING (current_setting('app.subject_type', true) IS NOT DISTINCT FROM 'shopkeeper')
  WITH CHECK (current_setting('app.subject_type', true) IS NOT DISTINCT FROM 'shopkeeper');
--> statement-breakpoint
ALTER TABLE payment.payments
  DROP CONSTRAINT payments_kind_check,
  ADD CONSTRAINT payments_kind_check CHECK (kind IN ('subscription', 'order')),
  ADD COLUMN IF NOT EXISTS order_id uuid NULL REFERENCES ordering.orders(id);
--> statement-breakpoint
CREATE POLICY idempotency_keys_app_checkout ON platform.idempotency_keys
  USING (
    current_setting('app.subject_type', true) IS NOT DISTINCT FROM 'shopkeeper'
    AND scope LIKE 'A30:%'
    AND current_setting('app.shopkeeper_id', true) IS NOT DISTINCT FROM substring(scope FROM 5)
    AND current_setting('app.shopkeeper_id', true) IS NOT DISTINCT FROM subject_id
  )
  WITH CHECK (
    current_setting('app.subject_type', true) IS NOT DISTINCT FROM 'shopkeeper'
    AND scope LIKE 'A30:%'
    AND current_setting('app.shopkeeper_id', true) IS NOT DISTINCT FROM substring(scope FROM 5)
    AND current_setting('app.shopkeeper_id', true) IS NOT DISTINCT FROM subject_id
  );
--> statement-breakpoint
DO $checkout$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vproject_migrator') THEN
    ALTER TABLE delivery.slot_configs OWNER TO vproject_migrator;
    ALTER TABLE delivery.slot_reservations OWNER TO vproject_migrator;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vproject_app') THEN
    GRANT SELECT, INSERT ON delivery.slot_configs TO vproject_app;
    GRANT UPDATE (days, capacity_per_slot, holidays, updated_at) ON delivery.slot_configs TO vproject_app;
    GRANT SELECT, INSERT ON delivery.slot_reservations TO vproject_app;
    GRANT UPDATE (reserved_count) ON delivery.slot_reservations TO vproject_app;
    GRANT INSERT ON ordering.orders TO vproject_app;
    GRANT UPDATE (status) ON ordering.orders TO vproject_app;
    GRANT INSERT ON ordering.order_items TO vproject_app;
  END IF;
END
$checkout$;
--> statement-breakpoint
REVOKE ALL ON TABLE delivery.slot_configs FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON TABLE delivery.slot_reservations FROM PUBLIC;
