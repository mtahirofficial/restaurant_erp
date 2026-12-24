ALTER TABLE suppliers
  ADD COLUMN category VARCHAR(191) NULL,
  ADD COLUMN contact_person VARCHAR(191) NULL,
  ADD COLUMN address TEXT NULL,
  ADD COLUMN tax_registration VARCHAR(191) NULL,
  ADD COLUMN notes TEXT NULL,
  ADD COLUMN payment_terms_days INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN is_active TINYINT NOT NULL DEFAULT 1;
ALTER TABLE purchase_orders
  ADD COLUMN expected_at DATETIME(3) NULL,
  ADD COLUMN notes TEXT NULL,
  ADD COLUMN created_by CHAR(36) NULL,
  ADD COLUMN approved_by CHAR(36) NULL,
  ADD COLUMN device_id CHAR(36) NULL,
  ADD CONSTRAINT fk_purchase_orders_created_by FOREIGN KEY(created_by) REFERENCES users(id) ON DELETE RESTRICT,
  ADD CONSTRAINT fk_purchase_orders_approved_by FOREIGN KEY(approved_by) REFERENCES users(id) ON DELETE RESTRICT,
  ADD CONSTRAINT fk_purchase_orders_device FOREIGN KEY(device_id) REFERENCES devices(id) ON DELETE RESTRICT;
ALTER TABLE purchase_order_items
  ADD COLUMN received_quantity DECIMAL(20,6) NOT NULL DEFAULT 0,
  ADD COLUMN purchase_unit_id CHAR(36) NULL,
  ADD COLUMN purchase_quantity DECIMAL(20,6) NOT NULL DEFAULT 0,
  ADD COLUMN conversion_factor DECIMAL(20,10) NOT NULL DEFAULT 1,
  ADD CONSTRAINT fk_purchase_order_items_unit FOREIGN KEY(purchase_unit_id) REFERENCES units(id) ON DELETE RESTRICT;
ALTER TABLE purchase_invoices
  ADD COLUMN purchase_order_id CHAR(36) NULL,
  ADD COLUMN discount_minor BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN tax_minor BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN charges_minor BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN created_by CHAR(36) NULL,
  ADD COLUMN device_id CHAR(36) NULL,
  ADD CONSTRAINT fk_purchase_invoices_order FOREIGN KEY(purchase_order_id) REFERENCES purchase_orders(id) ON DELETE RESTRICT,
  ADD CONSTRAINT fk_purchase_invoices_created_by FOREIGN KEY(created_by) REFERENCES users(id) ON DELETE RESTRICT,
  ADD CONSTRAINT fk_purchase_invoices_device FOREIGN KEY(device_id) REFERENCES devices(id) ON DELETE RESTRICT;
ALTER TABLE supplier_payments ADD COLUMN method VARCHAR(32) NOT NULL DEFAULT 'other', ADD COLUMN notes TEXT NULL;
ALTER TABLE supplier_returns
  ADD COLUMN purchase_invoice_id CHAR(36) NULL,
  ADD COLUMN reason VARCHAR(191) NULL,
  ADD COLUMN notes TEXT NULL,
  ADD COLUMN credit_minor BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN created_by CHAR(36) NULL,
  ADD CONSTRAINT fk_supplier_returns_invoice FOREIGN KEY(purchase_invoice_id) REFERENCES purchase_invoices(id) ON DELETE RESTRICT,
  ADD CONSTRAINT fk_supplier_returns_created_by FOREIGN KEY(created_by) REFERENCES users(id) ON DELETE RESTRICT;
ALTER TABLE supplier_return_items
  ADD COLUMN purchase_invoice_item_id CHAR(36) NULL,
  ADD COLUMN purchase_unit_id CHAR(36) NULL,
  ADD COLUMN purchase_quantity DECIMAL(20,6) NOT NULL DEFAULT 0,
  ADD COLUMN source_cost_minor BIGINT NOT NULL DEFAULT 0,
  ADD CONSTRAINT fk_supplier_return_items_invoice_item FOREIGN KEY(purchase_invoice_item_id) REFERENCES purchase_invoice_items(id) ON DELETE RESTRICT,
  ADD CONSTRAINT fk_supplier_return_items_purchase_unit FOREIGN KEY(purchase_unit_id) REFERENCES units(id) ON DELETE RESTRICT;
CREATE INDEX idx_purchase_orders_status ON purchase_orders(organization_id,destination_location_id,status,ordered_at);
CREATE INDEX idx_purchase_invoice_destination_date ON purchase_invoices(organization_id,destination_location_id,invoiced_at);
CREATE INDEX idx_supplier_payments_supplier_date ON supplier_payments(organization_id,supplier_id,paid_at);
CREATE INDEX idx_supplier_returns_supplier_date ON supplier_returns(organization_id,supplier_id,returned_at);

INSERT IGNORE INTO permissions(id,code,description,created_at,updated_at) VALUES
 (UUID(),'suppliers.view','View suppliers',UTC_TIMESTAMP(3),UTC_TIMESTAMP(3)),
 (UUID(),'suppliers.create','Create suppliers',UTC_TIMESTAMP(3),UTC_TIMESTAMP(3)),
 (UUID(),'suppliers.update','Update suppliers',UTC_TIMESTAMP(3),UTC_TIMESTAMP(3)),
 (UUID(),'purchases.view','View purchases',UTC_TIMESTAMP(3),UTC_TIMESTAMP(3)),
 (UUID(),'purchases.create','Create purchase orders and receipts',UTC_TIMESTAMP(3),UTC_TIMESTAMP(3)),
 (UUID(),'purchases.approve','Approve purchase orders',UTC_TIMESTAMP(3),UTC_TIMESTAMP(3)),
 (UUID(),'purchases.receive','Receive purchases',UTC_TIMESTAMP(3),UTC_TIMESTAMP(3)),
 (UUID(),'purchases.payment.create','Record supplier payments',UTC_TIMESTAMP(3),UTC_TIMESTAMP(3)),
 (UUID(),'purchases.return.create','Create supplier returns',UTC_TIMESTAMP(3),UTC_TIMESTAMP(3)),
 (UUID(),'purchases.reports.view','View purchasing reports',UTC_TIMESTAMP(3),UTC_TIMESTAMP(3)),
 (UUID(),'purchases.warehouse','Purchase into central warehouses',UTC_TIMESTAMP(3),UTC_TIMESTAMP(3));
INSERT IGNORE INTO role_permissions(id,role_id,permission_id,created_at,updated_at)
 SELECT UUID(),r.id,p.id,UTC_TIMESTAMP(3),UTC_TIMESTAMP(3) FROM roles r JOIN permissions p WHERE LOWER(r.name)='owner' AND (p.code LIKE 'purchases.%' OR p.code LIKE 'suppliers.%');
