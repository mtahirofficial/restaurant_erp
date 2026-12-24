-- Add the immutable snapshots needed for direct, authenticated cloud POS writes.
-- Existing finalized records remain untouched and their new snapshot fields stay NULL.
ALTER TABLE orders
  ADD COLUMN customer_name_snapshot VARCHAR(191) NULL,
  ADD COLUMN customer_phone_snapshot VARCHAR(191) NULL,
  ADD COLUMN delivery_address_snapshot TEXT NULL,
  ADD COLUMN delivery_recipient_name VARCHAR(191) NULL,
  ADD COLUMN delivery_fee_minor BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN discount_minor BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN payment_status VARCHAR(24) NOT NULL DEFAULT 'unpaid',
  ADD COLUMN created_by CHAR(36) NULL,
  ADD CONSTRAINT fk_cloud_pos_order_actor FOREIGN KEY(created_by) REFERENCES users(id) ON DELETE RESTRICT,
  ADD CONSTRAINT chk_cloud_pos_payment_status CHECK(payment_status IN ('unpaid','partial','paid','refunded')),
  ADD CONSTRAINT chk_cloud_pos_delivery_fee CHECK(delivery_fee_minor>=0),
  ADD CONSTRAINT chk_cloud_pos_discount CHECK(discount_minor>=0);

ALTER TABLE order_items
  ADD COLUMN product_name_snapshot VARCHAR(191) NULL,
  ADD COLUMN variant_name_snapshot VARCHAR(191) NULL,
  ADD COLUMN notes TEXT NULL,
  ADD COLUMN line_discount_minor BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN tax_minor BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN tax_rate_basis_points INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN tax_rate_name_snapshot VARCHAR(191) NULL,
  ADD CONSTRAINT chk_cloud_pos_line_discount CHECK(line_discount_minor>=0),
  ADD CONSTRAINT chk_cloud_pos_line_tax CHECK(tax_minor>=0),
  ADD CONSTRAINT chk_cloud_pos_line_tax_rate CHECK(tax_rate_basis_points BETWEEN 0 AND 10000);

ALTER TABLE order_payments
  ADD COLUMN tendered_minor BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN reference VARCHAR(191) NULL,
  ADD CONSTRAINT chk_cloud_pos_tendered CHECK(tendered_minor>=0);

ALTER TABLE customer_invoices
  ADD COLUMN invoice_snapshot JSON NULL;
