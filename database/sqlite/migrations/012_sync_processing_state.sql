-- Receipt and canonical cloud application are separate states. The local outbox
-- remains durable; cloud_status is advanced only from server responses.
ALTER TABLE sync_outbox ADD COLUMN cloud_status TEXT NOT NULL DEFAULT 'pending_upload'
 CHECK(cloud_status IN ('pending_upload','received','validated','pending_application','applied','rejected','conflict','retryable_failure','permanently_failed'));
ALTER TABLE sync_outbox ADD COLUMN cloud_applied_at TEXT;
ALTER TABLE sync_outbox ADD COLUMN cloud_error TEXT;
UPDATE sync_outbox SET cloud_status='received' WHERE synced_at IS NOT NULL;
CREATE INDEX idx_sync_outbox_cloud_status ON sync_outbox(device_id,cloud_status,sequence_no);

ALTER TABLE sync_inbox ADD COLUMN processing_state TEXT NOT NULL DEFAULT 'received';
ALTER TABLE sync_inbox ADD COLUMN cloud_sequence INTEGER;
ALTER TABLE sync_inbox ADD COLUMN applied_at TEXT;
ALTER TABLE sync_inbox ADD COLUMN failure_code TEXT;
CREATE UNIQUE INDEX uq_local_sync_inbox_cloud_sequence ON sync_inbox(organization_id,cloud_sequence) WHERE cloud_sequence IS NOT NULL;

CREATE TABLE sync_download_state(
 organization_id TEXT NOT NULL,branch_id TEXT NOT NULL,device_id TEXT NOT NULL,
 cloud_cursor INTEGER NOT NULL DEFAULT 0 CHECK(cloud_cursor>=0),last_download_at TEXT,
 created_at TEXT NOT NULL,updated_at TEXT NOT NULL,PRIMARY KEY(organization_id,device_id),
 FOREIGN KEY(organization_id,branch_id) REFERENCES branches(organization_id,id) ON DELETE RESTRICT,
 FOREIGN KEY(device_id) REFERENCES devices(id) ON DELETE RESTRICT
);
CREATE TABLE provisioning_state(
 organization_id TEXT NOT NULL,branch_id TEXT NOT NULL,device_id TEXT NOT NULL,
 snapshot_version TEXT,schema_version INTEGER NOT NULL DEFAULT 1,installed_at TEXT,
 install_status TEXT NOT NULL DEFAULT 'not_installed' CHECK(install_status IN ('not_installed','staging','installed','failed')),
 last_error TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,
 PRIMARY KEY(organization_id,device_id),
 FOREIGN KEY(organization_id,branch_id) REFERENCES branches(organization_id,id) ON DELETE RESTRICT,
 FOREIGN KEY(device_id) REFERENCES devices(id) ON DELETE RESTRICT
);
CREATE TABLE provisioning_stage(
 organization_id TEXT NOT NULL,device_id TEXT NOT NULL,snapshot_version TEXT NOT NULL,
 record_type TEXT NOT NULL,record_id TEXT NOT NULL,payload TEXT NOT NULL,created_at TEXT NOT NULL,
 PRIMARY KEY(organization_id,device_id,snapshot_version,record_type,record_id),
 FOREIGN KEY(device_id) REFERENCES devices(id) ON DELETE RESTRICT
);
CREATE INDEX idx_provisioning_stage_session ON provisioning_stage(organization_id,device_id,snapshot_version);
