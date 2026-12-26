-- Additive inbound projection support and echo guards for sales, purchasing,
-- stock transfers, and printing. Historical migrations and payloads stay untouched.

ALTER TABLE customer_invoices ADD COLUMN invoice_snapshot TEXT;

CREATE TABLE stock_transfer_receipt_missing_items (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  stock_transfer_receipt_id TEXT NOT NULL REFERENCES stock_transfer_receipts(id) ON DELETE RESTRICT,
  stock_transfer_item_id TEXT NOT NULL REFERENCES stock_transfer_items(id) ON DELETE RESTRICT,
  missing_quantity_scaled INTEGER NOT NULL CHECK(missing_quantity_scaled>0),
  notes TEXT,
  discrepancy_reason TEXT,
  created_at TEXT NOT NULL,
  UNIQUE(stock_transfer_receipt_id, stock_transfer_item_id)
);

-- Guard order lifecycle triggers so inbound projections do not double-post
-- inventory, fabricate invoices, duplicate status history, or echo to sync_outbox.
DROP TRIGGER apply_pos_sale_inventory;
CREATE TRIGGER apply_pos_sale_inventory AFTER UPDATE OF status ON orders
WHEN OLD.status='draft' AND NEW.status='finalized' AND NEW.stock_location_id IS NOT NULL AND NEW.payment_status='paid'
  AND NOT EXISTS (
    SELECT 1 FROM sync_projection_context
    WHERE organization_id=NEW.organization_id AND aggregate_id=NEW.id AND event_type='order.finalized'
  )
BEGIN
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

DROP TRIGGER issue_customer_invoice;
CREATE TRIGGER issue_customer_invoice AFTER UPDATE OF status ON orders
WHEN OLD.status='draft' AND NEW.status='finalized' AND NEW.payment_status='paid'
  AND NOT EXISTS (
    SELECT 1 FROM sync_projection_context
    WHERE organization_id=NEW.organization_id AND aggregate_id=NEW.id AND event_type='order.finalized'
  )
BEGIN
 INSERT INTO branch_invoice_sequences(organization_id,branch_id,last_number,created_at,updated_at) VALUES(NEW.organization_id,NEW.branch_id,0,NEW.finalized_at,NEW.finalized_at) ON CONFLICT(organization_id,branch_id) DO NOTHING;
 UPDATE branch_invoice_sequences SET last_number=last_number+1,updated_at=NEW.finalized_at WHERE organization_id=NEW.organization_id AND branch_id=NEW.branch_id;
 INSERT INTO customer_invoices(id,organization_id,branch_id,order_id,invoice_number,total_minor,issued_at,created_at,updated_at)
 SELECT lower(hex(randomblob(4)))||'-'||substr(hex(randomblob(2)),1,4)||'-4'||substr(hex(randomblob(2)),2,3)||'-'||substr('89ab',abs(random())%4+1,1)||substr(hex(randomblob(2)),2,3)||'-'||hex(randomblob(6)),NEW.organization_id,NEW.branch_id,NEW.id,'INV-'||b.code||'-'||printf('%06d',s.last_number),NEW.total_minor,NEW.finalized_at,NEW.finalized_at,NEW.finalized_at FROM branches b JOIN branch_invoice_sequences s ON s.organization_id=b.organization_id AND s.branch_id=b.id WHERE b.organization_id=NEW.organization_id AND b.id=NEW.branch_id;
 INSERT INTO audit_logs(id,organization_id,actor_user_id,action,entity_type,entity_id,detail,occurred_at,created_at,updated_at) SELECT lower(hex(randomblob(16))),NEW.organization_id,NEW.created_by,'invoice.issued','customer_invoice',ci.id,json_object('invoiceNumber',ci.invoice_number,'orderId',NEW.id),NEW.finalized_at,NEW.finalized_at,NEW.finalized_at FROM customer_invoices ci WHERE ci.order_id=NEW.id;
 INSERT INTO sync_outbox(id,organization_id,device_id,aggregate_type,aggregate_id,sequence_no,event_type,payload,occurred_at,created_at,updated_at) SELECT lower(hex(randomblob(16))),NEW.organization_id,NEW.device_id,'customer_invoice',ci.id,COALESCE((SELECT MAX(sequence_no)+1 FROM sync_outbox WHERE device_id=NEW.device_id),1),'invoice.issued',json_object('invoiceId',ci.id,'orderId',NEW.id,'invoiceNumber',ci.invoice_number,'totalMinor',ci.total_minor),NEW.finalized_at,NEW.finalized_at,NEW.finalized_at FROM customer_invoices ci WHERE ci.order_id=NEW.id;
END;

DROP TRIGGER record_pos_order_completion;
CREATE TRIGGER record_pos_order_completion AFTER UPDATE OF status ON orders
WHEN OLD.status='finalized' AND NEW.status='completed'
  AND NOT EXISTS (
    SELECT 1 FROM sync_projection_context
    WHERE organization_id=NEW.organization_id AND aggregate_id=NEW.id AND event_type='order.completed'
  )
BEGIN
 INSERT INTO order_status_history(id,organization_id,order_id,from_status,to_status,changed_by,changed_at,created_at,updated_at)
 VALUES(lower(hex(randomblob(4)))||'-'||substr(hex(randomblob(2)),1,4)||'-4'||substr(hex(randomblob(2)),2,3)||'-'||substr('89ab',abs(random())%4+1,1)||substr(hex(randomblob(2)),2,3)||'-'||hex(randomblob(6)),
  NEW.organization_id,NEW.id,OLD.status,NEW.status,NEW.last_actor_user_id,NEW.updated_at,NEW.updated_at,NEW.updated_at);
 INSERT INTO sync_outbox(id,organization_id,device_id,aggregate_type,aggregate_id,sequence_no,event_type,payload,occurred_at,created_at,updated_at)
 VALUES(lower(hex(randomblob(4)))||'-'||substr(hex(randomblob(2)),1,4)||'-4'||substr(hex(randomblob(2)),2,3)||'-'||substr('89ab',abs(random())%4+1,1)||substr(hex(randomblob(2)),2,3)||'-'||hex(randomblob(6)),
  NEW.organization_id,NEW.device_id,'order',NEW.id,COALESCE((SELECT MAX(sequence_no)+1 FROM sync_outbox WHERE device_id=NEW.device_id),1),
  'order.completed',json_object('orderId',NEW.id,'status',NEW.status),NEW.updated_at,NEW.updated_at,NEW.updated_at);
END;

DROP TRIGGER reverse_pos_sale;
CREATE TRIGGER reverse_pos_sale AFTER UPDATE OF status ON orders
WHEN OLD.status='finalized' AND NEW.status='voided' AND NEW.stock_location_id IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM sync_projection_context
    WHERE organization_id=NEW.organization_id AND aggregate_id=NEW.id AND event_type='order.voided'
  )
BEGIN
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

-- Preserve inbound purchase receipt unit price, discount and net line columns.
DROP TRIGGER retain_purchase_receipt_input;
CREATE TRIGGER retain_purchase_receipt_input AFTER INSERT ON purchase_invoice_items
WHEN NOT EXISTS (
  SELECT 1 FROM sync_projection_context
  WHERE organization_id=NEW.organization_id AND aggregate_id=NEW.purchase_invoice_id AND event_type='purchase.received'
)
BEGIN
 UPDATE purchase_invoice_items SET
  purchase_unit_price_minor=(SELECT CAST(json_extract(j.value,'$.purchaseUnitPriceMinor') AS INTEGER) FROM purchase_write_requests req,json_each(req.payload_json,'$.items') j WHERE json_extract(req.payload_json,'$.invoiceId')=NEW.purchase_invoice_id AND json_extract(j.value,'$.id')=NEW.id),
  line_discount_minor=(SELECT CAST(json_extract(j.value,'$.lineDiscountMinor') AS INTEGER) FROM purchase_write_requests req,json_each(req.payload_json,'$.items') j WHERE json_extract(req.payload_json,'$.invoiceId')=NEW.purchase_invoice_id AND json_extract(j.value,'$.id')=NEW.id),
  net_line_minor=(SELECT CAST(json_extract(j.value,'$.netLineMinor') AS INTEGER) FROM purchase_write_requests req,json_each(req.payload_json,'$.items') j WHERE json_extract(req.payload_json,'$.invoiceId')=NEW.purchase_invoice_id AND json_extract(j.value,'$.id')=NEW.id)
 WHERE id=NEW.id;
END;

-- Preserve transfer_operation_ref set explicitly during inbound transfer projection.
DROP TRIGGER tag_transfer_stock_movement;
CREATE TRIGGER tag_transfer_stock_movement AFTER INSERT ON stock_movements
WHEN NEW.source_type IN ('transfer_dispatch','transfer_receipt')
  AND NOT EXISTS (
    SELECT 1 FROM sync_projection_context
    WHERE organization_id=NEW.organization_id AND aggregate_id=NEW.source_id
      AND event_type IN ('transfer.dispatched','transfer.receipt.created')
  )
BEGIN
 UPDATE stock_movements SET transfer_operation_ref=CASE NEW.source_type
  WHEN 'transfer_dispatch' THEN (SELECT json_extract(payload_json,'$.eventId') FROM transfer_dispatch_requests WHERE json_extract(payload_json,'$.transferId')=NEW.source_id LIMIT 1)
  ELSE (SELECT json_extract(payload_json,'$.receiptId') FROM transfer_receipt_requests WHERE json_extract(payload_json,'$.transferId')=NEW.source_id LIMIT 1)
 END WHERE id=NEW.id;
END;

-- Guard printing triggers so projected print jobs/attempts preserve exact history
-- without echoing to sync_outbox or requiring the remote device's active local state.
DROP TRIGGER validate_kitchen_print_job;
CREATE TRIGGER validate_kitchen_print_job BEFORE INSERT ON kitchen_print_jobs
WHEN NOT EXISTS (
  SELECT 1 FROM sync_projection_context
  WHERE organization_id=NEW.organization_id AND aggregate_id=NEW.id AND event_type='printing.kitchen.queued'
)
BEGIN
 SELECT CASE WHEN NEW.idempotency_key IS NULL OR length(NEW.idempotency_key)=0 THEN RAISE(ABORT,'PRINT_IDEMPOTENCY_REQUIRED') END;
 SELECT CASE WHEN NEW.status<>'pending' OR json_extract(NEW.payload,'$.orderId')<>NEW.order_id OR json_extract(NEW.payload,'$.orderItemId')<>NEW.order_item_id THEN RAISE(ABORT,'KITCHEN_PRINT_PAYLOAD_INVALID') END;
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM orders o JOIN order_items oi ON oi.organization_id=o.organization_id AND oi.order_id=o.id JOIN printer_devices p ON p.organization_id=o.organization_id AND p.branch_id=o.branch_id WHERE o.organization_id=NEW.organization_id AND o.branch_id=NEW.branch_id AND o.device_id=NEW.device_id AND o.id=NEW.order_id AND oi.id=NEW.order_item_id AND p.id=NEW.printer_device_id AND p.device_id=NEW.device_id AND p.status='active' AND p.printer_role IN ('kitchen','both') AND o.status IN ('draft','finalized')) THEN RAISE(ABORT,'KITCHEN_PRINT_SCOPE_INVALID') END;
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM user_roles ur JOIN role_permissions rp ON rp.role_id=ur.role_id JOIN permissions p ON p.id=rp.permission_id WHERE ur.organization_id=NEW.organization_id AND ur.user_id=NEW.created_by AND p.code='printing.kitchen') THEN RAISE(ABORT,'KITCHEN_PRINT_DENIED') END;
 SELECT CASE WHEN NEW.parent_job_id IS NOT NULL AND (length(trim(COALESCE(json_extract(NEW.payload,'$.reprintReason'),'')))=0 OR NOT EXISTS(SELECT 1 FROM user_roles ur JOIN role_permissions rp ON rp.role_id=ur.role_id JOIN permissions p ON p.id=rp.permission_id WHERE ur.organization_id=NEW.organization_id AND ur.user_id=NEW.created_by AND p.code='printing.kitchen.reprint')) THEN RAISE(ABORT,'KITCHEN_REPRINT_DENIED') END;
END;

DROP TRIGGER commit_kitchen_print_job;
CREATE TRIGGER commit_kitchen_print_job AFTER INSERT ON kitchen_print_jobs
WHEN NOT EXISTS (
  SELECT 1 FROM sync_projection_context
  WHERE organization_id=NEW.organization_id AND aggregate_id=NEW.id AND event_type='printing.kitchen.queued'
)
BEGIN
 INSERT INTO audit_logs(id,organization_id,actor_user_id,action,entity_type,entity_id,detail,occurred_at,created_at,updated_at)
 VALUES(NEW.id,NEW.organization_id,NEW.created_by,'printing.kitchen.requested','kitchen_print_job',NEW.id,
  json_object('orderItemId',NEW.order_item_id,'parentJobId',NEW.parent_job_id),NEW.created_at,NEW.created_at,NEW.created_at);
 INSERT INTO sync_outbox(id,organization_id,device_id,aggregate_type,aggregate_id,sequence_no,event_type,payload,payload_version,occurred_at,created_at,updated_at)
 SELECT j.id,j.organization_id,j.device_id,'kitchen_print_job',j.id,
  COALESCE((SELECT MAX(sequence_no)+1 FROM sync_outbox WHERE device_id=j.device_id),1),
  'printing.kitchen.queued',json_object(
   'contractVersion',2,'organizationId',j.organization_id,'branchId',j.branch_id,'deviceId',j.device_id,
   'sourceTransactionId',j.id,'eventId',j.id,'idempotencyKey',j.id,'occurredAt',j.created_at,
   'printJobId',j.id,'printAttemptId',NULL,'printType','kitchen_item',
   'operation',CASE WHEN parent.id IS NULL THEN 'requested' WHEN parent.status='failed' THEN 'retry_requested' ELSE 'reprint_requested' END,
   'attemptNumber',0,'previousPrintJobId',j.parent_job_id,
   'previousAttemptId',(SELECT a.id FROM kitchen_print_attempts a WHERE a.kitchen_print_job_id=parent.id ORDER BY a.attempt_number DESC LIMIT 1),
   'reprintReason',json_extract(j.payload,'$.reprintReason'),'jobStatus',j.status,'attemptStatus',NULL,
   'physicalOutputConfirmed',json('false'),
   'printerSnapshot',json_object('printerId',p.id,'label',p.name,'connectionType',p.connection_type,'printerRole',p.printer_role,'paperWidthMm',p.paper_width_mm),
   'orderId',o.id,'orderNumber',o.order_number,'orderItemId',j.order_item_id,
   'itemSnapshot',json(json_remove(j.payload,'$.printerName')),
   'invoiceId',NULL,'invoiceNumber',NULL,'invoiceSnapshot',NULL,
   'errorCode',NULL,'errorDetails',NULL,'actorUserId',j.created_by,'auditId',j.id,
   'dependencyEventIds',json(COALESCE((SELECT json_group_array(dep_id) FROM (
     SELECT id dep_id FROM sync_outbox WHERE aggregate_id=o.id AND event_type IN ('order.finalized','order.draft.saved')
     UNION SELECT id FROM sync_outbox WHERE aggregate_id=parent.id AND event_type LIKE 'printing.kitchen.%'
    )), '[]'))
  ),2,j.created_at,j.created_at,j.created_at
 FROM kitchen_print_jobs j JOIN orders o ON o.organization_id=j.organization_id AND o.id=j.order_id
 JOIN printer_devices p ON p.organization_id=j.organization_id AND p.id=j.printer_device_id
 LEFT JOIN kitchen_print_jobs parent ON parent.organization_id=j.organization_id AND parent.id=j.parent_job_id
 WHERE j.id=NEW.id;
END;

DROP TRIGGER validate_kitchen_print_attempt;
CREATE TRIGGER validate_kitchen_print_attempt BEFORE INSERT ON kitchen_print_attempts
WHEN NOT EXISTS (
  SELECT 1 FROM sync_projection_context
  WHERE organization_id=NEW.organization_id AND aggregate_id=NEW.kitchen_print_job_id
    AND event_type IN ('printing.kitchen.submitted','printing.kitchen.failed','printing.kitchen.cancelled')
)
BEGIN
 SELECT CASE WHEN NEW.attempt_number<>1 OR NEW.status NOT IN ('submitted','failed','cancelled') THEN RAISE(ABORT,'PRINT_ATTEMPT_INVALID') END;
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM kitchen_print_jobs j WHERE j.organization_id=NEW.organization_id AND j.id=NEW.kitchen_print_job_id AND j.device_id=NEW.device_id AND j.status='pending' AND j.created_by=NEW.attempted_by) THEN RAISE(ABORT,'KITCHEN_PRINT_JOB_INVALID') END;
 SELECT CASE WHEN NEW.status='failed' AND length(trim(COALESCE(NEW.error_message,'')))=0 THEN RAISE(ABORT,'PRINT_ERROR_REQUIRED') END;
END;

DROP TRIGGER commit_kitchen_print_attempt;
CREATE TRIGGER commit_kitchen_print_attempt AFTER INSERT ON kitchen_print_attempts
WHEN NOT EXISTS (
  SELECT 1 FROM sync_projection_context
  WHERE organization_id=NEW.organization_id AND aggregate_id=NEW.kitchen_print_job_id
    AND event_type IN ('printing.kitchen.submitted','printing.kitchen.failed','printing.kitchen.cancelled')
)
BEGIN
 UPDATE kitchen_print_jobs SET status=NEW.status,attempt_count=NEW.attempt_number,last_attempt_at=NEW.attempted_at,
  submitted_at=CASE WHEN NEW.status='submitted' THEN NEW.attempted_at ELSE NULL END,
  error_code=NEW.error_code,error_details=substr(NEW.error_message,1,500),updated_at=NEW.attempted_at
 WHERE id=NEW.kitchen_print_job_id;
 INSERT INTO audit_logs(id,organization_id,actor_user_id,action,entity_type,entity_id,detail,occurred_at,created_at,updated_at)
 VALUES(NEW.id,NEW.organization_id,NEW.attempted_by,'printing.kitchen.'||NEW.status,'kitchen_print_job',NEW.kitchen_print_job_id,
  json_object('errorCode',NEW.error_code,'error',substr(NEW.error_message,1,500),'reason',NEW.reprint_reason),NEW.attempted_at,NEW.attempted_at,NEW.attempted_at);
 INSERT INTO sync_outbox(id,organization_id,device_id,aggregate_type,aggregate_id,sequence_no,event_type,payload,payload_version,occurred_at,created_at,updated_at)
 SELECT a.id,a.organization_id,a.device_id,'kitchen_print_job',j.id,
  COALESCE((SELECT MAX(sequence_no)+1 FROM sync_outbox WHERE device_id=a.device_id),1),
  'printing.kitchen.'||a.status,json_object(
   'contractVersion',2,'organizationId',j.organization_id,'branchId',j.branch_id,'deviceId',j.device_id,
   'sourceTransactionId',a.id,'eventId',a.id,'idempotencyKey',a.id,'occurredAt',a.attempted_at,
   'printJobId',j.id,'printAttemptId',a.id,'printType','kitchen_item',
   'operation',CASE a.status WHEN 'submitted' THEN 'submitted_to_os' WHEN 'failed' THEN 'submission_failed' ELSE 'cancelled' END,
   'attemptNumber',a.attempt_number,'previousPrintJobId',j.parent_job_id,
   'previousAttemptId',(SELECT pa.id FROM kitchen_print_attempts pa WHERE pa.kitchen_print_job_id=parent.id ORDER BY pa.attempt_number DESC LIMIT 1),
   'reprintReason',a.reprint_reason,'jobStatus',j.status,'attemptStatus',a.status,
   'physicalOutputConfirmed',json('false'),
   'printerSnapshot',json_object('printerId',p.id,'label',p.name,'connectionType',p.connection_type,'printerRole',p.printer_role,'paperWidthMm',p.paper_width_mm),
   'orderId',o.id,'orderNumber',o.order_number,'orderItemId',j.order_item_id,
   'itemSnapshot',json(json_remove(j.payload,'$.printerName')),
   'invoiceId',NULL,'invoiceNumber',NULL,'invoiceSnapshot',NULL,
   'errorCode',a.error_code,'errorDetails',CASE WHEN a.status='failed' THEN substr(a.error_message,1,500) ELSE NULL END,
   'actorUserId',a.attempted_by,'auditId',a.id,
   'dependencyEventIds',json(COALESCE((SELECT json_group_array(dep_id) FROM (
     SELECT j.id dep_id UNION SELECT id FROM sync_outbox WHERE aggregate_id=o.id AND event_type IN ('order.finalized','order.draft.saved')
     UNION SELECT id FROM sync_outbox WHERE aggregate_id=parent.id AND event_type LIKE 'printing.kitchen.%'
    )), '[]'))
  ),2,a.attempted_at,a.attempted_at,a.attempted_at
 FROM kitchen_print_attempts a JOIN kitchen_print_jobs j ON j.organization_id=a.organization_id AND j.id=a.kitchen_print_job_id
 JOIN orders o ON o.organization_id=j.organization_id AND o.id=j.order_id
 JOIN printer_devices p ON p.organization_id=j.organization_id AND p.id=j.printer_device_id
 LEFT JOIN kitchen_print_jobs parent ON parent.organization_id=j.organization_id AND parent.id=j.parent_job_id
 WHERE a.id=NEW.id;
END;

DROP TRIGGER validate_invoice_print_job;
CREATE TRIGGER validate_invoice_print_job BEFORE INSERT ON invoice_print_jobs
WHEN NOT EXISTS (
  SELECT 1 FROM sync_projection_context
  WHERE organization_id=NEW.organization_id AND aggregate_id=NEW.id AND event_type='printing.invoice.queued'
)
BEGIN
 SELECT CASE WHEN NEW.idempotency_key IS NULL OR length(NEW.idempotency_key)=0 THEN RAISE(ABORT,'PRINT_IDEMPOTENCY_REQUIRED') END;
 SELECT CASE WHEN NEW.status<>'pending' OR json_extract(NEW.payload_snapshot,'$.invoiceId')<>NEW.invoice_id OR json_extract(NEW.payload_snapshot,'$.invoiceNumber')<>NEW.invoice_number_snapshot THEN RAISE(ABORT,'INVOICE_PRINT_PAYLOAD_INVALID') END;
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM customer_invoices ci JOIN orders o ON o.organization_id=ci.organization_id AND o.id=ci.order_id JOIN printer_devices p ON p.organization_id=ci.organization_id AND p.branch_id=ci.branch_id WHERE ci.organization_id=NEW.organization_id AND ci.id=NEW.invoice_id AND o.branch_id=ci.branch_id AND o.device_id=NEW.device_id AND p.id=NEW.printer_device_id AND p.device_id=NEW.device_id AND p.status='active' AND p.printer_role IN ('invoice','both')) THEN RAISE(ABORT,'INVOICE_PRINT_SCOPE_INVALID') END;
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM user_roles ur JOIN role_permissions rp ON rp.role_id=ur.role_id JOIN permissions p ON p.id=rp.permission_id WHERE ur.organization_id=NEW.organization_id AND ur.user_id=NEW.created_by AND p.code='printing.invoice') THEN RAISE(ABORT,'INVOICE_PRINT_DENIED') END;
 SELECT CASE WHEN NEW.parent_job_id IS NOT NULL AND (length(trim(COALESCE(json_extract(NEW.payload_snapshot,'$.reprintReason'),'')))=0 OR NOT EXISTS(SELECT 1 FROM user_roles ur JOIN role_permissions rp ON rp.role_id=ur.role_id JOIN permissions p ON p.id=rp.permission_id WHERE ur.organization_id=NEW.organization_id AND ur.user_id=NEW.created_by AND p.code='printing.invoice.reprint')) THEN RAISE(ABORT,'INVOICE_REPRINT_DENIED') END;
END;

DROP TRIGGER commit_invoice_print_job;
CREATE TRIGGER commit_invoice_print_job AFTER INSERT ON invoice_print_jobs
WHEN NOT EXISTS (
  SELECT 1 FROM sync_projection_context
  WHERE organization_id=NEW.organization_id AND aggregate_id=NEW.id AND event_type='printing.invoice.queued'
)
BEGIN
 INSERT INTO audit_logs(id,organization_id,actor_user_id,action,entity_type,entity_id,detail,occurred_at,created_at,updated_at)
 VALUES(NEW.id,NEW.organization_id,NEW.created_by,'printing.invoice.requested','invoice_print_job',NEW.id,
  json_object('invoiceId',NEW.invoice_id,'parentJobId',NEW.parent_job_id),NEW.created_at,NEW.created_at,NEW.created_at);
 INSERT INTO sync_outbox(id,organization_id,device_id,aggregate_type,aggregate_id,sequence_no,event_type,payload,payload_version,occurred_at,created_at,updated_at)
 SELECT j.id,j.organization_id,j.device_id,'invoice_print_job',j.id,
  COALESCE((SELECT MAX(sequence_no)+1 FROM sync_outbox WHERE device_id=j.device_id),1),
  'printing.invoice.queued',json_object(
   'contractVersion',2,'organizationId',j.organization_id,'branchId',ci.branch_id,'deviceId',j.device_id,
   'sourceTransactionId',j.id,'eventId',j.id,'idempotencyKey',j.id,'occurredAt',j.created_at,
   'printJobId',j.id,'printAttemptId',NULL,'printType','customer_invoice',
   'operation',CASE WHEN parent.id IS NULL THEN 'requested' WHEN parent.status='failed' THEN 'retry_requested' ELSE 'reprint_requested' END,
   'attemptNumber',0,'previousPrintJobId',j.parent_job_id,
   'previousAttemptId',(SELECT a.id FROM invoice_print_attempts a WHERE a.invoice_print_job_id=parent.id ORDER BY a.attempt_number DESC LIMIT 1),
   'reprintReason',json_extract(j.payload_snapshot,'$.reprintReason'),'jobStatus',j.status,'attemptStatus',NULL,
   'physicalOutputConfirmed',json('false'),
   'printerSnapshot',json_object('printerId',p.id,'label',p.name,'connectionType',p.connection_type,'printerRole',p.printer_role,'paperWidthMm',p.paper_width_mm),
   'orderId',o.id,'orderNumber',o.order_number,'orderItemId',NULL,'itemSnapshot',NULL,
   'invoiceId',ci.id,'invoiceNumber',j.invoice_number_snapshot,'invoiceSnapshot',json(json_extract(j.payload_snapshot,'$.snapshot')),
   'errorCode',NULL,'errorDetails',NULL,'actorUserId',j.created_by,'auditId',j.id,
   'dependencyEventIds',json(COALESCE((SELECT json_group_array(dep_id) FROM (
     SELECT id dep_id FROM sync_outbox WHERE aggregate_id=ci.id AND event_type='invoice.issued'
     UNION SELECT id FROM sync_outbox WHERE aggregate_id=parent.id AND event_type LIKE 'printing.invoice.%'
    )), '[]'))
  ),2,j.created_at,j.created_at,j.created_at
 FROM invoice_print_jobs j JOIN customer_invoices ci ON ci.organization_id=j.organization_id AND ci.id=j.invoice_id
 JOIN orders o ON o.organization_id=ci.organization_id AND o.id=ci.order_id
 JOIN printer_devices p ON p.organization_id=j.organization_id AND p.id=j.printer_device_id
 LEFT JOIN invoice_print_jobs parent ON parent.organization_id=j.organization_id AND parent.id=j.parent_job_id
 WHERE j.id=NEW.id;
END;

DROP TRIGGER validate_invoice_print_attempt;
CREATE TRIGGER validate_invoice_print_attempt BEFORE INSERT ON invoice_print_attempts
WHEN NOT EXISTS (
  SELECT 1 FROM sync_projection_context
  WHERE organization_id=NEW.organization_id AND aggregate_id=NEW.invoice_print_job_id
    AND event_type IN ('printing.invoice.submitted','printing.invoice.failed','printing.invoice.cancelled')
)
BEGIN
 SELECT CASE WHEN NEW.attempt_number<>1 OR NEW.status NOT IN ('submitted','failed','cancelled') THEN RAISE(ABORT,'PRINT_ATTEMPT_INVALID') END;
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM invoice_print_jobs j WHERE j.organization_id=NEW.organization_id AND j.id=NEW.invoice_print_job_id AND j.device_id=NEW.device_id AND j.status='pending' AND j.created_by=NEW.attempted_by) THEN RAISE(ABORT,'INVOICE_PRINT_JOB_INVALID') END;
 SELECT CASE WHEN NEW.status='failed' AND length(trim(COALESCE(NEW.error_message,'')))=0 THEN RAISE(ABORT,'PRINT_ERROR_REQUIRED') END;
END;

DROP TRIGGER commit_invoice_print_attempt;
CREATE TRIGGER commit_invoice_print_attempt AFTER INSERT ON invoice_print_attempts
WHEN NOT EXISTS (
  SELECT 1 FROM sync_projection_context
  WHERE organization_id=NEW.organization_id AND aggregate_id=NEW.invoice_print_job_id
    AND event_type IN ('printing.invoice.submitted','printing.invoice.failed','printing.invoice.cancelled')
)
BEGIN
 UPDATE invoice_print_jobs SET status=NEW.status,attempts=NEW.attempt_number,last_attempt_at=NEW.attempted_at,
  submitted_at=CASE WHEN NEW.status='submitted' THEN NEW.attempted_at ELSE NULL END,
  error_code=NEW.error_code,error_details=substr(NEW.error_message,1,500),updated_at=NEW.attempted_at
 WHERE id=NEW.invoice_print_job_id;
 INSERT INTO audit_logs(id,organization_id,actor_user_id,action,entity_type,entity_id,detail,occurred_at,created_at,updated_at)
 VALUES(NEW.id,NEW.organization_id,NEW.attempted_by,'printing.invoice.'||NEW.status,'invoice_print_job',NEW.invoice_print_job_id,
  json_object('errorCode',NEW.error_code,'error',substr(NEW.error_message,1,500),'reason',NEW.reprint_reason),NEW.attempted_at,NEW.attempted_at,NEW.attempted_at);
 INSERT INTO sync_outbox(id,organization_id,device_id,aggregate_type,aggregate_id,sequence_no,event_type,payload,payload_version,occurred_at,created_at,updated_at)
 SELECT a.id,a.organization_id,a.device_id,'invoice_print_job',j.id,
  COALESCE((SELECT MAX(sequence_no)+1 FROM sync_outbox WHERE device_id=a.device_id),1),
  'printing.invoice.'||a.status,json_object(
   'contractVersion',2,'organizationId',j.organization_id,'branchId',ci.branch_id,'deviceId',j.device_id,
   'sourceTransactionId',a.id,'eventId',a.id,'idempotencyKey',a.id,'occurredAt',a.attempted_at,
   'printJobId',j.id,'printAttemptId',a.id,'printType','customer_invoice',
   'operation',CASE a.status WHEN 'submitted' THEN 'submitted_to_os' WHEN 'failed' THEN 'submission_failed' ELSE 'cancelled' END,
   'attemptNumber',a.attempt_number,'previousPrintJobId',j.parent_job_id,
   'previousAttemptId',(SELECT pa.id FROM invoice_print_attempts pa WHERE pa.invoice_print_job_id=parent.id ORDER BY pa.attempt_number DESC LIMIT 1),
   'reprintReason',a.reprint_reason,'jobStatus',j.status,'attemptStatus',a.status,
   'physicalOutputConfirmed',json('false'),
   'printerSnapshot',json_object('printerId',p.id,'label',p.name,'connectionType',p.connection_type,'printerRole',p.printer_role,'paperWidthMm',p.paper_width_mm),
   'orderId',o.id,'orderNumber',o.order_number,'orderItemId',NULL,'itemSnapshot',NULL,
   'invoiceId',ci.id,'invoiceNumber',j.invoice_number_snapshot,'invoiceSnapshot',json(json_extract(j.payload_snapshot,'$.snapshot')),
   'errorCode',a.error_code,'errorDetails',CASE WHEN a.status='failed' THEN substr(a.error_message,1,500) ELSE NULL END,
   'actorUserId',a.attempted_by,'auditId',a.id,
   'dependencyEventIds',json(COALESCE((SELECT json_group_array(dep_id) FROM (
     SELECT j.id dep_id UNION SELECT id FROM sync_outbox WHERE aggregate_id=ci.id AND event_type='invoice.issued'
     UNION SELECT id FROM sync_outbox WHERE aggregate_id=parent.id AND event_type LIKE 'printing.invoice.%'
    )), '[]'))
  ),2,a.attempted_at,a.attempted_at,a.attempted_at
 FROM invoice_print_attempts a JOIN invoice_print_jobs j ON j.organization_id=a.organization_id AND j.id=a.invoice_print_job_id
 JOIN customer_invoices ci ON ci.organization_id=j.organization_id AND ci.id=j.invoice_id
 JOIN orders o ON o.organization_id=ci.organization_id AND o.id=ci.order_id
 JOIN printer_devices p ON p.organization_id=j.organization_id AND p.id=j.printer_device_id
 LEFT JOIN invoice_print_jobs parent ON parent.organization_id=j.organization_id AND parent.id=j.parent_job_id
 WHERE a.id=NEW.id;
END;

-- Allow cross-branch transfer follow-up events (receipt / resolution / dispatch)
-- to resolve their prerequisite event ID from sync_inbox when received from cloud.
DROP TRIGGER sync_outbox_enrich;
CREATE TRIGGER sync_outbox_enrich AFTER INSERT ON sync_outbox
BEGIN
 UPDATE sync_outbox SET branch_id=(SELECT branch_id FROM devices WHERE id=NEW.device_id),
  idempotency_key=COALESCE(NEW.idempotency_key,NEW.id),
  payload_version=CASE WHEN NEW.event_type LIKE 'transfer.%' THEN 2 ELSE NEW.payload_version END,
  payload=CASE NEW.event_type
 WHEN 'transfer.created' THEN (
  SELECT json_object('contractVersion',2,'organizationId',t.organization_id,'branchId',COALESCE((SELECT branch_id FROM devices WHERE id=NEW.device_id),sl.branch_id,dl.branch_id),'deviceId',NEW.device_id,'sourceTransactionId',t.id,'eventId',NEW.id,'idempotencyKey',NEW.id,'occurredAt',NEW.occurred_at,'transferId',t.id,'transferNumber',t.transfer_number,'sourceLocationId',t.source_location_id,'destinationLocationId',t.destination_location_id,'transitLocationId',t.transit_location_id,'sourceBranchId',sl.branch_id,'destinationBranchId',dl.branch_id,'status',t.status,'createdBy',t.created_by,'notes',t.notes,'auditId',(SELECT id FROM audit_logs WHERE action='transfer.created' AND entity_id=t.id AND occurred_at=NEW.occurred_at ORDER BY rowid DESC LIMIT 1),'dependsOnEventId',NULL,'lines',json((SELECT json_group_array(json_object('transferItemId',i.id,'ingredientId',i.ingredient_id,'requestedQuantityScaled',i.shipped_quantity_scaled,'baseUnitId',g.base_unit_id)) FROM stock_transfer_items i JOIN ingredients g ON g.id=i.ingredient_id WHERE i.stock_transfer_id=t.id)))
  FROM stock_transfers t JOIN stock_locations sl ON sl.id=t.source_location_id JOIN stock_locations dl ON dl.id=t.destination_location_id WHERE t.id=NEW.aggregate_id)
 WHEN 'transfer.submitted' THEN (
  SELECT json_object('contractVersion',2,'organizationId',t.organization_id,'branchId',COALESCE((SELECT branch_id FROM devices WHERE id=NEW.device_id),sl.branch_id,dl.branch_id),'deviceId',NEW.device_id,'sourceTransactionId',t.id,'eventId',NEW.id,'idempotencyKey',NEW.id,'occurredAt',NEW.occurred_at,'transferId',t.id,'transferNumber',t.transfer_number,'sourceLocationId',t.source_location_id,'destinationLocationId',t.destination_location_id,'transitLocationId',t.transit_location_id,'sourceBranchId',sl.branch_id,'destinationBranchId',dl.branch_id,'status',t.status,'previousStatus','draft','changedBy',a.actor_user_id,'auditId',a.id,'dependsOnEventId',COALESCE((SELECT id FROM sync_outbox WHERE aggregate_id=t.id AND event_type='transfer.created' AND id<>NEW.id ORDER BY sequence_no DESC LIMIT 1),(SELECT event_id FROM sync_inbox WHERE organization_id=t.organization_id AND status='processed' AND processing_state='applied' AND event_type='transfer.created' AND json_extract(result_json,'$.aggregate_id')=t.id ORDER BY cloud_sequence DESC LIMIT 1)))
  FROM stock_transfers t JOIN stock_locations sl ON sl.id=t.source_location_id JOIN stock_locations dl ON dl.id=t.destination_location_id JOIN audit_logs a ON a.action='transfer.submitted' AND a.entity_id=t.id AND a.occurred_at=NEW.occurred_at WHERE t.id=NEW.aggregate_id)
 WHEN 'transfer.approved' THEN (
  SELECT json_object('contractVersion',2,'organizationId',t.organization_id,'branchId',COALESCE((SELECT branch_id FROM devices WHERE id=NEW.device_id),sl.branch_id,dl.branch_id),'deviceId',NEW.device_id,'sourceTransactionId',t.id,'eventId',NEW.id,'idempotencyKey',NEW.id,'occurredAt',NEW.occurred_at,'transferId',t.id,'transferNumber',t.transfer_number,'sourceLocationId',t.source_location_id,'destinationLocationId',t.destination_location_id,'transitLocationId',t.transit_location_id,'sourceBranchId',sl.branch_id,'destinationBranchId',dl.branch_id,'status',t.status,'previousStatus','submitted','changedBy',t.approved_by,'auditId',a.id,'dependsOnEventId',COALESCE((SELECT id FROM sync_outbox WHERE aggregate_id=t.id AND event_type='transfer.submitted' AND id<>NEW.id ORDER BY sequence_no DESC LIMIT 1),(SELECT event_id FROM sync_inbox WHERE organization_id=t.organization_id AND status='processed' AND processing_state='applied' AND event_type='transfer.submitted' AND json_extract(result_json,'$.aggregate_id')=t.id ORDER BY cloud_sequence DESC LIMIT 1)))
  FROM stock_transfers t JOIN stock_locations sl ON sl.id=t.source_location_id JOIN stock_locations dl ON dl.id=t.destination_location_id JOIN audit_logs a ON a.action='transfer.approved' AND a.entity_id=t.id AND a.occurred_at=NEW.occurred_at WHERE t.id=NEW.aggregate_id)
 WHEN 'transfer.cancelled' THEN (
  SELECT json_object('contractVersion',2,'organizationId',t.organization_id,'branchId',COALESCE((SELECT branch_id FROM devices WHERE id=NEW.device_id),sl.branch_id,dl.branch_id),'deviceId',NEW.device_id,'sourceTransactionId',t.id,'eventId',NEW.id,'idempotencyKey',NEW.id,'occurredAt',NEW.occurred_at,'transferId',t.id,'transferNumber',t.transfer_number,'sourceLocationId',t.source_location_id,'destinationLocationId',t.destination_location_id,'transitLocationId',t.transit_location_id,'sourceBranchId',sl.branch_id,'destinationBranchId',dl.branch_id,'status',t.status,'previousStatus',COALESCE(json_extract((SELECT payload FROM sync_outbox WHERE aggregate_id=t.id AND event_type LIKE 'transfer.%' AND id<>NEW.id ORDER BY sequence_no DESC LIMIT 1),'$.status'),json_extract((SELECT result_json FROM sync_inbox WHERE organization_id=t.organization_id AND status='processed' AND processing_state='applied' AND event_type LIKE 'transfer.%' AND json_extract(result_json,'$.aggregate_id')=t.id ORDER BY cloud_sequence DESC LIMIT 1),'$.payload.status'),'draft'),'changedBy',a.actor_user_id,'auditId',a.id,'dependsOnEventId',COALESCE((SELECT id FROM sync_outbox WHERE aggregate_id=t.id AND event_type LIKE 'transfer.%' AND id<>NEW.id ORDER BY sequence_no DESC LIMIT 1),(SELECT event_id FROM sync_inbox WHERE organization_id=t.organization_id AND status='processed' AND processing_state='applied' AND event_type LIKE 'transfer.%' AND json_extract(result_json,'$.aggregate_id')=t.id ORDER BY cloud_sequence DESC LIMIT 1)),'cancellationReason',NULL,'dispatched',json('false'))
  FROM stock_transfers t JOIN stock_locations sl ON sl.id=t.source_location_id JOIN stock_locations dl ON dl.id=t.destination_location_id JOIN audit_logs a ON a.action='transfer.cancelled' AND a.entity_id=t.id AND a.occurred_at=NEW.occurred_at WHERE t.id=NEW.aggregate_id)
 WHEN 'transfer.dispatched' THEN (
  SELECT json_object('contractVersion',2,'organizationId',t.organization_id,'branchId',COALESCE((SELECT branch_id FROM devices WHERE id=NEW.device_id),sl.branch_id,dl.branch_id),'deviceId',NEW.device_id,'sourceTransactionId',t.id,'eventId',NEW.id,'idempotencyKey',NEW.id,'occurredAt',NEW.occurred_at,'transferId',t.id,'transferNumber',t.transfer_number,'sourceLocationId',t.source_location_id,'destinationLocationId',t.destination_location_id,'transitLocationId',t.transit_location_id,'sourceBranchId',sl.branch_id,'destinationBranchId',dl.branch_id,'status',t.status,'approvedEventId',COALESCE((SELECT id FROM sync_outbox WHERE aggregate_id=t.id AND event_type='transfer.approved' AND id<>NEW.id ORDER BY sequence_no DESC LIMIT 1),(SELECT event_id FROM sync_inbox WHERE organization_id=t.organization_id AND status='processed' AND processing_state='applied' AND event_type='transfer.approved' AND json_extract(result_json,'$.aggregate_id')=t.id ORDER BY cloud_sequence DESC LIMIT 1)),'dependsOnEventId',COALESCE((SELECT id FROM sync_outbox WHERE aggregate_id=t.id AND event_type='transfer.approved' AND id<>NEW.id ORDER BY sequence_no DESC LIMIT 1),(SELECT event_id FROM sync_inbox WHERE organization_id=t.organization_id AND status='processed' AND processing_state='applied' AND event_type='transfer.approved' AND json_extract(result_json,'$.aggregate_id')=t.id ORDER BY cloud_sequence DESC LIMIT 1)),'dispatchedAt',t.shipped_at,'dispatchedBy',t.dispatched_by,'auditId',a.id,'lines',json((SELECT json_group_array(json_object('transferItemId',i.id,'ingredientId',i.ingredient_id,'requestedQuantityScaled',i.shipped_quantity_scaled,'dispatchedQuantityScaled',i.shipped_quantity_scaled,'sourceQuantityBeforeScaled',COALESCE(b.quantity_scaled,0)+i.shipped_quantity_scaled,'sourceQuantityAfterScaled',COALESCE(b.quantity_scaled,0),'sourceCostScaled',i.source_cost_scaled,'dispatchedValueMinor',CAST((i.shipped_quantity_scaled*i.source_cost_scaled+500000000000)/1000000000000 AS INTEGER),'inTransitQuantityScaled',COALESCE(tb.quantity_scaled,0),'inTransitValueMinor',COALESCE(tc.inventory_value_minor,0),'baseUnitId',g.base_unit_id)) FROM stock_transfer_items i JOIN ingredients g ON g.id=i.ingredient_id LEFT JOIN inventory_balances b ON b.location_id=t.source_location_id AND b.ingredient_id=i.ingredient_id LEFT JOIN inventory_balances tb ON tb.location_id=t.transit_location_id AND tb.ingredient_id=i.ingredient_id LEFT JOIN inventory_costs tc ON tc.location_id=t.transit_location_id AND tc.ingredient_id=i.ingredient_id WHERE i.stock_transfer_id=t.id)),'movementReferences',json((SELECT json_group_array(json_object('movementId',m.id,'locationId',m.location_id,'ingredientId',m.ingredient_id,'quantityDeltaScaled',m.quantity_delta_scaled,'unitCostScaled',m.unit_cost_scaled,'sourceType',m.source_type,'sourceId',m.source_id,'occurredAt',m.occurred_at,'syncEventId',NEW.id)) FROM stock_movements m WHERE m.transfer_operation_ref=json_extract((SELECT payload_json FROM transfer_dispatch_requests WHERE json_extract(payload_json,'$.transferId')=t.id LIMIT 1),'$.eventId'))))
  FROM stock_transfers t JOIN stock_locations sl ON sl.id=t.source_location_id JOIN stock_locations dl ON dl.id=t.destination_location_id JOIN audit_logs a ON a.action='transfer.dispatched' AND a.entity_id=t.id AND a.occurred_at=NEW.occurred_at WHERE t.id=NEW.aggregate_id)
 WHEN 'transfer.receipt.created' THEN (
  SELECT json_object('contractVersion',2,'organizationId',t.organization_id,'branchId',COALESCE((SELECT branch_id FROM devices WHERE id=NEW.device_id),sl.branch_id,dl.branch_id),'deviceId',NEW.device_id,'sourceTransactionId',r.id,'eventId',NEW.id,'idempotencyKey',NEW.id,'occurredAt',NEW.occurred_at,'receiptId',r.id,'receiptNumber',r.receipt_number,'transferId',t.id,'transferNumber',t.transfer_number,'sourceLocationId',t.source_location_id,'destinationLocationId',t.destination_location_id,'sourceBranchId',sl.branch_id,'destinationBranchId',dl.branch_id,'receivedAt',r.received_at,'receivedBy',r.received_by,'auditId',a.id,'dependsOnEventId',COALESCE((SELECT id FROM sync_outbox WHERE aggregate_id=t.id AND event_type='transfer.receipt.created' AND id<>NEW.id ORDER BY sequence_no DESC LIMIT 1),(SELECT event_id FROM sync_inbox WHERE organization_id=t.organization_id AND status='processed' AND processing_state='applied' AND event_type='transfer.receipt.created' AND json_extract(result_json,'$.aggregate_id')=t.id ORDER BY cloud_sequence DESC LIMIT 1),(SELECT id FROM sync_outbox WHERE aggregate_id=t.id AND event_type='transfer.dispatched' AND id<>NEW.id ORDER BY sequence_no DESC LIMIT 1),(SELECT event_id FROM sync_inbox WHERE organization_id=t.organization_id AND status='processed' AND processing_state='applied' AND event_type='transfer.dispatched' AND json_extract(result_json,'$.aggregate_id')=t.id ORDER BY cloud_sequence DESC LIMIT 1)),'previousReceiptEventId',COALESCE((SELECT id FROM sync_outbox WHERE aggregate_id=t.id AND event_type='transfer.receipt.created' AND id<>NEW.id ORDER BY sequence_no DESC LIMIT 1),(SELECT event_id FROM sync_inbox WHERE organization_id=t.organization_id AND status='processed' AND processing_state='applied' AND event_type='transfer.receipt.created' AND json_extract(result_json,'$.aggregate_id')=t.id ORDER BY cloud_sequence DESC LIMIT 1)),'resultingStatus',t.status,'isFinalReceipt',json(CASE WHEN NOT EXISTS(SELECT 1 FROM stock_transfer_items x WHERE x.stock_transfer_id=t.id AND x.shipped_quantity_scaled>(COALESCE((SELECT SUM(ri.received_quantity_scaled+ri.missing_quantity_scaled) FROM stock_transfer_receipt_items ri WHERE ri.stock_transfer_item_id=x.id),0)+COALESCE((SELECT SUM(mi.missing_quantity_scaled) FROM stock_transfer_receipt_missing_items mi WHERE mi.stock_transfer_item_id=x.id),0))) THEN 'true' ELSE 'false' END),'lines',json((SELECT json_group_array(json_object('receiptItemId',json_extract(j.value,'$.receiptItemId'),'transferItemId',i.id,'ingredientId',i.ingredient_id,'physicallyReceivedQuantityScaled',CAST(json_extract(j.value,'$.usableScaled') AS INTEGER)+CAST(json_extract(j.value,'$.damagedScaled') AS INTEGER),'usableQuantityScaled',CAST(json_extract(j.value,'$.usableScaled') AS INTEGER),'damagedQuantityScaled',CAST(json_extract(j.value,'$.damagedScaled') AS INTEGER),'missingQuantityScaled',CAST(json_extract(j.value,'$.missingScaled') AS INTEGER),'accountedQuantityScaled',CAST(json_extract(j.value,'$.usableScaled') AS INTEGER)+CAST(json_extract(j.value,'$.damagedScaled') AS INTEGER)+CAST(json_extract(j.value,'$.missingScaled') AS INTEGER),'sourceCostScaled',i.source_cost_scaled,'sourceValueMinor',CAST(((CAST(json_extract(j.value,'$.usableScaled') AS INTEGER)+CAST(json_extract(j.value,'$.damagedScaled') AS INTEGER)+CAST(json_extract(j.value,'$.missingScaled') AS INTEGER))*i.source_cost_scaled+500000000000)/1000000000000 AS INTEGER),'inventoryValueMinor',COALESCE(ri.inventory_value_minor,CAST((CAST(json_extract(j.value,'$.usableScaled') AS INTEGER)*i.source_cost_scaled+500000000000)/1000000000000 AS INTEGER)),'destinationQuantityBeforeScaled',COALESCE(b.quantity_scaled,0)-CAST(json_extract(j.value,'$.usableScaled') AS INTEGER),'destinationQuantityAfterScaled',COALESCE(b.quantity_scaled,0),'destinationWacAfterScaled',COALESCE(c.average_cost_scaled,0),'destinationInventoryValueAfterMinor',COALESCE(c.inventory_value_minor,0),'notes',json_extract(j.value,'$.notes'),'discrepancyReason',json_extract(j.value,'$.reason'),'baseUnitId',g.base_unit_id)) FROM json_each(q.payload_json,'$.items') j JOIN stock_transfer_items i ON i.id=json_extract(j.value,'$.transferItemId') JOIN ingredients g ON g.id=i.ingredient_id LEFT JOIN stock_transfer_receipt_items ri ON ri.stock_transfer_receipt_id=r.id AND ri.stock_transfer_item_id=i.id LEFT JOIN inventory_balances b ON b.location_id=t.destination_location_id AND b.ingredient_id=i.ingredient_id LEFT JOIN inventory_costs c ON c.location_id=t.destination_location_id AND c.ingredient_id=i.ingredient_id WHERE i.stock_transfer_id=t.id)),'discrepancies',json((SELECT json_group_array(json_object('id',d.id,'transferItemId',d.stock_transfer_item_id,'discrepancyType',d.discrepancy_type,'quantityScaled',d.quantity_scaled,'estimatedCostMinor',d.estimated_cost_minor,'notes',d.notes,'evidenceReference',d.evidence_reference,'status',d.status,'reportedBy',d.reported_by,'reportedAt',d.reported_at)) FROM stock_transfer_discrepancies d WHERE d.stock_transfer_receipt_id=r.id)),'movementReferences',json((SELECT json_group_array(json_object('movementId',m.id,'locationId',m.location_id,'ingredientId',m.ingredient_id,'quantityDeltaScaled',m.quantity_delta_scaled,'unitCostScaled',m.unit_cost_scaled,'sourceType',m.source_type,'sourceId',m.source_id,'occurredAt',m.occurred_at,'syncEventId',NEW.id)) FROM stock_movements m WHERE m.transfer_operation_ref=r.id)))
  FROM stock_transfers t JOIN stock_locations sl ON sl.id=t.source_location_id JOIN stock_locations dl ON dl.id=t.destination_location_id JOIN stock_transfer_receipts r ON r.stock_transfer_id=t.id JOIN audit_logs a ON a.action='transfer.received' AND a.entity_id=t.id AND a.occurred_at=NEW.occurred_at AND json_extract(a.detail,'$.receiptId')=r.id JOIN transfer_receipt_requests q ON json_extract(q.payload_json,'$.receiptId')=r.id WHERE t.id=NEW.aggregate_id)
 WHEN 'transfer.discrepancy.resolved' THEN (
  SELECT json_object(
   'contractVersion',2,'organizationId',d.organization_id,
   'branchId',COALESCE((SELECT branch_id FROM devices WHERE id=NEW.device_id),sl.branch_id,dl.branch_id),
   'deviceId',NEW.device_id,'sourceTransactionId',t.id,'eventId',NEW.id,'idempotencyKey',NEW.id,
   'occurredAt',NEW.occurred_at,'transferId',t.id,'transferNumber',t.transfer_number,
   'sourceLocationId',t.source_location_id,'destinationLocationId',t.destination_location_id,
   'transitLocationId',t.transit_location_id,'sourceBranchId',sl.branch_id,'destinationBranchId',dl.branch_id,
   'status',t.status,'discrepancyId',d.id,'transferItemId',d.stock_transfer_item_id,
   'ingredientId',i.ingredient_id,'discrepancyType',d.discrepancy_type,'quantityScaled',d.quantity_scaled,
   'expectedQuantityScaled',i.shipped_quantity_scaled,
   'accountedQuantityScaled',COALESCE((SELECT SUM(ri.received_quantity_scaled+ri.missing_quantity_scaled) FROM stock_transfer_receipt_items ri WHERE ri.stock_transfer_item_id=i.id),0)+COALESCE((SELECT SUM(mi.missing_quantity_scaled) FROM stock_transfer_receipt_missing_items mi WHERE mi.stock_transfer_item_id=i.id),0),
   'evidenceReference',d.evidence_reference,'resolutionStatus',d.status,'resolutionNotes',d.resolution_notes,
   'resolvedBy',d.resolved_by,'resolvedAt',d.resolved_at,'auditId',a.id,
   'dependsOnEventId',COALESCE((SELECT id FROM sync_outbox WHERE aggregate_id=t.id AND event_type='transfer.receipt.created' AND id<>NEW.id ORDER BY sequence_no DESC LIMIT 1),(SELECT event_id FROM sync_inbox WHERE organization_id=t.organization_id AND status='processed' AND processing_state='applied' AND event_type='transfer.receipt.created' AND json_extract(result_json,'$.aggregate_id')=t.id ORDER BY cloud_sequence DESC LIMIT 1)),
   'correctionMovementIds',json('[]'))
  FROM stock_transfer_discrepancies d JOIN stock_transfers t ON t.id=d.stock_transfer_id
  JOIN stock_transfer_items i ON i.id=d.stock_transfer_item_id
  JOIN stock_locations sl ON sl.id=t.source_location_id JOIN stock_locations dl ON dl.id=t.destination_location_id
  JOIN audit_logs a ON a.action='transfer.discrepancy.resolved' AND a.entity_id=d.id AND a.occurred_at=NEW.occurred_at
  WHERE d.id=NEW.aggregate_id)
 WHEN 'printer.configured' THEN json_object('printerRole',json_extract(NEW.payload,'$.printerRole'),'paperWidthMm',json_extract(NEW.payload,'$.paperWidthMm'),'deviceScoped',1)
 WHEN 'printing.kitchen.queued' THEN json_remove(NEW.payload,'$.printerName')
 ELSE NEW.payload END WHERE id=NEW.id;
END;

-- Fix new-printer emission: when payload_json.printerId is NULL (creating a new
-- printer), migration 019 generated a random non-UUID id and then joined on
-- p.id = NULL, silently dropping audit_logs and printer.configured from sync_outbox.
DROP TRIGGER save_printer_config;
CREATE TRIGGER save_printer_config AFTER INSERT ON printer_config_requests BEGIN
 UPDATE printer_devices SET is_default=0,updated_at=NEW.created_at,updated_by=NEW.user_id
 WHERE organization_id=NEW.organization_id AND branch_id=(SELECT branch_id FROM devices WHERE id=NEW.device_id)
  AND device_id=NEW.device_id AND printer_role=json_extract(NEW.payload_json,'$.printerRole')
  AND is_default=1 AND json_extract(NEW.payload_json,'$.isDefault')=1
  AND id<>COALESCE(json_extract(NEW.payload_json,'$.printerId'),'');
 INSERT INTO printer_devices(id,organization_id,branch_id,device_id,name,connection_type,address,status,created_at,updated_at,is_default,paper_width_mm,printer_role,created_by,updated_by)
 SELECT COALESCE(json_extract(NEW.payload_json,'$.printerId'),NEW.id),NEW.organization_id,d.branch_id,NEW.device_id,
  trim(json_extract(NEW.payload_json,'$.name')),'os_dialog',trim(json_extract(NEW.payload_json,'$.osPrinterName')),
  CASE WHEN json_extract(NEW.payload_json,'$.enabled')=1 THEN 'active' ELSE 'inactive' END,
  NEW.created_at,NEW.created_at,json_extract(NEW.payload_json,'$.isDefault'),json_extract(NEW.payload_json,'$.paperWidthMm'),
  json_extract(NEW.payload_json,'$.printerRole'),NEW.user_id,NEW.user_id FROM devices d WHERE d.id=NEW.device_id
 ON CONFLICT(id) DO UPDATE SET name=excluded.name,address=excluded.address,status=excluded.status,
  is_default=excluded.is_default,paper_width_mm=excluded.paper_width_mm,printer_role=excluded.printer_role,
  updated_at=excluded.updated_at,updated_by=excluded.updated_by;
 INSERT INTO audit_logs(id,organization_id,actor_user_id,action,entity_type,entity_id,detail,occurred_at,created_at,updated_at)
 SELECT NEW.id,NEW.organization_id,NEW.user_id,'printer.configured','printer_device',p.id,
  json_object('label',p.name,'role',p.printer_role),NEW.created_at,NEW.created_at,NEW.created_at
 FROM printer_devices p WHERE p.organization_id=NEW.organization_id AND p.device_id=NEW.device_id
  AND p.id=COALESCE(json_extract(NEW.payload_json,'$.printerId'),NEW.id);
 INSERT INTO sync_outbox(id,organization_id,device_id,aggregate_type,aggregate_id,sequence_no,event_type,payload,payload_version,occurred_at,created_at,updated_at)
 SELECT NEW.id,NEW.organization_id,NEW.device_id,'printer_device',p.id,
  COALESCE((SELECT MAX(sequence_no)+1 FROM sync_outbox WHERE device_id=NEW.device_id),1),
  'printer.configured',json_object('contractVersion',2,'organizationId',p.organization_id,'branchId',p.branch_id,
   'deviceId',p.device_id,'sourceTransactionId',p.id,'eventId',NEW.id,'idempotencyKey',NEW.id,
   'occurredAt',NEW.created_at,'printerId',p.id,'label',p.name,'printerRole',p.printer_role,
   'paperWidthMm',p.paper_width_mm,'isDefault',CASE WHEN p.is_default=1 THEN json('true') ELSE json('false') END,'status',p.status,
   'actorUserId',NEW.user_id,'auditId',NEW.id),2,NEW.created_at,NEW.created_at,NEW.created_at
 FROM printer_devices p WHERE p.organization_id=NEW.organization_id AND p.device_id=NEW.device_id
  AND p.id=COALESCE(json_extract(NEW.payload_json,'$.printerId'),NEW.id);
 UPDATE sync_outbox SET payload=(SELECT json_object('contractVersion',2,'organizationId',p.organization_id,
   'branchId',p.branch_id,'deviceId',p.device_id,'sourceTransactionId',p.id,'eventId',NEW.id,
   'idempotencyKey',NEW.id,'occurredAt',NEW.created_at,'printerId',p.id,'label',p.name,
   'printerRole',p.printer_role,'paperWidthMm',p.paper_width_mm,'isDefault',CASE WHEN p.is_default=1 THEN json('true') ELSE json('false') END,
   'status',p.status,'actorUserId',NEW.user_id,'auditId',NEW.id)
  FROM printer_devices p WHERE p.organization_id=NEW.organization_id AND p.device_id=NEW.device_id
   AND p.id=COALESCE(json_extract(NEW.payload_json,'$.printerId'),NEW.id))
 WHERE id=NEW.id AND organization_id=NEW.organization_id;
 DELETE FROM printer_config_requests WHERE id=NEW.id;
END;
