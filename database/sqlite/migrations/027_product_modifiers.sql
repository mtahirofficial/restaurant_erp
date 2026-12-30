-- Minimal additive Product Modifier Catalog (DEF-05).
-- No inventory consumption rules are added for modifiers; existing recipe snapshots remain unchanged.
-- Historical order_item_modifiers rows remain untouched with modifier_id = NULL.

CREATE TABLE modifier_groups (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  name TEXT NOT NULL,
  min_select INTEGER NOT NULL DEFAULT 0 CHECK (min_select >= 0),
  max_select INTEGER NULL,
  is_required INTEGER NOT NULL DEFAULT 0 CHECK (is_required IN (0, 1)),
  sort_order INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'inactive')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (organization_id, id),
  UNIQUE (organization_id, name),
  CHECK (max_select IS NULL OR max_select >= min_select),
  FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE RESTRICT
);

CREATE TABLE modifiers (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  modifier_group_id TEXT NOT NULL,
  name TEXT NOT NULL,
  price_delta_minor INTEGER NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'inactive')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (organization_id, id),
  UNIQUE (modifier_group_id, name),
  FOREIGN KEY (organization_id, modifier_group_id)
    REFERENCES modifier_groups(organization_id, id) ON DELETE RESTRICT
);

CREATE TABLE product_modifier_groups (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  product_id TEXT NOT NULL,
  modifier_group_id TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (product_id, modifier_group_id),
  FOREIGN KEY (organization_id, product_id)
    REFERENCES products(organization_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (organization_id, modifier_group_id)
    REFERENCES modifier_groups(organization_id, id) ON DELETE RESTRICT
);

CREATE INDEX idx_modifiers_group_status ON modifiers(organization_id, modifier_group_id, status, sort_order);
CREATE INDEX idx_product_modifier_groups_product ON product_modifier_groups(organization_id, product_id, sort_order);

ALTER TABLE order_item_modifiers ADD COLUMN modifier_id TEXT;

DROP TRIGGER IF EXISTS save_pos_draft;
CREATE TRIGGER save_pos_draft AFTER INSERT ON order_draft_write_requests BEGIN
 INSERT INTO orders(id,organization_id,branch_id,device_id,order_number,order_type,status,customer_id,dining_table_id,
  subtotal_minor,tax_minor,total_minor,idempotency_key,created_at,updated_at,stock_location_id,created_by,discount_minor,
  delivery_fee_minor,payment_status,customer_name_snapshot,customer_phone_snapshot,delivery_address_snapshot)
 SELECT json_extract(NEW.payload_json,'$.orderId'),json_extract(NEW.payload_json,'$.organizationId'),
  json_extract(NEW.payload_json,'$.branchId'),json_extract(NEW.payload_json,'$.deviceId'),
  json_extract(NEW.payload_json,'$.orderNumber'),json_extract(NEW.payload_json,'$.orderType'),'draft',
  json_extract(NEW.payload_json,'$.customerId'),json_extract(NEW.payload_json,'$.tableId'),
  json_extract(NEW.payload_json,'$.subtotalMinor'),json_extract(NEW.payload_json,'$.taxMinor'),
  json_extract(NEW.payload_json,'$.totalMinor'),json_extract(NEW.payload_json,'$.idempotencyKey'),NEW.created_at,NEW.created_at,
  json_extract(NEW.payload_json,'$.stockLocationId'),json_extract(NEW.payload_json,'$.userId'),
  json_extract(NEW.payload_json,'$.discountMinor'),json_extract(NEW.payload_json,'$.deliveryFeeMinor'),'unpaid',
  json_extract(NEW.payload_json,'$.customerName'),json_extract(NEW.payload_json,'$.customerPhone'),json_extract(NEW.payload_json,'$.deliveryAddress')
 WHERE json_extract(NEW.payload_json,'$.orderId') IS NOT NULL
  AND NOT EXISTS(SELECT 1 FROM orders WHERE id=json_extract(NEW.payload_json,'$.orderId'));
 UPDATE orders SET order_type=json_extract(NEW.payload_json,'$.orderType'),customer_id=json_extract(NEW.payload_json,'$.customerId'),
  dining_table_id=json_extract(NEW.payload_json,'$.tableId'),subtotal_minor=json_extract(NEW.payload_json,'$.subtotalMinor'),
  tax_minor=json_extract(NEW.payload_json,'$.taxMinor'),total_minor=json_extract(NEW.payload_json,'$.totalMinor'),
  updated_at=NEW.created_at,stock_location_id=json_extract(NEW.payload_json,'$.stockLocationId'),
  discount_minor=json_extract(NEW.payload_json,'$.discountMinor'),delivery_fee_minor=json_extract(NEW.payload_json,'$.deliveryFeeMinor'),
  customer_name_snapshot=json_extract(NEW.payload_json,'$.customerName'),customer_phone_snapshot=json_extract(NEW.payload_json,'$.customerPhone'),
  delivery_address_snapshot=json_extract(NEW.payload_json,'$.deliveryAddress')
 WHERE id=json_extract(NEW.payload_json,'$.orderId') AND organization_id=json_extract(NEW.payload_json,'$.organizationId') AND status='draft';
 DELETE FROM order_item_modifiers WHERE order_item_id IN(SELECT id FROM order_items WHERE order_id=json_extract(NEW.payload_json,'$.orderId'));
 DELETE FROM order_items WHERE order_id=json_extract(NEW.payload_json,'$.orderId') AND organization_id=json_extract(NEW.payload_json,'$.organizationId');
 INSERT INTO order_items(id,organization_id,order_id,product_variant_id,quantity,unit_price_minor,line_total_minor,created_at,updated_at,
  product_name_snapshot,variant_name_snapshot,notes,discount_minor,tax_minor,tax_rate_name_snapshot,tax_rate_basis_points)
 SELECT json_extract(i.value,'$.id'),json_extract(NEW.payload_json,'$.organizationId'),json_extract(NEW.payload_json,'$.orderId'),
  json_extract(i.value,'$.variantId'),json_extract(i.value,'$.quantity'),json_extract(i.value,'$.unitPriceMinor'),
  json_extract(i.value,'$.lineTotalMinor'),NEW.created_at,NEW.created_at,json_extract(i.value,'$.productName'),
  json_extract(i.value,'$.variantName'),json_extract(i.value,'$.notes'),json_extract(i.value,'$.discountMinor'),
  json_extract(i.value,'$.taxMinor'),json_extract(i.value,'$.taxRateName'),json_extract(i.value,'$.taxRateBasisPoints')
 FROM json_each(NEW.payload_json,'$.items') i;
 INSERT INTO order_item_modifiers(id,organization_id,order_item_id,modifier_id,name_snapshot,price_delta_minor,created_at,updated_at)
 SELECT json_extract(m.value,'$.id'),json_extract(NEW.payload_json,'$.organizationId'),json_extract(i.value,'$.id'),
  json_extract(m.value,'$.modifierId'),json_extract(m.value,'$.name'),json_extract(m.value,'$.priceDeltaMinor'),NEW.created_at,NEW.created_at
 FROM json_each(NEW.payload_json,'$.items') i,json_each(i.value,'$.modifiers') m;
 DELETE FROM delivery_details WHERE order_id=json_extract(NEW.payload_json,'$.orderId')
  AND json_extract(NEW.payload_json,'$.orderType')<>'delivery';
 INSERT INTO delivery_details(id,organization_id,order_id,address,recipient_name,recipient_phone,delivery_fee_minor,status,created_at,updated_at)
 SELECT json_extract(NEW.payload_json,'$.deliveryId'),json_extract(NEW.payload_json,'$.organizationId'),json_extract(NEW.payload_json,'$.orderId'),
  json_extract(NEW.payload_json,'$.deliveryAddress'),json_extract(NEW.payload_json,'$.deliveryRecipient'),
  json_extract(NEW.payload_json,'$.customerPhone'),json_extract(NEW.payload_json,'$.deliveryFeeMinor'),'pending',NEW.created_at,NEW.created_at
 WHERE json_extract(NEW.payload_json,'$.orderType')='delivery'
 ON CONFLICT(order_id) DO UPDATE SET address=excluded.address,recipient_name=excluded.recipient_name,
  recipient_phone=excluded.recipient_phone,delivery_fee_minor=excluded.delivery_fee_minor,updated_at=excluded.updated_at;
 INSERT INTO sync_outbox(id,organization_id,device_id,aggregate_type,aggregate_id,sequence_no,event_type,payload,occurred_at,created_at,updated_at)
 SELECT json_extract(NEW.payload_json,'$.outboxId'),json_extract(NEW.payload_json,'$.organizationId'),
  json_extract(NEW.payload_json,'$.deviceId'),'order',json_extract(NEW.payload_json,'$.orderId'),
  COALESCE((SELECT MAX(sequence_no)+1 FROM sync_outbox WHERE device_id=json_extract(NEW.payload_json,'$.deviceId')),1),
  'order.draft.saved',NEW.payload_json,NEW.created_at,NEW.created_at,NEW.created_at;
 DELETE FROM order_draft_write_requests WHERE id=NEW.id;
END;
