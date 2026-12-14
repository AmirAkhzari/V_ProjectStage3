-- A31/A32 PR-A: add shopkeeper ownership, money/snapshot columns, awaiting_payment status,
-- and fail-closed SELECT-only shopkeeper RLS to ordering.orders and ordering.order_items.

ALTER TABLE "ordering"."orders"
  ADD COLUMN "shopkeeper_id" uuid NULL REFERENCES "customers"."shopkeepers"("id"),
  ADD COLUMN "distributor_name" text NOT NULL DEFAULT '',
  ADD COLUMN "subtotal" bigint NOT NULL DEFAULT 0 CHECK ("subtotal" >= 0),
  ADD COLUMN "discount" bigint NOT NULL DEFAULT 0 CHECK ("discount" >= 0),
  ADD COLUMN "delivery_fee" bigint NOT NULL DEFAULT 0 CHECK ("delivery_fee" >= 0),
  ADD COLUMN "total" bigint NOT NULL DEFAULT 0 CHECK ("total" >= 0),
  ADD COLUMN "address_label" text NOT NULL DEFAULT '',
  ADD CONSTRAINT "orders_total_consistency_check" CHECK ("total" = "subtotal" - "discount" + "delivery_fee"),
  DROP CONSTRAINT "orders_status_check",
  ADD CONSTRAINT "orders_status_check" CHECK ("status" IN ('awaiting_payment', 'pending', 'confirmed', 'packing', 'shipped', 'delivered', 'cancelled'));
--> statement-breakpoint
CREATE INDEX "orders_shopkeeper_created_idx"
  ON "ordering"."orders" ("shopkeeper_id", "created_at" DESC, "id" DESC);
--> statement-breakpoint
ALTER TABLE "ordering"."order_items"
  ADD COLUMN "unit_price" bigint NOT NULL DEFAULT 0 CHECK ("unit_price" >= 0),
  ADD COLUMN "image_url" text NULL,
  ADD COLUMN "offer_id" uuid NULL,
  ADD COLUMN "barcode" text NULL;
--> statement-breakpoint
CREATE POLICY orders_shopkeeper_read ON "ordering"."orders"
  FOR SELECT
  USING (
    "shopkeeper_id" IS NOT NULL
    AND current_setting('app.shopkeeper_id', true) IS NOT DISTINCT FROM "shopkeeper_id"::text
  );
--> statement-breakpoint
CREATE POLICY order_items_shopkeeper_read ON "ordering"."order_items"
  FOR SELECT
  USING (
    EXISTS (
      SELECT 1
      FROM "ordering"."orders" o
      WHERE o."id" = "order_items"."order_id"
        AND o."shopkeeper_id" IS NOT NULL
        AND current_setting('app.shopkeeper_id', true) IS NOT DISTINCT FROM o."shopkeeper_id"::text
    )
  );
