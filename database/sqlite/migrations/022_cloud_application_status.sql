-- Retain the last cloud status check independently of upload attempts.
ALTER TABLE sync_outbox ADD COLUMN cloud_checked_at TEXT;
CREATE INDEX idx_sync_outbox_cloud_check ON sync_outbox(device_id,cloud_status,cloud_checked_at);
