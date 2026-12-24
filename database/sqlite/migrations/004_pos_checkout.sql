-- Additive POS fields. Checkout is submitted with one INSERT, so SQLite triggers
-- make payment, recipe snapshots, stock, order status and outbox atomic.
ALTER TABLE orders ADD COLUMN stock_location_id TEXT;
ALTER TABLE orders ADD COLUMN created_by TEXT;
ALTER TABLE orders ADD COLUMN discount_minor INTEGER NOT NULL DEFAULT 0 CHECK(discount_minor>=0);
ALTER TABLE orders ADD COLUMN delivery_fee_minor INTEGER NOT NULL DEFAULT 0 CHECK(delivery_fee_minor>=0);
ALTER TABLE orders ADD COLUMN payment_status TEXT NOT NULL DEFAULT 'unpaid' CHECK(payment_status IN ('unpaid','partially_paid','paid','refunded'));
ALTER TABLE orders ADD COLUMN customer_name_snapshot TEXT;
ALTER TABLE orders ADD COLUMN customer_phone_snapshot TEXT;
ALTER TABLE orders ADD COLUMN delivery_address_snapshot TEXT;
ALTER TABLE order_items ADD COLUMN product_name_snapshot TEXT NOT NULL DEFAULT '';
ALTER TABLE order_items ADD COLUMN variant_name_snapshot TEXT NOT NULL DEFAULT '';
ALTER TABLE order_items ADD COLUMN notes TEXT;
ALTER TABLE order_items ADD COLUMN discount_minor INTEGER NOT NULL DEFAULT 0 CHECK(discount_minor>=0);
ALTER TABLE order_items ADD COLUMN tax_minor INTEGER NOT NULL DEFAULT 0 CHECK(tax_minor>=0);
ALTER TABLE order_items ADD COLUMN tax_rate_name_snapshot TEXT;
ALTER TABLE order_items ADD COLUMN tax_rate_basis_points INTEGER NOT NULL DEFAULT 0 CHECK(tax_rate_basis_points BETWEEN 0 AND 10000);
ALTER TABLE order_item_recipe_snapshots ADD COLUMN recipe_version INTEGER NOT NULL DEFAULT 1;
ALTER TABLE order_item_recipe_snapshots ADD COLUMN unit_code_snapshot TEXT NOT NULL DEFAULT '';
ALTER TABLE order_item_recipe_snapshots ADD COLUMN unit_name_snapshot TEXT NOT NULL DEFAULT '';
ALTER TABLE order_payments ADD COLUMN tendered_minor INTEGER NOT NULL DEFAULT 0 CHECK(tendered_minor>=0);
ALTER TABLE order_payments ADD COLUMN change_minor INTEGER NOT NULL DEFAULT 0 CHECK(change_minor>=0);
ALTER TABLE recipes ADD COLUMN yield_quantity_scaled INTEGER NOT NULL DEFAULT 1000000 CHECK(yield_quantity_scaled>0);
UPDATE recipes SET yield_quantity_scaled=CASE
 WHEN instr(yield_quantity,'.')=0 THEN CAST(yield_quantity AS INTEGER)*1000000
 ELSE CAST(substr(yield_quantity,1,instr(yield_quantity,'.')-1) AS INTEGER)*1000000
   +CAST(substr(substr(yield_quantity,instr(yield_quantity,'.')+1)||'000000',1,6) AS INTEGER)
 END;
CREATE INDEX ix_pos_orders_open_table ON orders(branch_id,dining_table_id,status);
CREATE INDEX ix_pos_orders_device_time ON orders(device_id,created_at);
CREATE INDEX ix_pos_catalog_active ON products(organization_id,is_active,category_id);
CREATE INDEX ix_pos_tables_branch_status ON dining_tables(organization_id,branch_id,status);

CREATE TABLE order_checkout_requests(
 id TEXT PRIMARY KEY, organization_id TEXT NOT NULL, order_id TEXT NOT NULL UNIQUE,
 user_id TEXT NOT NULL, payments_json TEXT NOT NULL CHECK(json_valid(payments_json)), created_at TEXT NOT NULL,
 FOREIGN KEY(organization_id,order_id) REFERENCES orders(organization_id,id) ON DELETE RESTRICT,
 FOREIGN KEY(organization_id,user_id) REFERENCES users(organization_id,id) ON DELETE RESTRICT
);

-- Resolve the recipe effective at checkout once in one reusable local view.
CREATE VIEW pos_order_requirements AS
SELECT o.id order_id,o.organization_id,o.stock_location_id,oi.id order_item_id,r.id recipe_id,r.version recipe_version,
 ri.ingredient_id,CAST((ri.quantity_scaled*oi.quantity*1000000+r.yield_quantity_scaled/2)/r.yield_quantity_scaled AS INTEGER) quantity_scaled,c.average_cost_scaled unit_cost_scaled,
 u.code unit_code,u.name unit_name
FROM orders o JOIN order_items oi ON oi.organization_id=o.organization_id AND oi.order_id=o.id
JOIN product_variants pv ON pv.organization_id=oi.organization_id AND pv.id=oi.product_variant_id
JOIN recipes r ON r.id=(SELECT r2.id FROM recipes r2 WHERE r2.organization_id=o.organization_id
 AND r2.product_variant_id=pv.id AND r2.effective_at<=COALESCE(o.finalized_at,CURRENT_TIMESTAMP)
 ORDER BY r2.effective_at DESC,r2.version DESC LIMIT 1)
JOIN recipe_items ri ON ri.organization_id=r.organization_id AND ri.recipe_id=r.id
JOIN ingredients i ON i.organization_id=ri.organization_id AND i.id=ri.ingredient_id
JOIN units u ON u.organization_id=i.organization_id AND u.id=i.base_unit_id
LEFT JOIN inventory_costs c ON c.organization_id=o.organization_id AND c.location_id=o.stock_location_id AND c.ingredient_id=ri.ingredient_id;

-- Single-statement draft writes avoid splitting a save across plugin connection-pool calls.
CREATE TABLE order_draft_write_requests(
 id TEXT PRIMARY KEY,payload_json TEXT NOT NULL CHECK(json_valid(payload_json)),created_at TEXT NOT NULL
);
CREATE TRIGGER validate_pos_draft_write BEFORE INSERT ON order_draft_write_requests BEGIN
 SELECT CASE WHEN json_extract(NEW.payload_json,'$.orderType') NOT IN ('dine_in','takeaway','delivery')
  THEN RAISE(ABORT,'ORDER_TYPE_INVALID') END;
 SELECT CASE WHEN EXISTS(SELECT 1 FROM json_each(NEW.payload_json,'$.items') i WHERE
   json_type(i.value,'$.id')<>'text' OR json_type(i.value,'$.variantId')<>'text'
   OR json_type(i.value,'$.quantity')<>'integer' OR CAST(json_extract(i.value,'$.quantity') AS INTEGER)<=0
   OR json_type(i.value,'$.unitPriceMinor')<>'integer' OR CAST(json_extract(i.value,'$.unitPriceMinor') AS INTEGER)<0
   OR json_type(i.value,'$.lineTotalMinor')<>'integer' OR CAST(json_extract(i.value,'$.lineTotalMinor') AS INTEGER)<0
 ) THEN RAISE(ABORT,'ORDER_ITEM_INVALID') END;
 SELECT CASE WHEN json_type(NEW.payload_json,'$.items')<>'array' OR json_array_length(json_extract(NEW.payload_json,'$.items'))=0
  THEN RAISE(ABORT,'ORDER_ITEMS_REQUIRED') END;
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM branches b JOIN devices d ON d.organization_id=b.organization_id AND d.branch_id=b.id
   JOIN users u ON u.organization_id=b.organization_id
   JOIN stock_locations l ON l.organization_id=b.organization_id AND l.branch_id=b.id AND l.location_type='branch' AND l.status='active'
   WHERE b.organization_id=json_extract(NEW.payload_json,'$.organizationId')
    AND b.id=json_extract(NEW.payload_json,'$.branchId') AND b.status='active'
    AND d.id=json_extract(NEW.payload_json,'$.deviceId') AND d.id=(SELECT id FROM devices WHERE id=json_extract(NEW.payload_json,'$.deviceId') AND status='active')
    AND u.id=json_extract(NEW.payload_json,'$.userId')
    AND l.id=json_extract(NEW.payload_json,'$.stockLocationId'))
  THEN RAISE(ABORT,'POS_CONTEXT_INVALID') END;
 SELECT CASE WHEN EXISTS(SELECT 1 FROM json_each(NEW.payload_json,'$.items') i
   LEFT JOIN product_variants pv ON pv.organization_id=json_extract(NEW.payload_json,'$.organizationId')
    AND pv.id=json_extract(i.value,'$.variantId') AND pv.is_active=1
   LEFT JOIN products p ON p.organization_id=pv.organization_id AND p.id=pv.product_id AND p.is_active=1
   WHERE pv.id IS NULL OR p.id IS NULL)
  THEN RAISE(ABORT,'PRODUCT_UNAVAILABLE') END;
 SELECT CASE WHEN json_extract(NEW.payload_json,'$.orderType')='dine_in'
   AND NOT EXISTS(SELECT 1 FROM dining_tables t WHERE t.organization_id=json_extract(NEW.payload_json,'$.organizationId')
     AND t.branch_id=json_extract(NEW.payload_json,'$.branchId') AND t.id=json_extract(NEW.payload_json,'$.tableId') AND t.status='active')
  THEN RAISE(ABORT,'DINING_TABLE_INVALID') END;
 SELECT CASE WHEN json_extract(NEW.payload_json,'$.orderType')='dine_in'
   AND EXISTS(SELECT 1 FROM orders o WHERE o.organization_id=json_extract(NEW.payload_json,'$.organizationId')
     AND o.branch_id=json_extract(NEW.payload_json,'$.branchId') AND o.dining_table_id=json_extract(NEW.payload_json,'$.tableId')
     AND o.status IN ('draft','finalized','preparing','ready') AND o.id<>COALESCE(json_extract(NEW.payload_json,'$.orderId'),''))
  THEN RAISE(ABORT,'DINING_TABLE_OCCUPIED') END;
 SELECT CASE WHEN json_extract(NEW.payload_json,'$.orderType')='delivery'
   AND (length(trim(COALESCE(json_extract(NEW.payload_json,'$.deliveryRecipient'),'')))=0
     OR length(trim(COALESCE(json_extract(NEW.payload_json,'$.customerPhone'),'')))=0
     OR length(trim(COALESCE(json_extract(NEW.payload_json,'$.deliveryAddress'),'')))=0
     OR CAST(json_extract(NEW.payload_json,'$.deliveryFeeMinor') AS INTEGER)<0)
  THEN RAISE(ABORT,'DELIVERY_DETAILS_REQUIRED') END;
 SELECT CASE WHEN json_extract(NEW.payload_json,'$.customerId') IS NOT NULL
   AND NOT EXISTS(SELECT 1 FROM customers c WHERE c.organization_id=json_extract(NEW.payload_json,'$.organizationId')
     AND c.id=json_extract(NEW.payload_json,'$.customerId'))
  THEN RAISE(ABORT,'CUSTOMER_INVALID') END;
 SELECT CASE WHEN json_extract(NEW.payload_json,'$.orderId') IS NOT NULL
   AND EXISTS(SELECT 1 FROM orders existing WHERE existing.id=json_extract(NEW.payload_json,'$.orderId'))
   AND NOT EXISTS(SELECT 1 FROM orders o WHERE o.organization_id=json_extract(NEW.payload_json,'$.organizationId')
     AND o.branch_id=json_extract(NEW.payload_json,'$.branchId') AND o.device_id=json_extract(NEW.payload_json,'$.deviceId')
     AND o.status='draft' AND o.id=json_extract(NEW.payload_json,'$.orderId'))
  THEN RAISE(ABORT,'ORDER_NOT_DRAFT') END;
END;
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
 INSERT INTO order_item_modifiers(id,organization_id,order_item_id,name_snapshot,price_delta_minor,created_at,updated_at)
 SELECT json_extract(m.value,'$.id'),json_extract(NEW.payload_json,'$.organizationId'),json_extract(i.value,'$.id'),
  json_extract(m.value,'$.name'),json_extract(m.value,'$.priceDeltaMinor'),NEW.created_at,NEW.created_at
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

CREATE TABLE pos_customer_write_requests(
 id TEXT PRIMARY KEY,payload_json TEXT NOT NULL CHECK(json_valid(payload_json)),created_at TEXT NOT NULL
);
CREATE TRIGGER validate_pos_customer_write BEFORE INSERT ON pos_customer_write_requests BEGIN
 SELECT CASE WHEN length(trim(json_extract(NEW.payload_json,'$.name')))=0
   OR length(json_extract(NEW.payload_json,'$.name'))>191 THEN RAISE(ABORT,'CUSTOMER_INVALID') END;
 SELECT CASE WHEN json_extract(NEW.payload_json,'$.operation')='update'
   AND NOT EXISTS(SELECT 1 FROM customers c WHERE c.organization_id=json_extract(NEW.payload_json,'$.organizationId')
    AND c.id=json_extract(NEW.payload_json,'$.customerId')) THEN RAISE(ABORT,'CUSTOMER_NOT_FOUND') END;
 SELECT CASE WHEN json_extract(NEW.payload_json,'$.operation') NOT IN ('create','update')
   THEN RAISE(ABORT,'CUSTOMER_OPERATION_INVALID') END;
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM devices d WHERE d.organization_id=json_extract(NEW.payload_json,'$.organizationId')
   AND d.id=json_extract(NEW.payload_json,'$.deviceId') AND d.status='active')
  THEN RAISE(ABORT,'POS_DEVICE_INVALID') END;
END;
CREATE TRIGGER save_pos_customer AFTER INSERT ON pos_customer_write_requests BEGIN
 INSERT INTO customers(id,organization_id,code,name,phone,email,created_at,updated_at)
 SELECT json_extract(NEW.payload_json,'$.customerId'),json_extract(NEW.payload_json,'$.organizationId'),
  json_extract(NEW.payload_json,'$.code'),trim(json_extract(NEW.payload_json,'$.name')),
  NULLIF(trim(json_extract(NEW.payload_json,'$.phone')),''),NULLIF(trim(json_extract(NEW.payload_json,'$.email')),''),NEW.created_at,NEW.created_at
 WHERE json_extract(NEW.payload_json,'$.operation')='create';
 UPDATE customers SET name=trim(json_extract(NEW.payload_json,'$.name')),
  phone=NULLIF(trim(json_extract(NEW.payload_json,'$.phone')),''),email=NULLIF(trim(json_extract(NEW.payload_json,'$.email')),''),updated_at=NEW.created_at
 WHERE organization_id=json_extract(NEW.payload_json,'$.organizationId')
  AND id=json_extract(NEW.payload_json,'$.customerId') AND json_extract(NEW.payload_json,'$.operation')='update';
 INSERT INTO sync_outbox(id,organization_id,device_id,aggregate_type,aggregate_id,sequence_no,event_type,payload,occurred_at,created_at,updated_at)
 SELECT json_extract(NEW.payload_json,'$.outboxId'),json_extract(NEW.payload_json,'$.organizationId'),
  json_extract(NEW.payload_json,'$.deviceId'),'customer',json_extract(NEW.payload_json,'$.customerId'),
  COALESCE((SELECT MAX(sequence_no)+1 FROM sync_outbox WHERE device_id=json_extract(NEW.payload_json,'$.deviceId')),1),
  'customer.'||json_extract(NEW.payload_json,'$.operation'),NEW.payload_json,NEW.created_at,NEW.created_at,NEW.created_at;
 DELETE FROM pos_customer_write_requests WHERE id=NEW.id;
END;

CREATE TRIGGER validate_pos_checkout BEFORE INSERT ON order_checkout_requests BEGIN
 SELECT CASE WHEN (SELECT status FROM orders WHERE organization_id=NEW.organization_id AND id=NEW.order_id)<>'draft'
  THEN RAISE(ABORT,'ORDER_NOT_DRAFT') END;
 SELECT CASE WHEN (SELECT stock_location_id FROM orders WHERE organization_id=NEW.organization_id AND id=NEW.order_id)
  NOT IN (SELECT id FROM stock_locations WHERE organization_id=NEW.organization_id
    AND branch_id=(SELECT branch_id FROM orders WHERE id=NEW.order_id) AND location_type='branch' AND status='active')
  THEN RAISE(ABORT,'STOCK_LOCATION_INVALID') END;
 SELECT CASE WHEN json_type(NEW.payments_json)<>'array' OR json_array_length(NEW.payments_json)=0
  THEN RAISE(ABORT,'PAYMENT_REQUIRED') END;
 SELECT CASE WHEN EXISTS(SELECT 1 FROM json_each(NEW.payments_json) p WHERE
   json_type(p.value,'$.id')<>'text' OR json_type(p.value,'$.method')<>'text'
   OR json_type(p.value,'$.amountMinor')<>'integer' OR json_type(p.value,'$.tenderedMinor')<>'integer'
   OR CAST(json_extract(p.value,'$.amountMinor') AS INTEGER)<=0
   OR CAST(json_extract(p.value,'$.tenderedMinor') AS INTEGER)<CAST(json_extract(p.value,'$.amountMinor') AS INTEGER)
   OR json_extract(p.value,'$.method') NOT IN ('cash','card','bank_transfer','other')
   OR (json_extract(p.value,'$.method')<>'cash' AND CAST(json_extract(p.value,'$.tenderedMinor') AS INTEGER)<>CAST(json_extract(p.value,'$.amountMinor') AS INTEGER))
 ) THEN RAISE(ABORT,'PAYMENT_INVALID') END;
 SELECT CASE WHEN (SELECT total_minor FROM orders WHERE id=NEW.order_id)<>
   (SELECT COALESCE(SUM(CAST(json_extract(value,'$.amountMinor') AS INTEGER)),0) FROM json_each(NEW.payments_json))
   THEN RAISE(ABORT,'PAYMENT_TOTAL_MISMATCH') END;
 SELECT CASE WHEN EXISTS(SELECT 1 FROM order_items oi JOIN products p ON p.organization_id=oi.organization_id
   AND p.id=(SELECT product_id FROM product_variants WHERE id=oi.product_variant_id)
   WHERE oi.organization_id=NEW.organization_id AND oi.order_id=NEW.order_id AND p.product_type='prepared'
   AND NOT EXISTS(SELECT 1 FROM pos_order_requirements req WHERE req.order_item_id=oi.id))
   THEN RAISE(ABORT,'MISSING_RECIPE') END;
 SELECT CASE WHEN EXISTS(SELECT req.ingredient_id FROM pos_order_requirements req
   LEFT JOIN inventory_balances b ON b.organization_id=req.organization_id AND b.location_id=req.stock_location_id AND b.ingredient_id=req.ingredient_id
   WHERE req.organization_id=NEW.organization_id AND req.order_id=NEW.order_id
   GROUP BY req.ingredient_id HAVING b.quantity_scaled IS NULL OR b.quantity_scaled<SUM(req.quantity_scaled)
     OR MAX(req.unit_cost_scaled) IS NULL)
   THEN RAISE(ABORT,'INSUFFICIENT_STOCK') END;
END;

CREATE TRIGGER commit_pos_checkout AFTER INSERT ON order_checkout_requests BEGIN
 INSERT INTO order_payments(id,organization_id,order_id,amount_minor,method,status,paid_at,created_at,updated_at,tendered_minor,change_minor)
 SELECT json_extract(p.value,'$.id'),NEW.organization_id,NEW.order_id,
   CAST(json_extract(p.value,'$.amountMinor') AS INTEGER),json_extract(p.value,'$.method'),'paid',NEW.created_at,NEW.created_at,NEW.created_at,
   CAST(json_extract(p.value,'$.tenderedMinor') AS INTEGER),
   CAST(json_extract(p.value,'$.tenderedMinor') AS INTEGER)-CAST(json_extract(p.value,'$.amountMinor') AS INTEGER)
 FROM json_each(NEW.payments_json) p;
 UPDATE orders SET status='finalized',payment_status='paid',finalized_at=NEW.created_at,updated_at=NEW.created_at
 WHERE organization_id=NEW.organization_id AND id=NEW.order_id AND status='draft';
END;

CREATE TRIGGER apply_pos_sale_inventory AFTER UPDATE OF status ON orders
WHEN OLD.status='draft' AND NEW.status='finalized' AND NEW.stock_location_id IS NOT NULL AND NEW.payment_status='paid' BEGIN
 INSERT INTO order_item_recipe_snapshots(id,organization_id,order_item_id,recipe_id,ingredient_id,quantity_scaled,unit_cost_scaled,created_at,updated_at,recipe_version,unit_code_snapshot,unit_name_snapshot)
 SELECT lower(hex(randomblob(4)))||'-'||substr(hex(randomblob(2)),1,4)||'-4'||substr(hex(randomblob(2)),2,3)||'-'||substr('89ab',abs(random())%4+1,1)||substr(hex(randomblob(2)),2,3)||'-'||hex(randomblob(6)),
  NEW.organization_id,order_item_id,recipe_id,ingredient_id,quantity_scaled,unit_cost_scaled,NEW.finalized_at,NEW.finalized_at,recipe_version,unit_code,unit_name
 FROM pos_order_requirements WHERE order_id=NEW.id;
 UPDATE inventory_balances SET quantity_scaled=quantity_scaled-(SELECT SUM(req.quantity_scaled) FROM pos_order_requirements req
  WHERE req.order_id=NEW.id AND req.ingredient_id=inventory_balances.ingredient_id),updated_at=NEW.finalized_at
 WHERE organization_id=NEW.organization_id AND location_id=NEW.stock_location_id
  AND ingredient_id IN(SELECT ingredient_id FROM pos_order_requirements WHERE order_id=NEW.id);
 UPDATE inventory_costs SET
  inventory_value_minor=MAX(0,inventory_value_minor-((SELECT SUM(req.quantity_scaled*req.unit_cost_scaled) FROM pos_order_requirements req
    WHERE req.order_id=NEW.id AND req.ingredient_id=inventory_costs.ingredient_id)+500000000000)/1000000000000),
  quantity_scaled=quantity_scaled-(SELECT SUM(req.quantity_scaled) FROM pos_order_requirements req
    WHERE req.order_id=NEW.id AND req.ingredient_id=inventory_costs.ingredient_id),updated_at=NEW.finalized_at
 WHERE organization_id=NEW.organization_id AND location_id=NEW.stock_location_id
  AND ingredient_id IN(SELECT ingredient_id FROM pos_order_requirements WHERE order_id=NEW.id);
 INSERT INTO stock_movements(id,organization_id,location_id,ingredient_id,quantity_delta_scaled,unit_cost_scaled,source_type,source_id,occurred_at,created_at,updated_at)
 SELECT lower(hex(randomblob(4)))||'-'||substr(hex(randomblob(2)),1,4)||'-4'||substr(hex(randomblob(2)),2,3)||'-'||substr('89ab',abs(random())%4+1,1)||substr(hex(randomblob(2)),2,3)||'-'||hex(randomblob(6)),
  NEW.organization_id,NEW.stock_location_id,ingredient_id,-SUM(quantity_scaled),MAX(unit_cost_scaled),'sale',NEW.id,NEW.finalized_at,NEW.finalized_at,NEW.finalized_at
 FROM pos_order_requirements WHERE order_id=NEW.id GROUP BY ingredient_id;
 INSERT INTO order_status_history(id,organization_id,order_id,from_status,to_status,changed_by,changed_at,created_at,updated_at)
 SELECT lower(hex(randomblob(4)))||'-'||substr(hex(randomblob(2)),1,4)||'-4'||substr(hex(randomblob(2)),2,3)||'-'||substr('89ab',abs(random())%4+1,1)||substr(hex(randomblob(2)),2,3)||'-'||hex(randomblob(6)),
  NEW.organization_id,NEW.id,OLD.status,NEW.status,c.user_id,NEW.finalized_at,NEW.finalized_at,NEW.finalized_at
 FROM order_checkout_requests c WHERE c.order_id=NEW.id;
 INSERT INTO sync_outbox(id,organization_id,device_id,aggregate_type,aggregate_id,sequence_no,event_type,payload,occurred_at,created_at,updated_at)
 VALUES(lower(hex(randomblob(4)))||'-'||substr(hex(randomblob(2)),1,4)||'-4'||substr(hex(randomblob(2)),2,3)||'-'||substr('89ab',abs(random())%4+1,1)||substr(hex(randomblob(2)),2,3)||'-'||hex(randomblob(6)),
  NEW.organization_id,NEW.device_id,'order',NEW.id,COALESCE((SELECT MAX(sequence_no)+1 FROM sync_outbox WHERE device_id=NEW.device_id),1),'order.finalized',
  json_object('orderId',NEW.id,'organizationId',NEW.organization_id,'branchId',NEW.branch_id,'stockLocationId',NEW.stock_location_id,
   'deviceId',NEW.device_id,'status',NEW.status,'orderType',NEW.order_type,'totalMinor',NEW.total_minor,'paymentStatus',NEW.payment_status,
   'items',json((SELECT json_group_array(json_object('id',oi.id,'variantId',oi.product_variant_id,'name',oi.product_name_snapshot,
    'variant',oi.variant_name_snapshot,'quantity',oi.quantity,'unitPriceMinor',oi.unit_price_minor,'lineTotalMinor',oi.line_total_minor,
    'discountMinor',oi.discount_minor,'taxMinor',oi.tax_minor,'taxRateBps',oi.tax_rate_basis_points,'notes',oi.notes)) FROM order_items oi WHERE oi.order_id=NEW.id)),
   'payments',json((SELECT json_group_array(json_object('amountMinor',p.amount_minor,'method',p.method,'tenderedMinor',p.tendered_minor,'changeMinor',p.change_minor)) FROM order_payments p WHERE p.order_id=NEW.id))),
  NEW.finalized_at,NEW.finalized_at,NEW.finalized_at);
END;
