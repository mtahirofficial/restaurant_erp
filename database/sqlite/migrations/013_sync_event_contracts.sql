-- Persist the supplier's source purchase price and line discount separately
-- from the final landed inventory cost. NULL means the legacy source value is unknown.
ALTER TABLE purchase_invoice_items ADD COLUMN purchase_unit_price_minor INTEGER CHECK(purchase_unit_price_minor>=0);
ALTER TABLE purchase_invoice_items ADD COLUMN line_discount_minor INTEGER CHECK(line_discount_minor>=0);
ALTER TABLE purchase_invoice_items ADD COLUMN net_line_minor INTEGER CHECK(net_line_minor>=0);

CREATE TRIGGER retain_purchase_receipt_input AFTER INSERT ON purchase_invoice_items
BEGIN
 UPDATE purchase_invoice_items SET
  purchase_unit_price_minor=(SELECT CAST(json_extract(j.value,'$.purchaseUnitPriceMinor') AS INTEGER) FROM purchase_write_requests req,json_each(req.payload_json,'$.items') j WHERE json_extract(req.payload_json,'$.invoiceId')=NEW.purchase_invoice_id AND json_extract(j.value,'$.id')=NEW.id),
  line_discount_minor=(SELECT CAST(json_extract(j.value,'$.lineDiscountMinor') AS INTEGER) FROM purchase_write_requests req,json_each(req.payload_json,'$.items') j WHERE json_extract(req.payload_json,'$.invoiceId')=NEW.purchase_invoice_id AND json_extract(j.value,'$.id')=NEW.id),
  net_line_minor=(SELECT CAST(json_extract(j.value,'$.netLineMinor') AS INTEGER) FROM purchase_write_requests req,json_each(req.payload_json,'$.items') j WHERE json_extract(req.payload_json,'$.invoiceId')=NEW.purchase_invoice_id AND json_extract(j.value,'$.id')=NEW.id)
 WHERE id=NEW.id;
END;

