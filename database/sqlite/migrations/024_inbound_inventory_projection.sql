-- A transaction-scoped marker prevents the local adjustment audit trigger from
-- creating a second audit record while an applied cloud snapshot is projected.
-- The reducer removes the marker before committing.
CREATE TABLE sync_projection_context (
  organization_id TEXT NOT NULL,
  aggregate_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  PRIMARY KEY (organization_id, aggregate_id, event_type)
);

DROP TRIGGER audit_inventory_adjustment;
CREATE TRIGGER audit_inventory_adjustment AFTER INSERT ON stock_adjustments
WHEN NOT EXISTS (
  SELECT 1 FROM sync_projection_context
  WHERE organization_id=NEW.organization_id AND aggregate_id=NEW.id
    AND event_type='inventory.adjustment'
)
BEGIN
  INSERT INTO audit_logs(id,organization_id,actor_user_id,action,entity_type,entity_id,detail,occurred_at,created_at,updated_at)
  VALUES(lower(hex(randomblob(16))),NEW.organization_id,NEW.created_by,'inventory.adjustment','stock_adjustment',NEW.id,json_object('reason',NEW.reason),NEW.created_at,NEW.created_at,NEW.created_at);
END;
