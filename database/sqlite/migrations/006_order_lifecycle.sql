ALTER TABLE orders ADD COLUMN last_actor_user_id TEXT;
CREATE TABLE order_refunds(
 id TEXT PRIMARY KEY,organization_id TEXT NOT NULL,order_id TEXT NOT NULL,payment_id TEXT NOT NULL,
 amount_minor INTEGER NOT NULL CHECK(amount_minor>0),method TEXT NOT NULL,refunded_by TEXT NOT NULL,
 refunded_at TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,
 FOREIGN KEY(organization_id,order_id) REFERENCES orders(organization_id,id) ON DELETE RESTRICT,
 FOREIGN KEY(organization_id,refunded_by) REFERENCES users(organization_id,id) ON DELETE RESTRICT,
 FOREIGN KEY(payment_id) REFERENCES order_payments(id) ON DELETE RESTRICT,
 UNIQUE(payment_id)
);
CREATE TABLE order_void_requests(
 id TEXT PRIMARY KEY,organization_id TEXT NOT NULL,order_id TEXT NOT NULL UNIQUE,user_id TEXT NOT NULL,
 refunds_json TEXT NOT NULL CHECK(json_valid(refunds_json)),created_at TEXT NOT NULL,
 FOREIGN KEY(organization_id,order_id) REFERENCES orders(organization_id,id) ON DELETE RESTRICT,
 FOREIGN KEY(organization_id,user_id) REFERENCES users(organization_id,id) ON DELETE RESTRICT
);
CREATE INDEX ix_order_refunds_order ON order_refunds(organization_id,order_id,refunded_at);

CREATE TRIGGER validate_pos_void BEFORE INSERT ON order_void_requests BEGIN
 SELECT CASE WHEN (SELECT status FROM orders WHERE organization_id=NEW.organization_id AND id=NEW.order_id)<>'finalized'
   THEN RAISE(ABORT,'ORDER_NOT_VOIDABLE') END;
 SELECT CASE WHEN (SELECT payment_status FROM orders WHERE id=NEW.order_id)<>'paid'
   THEN RAISE(ABORT,'ORDER_NOT_PAID') END;
 SELECT CASE WHEN json_type(NEW.refunds_json)<>'array' OR json_array_length(NEW.refunds_json)=0
   THEN RAISE(ABORT,'REFUND_REQUIRED') END;
 SELECT CASE WHEN EXISTS(SELECT 1 FROM order_payments p WHERE p.organization_id=NEW.organization_id
   AND p.order_id=NEW.order_id AND p.status='paid' AND NOT EXISTS(
     SELECT 1 FROM json_each(NEW.refunds_json) r WHERE json_extract(r.value,'$.paymentId')=p.id
       AND CAST(json_extract(r.value,'$.amountMinor') AS INTEGER)=p.amount_minor
       AND json_extract(r.value,'$.method')=p.method
   )) OR EXISTS(SELECT 1 FROM json_each(NEW.refunds_json) r LEFT JOIN order_payments p
     ON p.organization_id=NEW.organization_id AND p.order_id=NEW.order_id AND p.id=json_extract(r.value,'$.paymentId')
     WHERE p.id IS NULL OR p.status<>'paid' OR CAST(json_extract(r.value,'$.amountMinor') AS INTEGER)<>p.amount_minor)
   THEN RAISE(ABORT,'REFUND_TOTAL_MISMATCH') END;
 SELECT CASE WHEN (SELECT COUNT(*) FROM order_payments WHERE organization_id=NEW.organization_id
   AND order_id=NEW.order_id AND status='paid')<>(SELECT COUNT(*) FROM json_each(NEW.refunds_json))
   THEN RAISE(ABORT,'REFUND_TOTAL_MISMATCH') END;
END;

CREATE TRIGGER commit_pos_void AFTER INSERT ON order_void_requests BEGIN
 INSERT INTO order_refunds(id,organization_id,order_id,payment_id,amount_minor,method,refunded_by,refunded_at,created_at,updated_at)
 SELECT json_extract(r.value,'$.id'),NEW.organization_id,NEW.order_id,json_extract(r.value,'$.paymentId'),
  CAST(json_extract(r.value,'$.amountMinor') AS INTEGER),json_extract(r.value,'$.method'),NEW.user_id,NEW.created_at,NEW.created_at,NEW.created_at
 FROM json_each(NEW.refunds_json) r;
 UPDATE order_payments SET status='refunded',updated_at=NEW.created_at WHERE organization_id=NEW.organization_id
  AND order_id=NEW.order_id AND status='paid';
 UPDATE orders SET status='voided',payment_status='refunded',last_actor_user_id=NEW.user_id,updated_at=NEW.created_at
  WHERE organization_id=NEW.organization_id AND id=NEW.order_id AND status='finalized';
END;

CREATE TRIGGER reverse_pos_sale AFTER UPDATE OF status ON orders
WHEN OLD.status='finalized' AND NEW.status='voided' AND NEW.stock_location_id IS NOT NULL BEGIN
 UPDATE inventory_balances SET quantity_scaled=quantity_scaled+(
   SELECT SUM(s.quantity_scaled) FROM order_item_recipe_snapshots s
   WHERE s.organization_id=NEW.organization_id AND s.ingredient_id=inventory_balances.ingredient_id
     AND s.order_item_id IN(SELECT id FROM order_items WHERE order_id=NEW.id)
 ),updated_at=NEW.updated_at
 WHERE organization_id=NEW.organization_id AND location_id=NEW.stock_location_id
   AND ingredient_id IN(SELECT s.ingredient_id FROM order_item_recipe_snapshots s
     WHERE s.order_item_id IN(SELECT id FROM order_items WHERE order_id=NEW.id));
 UPDATE inventory_costs SET
   average_cost_scaled=CAST((quantity_scaled*average_cost_scaled+(
     SELECT SUM(s.quantity_scaled*s.unit_cost_scaled) FROM order_item_recipe_snapshots s
     WHERE s.organization_id=NEW.organization_id AND s.ingredient_id=inventory_costs.ingredient_id
       AND s.order_item_id IN(SELECT id FROM order_items WHERE order_id=NEW.id)
   )+((quantity_scaled+(SELECT SUM(s.quantity_scaled) FROM order_item_recipe_snapshots s
       WHERE s.organization_id=NEW.organization_id AND s.ingredient_id=inventory_costs.ingredient_id
         AND s.order_item_id IN(SELECT id FROM order_items WHERE order_id=NEW.id)))/2)) /
   NULLIF(quantity_scaled+(SELECT SUM(s.quantity_scaled) FROM order_item_recipe_snapshots s
       WHERE s.organization_id=NEW.organization_id AND s.ingredient_id=inventory_costs.ingredient_id
         AND s.order_item_id IN(SELECT id FROM order_items WHERE order_id=NEW.id)),0) AS INTEGER),
   inventory_value_minor=inventory_value_minor+(
     (SELECT SUM(s.quantity_scaled*s.unit_cost_scaled) FROM order_item_recipe_snapshots s
      WHERE s.organization_id=NEW.organization_id AND s.ingredient_id=inventory_costs.ingredient_id
        AND s.order_item_id IN(SELECT id FROM order_items WHERE order_id=NEW.id)+500000000000)/1000000000000
   ),
   quantity_scaled=quantity_scaled+(SELECT SUM(s.quantity_scaled) FROM order_item_recipe_snapshots s
      WHERE s.organization_id=NEW.organization_id AND s.ingredient_id=inventory_costs.ingredient_id
        AND s.order_item_id IN(SELECT id FROM order_items WHERE order_id=NEW.id)),updated_at=NEW.updated_at
 WHERE organization_id=NEW.organization_id AND location_id=NEW.stock_location_id
   AND ingredient_id IN(SELECT s.ingredient_id FROM order_item_recipe_snapshots s
     WHERE s.order_item_id IN(SELECT id FROM order_items WHERE order_id=NEW.id));
 INSERT INTO stock_movements(id,organization_id,location_id,ingredient_id,quantity_delta_scaled,unit_cost_scaled,source_type,source_id,occurred_at,reversal_of_id,created_at,updated_at)
 SELECT lower(hex(randomblob(4)))||'-'||substr(hex(randomblob(2)),1,4)||'-4'||substr(hex(randomblob(2)),2,3)||'-'||substr('89ab',abs(random())%4+1,1)||substr(hex(randomblob(2)),2,3)||'-'||hex(randomblob(6)),
   NEW.organization_id,NEW.stock_location_id,old.ingredient_id,-old.quantity_delta_scaled,old.unit_cost_scaled,'sale_reversal',NEW.id,
   NEW.updated_at,old.id,NEW.updated_at,NEW.updated_at
 FROM stock_movements old WHERE old.organization_id=NEW.organization_id AND old.source_type='sale' AND old.source_id=NEW.id;
 INSERT INTO order_status_history(id,organization_id,order_id,from_status,to_status,changed_by,changed_at,created_at,updated_at)
 VALUES(lower(hex(randomblob(4)))||'-'||substr(hex(randomblob(2)),1,4)||'-4'||substr(hex(randomblob(2)),2,3)||'-'||substr('89ab',abs(random())%4+1,1)||substr(hex(randomblob(2)),2,3)||'-'||hex(randomblob(6)),
   NEW.organization_id,NEW.id,OLD.status,NEW.status,NEW.last_actor_user_id,NEW.updated_at,NEW.updated_at,NEW.updated_at);
 INSERT INTO sync_outbox(id,organization_id,device_id,aggregate_type,aggregate_id,sequence_no,event_type,payload,occurred_at,created_at,updated_at)
 VALUES(lower(hex(randomblob(4)))||'-'||substr(hex(randomblob(2)),1,4)||'-4'||substr(hex(randomblob(2)),2,3)||'-'||substr('89ab',abs(random())%4+1,1)||substr(hex(randomblob(2)),2,3)||'-'||hex(randomblob(6)),
   NEW.organization_id,NEW.device_id,'order',NEW.id,COALESCE((SELECT MAX(sequence_no)+1 FROM sync_outbox WHERE device_id=NEW.device_id),1),
   'order.voided',json_object('orderId',NEW.id,'status',NEW.status,'paymentStatus',NEW.payment_status),NEW.updated_at,NEW.updated_at,NEW.updated_at);
END;

CREATE TRIGGER record_pos_order_completion AFTER UPDATE OF status ON orders
WHEN OLD.status='finalized' AND NEW.status='completed' BEGIN
 INSERT INTO order_status_history(id,organization_id,order_id,from_status,to_status,changed_by,changed_at,created_at,updated_at)
 VALUES(lower(hex(randomblob(4)))||'-'||substr(hex(randomblob(2)),1,4)||'-4'||substr(hex(randomblob(2)),2,3)||'-'||substr('89ab',abs(random())%4+1,1)||substr(hex(randomblob(2)),2,3)||'-'||hex(randomblob(6)),
  NEW.organization_id,NEW.id,OLD.status,NEW.status,NEW.last_actor_user_id,NEW.updated_at,NEW.updated_at,NEW.updated_at);
 INSERT INTO sync_outbox(id,organization_id,device_id,aggregate_type,aggregate_id,sequence_no,event_type,payload,occurred_at,created_at,updated_at)
 VALUES(lower(hex(randomblob(4)))||'-'||substr(hex(randomblob(2)),1,4)||'-4'||substr(hex(randomblob(2)),2,3)||'-'||substr('89ab',abs(random())%4+1,1)||substr(hex(randomblob(2)),2,3)||'-'||hex(randomblob(6)),
  NEW.organization_id,NEW.device_id,'order',NEW.id,COALESCE((SELECT MAX(sequence_no)+1 FROM sync_outbox WHERE device_id=NEW.device_id),1),
  'order.completed',json_object('orderId',NEW.id,'status',NEW.status),NEW.updated_at,NEW.updated_at,NEW.updated_at);
END;

INSERT OR IGNORE INTO permissions(id,code,description,created_at,updated_at) VALUES
 ('00000000-0000-4000-8000-000000000028','pos.order.complete','Complete orders',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP),
 ('00000000-0000-4000-8000-000000000029','pos.order.void','Void and refund orders',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP);
INSERT OR IGNORE INTO role_permissions(id,role_id,permission_id,created_at,updated_at)
 SELECT lower(hex(randomblob(4)))||'-'||substr(hex(randomblob(2)),1,4)||'-4'||substr(hex(randomblob(2)),2,3)||'-'||substr('89ab',abs(random())%4+1,1)||substr(hex(randomblob(2)),2,3)||'-'||hex(randomblob(6)),
  r.id,p.id,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP
 FROM roles r JOIN permissions p ON p.code IN ('pos.order.complete','pos.order.void')
 WHERE lower(r.name)='owner' AND NOT EXISTS(SELECT 1 FROM role_permissions rp WHERE rp.role_id=r.id AND rp.permission_id=p.id);
