-- Preserve the original receipt price and discounts alongside posted landed cost.
-- NULL means historical source input was not recorded; do not invent it.
ALTER TABLE purchase_invoice_items
 ADD COLUMN purchase_unit_price_minor BIGINT NULL,
 ADD COLUMN line_discount_minor BIGINT NULL,
 ADD COLUMN net_line_minor BIGINT NULL;
