-- Retain the location and currency from committed desktop orders.
-- Existing cloud orders have no recorded value for these fields.
ALTER TABLE orders
 ADD COLUMN stock_location_id CHAR(36) NULL,
 ADD COLUMN currency_code CHAR(3) NULL,
 ADD CONSTRAINT fk_orders_sync_location FOREIGN KEY(organization_id,stock_location_id)
 REFERENCES stock_locations(organization_id,id) ON DELETE RESTRICT;
