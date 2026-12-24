-- Preserve committed details not represented by the original canonical tables.
ALTER TABLE stock_adjustments ADD COLUMN inventory_count_id CHAR(36) NULL,
 ADD CONSTRAINT fk_adjustment_count FOREIGN KEY(inventory_count_id) REFERENCES inventory_counts(id) ON DELETE RESTRICT;
ALTER TABLE purchase_orders ADD COLUMN currency_code CHAR(3) NULL;
ALTER TABLE purchase_order_items ADD COLUMN base_unit_id CHAR(36) NULL,
 ADD CONSTRAINT fk_po_item_base_unit FOREIGN KEY(base_unit_id) REFERENCES units(id) ON DELETE RESTRICT;
ALTER TABLE purchase_invoices ADD COLUMN currency_code CHAR(3) NULL;
ALTER TABLE purchase_invoice_items ADD COLUMN base_unit_id CHAR(36) NULL,
 ADD COLUMN movement_id CHAR(36) NULL,
 ADD CONSTRAINT fk_pi_item_base_unit FOREIGN KEY(base_unit_id) REFERENCES units(id) ON DELETE RESTRICT;
ALTER TABLE supplier_payments ADD COLUMN currency_code CHAR(3) NULL;
CREATE TABLE supplier_payment_allocations (
 payment_id CHAR(36) NOT NULL, purchase_invoice_id CHAR(36) NOT NULL, organization_id CHAR(36) NOT NULL,
 amount_minor BIGINT NOT NULL CHECK(amount_minor>0), PRIMARY KEY(payment_id,purchase_invoice_id),
 FOREIGN KEY(payment_id) REFERENCES supplier_payments(id) ON DELETE RESTRICT,
 FOREIGN KEY(purchase_invoice_id) REFERENCES purchase_invoices(id) ON DELETE RESTRICT
) ENGINE=InnoDB;
ALTER TABLE supplier_returns ADD COLUMN currency_code CHAR(3) NULL, ADD COLUMN purchase_order_id CHAR(36) NULL;
ALTER TABLE supplier_return_items ADD COLUMN historical_unit_cost_paisa DECIMAL(20,6) NULL,
 ADD COLUMN source_line_discount_minor BIGINT NULL, ADD COLUMN source_landed_cost_minor BIGINT NULL,
 ADD COLUMN line_credit_minor BIGINT NULL, ADD COLUMN movement_id CHAR(36) NULL;
ALTER TABLE printer_devices MODIFY address LONGTEXT NULL;
CREATE TABLE stock_transfer_receipt_missing_items (
 id CHAR(36) PRIMARY KEY, organization_id CHAR(36) NOT NULL, stock_transfer_receipt_id CHAR(36) NOT NULL,
 stock_transfer_item_id CHAR(36) NOT NULL, missing_quantity DECIMAL(20,6) NOT NULL CHECK(missing_quantity>0),
 notes TEXT NULL, discrepancy_reason TEXT NULL, created_at DATETIME(3) NOT NULL,
 UNIQUE(stock_transfer_receipt_id,stock_transfer_item_id),
 FOREIGN KEY(stock_transfer_receipt_id) REFERENCES stock_transfer_receipts(id) ON DELETE RESTRICT,
 FOREIGN KEY(stock_transfer_item_id) REFERENCES stock_transfer_items(id) ON DELETE RESTRICT
) ENGINE=InnoDB;
ALTER TABLE kitchen_print_attempts ADD COLUMN event_snapshot JSON NULL, ADD COLUMN previous_attempt_id CHAR(36) NULL;
ALTER TABLE invoice_print_attempts ADD COLUMN event_snapshot JSON NULL, ADD COLUMN previous_attempt_id CHAR(36) NULL;

