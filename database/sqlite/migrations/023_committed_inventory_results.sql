-- Capture the actual post-operation balances while the producer transaction still
-- owns the writes. Existing outbox rows are deliberately left untouched.
CREATE TRIGGER capture_committed_inventory_results
AFTER UPDATE OF payload ON sync_outbox
WHEN OLD.payload_version <> 2 AND NEW.payload_version = 2
 AND NEW.event_type IN ('order.finalized','order.voided','purchase.received')
BEGIN
 UPDATE sync_outbox SET payload=json_set(NEW.payload,'$.inventoryResults',json(COALESCE((
  SELECT json_group_array(json_object(
   'movementId',m.id,'stockLocationId',m.location_id,'ingredientId',m.ingredient_id,
   'quantityAfterScaled',b.quantity_scaled,'wacAfterScaled',c.average_cost_scaled,
   'inventoryValueAfterMinor',c.inventory_value_minor))
  FROM stock_movements m
  JOIN inventory_balances b ON b.organization_id=m.organization_id
   AND b.location_id=m.location_id AND b.ingredient_id=m.ingredient_id
  JOIN inventory_costs c ON c.organization_id=m.organization_id
   AND c.location_id=m.location_id AND c.ingredient_id=m.ingredient_id
  WHERE m.organization_id=NEW.organization_id AND m.source_id=NEW.aggregate_id
   AND m.source_type=CASE NEW.event_type WHEN 'order.finalized' THEN 'sale'
    WHEN 'order.voided' THEN 'sale_reversal' ELSE 'purchase_receipt' END
 ),'[]'))) WHERE id=NEW.id;
END;
