-- Enforce append-only stock_movements on UPDATE.
-- DELETE immutability is already enforced by prevent_stock_movement_delete in 001_core.sql.
-- Allows only the existing one-time post-insert tagging of transfer_operation_ref
-- from NULL on transfer_dispatch/transfer_receipt rows by tag_transfer_stock_movement.
-- Corrections must continue using reversal or adjustment movements.
CREATE TRIGGER prevent_stock_movement_update
BEFORE UPDATE ON stock_movements
WHEN NOT (
  OLD.transfer_operation_ref IS NULL
  AND NEW.transfer_operation_ref IS NOT NULL
  AND OLD.source_type IN ('transfer_dispatch', 'transfer_receipt')
  AND NEW.id IS OLD.id
  AND NEW.organization_id IS OLD.organization_id
  AND NEW.location_id IS OLD.location_id
  AND NEW.ingredient_id IS OLD.ingredient_id
  AND NEW.quantity_delta_scaled IS OLD.quantity_delta_scaled
  AND NEW.unit_cost_scaled IS OLD.unit_cost_scaled
  AND NEW.source_type IS OLD.source_type
  AND NEW.source_id IS OLD.source_id
  AND NEW.occurred_at IS OLD.occurred_at
  AND NEW.reversal_of_id IS OLD.reversal_of_id
  AND NEW.created_at IS OLD.created_at
  AND NEW.updated_at IS OLD.updated_at
)
BEGIN
  SELECT RAISE(ABORT, 'Stock movements are immutable; post a reversal or adjustment');
END;
