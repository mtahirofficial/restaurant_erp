-- Additive migration: allow Web/cloud-origin sync events to be published directly
-- into sync_events and sync_applied_changes without requiring a Desktop device row.
-- Existing Desktop-origin rows keep their NOT NULL device_id and sync_inbox links.
ALTER TABLE sync_events
  MODIFY device_id CHAR(36) NULL;
