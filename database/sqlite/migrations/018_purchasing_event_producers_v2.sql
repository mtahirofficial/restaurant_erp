-- Snapshot return inventory state before the existing return trigger deducts stock.
CREATE TABLE supplier_return_operation_snapshots (
 request_id TEXT NOT NULL,
 return_item_id TEXT NOT NULL,
 quantity_before_scaled INTEGER NOT NULL CHECK(quantity_before_scaled>=0),
 inventory_value_before_minor INTEGER NOT NULL CHECK(inventory_value_before_minor>=0),
 PRIMARY KEY(request_id,return_item_id),
 FOREIGN KEY(request_id) REFERENCES supplier_return_write_requests(id) ON DELETE CASCADE
);

CREATE TABLE supplier_write_snapshots (
 request_id TEXT PRIMARY KEY,
 existed INTEGER NOT NULL CHECK(existed IN (0,1)),
 FOREIGN KEY(request_id) REFERENCES supplier_write_requests(id) ON DELETE CASCADE
);
CREATE TRIGGER snapshot_supplier_write BEFORE INSERT ON supplier_write_requests BEGIN
 INSERT INTO supplier_write_snapshots(request_id,existed)
 VALUES(NEW.id,CASE WHEN EXISTS(SELECT 1 FROM suppliers WHERE organization_id=NEW.organization_id
  AND id=json_extract(NEW.payload_json,'$.supplierId')) THEN 1 ELSE 0 END);
END;
CREATE TRIGGER cleanup_supplier_write_snapshot AFTER DELETE ON supplier_write_requests BEGIN
 DELETE FROM supplier_write_snapshots WHERE request_id=OLD.id;
END;

CREATE TRIGGER snapshot_supplier_return_operation BEFORE INSERT ON supplier_return_write_requests BEGIN
 INSERT INTO supplier_return_operation_snapshots(request_id,return_item_id,quantity_before_scaled,inventory_value_before_minor)
 SELECT NEW.id,json_extract(j.value,'$.id'),
  COALESCE((SELECT quantity_scaled FROM inventory_balances b WHERE b.organization_id=NEW.organization_id AND b.location_id=NEW.location_id AND b.ingredient_id=json_extract(j.value,'$.ingredientId')),0),
  COALESCE((SELECT inventory_value_minor FROM inventory_costs c WHERE c.organization_id=NEW.organization_id AND c.location_id=NEW.location_id AND c.ingredient_id=json_extract(j.value,'$.ingredientId')),0)
 FROM json_each(NEW.payload_json,'$.items') j;
END;

CREATE TRIGGER cleanup_supplier_return_snapshot AFTER DELETE ON supplier_return_write_requests BEGIN
 DELETE FROM supplier_return_operation_snapshots WHERE request_id=OLD.id;
END;

-- Keep the existing transaction guards, and ensure the item identity, supplier,
-- invoice and destination are all checked at the SQLite write boundary.
CREATE TRIGGER validate_supplier_return_v2_scope BEFORE INSERT ON supplier_return_write_requests BEGIN
 SELECT CASE WHEN NOT EXISTS(
  SELECT 1 FROM purchase_invoices i WHERE i.organization_id=NEW.organization_id
   AND i.id=json_extract(NEW.payload_json,'$.invoiceId') AND i.supplier_id=NEW.supplier_id
   AND i.destination_location_id=NEW.location_id
 ) THEN RAISE(ABORT,'RETURN_INVOICE_SCOPE_INVALID') END;
 SELECT CASE WHEN EXISTS(
  SELECT 1 FROM json_each(NEW.payload_json,'$.items') j
  WHERE NOT EXISTS(SELECT 1 FROM purchase_invoice_items pii
   WHERE pii.organization_id=NEW.organization_id
    AND pii.purchase_invoice_id=json_extract(NEW.payload_json,'$.invoiceId')
    AND pii.id=json_extract(j.value,'$.invoiceItemId')
    AND pii.ingredient_id=json_extract(j.value,'$.ingredientId'))
 ) THEN RAISE(ABORT,'RETURN_LINE_SCOPE_INVALID') END;
 SELECT CASE WHEN EXISTS(
  SELECT 1 FROM json_each(NEW.payload_json,'$.items') j
  JOIN purchase_invoice_items pii ON pii.organization_id=NEW.organization_id
   AND pii.purchase_invoice_id=json_extract(NEW.payload_json,'$.invoiceId')
   AND pii.id=json_extract(j.value,'$.invoiceItemId')
  WHERE CAST(json_extract(j.value,'$.sourceUnitCostScaled') AS INTEGER)<>pii.unit_cost_scaled
   OR COALESCE(json_extract(j.value,'$.purchaseUnitId'),'')<>COALESCE(pii.purchase_unit_id,'')
 ) THEN RAISE(ABORT,'RETURN_HISTORICAL_COST_MISMATCH') END;
 SELECT CASE WHEN CAST(json_extract(NEW.payload_json,'$.creditMinor') AS INTEGER)<>
  (SELECT SUM(CAST(json_extract(j.value,'$.creditMinor') AS INTEGER)) FROM json_each(NEW.payload_json,'$.items') j)
  THEN RAISE(ABORT,'RETURN_CREDIT_MISMATCH') END;
END;

-- Build v2 data from committed rows while each source request still exists.
-- Each trigger runs inside the business write transaction; aborting its insert
-- or update rolls back the supplier/purchasing operation as well.
CREATE TRIGGER supplier_saved_result_v2 AFTER INSERT ON sync_outbox
WHEN NEW.event_type='supplier.saved'
BEGIN
 INSERT INTO audit_logs(id,organization_id,actor_user_id,action,entity_type,entity_id,detail,occurred_at,created_at,updated_at)
 SELECT NEW.id,NEW.organization_id,r.user_id,
  CASE WHEN COALESCE(ss.existed,0)=1 THEN 'supplier.updated' ELSE 'supplier.created' END,
  'supplier',s.id,json_object('code',s.code,'status',s.status),NEW.occurred_at,NEW.occurred_at,NEW.occurred_at
 FROM supplier_write_requests r JOIN suppliers s ON s.organization_id=r.organization_id
  AND s.id=json_extract(r.payload_json,'$.supplierId')
 LEFT JOIN supplier_write_snapshots ss ON ss.request_id=r.id
 WHERE r.organization_id=NEW.organization_id AND json_extract(r.payload_json,'$.eventId')=NEW.id;
 UPDATE sync_outbox SET payload_version=2,payload=(
  SELECT json_object('contractVersion',2,'organizationId',NEW.organization_id,
   'branchId',d.branch_id,'deviceId',NEW.device_id,'sourceTransactionId',s.id,
   'eventId',NEW.id,'idempotencyKey',NEW.id,'occurredAt',NEW.occurred_at,
   'supplierId',s.id,'changeType',CASE WHEN COALESCE(ss.existed,0)=1 THEN 'updated' ELSE 'created' END,
   'code',s.code,'name',s.name,'status',s.status,'category',s.category,
   'contactPerson',s.contact_person,'phone',s.phone,'email',s.email,'address',s.address,
   'taxRegistration',s.tax_registration,'notes',s.notes,'paymentTermsDays',s.payment_terms_days,
   'actorUserId',r.user_id,'auditId',a.id)
  FROM supplier_write_requests r JOIN suppliers s ON s.organization_id=r.organization_id
   AND s.id=json_extract(r.payload_json,'$.supplierId')
  JOIN devices d ON d.id=NEW.device_id AND d.organization_id=NEW.organization_id
  JOIN audit_logs a ON a.id=NEW.id AND a.organization_id=NEW.organization_id
  LEFT JOIN supplier_write_snapshots ss ON ss.request_id=r.id
  WHERE r.organization_id=NEW.organization_id AND json_extract(r.payload_json,'$.eventId')=NEW.id
 ),updated_at=NEW.created_at WHERE id=NEW.id;
END;

CREATE TRIGGER purchase_order_created_result_v2 AFTER INSERT ON sync_outbox
WHEN NEW.event_type='purchase_order.created'
BEGIN
 INSERT INTO audit_logs(id,organization_id,actor_user_id,action,entity_type,entity_id,detail,occurred_at,created_at,updated_at)
 SELECT NEW.id,po.organization_id,r.user_id,'purchase_order.created','purchase_order',po.id,
  json_object('status',po.status),NEW.occurred_at,NEW.occurred_at,NEW.occurred_at
 FROM purchase_order_write_requests r JOIN purchase_orders po ON po.organization_id=r.organization_id
  AND po.id=json_extract(r.payload_json,'$.orderId')
 WHERE r.organization_id=NEW.organization_id AND json_extract(r.payload_json,'$.eventId')=NEW.id;
 UPDATE sync_outbox SET payload_version=2,payload=(
  SELECT json_object('contractVersion',2,'organizationId',po.organization_id,
   'branchId',d.branch_id,'deviceId',NEW.device_id,'sourceTransactionId',po.id,
   'eventId',NEW.id,'idempotencyKey',NEW.id,'occurredAt',po.ordered_at,
   'purchaseOrderId',po.id,'orderNumber',po.order_number,'supplierId',po.supplier_id,
   'stockLocationId',po.destination_location_id,'expectedAt',po.expected_at,'notes',po.notes,
   'status',po.status,'currencyCode',o.currency_code,'createdBy',po.created_by,'auditId',a.id,
   'dependsOnEventId',NULL,
   'lines',json((SELECT json_group_array(json_object('id',li.id,'ingredientId',li.ingredient_id,
    'baseUnitId',g.base_unit_id,'orderedQuantityScaled',li.quantity_scaled,
    'purchaseQuantityScaled',li.purchase_quantity_scaled,'purchaseUnitId',li.purchase_unit_id,
    'conversionFactorScaled',li.conversion_factor_scaled,'unitCostScaled',li.unit_cost_scaled))
    FROM purchase_order_items li JOIN ingredients g ON g.organization_id=li.organization_id AND g.id=li.ingredient_id
    WHERE li.organization_id=po.organization_id AND li.purchase_order_id=po.id)))
  FROM purchase_orders po JOIN organizations o ON o.id=po.organization_id
  JOIN devices d ON d.id=NEW.device_id AND d.organization_id=po.organization_id
  JOIN audit_logs a ON a.id=NEW.id AND a.organization_id=po.organization_id
  WHERE po.organization_id=NEW.organization_id AND po.id=NEW.aggregate_id
 ),updated_at=NEW.created_at WHERE id=NEW.id;
END;

CREATE TRIGGER purchase_order_approved_result_v2 AFTER INSERT ON sync_outbox
WHEN NEW.event_type='purchase_order.approved'
BEGIN
 UPDATE sync_outbox SET payload_version=2,payload=(
  SELECT json_object('contractVersion',2,'organizationId',po.organization_id,
   'branchId',d.branch_id,'deviceId',NEW.device_id,'sourceTransactionId',po.id,
   'eventId',NEW.id,'idempotencyKey',NEW.id,'occurredAt',NEW.occurred_at,
   'purchaseOrderId',po.id,'orderNumber',po.order_number,'supplierId',po.supplier_id,
   'stockLocationId',po.destination_location_id,'previousStatus','draft','status',po.status,
   'approvedBy',po.approved_by,'auditId',a.id,'dependsOnEventId',created.id)
  FROM purchase_orders po JOIN devices d ON d.id=NEW.device_id AND d.organization_id=po.organization_id
  JOIN audit_logs a ON a.organization_id=po.organization_id AND a.entity_type='purchase_order'
   AND a.entity_id=po.id AND a.action='purchase_order.approved'
  JOIN sync_outbox created ON created.aggregate_type='purchase_order' AND created.aggregate_id=po.id
   AND created.event_type='purchase_order.created'
  WHERE po.organization_id=NEW.organization_id AND po.id=NEW.aggregate_id AND po.status='approved'
 ),updated_at=NEW.created_at WHERE id=NEW.id;
END;

CREATE TRIGGER supplier_payment_created_result_v2 AFTER INSERT ON sync_outbox
WHEN NEW.event_type='supplier_payment.created'
BEGIN
 UPDATE sync_outbox SET payload_version=2,payload=(
  SELECT json_object('contractVersion',2,'organizationId',p.organization_id,
   'branchId',d.branch_id,'deviceId',NEW.device_id,'sourceTransactionId',p.id,
   'eventId',NEW.id,'idempotencyKey',NEW.id,'occurredAt',p.created_at,
   'paymentId',p.id,'supplierId',p.supplier_id,'purchaseInvoiceId',p.purchase_invoice_id,
   'amountMinor',p.amount_minor,'currencyCode',o.currency_code,'method',p.method,
   'paidAt',p.paid_at,'reference',NULLIF(p.reference,''),'notes',NULLIF(p.notes,''),
   'allocations',CASE WHEN p.purchase_invoice_id IS NULL THEN json('[]') ELSE json_array(json_object('purchaseInvoiceId',p.purchase_invoice_id,'amountMinor',p.amount_minor)) END,
   'actorUserId',r.user_id,'auditId',a.id,'dependsOnEventId',receipt.id)
  FROM supplier_payments p JOIN organizations o ON o.id=p.organization_id
  JOIN devices d ON d.id=NEW.device_id AND d.organization_id=p.organization_id
  JOIN supplier_payment_write_requests r ON r.organization_id=p.organization_id
   AND r.supplier_id=p.supplier_id AND r.invoice_id IS p.purchase_invoice_id
   AND json_extract(r.payload_json,'$.paymentId')=p.id
  JOIN audit_logs a ON a.organization_id=p.organization_id AND a.entity_type='supplier_payment'
   AND a.entity_id=p.id AND a.action='supplier_payment.created'
  LEFT JOIN sync_outbox receipt ON receipt.event_type='purchase.received'
   AND receipt.aggregate_id=p.purchase_invoice_id
  WHERE p.organization_id=NEW.organization_id AND p.id=NEW.aggregate_id
 ),updated_at=NEW.created_at WHERE id=NEW.id;
END;

CREATE TRIGGER supplier_return_finalized_result_v2 AFTER INSERT ON sync_outbox
WHEN NEW.event_type='supplier_return.finalized'
BEGIN
 UPDATE sync_outbox SET payload_version=2,payload=(
  SELECT json_object('contractVersion',2,'organizationId',sr.organization_id,
   'branchId',d.branch_id,'deviceId',NEW.device_id,'sourceTransactionId',sr.id,
   'eventId',NEW.id,'idempotencyKey',NEW.id,'occurredAt',sr.returned_at,
   'returnId',sr.id,'returnNumber',sr.return_number,'supplierId',sr.supplier_id,
   'purchaseInvoiceId',pi.id,'invoiceNumber',pi.invoice_number,'purchaseOrderId',pi.purchase_order_id,
   'stockLocationId',sr.source_location_id,'currencyCode',o.currency_code,
   'status',sr.status,'reason',sr.reason,'notes',sr.notes,'creditMinor',sr.credit_minor,
   'createdBy',sr.created_by,'auditId',a.id,'dependsOnEventId',receipt.id,
   'lines',json((SELECT json_group_array(json_object('id',ri.id,
    'purchaseInvoiceItemId',ri.purchase_invoice_item_id,'ingredientId',ri.ingredient_id,
    'baseUnitId',g.base_unit_id,'returnedQuantityScaled',ri.quantity_scaled,
    'purchaseQuantityScaled',ri.purchase_quantity_scaled,'purchaseUnitId',ri.purchase_unit_id,
    'conversionFactorScaled',pii.conversion_factor_scaled,
    'sourcePurchaseUnitPriceMinor',pii.purchase_unit_price_minor,
    'sourceLineDiscountMinor',pii.line_discount_minor,'sourceLandedCostMinor',pii.line_total_minor,
    'historicalUnitCostScaled',ri.unit_cost_scaled,'lineCreditMinor',ri.source_cost_minor,
    'movementId',sm.id,'movementQuantityDeltaScaled',sm.quantity_delta_scaled,
    'movementUnitCostScaled',sm.unit_cost_scaled,'quantityBeforeScaled',snap.quantity_before_scaled,
    'quantityAfterScaled',b.quantity_scaled,
    'inventoryValueBeforeMinor',snap.inventory_value_before_minor,
    'inventoryValueAfterMinor',c.inventory_value_minor,
    'inventoryValueChangeMinor',c.inventory_value_minor-snap.inventory_value_before_minor))
    FROM supplier_return_items ri
    JOIN purchase_invoice_items pii ON pii.organization_id=ri.organization_id AND pii.id=ri.purchase_invoice_item_id
    JOIN ingredients g ON g.organization_id=ri.organization_id AND g.id=ri.ingredient_id
    JOIN stock_movements sm ON sm.organization_id=ri.organization_id AND sm.source_type='supplier_return'
     AND sm.source_id=sr.id AND sm.ingredient_id=ri.ingredient_id
    JOIN supplier_return_operation_snapshots snap ON snap.request_id=(SELECT id FROM supplier_return_write_requests req WHERE json_extract(req.payload_json,'$.returnId')=sr.id)
     AND snap.return_item_id=ri.id
    JOIN inventory_balances b ON b.organization_id=sr.organization_id AND b.location_id=sr.source_location_id AND b.ingredient_id=ri.ingredient_id
    JOIN inventory_costs c ON c.organization_id=sr.organization_id AND c.location_id=sr.source_location_id AND c.ingredient_id=ri.ingredient_id
    WHERE ri.organization_id=sr.organization_id AND ri.supplier_return_id=sr.id)))
  FROM supplier_returns sr JOIN purchase_invoices pi ON pi.organization_id=sr.organization_id
   AND pi.id=sr.purchase_invoice_id
  JOIN organizations o ON o.id=sr.organization_id
  JOIN devices d ON d.id=NEW.device_id AND d.organization_id=sr.organization_id
  JOIN supplier_return_write_requests r ON r.organization_id=sr.organization_id
   AND json_extract(r.payload_json,'$.returnId')=sr.id
  JOIN audit_logs a ON a.organization_id=sr.organization_id AND a.entity_type='supplier_return'
   AND a.entity_id=sr.id AND a.action='supplier_return.finalized'
  LEFT JOIN sync_outbox receipt ON receipt.event_type='purchase.received' AND receipt.aggregate_id=pi.id
  WHERE sr.organization_id=NEW.organization_id AND sr.id=NEW.aggregate_id
 ),updated_at=NEW.created_at WHERE id=NEW.id;
END;

-- Recreate common enrichment after the event result triggers so it runs first on SQLite (newest-trigger-first); preserve transfer v2 generation and avoid overwriting result payloads.
DROP TRIGGER sync_outbox_enrich;
CREATE TRIGGER sync_outbox_enrich AFTER INSERT ON sync_outbox
BEGIN
 UPDATE sync_outbox SET branch_id=(SELECT branch_id FROM devices WHERE id=NEW.device_id),
  idempotency_key=COALESCE(NEW.idempotency_key,NEW.id),
  payload_version=CASE WHEN NEW.event_type LIKE 'transfer.%' THEN 2 ELSE NEW.payload_version END,
  payload=CASE NEW.event_type
 WHEN 'transfer.created' THEN (
  SELECT json_object('contractVersion',2,'organizationId',t.organization_id,'branchId',COALESCE(sl.branch_id,dl.branch_id,(SELECT branch_id FROM devices WHERE id=NEW.device_id)),'deviceId',NEW.device_id,'sourceTransactionId',t.id,'eventId',NEW.id,'idempotencyKey',NEW.id,'occurredAt',NEW.occurred_at,'transferId',t.id,'transferNumber',t.transfer_number,'sourceLocationId',t.source_location_id,'destinationLocationId',t.destination_location_id,'transitLocationId',t.transit_location_id,'sourceBranchId',sl.branch_id,'destinationBranchId',dl.branch_id,'status',t.status,'createdBy',t.created_by,'notes',t.notes,'auditId',(SELECT id FROM audit_logs WHERE action='transfer.created' AND entity_id=t.id AND occurred_at=NEW.occurred_at ORDER BY rowid DESC LIMIT 1),'dependsOnEventId',NULL,'lines',json((SELECT json_group_array(json_object('transferItemId',i.id,'ingredientId',i.ingredient_id,'requestedQuantityScaled',i.shipped_quantity_scaled,'baseUnitId',g.base_unit_id)) FROM stock_transfer_items i JOIN ingredients g ON g.id=i.ingredient_id WHERE i.stock_transfer_id=t.id)))
  FROM stock_transfers t JOIN stock_locations sl ON sl.id=t.source_location_id JOIN stock_locations dl ON dl.id=t.destination_location_id WHERE t.id=NEW.aggregate_id)
 WHEN 'transfer.submitted' THEN (
  SELECT json_object('contractVersion',2,'organizationId',t.organization_id,'branchId',COALESCE(sl.branch_id,dl.branch_id,(SELECT branch_id FROM devices WHERE id=NEW.device_id)),'deviceId',NEW.device_id,'sourceTransactionId',t.id,'eventId',NEW.id,'idempotencyKey',NEW.id,'occurredAt',NEW.occurred_at,'transferId',t.id,'transferNumber',t.transfer_number,'sourceLocationId',t.source_location_id,'destinationLocationId',t.destination_location_id,'transitLocationId',t.transit_location_id,'sourceBranchId',sl.branch_id,'destinationBranchId',dl.branch_id,'status',t.status,'previousStatus','draft','changedBy',a.actor_user_id,'auditId',a.id,'dependsOnEventId',(SELECT id FROM sync_outbox WHERE aggregate_id=t.id AND event_type='transfer.created' AND id<>NEW.id ORDER BY sequence_no DESC LIMIT 1))
  FROM stock_transfers t JOIN stock_locations sl ON sl.id=t.source_location_id JOIN stock_locations dl ON dl.id=t.destination_location_id JOIN audit_logs a ON a.action='transfer.submitted' AND a.entity_id=t.id AND a.occurred_at=NEW.occurred_at WHERE t.id=NEW.aggregate_id)
 WHEN 'transfer.approved' THEN (
  SELECT json_object('contractVersion',2,'organizationId',t.organization_id,'branchId',COALESCE(sl.branch_id,dl.branch_id,(SELECT branch_id FROM devices WHERE id=NEW.device_id)),'deviceId',NEW.device_id,'sourceTransactionId',t.id,'eventId',NEW.id,'idempotencyKey',NEW.id,'occurredAt',NEW.occurred_at,'transferId',t.id,'transferNumber',t.transfer_number,'sourceLocationId',t.source_location_id,'destinationLocationId',t.destination_location_id,'transitLocationId',t.transit_location_id,'sourceBranchId',sl.branch_id,'destinationBranchId',dl.branch_id,'status',t.status,'previousStatus','submitted','changedBy',t.approved_by,'auditId',a.id,'dependsOnEventId',(SELECT id FROM sync_outbox WHERE aggregate_id=t.id AND event_type='transfer.submitted' AND id<>NEW.id ORDER BY sequence_no DESC LIMIT 1))
  FROM stock_transfers t JOIN stock_locations sl ON sl.id=t.source_location_id JOIN stock_locations dl ON dl.id=t.destination_location_id JOIN audit_logs a ON a.action='transfer.approved' AND a.entity_id=t.id AND a.occurred_at=NEW.occurred_at WHERE t.id=NEW.aggregate_id)
 WHEN 'transfer.cancelled' THEN (
  SELECT json_object('contractVersion',2,'organizationId',t.organization_id,'branchId',COALESCE(sl.branch_id,dl.branch_id,(SELECT branch_id FROM devices WHERE id=NEW.device_id)),'deviceId',NEW.device_id,'sourceTransactionId',t.id,'eventId',NEW.id,'idempotencyKey',NEW.id,'occurredAt',NEW.occurred_at,'transferId',t.id,'transferNumber',t.transfer_number,'sourceLocationId',t.source_location_id,'destinationLocationId',t.destination_location_id,'transitLocationId',t.transit_location_id,'sourceBranchId',sl.branch_id,'destinationBranchId',dl.branch_id,'status',t.status,'previousStatus',COALESCE(json_extract((SELECT payload FROM sync_outbox WHERE aggregate_id=t.id AND event_type LIKE 'transfer.%' AND id<>NEW.id ORDER BY sequence_no DESC LIMIT 1),'$.status'),'draft'),'changedBy',a.actor_user_id,'auditId',a.id,'dependsOnEventId',(SELECT id FROM sync_outbox WHERE aggregate_id=t.id AND event_type LIKE 'transfer.%' AND id<>NEW.id ORDER BY sequence_no DESC LIMIT 1),'cancellationReason',NULL,'dispatched',json('false'))
  FROM stock_transfers t JOIN stock_locations sl ON sl.id=t.source_location_id JOIN stock_locations dl ON dl.id=t.destination_location_id JOIN audit_logs a ON a.action='transfer.cancelled' AND a.entity_id=t.id AND a.occurred_at=NEW.occurred_at WHERE t.id=NEW.aggregate_id)
 WHEN 'transfer.dispatched' THEN (
  SELECT json_object('contractVersion',2,'organizationId',t.organization_id,'branchId',COALESCE(sl.branch_id,dl.branch_id,(SELECT branch_id FROM devices WHERE id=NEW.device_id)),'deviceId',NEW.device_id,'sourceTransactionId',t.id,'eventId',NEW.id,'idempotencyKey',NEW.id,'occurredAt',NEW.occurred_at,'transferId',t.id,'transferNumber',t.transfer_number,'sourceLocationId',t.source_location_id,'destinationLocationId',t.destination_location_id,'transitLocationId',t.transit_location_id,'sourceBranchId',sl.branch_id,'destinationBranchId',dl.branch_id,'status',t.status,'approvedEventId',(SELECT id FROM sync_outbox WHERE aggregate_id=t.id AND event_type='transfer.approved' AND id<>NEW.id ORDER BY sequence_no DESC LIMIT 1),'dependsOnEventId',(SELECT id FROM sync_outbox WHERE aggregate_id=t.id AND event_type='transfer.approved' AND id<>NEW.id ORDER BY sequence_no DESC LIMIT 1),'dispatchedAt',t.shipped_at,'dispatchedBy',t.dispatched_by,'auditId',a.id,'lines',json((SELECT json_group_array(json_object('transferItemId',i.id,'ingredientId',i.ingredient_id,'requestedQuantityScaled',i.shipped_quantity_scaled,'dispatchedQuantityScaled',i.shipped_quantity_scaled,'sourceQuantityBeforeScaled',COALESCE(b.quantity_scaled,0)+i.shipped_quantity_scaled,'sourceQuantityAfterScaled',COALESCE(b.quantity_scaled,0),'sourceCostScaled',i.source_cost_scaled,'dispatchedValueMinor',CAST((i.shipped_quantity_scaled*i.source_cost_scaled+500000000000)/1000000000000 AS INTEGER),'inTransitQuantityScaled',COALESCE(tb.quantity_scaled,0),'inTransitValueMinor',COALESCE(tc.inventory_value_minor,0),'baseUnitId',g.base_unit_id)) FROM stock_transfer_items i JOIN ingredients g ON g.id=i.ingredient_id LEFT JOIN inventory_balances b ON b.location_id=t.source_location_id AND b.ingredient_id=i.ingredient_id LEFT JOIN inventory_balances tb ON tb.location_id=t.transit_location_id AND tb.ingredient_id=i.ingredient_id LEFT JOIN inventory_costs tc ON tc.location_id=t.transit_location_id AND tc.ingredient_id=i.ingredient_id WHERE i.stock_transfer_id=t.id)),'movementReferences',json((SELECT json_group_array(json_object('movementId',m.id,'locationId',m.location_id,'ingredientId',m.ingredient_id,'quantityDeltaScaled',m.quantity_delta_scaled,'unitCostScaled',m.unit_cost_scaled,'sourceType',m.source_type,'sourceId',m.source_id,'occurredAt',m.occurred_at,'syncEventId',NEW.id)) FROM stock_movements m WHERE m.transfer_operation_ref=json_extract((SELECT payload_json FROM transfer_dispatch_requests WHERE json_extract(payload_json,'$.transferId')=t.id LIMIT 1),'$.eventId'))))
  FROM stock_transfers t JOIN stock_locations sl ON sl.id=t.source_location_id JOIN stock_locations dl ON dl.id=t.destination_location_id JOIN audit_logs a ON a.action='transfer.dispatched' AND a.entity_id=t.id AND a.occurred_at=NEW.occurred_at WHERE t.id=NEW.aggregate_id)
 WHEN 'transfer.receipt.created' THEN (
  SELECT json_object('contractVersion',2,'organizationId',t.organization_id,'branchId',COALESCE(sl.branch_id,dl.branch_id,(SELECT branch_id FROM devices WHERE id=NEW.device_id)),'deviceId',NEW.device_id,'sourceTransactionId',r.id,'eventId',NEW.id,'idempotencyKey',NEW.id,'occurredAt',NEW.occurred_at,'receiptId',r.id,'receiptNumber',r.receipt_number,'transferId',t.id,'transferNumber',t.transfer_number,'sourceLocationId',t.source_location_id,'destinationLocationId',t.destination_location_id,'sourceBranchId',sl.branch_id,'destinationBranchId',dl.branch_id,'receivedAt',r.received_at,'receivedBy',r.received_by,'auditId',a.id,'dependsOnEventId',COALESCE((SELECT id FROM sync_outbox WHERE aggregate_id=t.id AND event_type='transfer.receipt.created' AND id<>NEW.id ORDER BY sequence_no DESC LIMIT 1),(SELECT id FROM sync_outbox WHERE aggregate_id=t.id AND event_type='transfer.dispatched' AND id<>NEW.id ORDER BY sequence_no DESC LIMIT 1)),'previousReceiptEventId',(SELECT id FROM sync_outbox WHERE aggregate_id=t.id AND event_type='transfer.receipt.created' AND id<>NEW.id ORDER BY sequence_no DESC LIMIT 1),'resultingStatus',t.status,'isFinalReceipt',json(CASE WHEN NOT EXISTS(SELECT 1 FROM stock_transfer_items x WHERE x.stock_transfer_id=t.id AND x.shipped_quantity_scaled>COALESCE((SELECT SUM(ri.received_quantity_scaled+ri.missing_quantity_scaled) FROM stock_transfer_receipt_items ri WHERE ri.stock_transfer_item_id=x.id),0)) THEN 'true' ELSE 'false' END),'lines',json((SELECT json_group_array(json_object('receiptItemId',json_extract(j.value,'$.receiptItemId'),'transferItemId',i.id,'ingredientId',i.ingredient_id,'physicallyReceivedQuantityScaled',CAST(json_extract(j.value,'$.usableScaled') AS INTEGER)+CAST(json_extract(j.value,'$.damagedScaled') AS INTEGER),'usableQuantityScaled',CAST(json_extract(j.value,'$.usableScaled') AS INTEGER),'damagedQuantityScaled',CAST(json_extract(j.value,'$.damagedScaled') AS INTEGER),'missingQuantityScaled',CAST(json_extract(j.value,'$.missingScaled') AS INTEGER),'accountedQuantityScaled',CAST(json_extract(j.value,'$.usableScaled') AS INTEGER)+CAST(json_extract(j.value,'$.damagedScaled') AS INTEGER)+CAST(json_extract(j.value,'$.missingScaled') AS INTEGER),'sourceCostScaled',i.source_cost_scaled,'sourceValueMinor',CAST(((CAST(json_extract(j.value,'$.usableScaled') AS INTEGER)+CAST(json_extract(j.value,'$.damagedScaled') AS INTEGER)+CAST(json_extract(j.value,'$.missingScaled') AS INTEGER))*i.source_cost_scaled+500000000000)/1000000000000 AS INTEGER),'inventoryValueMinor',COALESCE(ri.inventory_value_minor,CAST((CAST(json_extract(j.value,'$.usableScaled') AS INTEGER)*i.source_cost_scaled+500000000000)/1000000000000 AS INTEGER)),'destinationQuantityBeforeScaled',COALESCE(b.quantity_scaled,0)-CAST(json_extract(j.value,'$.usableScaled') AS INTEGER),'destinationQuantityAfterScaled',COALESCE(b.quantity_scaled,0),'destinationWacAfterScaled',COALESCE(c.average_cost_scaled,0),'destinationInventoryValueAfterMinor',COALESCE(c.inventory_value_minor,0),'notes',json_extract(j.value,'$.notes'),'discrepancyReason',json_extract(j.value,'$.reason'),'baseUnitId',g.base_unit_id)) FROM json_each(q.payload_json,'$.items') j JOIN stock_transfer_items i ON i.id=json_extract(j.value,'$.transferItemId') JOIN ingredients g ON g.id=i.ingredient_id LEFT JOIN stock_transfer_receipt_items ri ON ri.stock_transfer_receipt_id=r.id AND ri.stock_transfer_item_id=i.id LEFT JOIN inventory_balances b ON b.location_id=t.destination_location_id AND b.ingredient_id=i.ingredient_id LEFT JOIN inventory_costs c ON c.location_id=t.destination_location_id AND c.ingredient_id=i.ingredient_id WHERE i.stock_transfer_id=t.id)),'discrepancies',json((SELECT json_group_array(json_object('id',d.id,'transferItemId',d.stock_transfer_item_id,'discrepancyType',d.discrepancy_type,'quantityScaled',d.quantity_scaled,'estimatedCostMinor',d.estimated_cost_minor,'notes',d.notes,'evidenceReference',d.evidence_reference,'status',d.status,'reportedBy',d.reported_by,'reportedAt',d.reported_at)) FROM stock_transfer_discrepancies d WHERE d.stock_transfer_receipt_id=r.id)),'movementReferences',json((SELECT json_group_array(json_object('movementId',m.id,'locationId',m.location_id,'ingredientId',m.ingredient_id,'quantityDeltaScaled',m.quantity_delta_scaled,'unitCostScaled',m.unit_cost_scaled,'sourceType',m.source_type,'sourceId',m.source_id,'occurredAt',m.occurred_at,'syncEventId',NEW.id)) FROM stock_movements m WHERE m.transfer_operation_ref=r.id)))
  FROM stock_transfers t JOIN stock_locations sl ON sl.id=t.source_location_id JOIN stock_locations dl ON dl.id=t.destination_location_id JOIN stock_transfer_receipts r ON r.stock_transfer_id=t.id JOIN audit_logs a ON a.action='transfer.received' AND a.entity_id=t.id AND a.occurred_at=NEW.occurred_at JOIN transfer_receipt_requests q ON json_extract(q.payload_json,'$.receiptId')=r.id WHERE t.id=NEW.aggregate_id)
 WHEN 'transfer.discrepancy.resolved' THEN (
  SELECT json_object(
   'contractVersion',2,'organizationId',d.organization_id,
   'branchId',COALESCE(sl.branch_id,dl.branch_id,(SELECT branch_id FROM devices WHERE id=NEW.device_id)),
   'deviceId',NEW.device_id,'sourceTransactionId',t.id,'eventId',NEW.id,'idempotencyKey',NEW.id,
   'occurredAt',NEW.occurred_at,'transferId',t.id,'transferNumber',t.transfer_number,
   'sourceLocationId',t.source_location_id,'destinationLocationId',t.destination_location_id,
   'transitLocationId',t.transit_location_id,'sourceBranchId',sl.branch_id,'destinationBranchId',dl.branch_id,
   'status',t.status,'discrepancyId',d.id,'transferItemId',d.stock_transfer_item_id,
   'ingredientId',i.ingredient_id,'discrepancyType',d.discrepancy_type,'quantityScaled',d.quantity_scaled,
   'expectedQuantityScaled',i.shipped_quantity_scaled,
   'accountedQuantityScaled',COALESCE((SELECT SUM(ri.received_quantity_scaled+ri.missing_quantity_scaled) FROM stock_transfer_receipt_items ri WHERE ri.stock_transfer_item_id=i.id),0),
   'evidenceReference',d.evidence_reference,'resolutionStatus',d.status,'resolutionNotes',d.resolution_notes,
   'resolvedBy',d.resolved_by,'resolvedAt',d.resolved_at,'auditId',a.id,
   'dependsOnEventId',(SELECT id FROM sync_outbox WHERE aggregate_id=t.id AND event_type='transfer.receipt.created' AND id<>NEW.id ORDER BY sequence_no DESC LIMIT 1),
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




