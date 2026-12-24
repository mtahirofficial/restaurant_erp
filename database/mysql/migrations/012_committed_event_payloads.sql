-- Fields needed by canonical order records to retain the branch's committed snapshots.
ALTER TABLE orders
 ADD COLUMN service_charge_minor BIGINT NOT NULL DEFAULT 0 CHECK(service_charge_minor>=0);
ALTER TABLE order_items
 ADD COLUMN sku_snapshot VARCHAR(191) NULL;
