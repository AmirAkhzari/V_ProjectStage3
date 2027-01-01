-- Checkout is unavailable until a reviewed reservation mechanism exists. The app
-- role remains shared by staff and customers, so row policies must distinguish
-- them; a shopkeeper must not be able to edit offer fields directly.
DROP POLICY IF EXISTS distributor_products_shopkeeper_reserve ON catalog.distributor_products;
--> statement-breakpoint
-- The old ALL policy allowed any shopkeeper to modify any slot counter. Preserve
-- existing reads only; reservation writes require a future controlled design.
DROP POLICY IF EXISTS slot_reservations_shopkeeper ON delivery.slot_reservations;
--> statement-breakpoint
CREATE POLICY slot_reservations_shopkeeper_read ON delivery.slot_reservations
  FOR SELECT
  USING (current_setting('app.subject_type', true) IS NOT DISTINCT FROM 'shopkeeper');
--> statement-breakpoint
DO $close_checkout$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vproject_app') THEN
    REVOKE INSERT ON delivery.slot_reservations FROM vproject_app;
    REVOKE UPDATE (reserved_count) ON delivery.slot_reservations FROM vproject_app;
  END IF;
END
$close_checkout$;
