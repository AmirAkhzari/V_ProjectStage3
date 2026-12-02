-- C5: the driver's today read model. A shop is a stop location and is kept apart from
-- customers.shopkeepers, whose policy is per shopkeeper account and carries the login phone.
-- Orders and their items are owned by ordering; the delivery module only reads them here.
CREATE TABLE "customers"."shops" (
	"id" uuid PRIMARY KEY NOT NULL,
	"distributor_id" uuid NOT NULL,
	"name" text NOT NULL,
	"phone" text,
	"city" text,
	"address" text NOT NULL,
	"lat" double precision,
	"lng" double precision
);
--> statement-breakpoint
CREATE TABLE "ordering"."orders" (
	"id" uuid PRIMARY KEY NOT NULL,
	"distributor_id" uuid NOT NULL,
	"shop_id" uuid NOT NULL,
	"number" text NOT NULL,
	"status" text NOT NULL,
	"delivery_date" date NOT NULL,
	"delivery_slot" text NOT NULL,
	"instructions" text,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "orders_status_check" CHECK ("status" IN ('pending', 'confirmed', 'packing', 'shipped', 'delivered', 'cancelled')),
	CONSTRAINT "orders_distributor_number_unique" UNIQUE ("distributor_id", "number")
);
--> statement-breakpoint
CREATE TABLE "ordering"."order_items" (
	"id" uuid PRIMARY KEY NOT NULL,
	"distributor_id" uuid NOT NULL,
	"order_id" uuid NOT NULL,
	"name" text NOT NULL,
	"qty" integer NOT NULL,
	"units_per_carton" integer NOT NULL,
	CONSTRAINT "order_items_qty_check" CHECK ("qty" > 0),
	CONSTRAINT "order_items_units_per_carton_check" CHECK ("units_per_carton" > 0)
);
--> statement-breakpoint
CREATE TABLE "delivery"."assignments" (
	"id" uuid PRIMARY KEY NOT NULL,
	"distributor_id" uuid NOT NULL,
	"order_id" uuid NOT NULL,
	"driver_id" uuid NOT NULL,
	"sequence" integer NOT NULL,
	"status" text NOT NULL,
	"closed_reason" text,
	"assigned_at" timestamp with time zone NOT NULL,
	"submitted_at" timestamp with time zone,
	"confirmed_at" timestamp with time zone,
	"rejected_at" timestamp with time zone,
	"rejection_reason" text,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "assignments_sequence_check" CHECK ("sequence" > 0),
	CONSTRAINT "assignments_status_check" CHECK ("status" IN ('assigned', 'awaiting_confirmation', 'confirmed', 'rejected', 'cancelled')),
	CONSTRAINT "assignments_closed_reason_check" CHECK ("closed_reason" IS NULL OR "closed_reason" IN ('order_cancelled', 'reassigned', 'unassigned'))
);
--> statement-breakpoint
ALTER TABLE "ordering"."orders" ADD CONSTRAINT "orders_shop_id_shops_id_fk" FOREIGN KEY ("shop_id") REFERENCES "customers"."shops"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "ordering"."order_items" ADD CONSTRAINT "order_items_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "ordering"."orders"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "delivery"."assignments" ADD CONSTRAINT "assignments_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "ordering"."orders"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "shops_distributor_idx" ON "customers"."shops" USING btree ("distributor_id");
--> statement-breakpoint
CREATE INDEX "orders_distributor_date_idx" ON "ordering"."orders" USING btree ("distributor_id", "delivery_date");
--> statement-breakpoint
CREATE INDEX "order_items_order_idx" ON "ordering"."order_items" USING btree ("order_id");
--> statement-breakpoint
CREATE INDEX "assignments_driver_idx" ON "delivery"."assignments" USING btree ("driver_id");
--> statement-breakpoint
CREATE INDEX "assignments_order_idx" ON "delivery"."assignments" USING btree ("order_id");
--> statement-breakpoint
ALTER TABLE "customers"."shops" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "customers"."shops" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY shops_tenant ON "customers"."shops"
  USING (
    current_setting('app.is_platform', true) = 'true'
    OR distributor_id = NULLIF(current_setting('app.distributor_id', true), '')::uuid
  )
  WITH CHECK (
    current_setting('app.is_platform', true) = 'true'
    OR distributor_id = NULLIF(current_setting('app.distributor_id', true), '')::uuid
  );
--> statement-breakpoint
ALTER TABLE "ordering"."orders" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "ordering"."orders" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY orders_tenant ON "ordering"."orders"
  USING (
    current_setting('app.is_platform', true) = 'true'
    OR distributor_id = NULLIF(current_setting('app.distributor_id', true), '')::uuid
  )
  WITH CHECK (
    current_setting('app.is_platform', true) = 'true'
    OR distributor_id = NULLIF(current_setting('app.distributor_id', true), '')::uuid
  );
--> statement-breakpoint
ALTER TABLE "ordering"."order_items" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "ordering"."order_items" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY order_items_tenant ON "ordering"."order_items"
  USING (
    current_setting('app.is_platform', true) = 'true'
    OR distributor_id = NULLIF(current_setting('app.distributor_id', true), '')::uuid
  )
  WITH CHECK (
    current_setting('app.is_platform', true) = 'true'
    OR distributor_id = NULLIF(current_setting('app.distributor_id', true), '')::uuid
  );
--> statement-breakpoint
ALTER TABLE "delivery"."assignments" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "delivery"."assignments" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY assignments_tenant ON "delivery"."assignments"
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
    ALTER TABLE customers.shops OWNER TO vproject_migrator;
    ALTER TABLE ordering.orders OWNER TO vproject_migrator;
    ALTER TABLE ordering.order_items OWNER TO vproject_migrator;
    ALTER TABLE delivery.assignments OWNER TO vproject_migrator;
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vproject_app') THEN
    -- `customers` USAGE already comes from 0002; only the new schemas are granted here.
    GRANT USAGE ON SCHEMA ordering, delivery TO vproject_app;
    GRANT SELECT ON TABLE
      customers.shops,
      ordering.orders,
      ordering.order_items,
      delivery.assignments
      TO vproject_app;
  END IF;
END
$$;
--> statement-breakpoint
REVOKE ALL ON TABLE "customers"."shops" FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON TABLE "ordering"."orders" FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON TABLE "ordering"."order_items" FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON TABLE "delivery"."assignments" FROM PUBLIC;
