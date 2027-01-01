-- A20 is unavailable until a reviewed access and availability design exists.
-- Retain scoped staff policies and grants for administrative slot configuration.
DROP POLICY IF EXISTS slot_configs_shopkeeper_read ON delivery.slot_configs;
--> statement-breakpoint
DROP POLICY IF EXISTS slot_reservations_shopkeeper_read ON delivery.slot_reservations;
