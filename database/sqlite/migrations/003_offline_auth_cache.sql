-- Sensitive authorization material is AES-GCM ciphertext; never store passwords or bearer tokens.
CREATE TABLE offline_auth_cache (
 device_id TEXT PRIMARY KEY,
 ciphertext TEXT NOT NULL,
 salt TEXT NOT NULL,
 iv TEXT NOT NULL,
 cached_at TEXT NOT NULL,
 expires_at TEXT NOT NULL,
 created_at TEXT NOT NULL,
 updated_at TEXT NOT NULL,
 FOREIGN KEY(device_id) REFERENCES devices(id) ON DELETE CASCADE
);
CREATE INDEX ix_offline_auth_expiry ON offline_auth_cache(expires_at);
