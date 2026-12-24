-- Capture pre-operation inventory state for exact, same-transaction v2 payloads.
CREATE TABLE inventory_operation_snapshots (
 request_id TEXT PRIMARY KEY,
 organization_id TEXT NOT NULL,
 location_id TEXT NOT NULL,
 ingredient_id TEXT NOT NULL,
 quantity_before_scaled INTEGER NOT NULL CHECK(quantity_before_scaled>=0),
 wac_before_scaled INTEGER NOT NULL CHECK(wac_before_scaled>=0),
 inventory_value_before_minor INTEGER NOT NULL CHECK(inventory_value_before_minor>=0),
 captured_at TEXT NOT NULL
);
ALTER TABLE inventory_operation_requests ADD COLUMN inventory_count_id TEXT;
ALTER TABLE inventory_operation_requests ADD COLUMN device_id TEXT REFERENCES devices(id) ON DELETE RESTRICT;
ALTER TABLE stock_adjustments ADD COLUMN inventory_count_id TEXT REFERENCES inventory_counts(id) ON DELETE RESTRICT;
ALTER TABLE inventory_count_finalize_requests ADD COLUMN device_id TEXT REFERENCES devices(id) ON DELETE RESTRICT;
CREATE TRIGGER snapshot_inventory_operation BEFORE INSERT ON inventory_operation_requests BEGIN
 INSERT INTO inventory_operation_snapshots(request_id,organization_id,location_id,ingredient_id,quantity_before_scaled,wac_before_scaled,inventory_value_before_minor,captured_at)
 VALUES(NEW.id,NEW.organization_id,NEW.location_id,NEW.ingredient_id,
  COALESCE((SELECT quantity_scaled FROM inventory_balances WHERE organization_id=NEW.organization_id AND location_id=NEW.location_id AND ingredient_id=NEW.ingredient_id),0),
  COALESCE((SELECT average_cost_scaled FROM inventory_costs WHERE organization_id=NEW.organization_id AND location_id=NEW.location_id AND ingredient_id=NEW.ingredient_id),0),
  COALESCE((SELECT inventory_value_minor FROM inventory_costs WHERE organization_id=NEW.organization_id AND location_id=NEW.location_id AND ingredient_id=NEW.ingredient_id),0),NEW.occurred_at);
END;
CREATE TRIGGER cleanup_inventory_operation_snapshot AFTER DELETE ON inventory_operation_requests BEGIN
 DELETE FROM inventory_operation_snapshots WHERE request_id=OLD.id;
END;

-- Ensure the original transaction can always create its local outbox event.
CREATE TRIGGER require_inventory_sync_device BEFORE INSERT ON inventory_operation_requests BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM stock_locations l JOIN devices d ON d.organization_id=l.organization_id AND d.branch_id=l.branch_id AND d.device_type='pos' AND d.status='active' WHERE l.organization_id=NEW.organization_id AND l.id=NEW.location_id AND d.id=COALESCE(NEW.device_id,(SELECT d2.id FROM devices d2 WHERE d2.organization_id=NEW.organization_id AND d2.branch_id=l.branch_id AND d2.device_type='pos' AND d2.status='active' ORDER BY d2.id LIMIT 1))) THEN RAISE(ABORT,'INVENTORY_SYNC_DEVICE_MISSING') END;
END;
CREATE TRIGGER require_count_sync_device BEFORE INSERT ON inventory_count_finalize_requests BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM inventory_counts c JOIN stock_locations l ON l.organization_id=c.organization_id AND l.id=c.location_id JOIN devices d ON d.organization_id=c.organization_id AND d.branch_id=l.branch_id AND d.device_type='pos' AND d.status='active' WHERE c.organization_id=NEW.organization_id AND c.id=NEW.count_id AND d.id=COALESCE(NEW.device_id,(SELECT d2.id FROM devices d2 WHERE d2.organization_id=c.organization_id AND d2.branch_id=l.branch_id AND d2.device_type='pos' AND d2.status='active' ORDER BY d2.id LIMIT 1))) THEN RAISE(ABORT,'INVENTORY_SYNC_DEVICE_MISSING') END;
END;

CREATE TRIGGER audit_inventory_adjustment AFTER INSERT ON stock_adjustments BEGIN
 INSERT INTO audit_logs(id,organization_id,actor_user_id,action,entity_type,entity_id,detail,occurred_at,created_at,updated_at)
 VALUES(lower(hex(randomblob(16))),NEW.organization_id,NEW.created_by,'inventory.adjustment','stock_adjustment',NEW.id,json_object('reason',NEW.reason),NEW.created_at,NEW.created_at,NEW.created_at);
END;
CREATE TRIGGER audit_inventory_wastage AFTER INSERT ON stock_wastage BEGIN
 INSERT INTO audit_logs(id,organization_id,actor_user_id,action,entity_type,entity_id,detail,occurred_at,created_at,updated_at)
 SELECT lower(hex(randomblob(16))),NEW.organization_id,r.user_id,'inventory.wastage','stock_wastage',NEW.id,json_object('reason',NEW.reason),NEW.created_at,NEW.created_at,NEW.created_at FROM inventory_operation_requests r WHERE r.id=NEW.id;
END;
CREATE TRIGGER audit_inventory_count_finalized AFTER UPDATE OF status ON inventory_counts
WHEN OLD.status='draft' AND NEW.status='finalized'
BEGIN
 INSERT INTO audit_logs(id,organization_id,actor_user_id,action,entity_type,entity_id,detail,occurred_at,created_at,updated_at)
 SELECT lower(hex(randomblob(16))),NEW.organization_id,r.user_id,'inventory_count.finalized','inventory_count',NEW.id,json_object('countNumber',NEW.count_number),NEW.completed_at,NEW.completed_at,NEW.completed_at FROM inventory_count_finalize_requests r WHERE r.organization_id=NEW.organization_id AND r.count_id=NEW.id;
END;

DROP TRIGGER commit_inventory_operation;
CREATE TRIGGER commit_inventory_operation AFTER INSERT ON inventory_operation_requests BEGIN
 INSERT INTO stock_adjustments(id,organization_id,location_id,adjustment_number,reason,status,created_by,created_at,updated_at,inventory_count_id)
 SELECT NEW.id,NEW.organization_id,NEW.location_id,'ADJ-'||substr(NEW.id,1,8),NEW.reason,'finalized',NEW.user_id,NEW.occurred_at,NEW.occurred_at,NEW.inventory_count_id WHERE NEW.operation='adjustment';
 INSERT INTO stock_adjustment_items(id,organization_id,stock_adjustment_id,ingredient_id,quantity_delta_scaled,unit_cost_scaled,created_at,updated_at)
 SELECT lower(hex(randomblob(16))),NEW.organization_id,NEW.id,NEW.ingredient_id,NEW.quantity_delta_scaled,
  CASE WHEN NEW.quantity_delta_scaled<0 THEN COALESCE((SELECT average_cost_scaled FROM inventory_costs WHERE organization_id=NEW.organization_id AND location_id=NEW.location_id AND ingredient_id=NEW.ingredient_id),0) ELSE NEW.unit_cost_scaled END,NEW.occurred_at,NEW.occurred_at WHERE NEW.operation='adjustment';
 INSERT INTO stock_wastage(id,organization_id,location_id,wastage_number,reason,status,created_at,updated_at)
 SELECT NEW.id,NEW.organization_id,NEW.location_id,'WST-'||substr(NEW.id,1,8),NEW.reason,'finalized',NEW.occurred_at,NEW.occurred_at WHERE NEW.operation='wastage';
 INSERT INTO stock_wastage_items(id,organization_id,stock_wastage_id,ingredient_id,quantity_scaled,unit_cost_scaled,created_at,updated_at)
 SELECT lower(hex(randomblob(16))),NEW.organization_id,NEW.id,NEW.ingredient_id,-NEW.quantity_delta_scaled,COALESCE((SELECT average_cost_scaled FROM inventory_costs WHERE organization_id=NEW.organization_id AND location_id=NEW.location_id AND ingredient_id=NEW.ingredient_id),0),NEW.occurred_at,NEW.occurred_at WHERE NEW.operation='wastage';
 INSERT INTO inventory_balances(id,organization_id,location_id,ingredient_id,quantity_scaled,updated_at)
 VALUES(lower(hex(randomblob(16))),NEW.organization_id,NEW.location_id,NEW.ingredient_id,0,NEW.occurred_at) ON CONFLICT(location_id,ingredient_id) DO NOTHING;
 INSERT INTO inventory_costs(id,organization_id,location_id,ingredient_id,quantity_scaled,average_cost_scaled,inventory_value_minor,updated_at)
 VALUES(lower(hex(randomblob(16))),NEW.organization_id,NEW.location_id,NEW.ingredient_id,0,0,0,NEW.occurred_at) ON CONFLICT(location_id,ingredient_id) DO NOTHING;
 UPDATE inventory_balances SET quantity_scaled=quantity_scaled+NEW.quantity_delta_scaled,updated_at=NEW.occurred_at WHERE organization_id=NEW.organization_id AND location_id=NEW.location_id AND ingredient_id=NEW.ingredient_id;
 UPDATE inventory_costs SET inventory_value_minor=CASE WHEN NEW.quantity_delta_scaled>0 THEN inventory_value_minor+((NEW.quantity_delta_scaled*NEW.unit_cost_scaled+500000000000)/1000000000000) ELSE MAX(0,inventory_value_minor-((abs(NEW.quantity_delta_scaled)*average_cost_scaled+500000000000)/1000000000000)) END,
  quantity_scaled=quantity_scaled+NEW.quantity_delta_scaled,
  average_cost_scaled=CASE WHEN quantity_scaled+NEW.quantity_delta_scaled=0 THEN 0 WHEN NEW.quantity_delta_scaled>0 THEN CAST((quantity_scaled*average_cost_scaled+NEW.quantity_delta_scaled*NEW.unit_cost_scaled+(quantity_scaled+NEW.quantity_delta_scaled)/2)/(quantity_scaled+NEW.quantity_delta_scaled) AS INTEGER) ELSE average_cost_scaled END,
  updated_at=NEW.occurred_at WHERE organization_id=NEW.organization_id AND location_id=NEW.location_id AND ingredient_id=NEW.ingredient_id;
 INSERT INTO stock_movements(id,organization_id,location_id,ingredient_id,quantity_delta_scaled,unit_cost_scaled,source_type,source_id,occurred_at,created_at,updated_at)
 SELECT lower(hex(randomblob(16))),NEW.organization_id,NEW.location_id,NEW.ingredient_id,NEW.quantity_delta_scaled,
  CASE WHEN NEW.operation='wastage' OR NEW.quantity_delta_scaled<0 THEN COALESCE((SELECT unit_cost_scaled FROM stock_adjustment_items WHERE stock_adjustment_id=NEW.id UNION ALL SELECT unit_cost_scaled FROM stock_wastage_items WHERE stock_wastage_id=NEW.id LIMIT 1),NEW.unit_cost_scaled) ELSE NEW.unit_cost_scaled END,
  NEW.operation,NEW.id,NEW.occurred_at,NEW.occurred_at,NEW.occurred_at;
 INSERT INTO sync_outbox(id,organization_id,device_id,aggregate_type,aggregate_id,sequence_no,event_type,payload,occurred_at,created_at,updated_at,payload_version)
 SELECT NEW.id,NEW.organization_id,d.id,'inventory_operation',NEW.id,COALESCE((SELECT MAX(sequence_no)+1 FROM sync_outbox WHERE device_id=d.id),1),'inventory.'||NEW.operation,
  json_object('contractVersion',2,'organizationId',NEW.organization_id,'branchId',d.branch_id,'deviceId',d.id,'sourceTransactionId',NEW.id,'eventId',NEW.id,'idempotencyKey',NEW.id,'occurredAt',NEW.occurred_at,'operationId',NEW.id,'operationType',NEW.operation,'stockLocationId',NEW.location_id,'ingredientId',NEW.ingredient_id,'baseUnitId',g.base_unit_id,'direction',CASE WHEN m.quantity_delta_scaled>0 THEN 'increase' ELSE 'decrease' END,'quantityBeforeScaled',s.quantity_before_scaled,'requestedQuantityDeltaScaled',NEW.quantity_delta_scaled,'quantityDeltaScaled',m.quantity_delta_scaled,'quantityAfterScaled',b.quantity_scaled,'quantityScaled',abs(m.quantity_delta_scaled),'unitCostScaled',m.unit_cost_scaled,'inventoryValueBeforeMinor',s.inventory_value_before_minor,'inventoryValueAfterMinor',c.inventory_value_minor,'inventoryValueChangeMinor',c.inventory_value_minor-s.inventory_value_before_minor,'wacBeforeScaled',s.wac_before_scaled,'wacAfterScaled',c.average_cost_scaled,'movementId',m.id,'reason',NEW.reason,'notes',NEW.notes,'actorUserId',NEW.user_id,'auditId',a.id,'dependsOnEventId',NULL),
  NEW.occurred_at,NEW.occurred_at,NEW.occurred_at,2
 FROM devices d JOIN inventory_operation_snapshots s ON s.request_id=NEW.id JOIN stock_movements m ON m.source_id=NEW.id AND m.source_type=NEW.operation JOIN inventory_balances b ON b.organization_id=NEW.organization_id AND b.location_id=NEW.location_id AND b.ingredient_id=NEW.ingredient_id JOIN inventory_costs c ON c.organization_id=NEW.organization_id AND c.location_id=NEW.location_id AND c.ingredient_id=NEW.ingredient_id JOIN ingredients g ON g.organization_id=NEW.organization_id AND g.id=NEW.ingredient_id JOIN audit_logs a ON a.entity_id=NEW.id AND a.action='inventory.'||NEW.operation
 WHERE d.id=COALESCE(NEW.device_id,(SELECT d2.id FROM devices d2 JOIN stock_locations l2 ON l2.organization_id=d2.organization_id AND l2.branch_id=d2.branch_id WHERE d2.organization_id=NEW.organization_id AND l2.id=NEW.location_id AND d2.device_type='pos' AND d2.status='active' ORDER BY d2.id LIMIT 1)) AND d.organization_id=NEW.organization_id AND d.branch_id=(SELECT branch_id FROM stock_locations WHERE organization_id=NEW.organization_id AND id=NEW.location_id) AND d.device_type='pos' AND d.status='active' LIMIT 1;
 DELETE FROM inventory_operation_requests WHERE id=NEW.id;
END;

DROP TRIGGER commit_inventory_count_finalize;
CREATE TRIGGER commit_inventory_count_finalize AFTER INSERT ON inventory_count_finalize_requests BEGIN
 INSERT INTO inventory_operation_requests(id,organization_id,location_id,user_id,operation,ingredient_id,quantity_delta_scaled,unit_cost_scaled,reason,notes,occurred_at,inventory_count_id,device_id)
 SELECT lower(hex(randomblob(16))),c.organization_id,c.location_id,NEW.user_id,'adjustment',ci.ingredient_id,ci.counted_quantity_scaled-ci.expected_quantity_scaled,
  COALESCE((SELECT average_cost_scaled FROM inventory_costs WHERE organization_id=ci.organization_id AND location_id=c.location_id AND ingredient_id=ci.ingredient_id),0),
  'Physical stock count','Count '||c.count_number,NEW.occurred_at,c.id,COALESCE(NEW.device_id,(SELECT d2.id FROM devices d2 JOIN stock_locations l2 ON l2.organization_id=d2.organization_id AND l2.branch_id=d2.branch_id WHERE d2.organization_id=c.organization_id AND l2.id=c.location_id AND d2.device_type='pos' AND d2.status='active' ORDER BY d2.id LIMIT 1)) FROM inventory_counts c JOIN inventory_count_items ci ON ci.organization_id=c.organization_id AND ci.inventory_count_id=c.id WHERE c.organization_id=NEW.organization_id AND c.id=NEW.count_id AND ci.counted_quantity_scaled<>ci.expected_quantity_scaled;
 UPDATE inventory_counts SET status='finalized',completed_at=NEW.occurred_at,updated_at=NEW.occurred_at WHERE organization_id=NEW.organization_id AND id=NEW.count_id;
 INSERT INTO sync_outbox(id,organization_id,device_id,aggregate_type,aggregate_id,sequence_no,event_type,payload,occurred_at,created_at,updated_at,payload_version)
 SELECT c.id,c.organization_id,d.id,'inventory_count',c.id,COALESCE((SELECT MAX(sequence_no)+1 FROM sync_outbox WHERE device_id=d.id),1),'inventory_count.finalized',
  json_object('contractVersion',2,'organizationId',c.organization_id,'branchId',d.branch_id,'deviceId',d.id,'sourceTransactionId',c.id,'eventId',c.id,'idempotencyKey',c.id,'occurredAt',NEW.occurred_at,'countId',c.id,'countNumber',c.count_number,'stockLocationId',c.location_id,'status',c.status,'startedAt',c.started_at,'finalizedAt',c.completed_at,'finalizedBy',NEW.user_id,'auditId',a.id,'dependsOnEventId',NULL,'lines',json((SELECT json_group_array(json_object('countLineId',ci.id,'ingredientId',ci.ingredient_id,'baseUnitId',g.base_unit_id,'systemQuantityScaled',ci.expected_quantity_scaled,'countedQuantityScaled',ci.counted_quantity_scaled,'varianceScaled',ci.counted_quantity_scaled-ci.expected_quantity_scaled,'movementId',m.id,'movementUnitCostScaled',m.unit_cost_scaled,'inventoryValueChangeMinor',CASE WHEN m.id IS NULL THEN 0 WHEN m.quantity_delta_scaled<0 THEN -CAST((abs(m.quantity_delta_scaled)*m.unit_cost_scaled+500000000000)/1000000000000 AS INTEGER) ELSE CAST((m.quantity_delta_scaled*m.unit_cost_scaled+500000000000)/1000000000000 AS INTEGER) END,'quantityAfterScaled',COALESCE(b.quantity_scaled,0),'wacAfterScaled',COALESCE(ic.average_cost_scaled,0),'inventoryValueAfterMinor',COALESCE(ic.inventory_value_minor,0))) FROM inventory_count_items ci JOIN ingredients g ON g.organization_id=ci.organization_id AND g.id=ci.ingredient_id LEFT JOIN stock_adjustments sa ON sa.inventory_count_id=c.id LEFT JOIN stock_movements m ON m.source_type='adjustment' AND m.source_id=sa.id AND m.ingredient_id=ci.ingredient_id LEFT JOIN inventory_balances b ON b.organization_id=c.organization_id AND b.location_id=c.location_id AND b.ingredient_id=ci.ingredient_id LEFT JOIN inventory_costs ic ON ic.organization_id=c.organization_id AND ic.location_id=c.location_id AND ic.ingredient_id=ci.ingredient_id WHERE ci.inventory_count_id=c.id)),'movementReferences',json((SELECT json_group_array(json_object('movementId',m.id,'stockLocationId',m.location_id,'ingredientId',m.ingredient_id,'quantityDeltaScaled',m.quantity_delta_scaled,'unitCostScaled',m.unit_cost_scaled,'sourceType','adjustment','sourceId',m.source_id,'occurredAt',m.occurred_at)) FROM stock_adjustments sa JOIN stock_movements m ON m.source_type='adjustment' AND m.source_id=sa.id WHERE sa.inventory_count_id=c.id))),
  NEW.occurred_at,NEW.occurred_at,NEW.occurred_at,2
 FROM inventory_counts c JOIN stock_locations l ON l.organization_id=c.organization_id AND l.id=c.location_id JOIN devices d ON d.id=COALESCE(NEW.device_id,(SELECT d2.id FROM devices d2 WHERE d2.organization_id=c.organization_id AND d2.branch_id=l.branch_id AND d2.status='active' AND d2.device_type='pos' ORDER BY d2.id LIMIT 1)) AND d.organization_id=c.organization_id AND d.branch_id=l.branch_id AND d.status='active' AND d.device_type='pos' JOIN audit_logs a ON a.organization_id=c.organization_id AND a.entity_id=c.id AND a.action='inventory_count.finalized' WHERE c.organization_id=NEW.organization_id AND c.id=NEW.count_id LIMIT 1;
 DELETE FROM inventory_count_finalize_requests WHERE id=NEW.id;
END;

