-- Additive SQLite migration: tracks the last applied authoritative cloud configuration version
-- per (organization_id, device_id) without modifying or colliding with cloud system_settings.
CREATE TABLE IF NOT EXISTS config_sync_state (
  organization_id TEXT NOT NULL,
  branch_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  config_version TEXT NOT NULL,
  synced_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (organization_id, device_id),
  FOREIGN KEY (organization_id, branch_id) REFERENCES branches(organization_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (device_id) REFERENCES devices(id) ON DELETE RESTRICT
);
