-- Upgrade locally writable customer, ingredient, recipe, unit-conversion,
-- draft-order and order-completion operations. Existing outbox rows are never
-- updated; only events inserted after this migration are shaped into v2.
ALTER TABLE ingredients ADD COLUMN last_changed_by TEXT;
ALTER TABLE ingredients ADD COLUMN last_changed_device_id TEXT;
ALTER TABLE ingredients ADD COLUMN last_changed_operation TEXT;

DROP TRIGGER sync_ingredient_create;
DROP TRIGGER sync_ingredient_update;
CREATE TRIGGER sync_ingredient_create AFTER INSERT ON ingredients
WHEN NEW.last_changed_by IS NOT NULL AND NEW.last_changed_device_id IS NOT NULL
BEGIN
 INSERT INTO sync_outbox(id,organization_id,device_id,aggregate_type,aggregate_id,sequence_no,event_type,payload,occurred_at,created_at,updated_at,payload_version)
 SELECT lower(hex(randomblob(16))),NEW.organization_id,d.id,'ingredient',NEW.id,
  COALESCE((SELECT MAX(sequence_no)+1 FROM sync_outbox WHERE device_id=d.id),1),'ingredient.created',
  json_object('ingredientId',NEW.id),NEW.created_at,NEW.created_at,NEW.created_at,1
 FROM devices d WHERE d.id=NEW.last_changed_device_id AND d.organization_id=NEW.organization_id AND d.status='active';
END;
CREATE TRIGGER sync_ingredient_update AFTER UPDATE ON ingredients
WHEN NEW.last_changed_by IS NOT NULL AND NEW.last_changed_device_id IS NOT NULL
BEGIN
 INSERT INTO sync_outbox(id,organization_id,device_id,aggregate_type,aggregate_id,sequence_no,event_type,payload,occurred_at,created_at,updated_at,payload_version)
 SELECT lower(hex(randomblob(16))),NEW.organization_id,d.id,'ingredient',NEW.id,
  COALESCE((SELECT MAX(sequence_no)+1 FROM sync_outbox WHERE device_id=d.id),1),'ingredient.updated',
  json_object('ingredientId',NEW.id),NEW.updated_at,NEW.updated_at,NEW.updated_at,1
 FROM devices d WHERE d.id=NEW.last_changed_device_id AND d.organization_id=NEW.organization_id AND d.status='active';
END;

DROP TRIGGER sync_recipe_create;
DROP TRIGGER sync_recipe_item_create;
DROP TRIGGER commit_recipe_version_write;
CREATE TRIGGER commit_recipe_version_write AFTER INSERT ON recipe_version_write_requests BEGIN
 INSERT INTO recipes(id,organization_id,product_variant_id,version,yield_quantity,effective_at,created_at,updated_at,yield_quantity_scaled,status)
 VALUES(json_extract(NEW.payload_json,'$.recipeId'),json_extract(NEW.payload_json,'$.organizationId'),json_extract(NEW.payload_json,'$.variantId'),
  (SELECT COALESCE(MAX(version),0)+1 FROM recipes WHERE organization_id=json_extract(NEW.payload_json,'$.organizationId') AND product_variant_id=json_extract(NEW.payload_json,'$.variantId')),
  '1',NEW.created_at,NEW.created_at,NEW.created_at,1000000,'active');
 INSERT INTO recipe_items(id,organization_id,recipe_id,ingredient_id,quantity_scaled,created_at,updated_at)
 SELECT json_extract(j.value,'$.id'),json_extract(NEW.payload_json,'$.organizationId'),json_extract(NEW.payload_json,'$.recipeId'),json_extract(j.value,'$.ingredientId'),CAST(json_extract(j.value,'$.quantityScaled') AS INTEGER),NEW.created_at,NEW.created_at
 FROM json_each(NEW.payload_json,'$.items') j;
 INSERT INTO sync_outbox(id,organization_id,device_id,aggregate_type,aggregate_id,sequence_no,event_type,payload,occurred_at,created_at,updated_at,payload_version)
 SELECT json_extract(NEW.payload_json,'$.outboxId'),json_extract(NEW.payload_json,'$.organizationId'),json_extract(NEW.payload_json,'$.deviceId'),
  'recipe',json_extract(NEW.payload_json,'$.recipeId'),COALESCE((SELECT MAX(sequence_no)+1 FROM sync_outbox WHERE device_id=json_extract(NEW.payload_json,'$.deviceId')),1),
  'recipe.version.created',json_object('recipeId',json_extract(NEW.payload_json,'$.recipeId')),NEW.created_at,NEW.created_at,NEW.created_at,1;
 DELETE FROM recipe_version_write_requests WHERE id=NEW.id;
END;

DROP TRIGGER commit_unit_conversion_write;
CREATE TRIGGER commit_unit_conversion_write AFTER INSERT ON unit_conversion_write_requests BEGIN
 INSERT INTO unit_conversions(id,organization_id,from_unit_id,to_unit_id,factor,created_at,updated_at,factor_scaled)
 VALUES(json_extract(NEW.payload_json,'$.id'),json_extract(NEW.payload_json,'$.organizationId'),json_extract(NEW.payload_json,'$.fromUnitId'),json_extract(NEW.payload_json,'$.toUnitId'),json_extract(NEW.payload_json,'$.factorText'),NEW.created_at,NEW.created_at,CAST(json_extract(NEW.payload_json,'$.factorScaled') AS INTEGER))
 ON CONFLICT(organization_id,from_unit_id,to_unit_id) DO UPDATE SET factor=excluded.factor,factor_scaled=excluded.factor_scaled,updated_at=excluded.updated_at;
 INSERT INTO unit_conversions(id,organization_id,from_unit_id,to_unit_id,factor,created_at,updated_at,factor_scaled)
 VALUES(json_extract(NEW.payload_json,'$.reverseId'),json_extract(NEW.payload_json,'$.organizationId'),json_extract(NEW.payload_json,'$.toUnitId'),json_extract(NEW.payload_json,'$.fromUnitId'),json_extract(NEW.payload_json,'$.reverseText'),NEW.created_at,NEW.created_at,CAST(json_extract(NEW.payload_json,'$.reverseScaled') AS INTEGER))
 ON CONFLICT(organization_id,from_unit_id,to_unit_id) DO UPDATE SET factor=excluded.factor,factor_scaled=excluded.factor_scaled,updated_at=excluded.updated_at;
 INSERT INTO sync_outbox(id,organization_id,device_id,aggregate_type,aggregate_id,sequence_no,event_type,payload,occurred_at,created_at,updated_at,payload_version)
 SELECT json_extract(NEW.payload_json,'$.outboxId'),json_extract(NEW.payload_json,'$.organizationId'),d.id,'unit_conversion',
  json_extract(NEW.payload_json,'$.id'),
  COALESCE((SELECT MAX(sequence_no)+1 FROM sync_outbox WHERE device_id=d.id),1),'unit_conversion.updated',NEW.payload_json,NEW.created_at,NEW.created_at,NEW.created_at,1
 FROM devices d WHERE d.id=json_extract(NEW.payload_json,'$.deviceId') AND d.organization_id=json_extract(NEW.payload_json,'$.organizationId') AND d.status='active';
 DELETE FROM unit_conversion_write_requests WHERE id=NEW.id;
END;

CREATE TRIGGER sync_core_event_result_v2 AFTER INSERT ON sync_outbox
WHEN NEW.event_type IN ('customer.create','customer.update','ingredient.created','ingredient.updated','recipe.version.created','unit_conversion.updated','order.draft.saved','order.completed')
BEGIN
 INSERT INTO audit_logs(id,organization_id,actor_user_id,action,entity_type,entity_id,detail,occurred_at,created_at,updated_at)
 SELECT NEW.id,NEW.organization_id,
  CASE WHEN NEW.event_type LIKE 'ingredient.%' THEN (SELECT last_changed_by FROM ingredients WHERE id=NEW.aggregate_id)
   WHEN NEW.event_type='recipe.version.created' THEN json_extract(NEW.payload,'$.actorUserId')
   WHEN NEW.event_type='unit_conversion.updated' THEN json_extract(NEW.payload,'$.actorUserId')
   WHEN NEW.event_type LIKE 'customer.%' THEN json_extract(NEW.payload,'$.userId')
   WHEN NEW.event_type='order.draft.saved' THEN (SELECT created_by FROM orders WHERE id=NEW.aggregate_id)
   ELSE (SELECT last_actor_user_id FROM orders WHERE id=NEW.aggregate_id) END,
  'sync.source.'||NEW.event_type,NEW.aggregate_type,NEW.aggregate_id,'{}',NEW.occurred_at,NEW.occurred_at,NEW.occurred_at;

 UPDATE sync_outbox SET payload_version=2,payload=CASE
 WHEN NEW.event_type IN ('customer.create','customer.update') THEN json_object(
  'contractVersion',2,'organizationId',NEW.organization_id,'branchId',(SELECT branch_id FROM devices WHERE id=NEW.device_id),'deviceId',NEW.device_id,
  'sourceTransactionId',NEW.aggregate_id,'eventId',NEW.id,'idempotencyKey',COALESCE(NEW.idempotency_key,NEW.id),'occurredAt',NEW.occurred_at,
  'entityType','customer','entityId',NEW.aggregate_id,'operation',CASE WHEN NEW.event_type='customer.create' THEN 'created' ELSE 'updated' END,
  'actorUserId',json_extract(NEW.payload,'$.userId'),'auditId',NEW.id,'dependsOnEventIds',json('[]'),
  'snapshot',json((SELECT json_object('id',id,'code',code,'name',name,'phone',phone,'email',email,'createdAt',created_at,'updatedAt',updated_at) FROM customers WHERE organization_id=NEW.organization_id AND id=NEW.aggregate_id)))
 WHEN NEW.event_type IN ('ingredient.created','ingredient.updated') THEN json_object(
  'contractVersion',2,'organizationId',NEW.organization_id,'branchId',(SELECT branch_id FROM devices WHERE id=NEW.device_id),'deviceId',NEW.device_id,
  'sourceTransactionId',NEW.aggregate_id,'eventId',NEW.id,'idempotencyKey',COALESCE(NEW.idempotency_key,NEW.id),'occurredAt',NEW.occurred_at,
  'entityType','ingredient','entityId',NEW.aggregate_id,'operation',CASE WHEN NEW.event_type='ingredient.created' THEN 'created' ELSE COALESCE((SELECT last_changed_operation FROM ingredients WHERE id=NEW.aggregate_id),'updated') END,
  'actorUserId',(SELECT last_changed_by FROM ingredients WHERE id=NEW.aggregate_id),'auditId',NEW.id,'dependsOnEventIds',json('[]'),
  'snapshot',json((SELECT json_object('id',i.id,'code',i.code,'name',i.name,'baseUnitId',i.base_unit_id,'purchaseUnitId',i.purchase_unit_id,'description',i.description,'minimumStockScaled',i.minimum_stock_scaled,'reorderLevelScaled',i.reorder_level_scaled,'active',json(CASE WHEN i.is_active=1 THEN 'true' ELSE 'false' END),'createdAt',i.created_at,'updatedAt',i.updated_at) FROM ingredients i WHERE i.organization_id=NEW.organization_id AND i.id=NEW.aggregate_id)))
 WHEN NEW.event_type='recipe.version.created' THEN json_object(
  'contractVersion',2,'organizationId',NEW.organization_id,'branchId',(SELECT branch_id FROM devices WHERE id=NEW.device_id),'deviceId',NEW.device_id,
  'sourceTransactionId',NEW.aggregate_id,'eventId',NEW.id,'idempotencyKey',COALESCE(NEW.idempotency_key,NEW.id),'occurredAt',NEW.occurred_at,
  'entityType','recipe','entityId',NEW.aggregate_id,'operation','version_created','actorUserId',(SELECT json_extract(payload_json,'$.actorUserId') FROM recipe_version_write_requests WHERE json_extract(payload_json,'$.recipeId')=NEW.aggregate_id),'auditId',NEW.id,
  'dependsOnEventIds',json(COALESCE((SELECT json_group_array(DISTINCT e.id) FROM sync_outbox e WHERE e.payload_version=2 AND e.event_type IN ('ingredient.created','ingredient.updated') AND e.aggregate_id IN (SELECT ingredient_id FROM recipe_items WHERE recipe_id=NEW.aggregate_id) AND e.sequence_no<NEW.sequence_no),'[]')),
  'snapshot',json((SELECT json_object('id',r.id,'productVariantId',r.product_variant_id,'version',r.version,'status',r.status,'yieldQuantityScaled',r.yield_quantity_scaled,'effectiveAt',r.effective_at,'items',json(COALESCE((SELECT json_group_array(json_object('id',ri.id,'ingredientId',ri.ingredient_id,'baseUnitId',i.base_unit_id,'quantityScaled',ri.quantity_scaled)) FROM recipe_items ri JOIN ingredients i ON i.organization_id=ri.organization_id AND i.id=ri.ingredient_id WHERE ri.organization_id=r.organization_id AND ri.recipe_id=r.id),'[]'))) FROM recipes r WHERE r.organization_id=NEW.organization_id AND r.id=NEW.aggregate_id)))
 WHEN NEW.event_type='unit_conversion.updated' THEN json_object(
  'contractVersion',2,'organizationId',NEW.organization_id,'branchId',(SELECT branch_id FROM devices WHERE id=NEW.device_id),'deviceId',NEW.device_id,
  'sourceTransactionId',json_extract(NEW.payload,'$.id'),'eventId',NEW.id,'idempotencyKey',COALESCE(NEW.idempotency_key,NEW.id),'occurredAt',NEW.occurred_at,
  'entityType','unit_conversion','entityId',json_extract(NEW.payload,'$.id'),'operation','updated','actorUserId',json_extract(NEW.payload,'$.actorUserId'),'auditId',NEW.id,'dependsOnEventIds',json('[]'),
  'snapshot',json((SELECT json_object('conversions',json_group_array(json_object('id',uc.id,'fromUnitId',uc.from_unit_id,'toUnitId',uc.to_unit_id,'factorScaled',uc.factor_scaled))) FROM unit_conversions uc WHERE uc.organization_id=NEW.organization_id AND ((uc.from_unit_id=json_extract(NEW.payload,'$.fromUnitId') AND uc.to_unit_id=json_extract(NEW.payload,'$.toUnitId')) OR (uc.from_unit_id=json_extract(NEW.payload,'$.toUnitId') AND uc.to_unit_id=json_extract(NEW.payload,'$.fromUnitId'))))))
 WHEN NEW.event_type='order.draft.saved' THEN json_object(
  'contractVersion',2,'organizationId',NEW.organization_id,'branchId',(SELECT branch_id FROM orders WHERE id=NEW.aggregate_id),'deviceId',NEW.device_id,'sourceTransactionId',NEW.aggregate_id,
  'eventId',NEW.id,'idempotencyKey',COALESCE(NEW.idempotency_key,NEW.id),'occurredAt',NEW.occurred_at,'orderId',NEW.aggregate_id,'orderNumber',(SELECT order_number FROM orders WHERE id=NEW.aggregate_id),
  'operation',COALESCE(json_extract(NEW.payload,'$.operation'),'updated'),'status','draft','actorUserId',COALESCE(json_extract(NEW.payload,'$.userId'),(SELECT created_by FROM orders WHERE id=NEW.aggregate_id)),'auditId',NEW.id,
  'dependsOnEventIds',json(COALESCE((SELECT json_group_array(e.id) FROM sync_outbox e WHERE e.id<>NEW.id AND e.aggregate_id=NEW.aggregate_id AND e.event_type='order.draft.saved' AND e.payload_version=2),'[]')),
  'snapshot',json_object(
   'id',NEW.aggregate_id,'orderNumber',(SELECT order_number FROM orders WHERE id=NEW.aggregate_id),'orderType',(SELECT order_type FROM orders WHERE id=NEW.aggregate_id),
   'status',(SELECT status FROM orders WHERE id=NEW.aggregate_id),'customerId',(SELECT customer_id FROM orders WHERE id=NEW.aggregate_id),
   'tableId',(SELECT dining_table_id FROM orders WHERE id=NEW.aggregate_id),'stockLocationId',(SELECT stock_location_id FROM orders WHERE id=NEW.aggregate_id),
   'subtotalMinor',(SELECT subtotal_minor FROM orders WHERE id=NEW.aggregate_id),'discountMinor',(SELECT discount_minor FROM orders WHERE id=NEW.aggregate_id),
   'taxMinor',(SELECT tax_minor FROM orders WHERE id=NEW.aggregate_id),'deliveryFeeMinor',(SELECT delivery_fee_minor FROM orders WHERE id=NEW.aggregate_id),
   'totalMinor',(SELECT total_minor FROM orders WHERE id=NEW.aggregate_id),'customerNameSnapshot',(SELECT customer_name_snapshot FROM orders WHERE id=NEW.aggregate_id),
   'customerPhoneSnapshot',(SELECT customer_phone_snapshot FROM orders WHERE id=NEW.aggregate_id),'deliveryAddressSnapshot',(SELECT delivery_address_snapshot FROM orders WHERE id=NEW.aggregate_id),
   'items',json(COALESCE((SELECT json_group_array(json_object(
    'id',oi.id,'productVariantId',oi.product_variant_id,'productNameSnapshot',oi.product_name_snapshot,'variantNameSnapshot',oi.variant_name_snapshot,
    'quantity',oi.quantity,'unitPriceMinor',oi.unit_price_minor,'lineTotalMinor',oi.line_total_minor,'discountMinor',oi.discount_minor,
    'taxMinor',oi.tax_minor,'notes',oi.notes,'modifiers',json(COALESCE((SELECT json_group_array(json_object('id',m.id,'nameSnapshot',m.name_snapshot,'priceDeltaMinor',m.price_delta_minor))
     FROM order_item_modifiers m WHERE m.order_item_id=oi.id),'[]'))
   )) FROM order_items oi WHERE oi.organization_id=NEW.organization_id AND oi.order_id=NEW.aggregate_id),'[]'))
  ))
 WHEN NEW.event_type='order.completed' THEN json_object(
  'contractVersion',2,'organizationId',NEW.organization_id,'branchId',(SELECT branch_id FROM orders WHERE id=NEW.aggregate_id),'deviceId',NEW.device_id,
  'sourceTransactionId',NEW.aggregate_id,'eventId',NEW.id,'idempotencyKey',COALESCE(NEW.idempotency_key,NEW.id),'occurredAt',NEW.occurred_at,
  'orderId',NEW.aggregate_id,'orderNumber',(SELECT order_number FROM orders WHERE id=NEW.aggregate_id),'previousStatus','finalized','status','completed',
  'actorUserId',(SELECT last_actor_user_id FROM orders WHERE id=NEW.aggregate_id),'auditId',NEW.id,
  'dependsOnEventId',(SELECT id FROM sync_outbox WHERE id<>NEW.id AND event_type='order.finalized' AND aggregate_id=NEW.aggregate_id ORDER BY sequence_no DESC LIMIT 1))
 END,updated_at=NEW.created_at WHERE id=NEW.id;

 SELECT CASE WHEN (SELECT payload_version FROM sync_outbox WHERE id=NEW.id)<>2 OR json_extract((SELECT payload FROM sync_outbox WHERE id=NEW.id),'$.contractVersion')<>2
  THEN RAISE(ABORT,'CORE_EVENT_V2_INVALID') END;
END;

-- Preserve the transfer committed-result enrichment installed by migration 018.
-- It runs before the core v2 result shaper and leaves the core event input intact.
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

