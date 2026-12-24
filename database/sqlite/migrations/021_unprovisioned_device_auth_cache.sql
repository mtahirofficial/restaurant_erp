-- An online login can be cached before the first branch snapshot is installed.
-- The cached grant is signature-checked against device_id; local device rows arrive with provisioning.
CREATE TABLE offline_auth_cache_v021 (
 device_id TEXT PRIMARY KEY,
 ciphertext TEXT NOT NULL,
 salt TEXT NOT NULL,
 iv TEXT NOT NULL,
 cached_at TEXT NOT NULL,
 expires_at TEXT NOT NULL,
 created_at TEXT NOT NULL,
 updated_at TEXT NOT NULL
);

INSERT INTO offline_auth_cache_v021
 (device_id,ciphertext,salt,iv,cached_at,expires_at,created_at,updated_at)
SELECT device_id,ciphertext,salt,iv,cached_at,expires_at,created_at,updated_at
FROM offline_auth_cache;

DROP TABLE offline_auth_cache;
ALTER TABLE offline_auth_cache_v021 RENAME TO offline_auth_cache;
CREATE INDEX ix_offline_auth_expiry ON offline_auth_cache(expires_at);
