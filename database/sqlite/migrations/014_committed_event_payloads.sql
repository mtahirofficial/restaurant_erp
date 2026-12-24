-- New sale snapshots capture the variant code at draft-item creation. Legacy rows stay NULL.
ALTER TABLE order_items ADD COLUMN sku_snapshot TEXT;
ALTER TABLE orders ADD COLUMN service_charge_minor INTEGER NOT NULL DEFAULT 0 CHECK(service_charge_minor>=0);

-- Legacy enrichment copied NEW.payload for every event and could overwrite a
-- v2 payload from another AFTER INSERT trigger. Keep metadata enrichment
-- separate from the two deliberate device-local sanitizers.
DROP TRIGGER sync_outbox_enrich;
CREATE TRIGGER sync_outbox_enrich AFTER INSERT ON sync_outbox BEGIN
 UPDATE sync_outbox SET branch_id=(SELECT branch_id FROM devices WHERE id=NEW.device_id),
  idempotency_key=COALESCE(NEW.idempotency_key,NEW.id) WHERE id=NEW.id;
 UPDATE sync_outbox SET payload=json_object('printerRole',json_extract(NEW.payload,'$.printerRole'),
  'paperWidthMm',json_extract(NEW.payload,'$.paperWidthMm'),'deviceScoped',1)
  WHERE id=NEW.id AND NEW.event_type='printer.configured';
 UPDATE sync_outbox SET payload=json_remove(NEW.payload,'$.printerName')
  WHERE id=NEW.id AND NEW.event_type='printing.kitchen.queued';
END;

CREATE TRIGGER capture_order_item_sku AFTER INSERT ON order_items
WHEN NEW.sku_snapshot IS NULL
BEGIN
 UPDATE order_items SET sku_snapshot=(
  SELECT pv.code FROM product_variants pv
  WHERE pv.organization_id=NEW.organization_id AND pv.id=NEW.product_variant_id
 ) WHERE id=NEW.id;
END;

-- Finalize payloads from the transaction's persisted snapshots and ledger entries.
-- Updating the inserted outbox row is still part of the original SQLite transaction.
CREATE TRIGGER sync_sale_result_v2 AFTER INSERT ON sync_outbox
WHEN NEW.event_type='order.finalized'
BEGIN
 UPDATE sync_outbox SET payload_version=2,payload=json_object(
  'contractVersion',2,'organizationId',NEW.organization_id,
  'branchId',(SELECT branch_id FROM orders WHERE id=NEW.aggregate_id),
  'deviceId',NEW.device_id,'sourceTransactionId',NEW.aggregate_id,
  'finalizedAt',(SELECT finalized_at FROM orders WHERE id=NEW.aggregate_id),
  'orderNumber',(SELECT order_number FROM orders WHERE id=NEW.aggregate_id),
  'orderType',(SELECT order_type FROM orders WHERE id=NEW.aggregate_id),
  'stockLocationId',(SELECT stock_location_id FROM orders WHERE id=NEW.aggregate_id),
  'customerId',(SELECT customer_id FROM orders WHERE id=NEW.aggregate_id),
  'customerNameSnapshot',(SELECT customer_name_snapshot FROM orders WHERE id=NEW.aggregate_id),
  'customerPhoneSnapshot',(SELECT customer_phone_snapshot FROM orders WHERE id=NEW.aggregate_id),
  'tableId',(SELECT dining_table_id FROM orders WHERE id=NEW.aggregate_id),
  'subtotalMinor',(SELECT subtotal_minor FROM orders WHERE id=NEW.aggregate_id),
  'discountMinor',(SELECT discount_minor FROM orders WHERE id=NEW.aggregate_id),
  'serviceChargeMinor',(SELECT service_charge_minor FROM orders WHERE id=NEW.aggregate_id),
  'taxMinor',(SELECT tax_minor FROM orders WHERE id=NEW.aggregate_id),
  'deliveryFeeMinor',(SELECT delivery_fee_minor FROM orders WHERE id=NEW.aggregate_id),
  'totalMinor',(SELECT total_minor FROM orders WHERE id=NEW.aggregate_id),
  'currencyCode',(SELECT currency_code FROM organizations WHERE id=NEW.organization_id),
  'paymentStatus',(SELECT payment_status FROM orders WHERE id=NEW.aggregate_id),
  'createdBy',(SELECT created_by FROM orders WHERE id=NEW.aggregate_id),
  'items',json(COALESCE((SELECT json_group_array(json_object(
   'id',oi.id,'productVariantId',oi.product_variant_id,'skuSnapshot',oi.sku_snapshot,
   'productNameSnapshot',oi.product_name_snapshot,'variantNameSnapshot',oi.variant_name_snapshot,
   'quantity',oi.quantity,'unitPriceMinor',oi.unit_price_minor,'lineTotalMinor',oi.line_total_minor,
   'discountMinor',oi.discount_minor,'taxMinor',oi.tax_minor,'taxRateNameSnapshot',oi.tax_rate_name_snapshot,
   'taxRateBasisPoints',oi.tax_rate_basis_points,'notes',oi.notes,
   'modifiers',json(COALESCE((SELECT json_group_array(json_object('id',m.id,'nameSnapshot',m.name_snapshot,'priceDeltaMinor',m.price_delta_minor))
    FROM order_item_modifiers m WHERE m.organization_id=oi.organization_id AND m.order_item_id=oi.id),'[]'))
  )) FROM order_items oi WHERE oi.organization_id=NEW.organization_id AND oi.order_id=NEW.aggregate_id),'[]')),
  'payments',json(COALESCE((SELECT json_group_array(json_object(
   'id',p.id,'amountMinor',p.amount_minor,'method',p.method,'status',p.status,'paidAt',p.paid_at,
   'tenderedMinor',p.tendered_minor,'changeMinor',p.change_minor
  )) FROM order_payments p WHERE p.organization_id=NEW.organization_id AND p.order_id=NEW.aggregate_id),'[]')),
  'recipeSnapshots',json(COALESCE((SELECT json_group_array(json_object(
   'id',s.id,'orderItemId',s.order_item_id,'recipeId',s.recipe_id,'recipeVersion',s.recipe_version,
   'ingredientId',s.ingredient_id,'quantityScaled',s.quantity_scaled,'unitCostScaled',s.unit_cost_scaled,
   'unitCode',s.unit_code_snapshot,'unitName',s.unit_name_snapshot
  )) FROM order_item_recipe_snapshots s WHERE s.organization_id=NEW.organization_id AND s.order_item_id IN
   (SELECT oi.id FROM order_items oi WHERE oi.organization_id=NEW.organization_id AND oi.order_id=NEW.aggregate_id)),'[]')),
  'inventoryMovements',json(COALESCE((SELECT json_group_array(json_object(
   'movementId',sm.id,'stockLocationId',sm.location_id,'ingredientId',sm.ingredient_id,
   'quantityDeltaScaled',sm.quantity_delta_scaled,'unitCostScaled',sm.unit_cost_scaled,
   'totalCostMinor',(abs(sm.quantity_delta_scaled)*sm.unit_cost_scaled+500000000000)/1000000000000,
   'sourceType',sm.source_type,'sourceId',sm.source_id,'occurredAt',sm.occurred_at
  )) FROM stock_movements sm WHERE sm.organization_id=NEW.organization_id AND sm.source_type='sale' AND sm.source_id=NEW.aggregate_id),'[]')),
  'invoice',(SELECT json_object('id',ci.id,'invoiceNumber',ci.invoice_number,'totalMinor',ci.total_minor,
   'issuedAt',ci.issued_at,'branchId',ci.branch_id) FROM customer_invoices ci WHERE ci.organization_id=NEW.organization_id AND ci.order_id=NEW.aggregate_id),
  'delivery',(SELECT json_object('address',d.address,'recipientName',d.recipient_name,'recipientPhone',d.recipient_phone,
   'deliveryFeeMinor',d.delivery_fee_minor,'status',d.status) FROM delivery_details d WHERE d.organization_id=NEW.organization_id AND d.order_id=NEW.aggregate_id)
 ),updated_at=NEW.created_at WHERE id=NEW.id;

END;

CREATE TRIGGER sync_void_result_v2 AFTER INSERT ON sync_outbox
WHEN NEW.event_type='order.voided'
BEGIN
 UPDATE sync_outbox SET payload_version=2,payload=json_object(
  'contractVersion',2,'organizationId',NEW.organization_id,
  'branchId',(SELECT branch_id FROM orders WHERE id=NEW.aggregate_id),'deviceId',NEW.device_id,
  'sourceTransactionId',NEW.aggregate_id,'orderNumber',(SELECT order_number FROM orders WHERE id=NEW.aggregate_id),
  'voidedAt',(SELECT updated_at FROM orders WHERE id=NEW.aggregate_id),
  'voidedBy',(SELECT last_actor_user_id FROM orders WHERE id=NEW.aggregate_id),
  'invoiceId',(SELECT id FROM customer_invoices WHERE organization_id=NEW.organization_id AND order_id=NEW.aggregate_id),
  'reason',(SELECT detail FROM audit_logs WHERE organization_id=NEW.organization_id AND action='order.voided' AND entity_id=NEW.aggregate_id ORDER BY occurred_at DESC LIMIT 1),
  'refunds',json(COALESCE((SELECT json_group_array(json_object('id',r.id,'paymentId',r.payment_id,
   'amountMinor',r.amount_minor,'method',r.method,'refundedAt',r.refunded_at)) FROM order_refunds r
   WHERE r.organization_id=NEW.organization_id AND r.order_id=NEW.aggregate_id),'[]')),
  'originalInventoryMovements',json(COALESCE((SELECT json_group_array(json_object('movementId',m.id,
   'stockLocationId',m.location_id,'ingredientId',m.ingredient_id,'quantityDeltaScaled',m.quantity_delta_scaled,
   'unitCostScaled',m.unit_cost_scaled,'sourceType',m.source_type,'sourceId',m.source_id,'occurredAt',m.occurred_at))
   FROM stock_movements m WHERE m.organization_id=NEW.organization_id AND m.source_type='sale' AND m.source_id=NEW.aggregate_id),'[]')),
  'reversalMovements',json(COALESCE((SELECT json_group_array(json_object('movementId',m.id,
   'stockLocationId',m.location_id,'ingredientId',m.ingredient_id,'quantityDeltaScaled',m.quantity_delta_scaled,
   'unitCostScaled',m.unit_cost_scaled,'sourceType',m.source_type,'sourceId',m.source_id,
   'reversalOfId',m.reversal_of_id,'occurredAt',m.occurred_at)) FROM stock_movements m
   WHERE m.organization_id=NEW.organization_id AND m.source_type='sale_reversal' AND m.source_id=NEW.aggregate_id),'[]'))
 ),updated_at=NEW.created_at WHERE id=NEW.id;
END;

-- The invoice and the sale inventory trigger both run from the status UPDATE.
-- Recreate the checkout trigger after this one so SQLite runs the checkout
-- mutation first, then enriches events only after every nested trigger returned.
CREATE TRIGGER finalize_checkout_sync_events AFTER INSERT ON order_checkout_requests
BEGIN
 UPDATE sync_outbox SET payload=json_set(payload,'$.invoice',json((
  SELECT json_object('id',ci.id,'invoiceNumber',ci.invoice_number,'totalMinor',ci.total_minor,
   'issuedAt',ci.issued_at,'branchId',ci.branch_id)
  FROM customer_invoices ci WHERE ci.organization_id=NEW.organization_id AND ci.order_id=NEW.order_id
 ))) WHERE event_type='order.finalized' AND aggregate_id=NEW.order_id AND organization_id=NEW.organization_id;

 UPDATE sync_outbox SET sequence_no=(SELECT MAX(sequence_no)+1 FROM sync_outbox WHERE device_id=(SELECT device_id FROM orders WHERE id=NEW.order_id)),
  payload_version=2,payload=json_object(
   'contractVersion',2,'organizationId',NEW.organization_id,
   'branchId',(SELECT branch_id FROM orders WHERE id=NEW.order_id),
   'deviceId',(SELECT device_id FROM orders WHERE id=NEW.order_id),'sourceTransactionId',NEW.order_id,
   'invoiceId',(SELECT id FROM customer_invoices WHERE organization_id=NEW.organization_id AND order_id=NEW.order_id),
   'invoiceNumber',(SELECT invoice_number FROM customer_invoices WHERE organization_id=NEW.organization_id AND order_id=NEW.order_id),
   'issuedAt',(SELECT issued_at FROM customer_invoices WHERE organization_id=NEW.organization_id AND order_id=NEW.order_id),
   'totalMinor',(SELECT total_minor FROM customer_invoices WHERE organization_id=NEW.organization_id AND order_id=NEW.order_id),
   'dependsOnEventId',(SELECT id FROM sync_outbox WHERE event_type='order.finalized' AND aggregate_id=NEW.order_id),
   'order',json((SELECT json_object('id',o.id,'orderNumber',o.order_number,'orderType',o.order_type,'status',o.status,
    'customerId',o.customer_id,'customerNameSnapshot',o.customer_name_snapshot,'customerPhoneSnapshot',o.customer_phone_snapshot,
    'tableId',o.dining_table_id,'subtotalMinor',o.subtotal_minor,'discountMinor',o.discount_minor,
    'serviceChargeMinor',o.service_charge_minor,'taxMinor',o.tax_minor,'deliveryFeeMinor',o.delivery_fee_minor,
    'totalMinor',o.total_minor,'currencyCode',(SELECT currency_code FROM organizations WHERE id=o.organization_id))
    FROM orders o WHERE o.organization_id=NEW.organization_id AND o.id=NEW.order_id)),
   'items',json(COALESCE((SELECT json_group_array(json_object('id',oi.id,'productVariantId',oi.product_variant_id,
    'skuSnapshot',oi.sku_snapshot,'productNameSnapshot',oi.product_name_snapshot,'variantNameSnapshot',oi.variant_name_snapshot,
    'quantity',oi.quantity,'unitPriceMinor',oi.unit_price_minor,'lineTotalMinor',oi.line_total_minor,
    'discountMinor',oi.discount_minor,'taxMinor',oi.tax_minor,'taxRateNameSnapshot',oi.tax_rate_name_snapshot,
    'taxRateBasisPoints',oi.tax_rate_basis_points,'notes',oi.notes)) FROM order_items oi
    WHERE oi.organization_id=NEW.organization_id AND oi.order_id=NEW.order_id),'[]')),
   'payments',json(COALESCE((SELECT json_group_array(json_object('id',p.id,'amountMinor',p.amount_minor,
    'method',p.method,'status',p.status,'paidAt',p.paid_at,'tenderedMinor',p.tendered_minor,
    'changeMinor',p.change_minor)) FROM order_payments p WHERE p.organization_id=NEW.organization_id AND p.order_id=NEW.order_id),'[]'))
  ),updated_at=NEW.created_at
 WHERE sync_outbox.event_type='invoice.issued' AND sync_outbox.aggregate_id=
  (SELECT id FROM customer_invoices WHERE organization_id=NEW.organization_id AND order_id=NEW.order_id);
END;

DROP TRIGGER commit_pos_checkout;
CREATE TRIGGER commit_pos_checkout AFTER INSERT ON order_checkout_requests BEGIN
 INSERT INTO order_payments(id,organization_id,order_id,amount_minor,method,status,paid_at,created_at,updated_at,tendered_minor,change_minor)
 SELECT json_extract(p.value,'$.id'),NEW.organization_id,NEW.order_id,
  CAST(json_extract(p.value,'$.amountMinor') AS INTEGER),json_extract(p.value,'$.method'),'paid',NEW.created_at,NEW.created_at,NEW.created_at,
  CAST(json_extract(p.value,'$.tenderedMinor') AS INTEGER),
  CAST(json_extract(p.value,'$.tenderedMinor') AS INTEGER)-CAST(json_extract(p.value,'$.amountMinor') AS INTEGER)
 FROM json_each(NEW.payments_json) p;
 UPDATE orders SET status='finalized',payment_status='paid',finalized_at=NEW.created_at,updated_at=NEW.created_at
 WHERE organization_id=NEW.organization_id AND id=NEW.order_id AND status='draft';
 UPDATE sync_outbox SET payload=json_set(payload,'$.invoice',json((
  SELECT json_object('id',ci.id,'invoiceNumber',ci.invoice_number,'totalMinor',ci.total_minor,
   'issuedAt',ci.issued_at,'branchId',ci.branch_id)
  FROM customer_invoices ci WHERE ci.organization_id=NEW.organization_id AND ci.order_id=NEW.order_id
 ))) WHERE event_type='order.finalized' AND aggregate_id=NEW.order_id AND organization_id=NEW.organization_id;
 UPDATE sync_outbox SET sequence_no=(SELECT MAX(sequence_no)+1 FROM sync_outbox WHERE device_id=(SELECT device_id FROM orders WHERE id=NEW.order_id)),
  payload_version=2,payload=json_object(
   'contractVersion',2,'organizationId',NEW.organization_id,
   'branchId',(SELECT branch_id FROM orders WHERE id=NEW.order_id),
   'deviceId',(SELECT device_id FROM orders WHERE id=NEW.order_id),'sourceTransactionId',NEW.order_id,
   'invoiceId',(SELECT id FROM customer_invoices WHERE organization_id=NEW.organization_id AND order_id=NEW.order_id),
   'invoiceNumber',(SELECT invoice_number FROM customer_invoices WHERE organization_id=NEW.organization_id AND order_id=NEW.order_id),
   'issuedAt',(SELECT issued_at FROM customer_invoices WHERE organization_id=NEW.organization_id AND order_id=NEW.order_id),
   'totalMinor',(SELECT total_minor FROM customer_invoices WHERE organization_id=NEW.organization_id AND order_id=NEW.order_id),
   'dependsOnEventId',(SELECT id FROM sync_outbox WHERE event_type='order.finalized' AND aggregate_id=NEW.order_id),
   'order',(SELECT json_object('id',o.id,'orderNumber',o.order_number,'orderType',o.order_type,'status',o.status,
    'customerId',o.customer_id,'customerNameSnapshot',o.customer_name_snapshot,'customerPhoneSnapshot',o.customer_phone_snapshot,
    'tableId',o.dining_table_id,'subtotalMinor',o.subtotal_minor,'discountMinor',o.discount_minor,
    'serviceChargeMinor',o.service_charge_minor,'taxMinor',o.tax_minor,'deliveryFeeMinor',o.delivery_fee_minor,
    'totalMinor',o.total_minor,'currencyCode',(SELECT currency_code FROM organizations WHERE id=o.organization_id))
    FROM orders o WHERE o.organization_id=NEW.organization_id AND o.id=NEW.order_id),
   'items',json(COALESCE((SELECT json_group_array(json_object('id',oi.id,'productVariantId',oi.product_variant_id,
    'skuSnapshot',oi.sku_snapshot,'productNameSnapshot',oi.product_name_snapshot,'variantNameSnapshot',oi.variant_name_snapshot,
    'quantity',oi.quantity,'unitPriceMinor',oi.unit_price_minor,'lineTotalMinor',oi.line_total_minor,
    'discountMinor',oi.discount_minor,'taxMinor',oi.tax_minor,'taxRateNameSnapshot',oi.tax_rate_name_snapshot,
    'taxRateBasisPoints',oi.tax_rate_basis_points,'notes',oi.notes)) FROM order_items oi
    WHERE oi.organization_id=NEW.organization_id AND oi.order_id=NEW.order_id),'[]')),
   'payments',json(COALESCE((SELECT json_group_array(json_object('id',p.id,'amountMinor',p.amount_minor,
    'method',p.method,'status',p.status,'paidAt',p.paid_at,'tenderedMinor',p.tendered_minor,
    'changeMinor',p.change_minor)) FROM order_payments p WHERE p.organization_id=NEW.organization_id AND p.order_id=NEW.order_id),'[]'))
  ),updated_at=NEW.created_at
 WHERE event_type='invoice.issued' AND aggregate_id=(SELECT id FROM customer_invoices WHERE organization_id=NEW.organization_id AND order_id=NEW.order_id);
END;
