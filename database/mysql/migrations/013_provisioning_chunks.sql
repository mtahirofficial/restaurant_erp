CREATE TABLE sync_provisioning_snapshots (
 snapshot_id CHAR(36) NOT NULL PRIMARY KEY,
 organization_id CHAR(36) NOT NULL,
 branch_id CHAR(36) NOT NULL,
 device_id CHAR(36) NOT NULL,
 snapshot_version VARCHAR(64) NOT NULL,
 schema_version INTEGER NOT NULL,
 sync_cursor BIGINT NOT NULL,
 snapshot_digest CHAR(64) NOT NULL,
 chunk_count INTEGER NOT NULL,
 total_bytes BIGINT NOT NULL,
 expires_at DATETIME(3) NOT NULL,
 created_at DATETIME(3) NOT NULL,
 FOREIGN KEY(organization_id,branch_id) REFERENCES branches(organization_id,id) ON DELETE RESTRICT,
 FOREIGN KEY(organization_id,branch_id,device_id) REFERENCES devices(organization_id,branch_id,id) ON DELETE RESTRICT,
 CHECK(schema_version>0), CHECK(chunk_count>0), CHECK(total_bytes>0), CHECK(sync_cursor>=0),
 INDEX idx_sync_provision_expiry(expires_at),
 INDEX idx_sync_provision_scope(organization_id,branch_id,device_id,created_at)
) ENGINE=InnoDB;

CREATE TABLE sync_provisioning_chunks (
 snapshot_id CHAR(36) NOT NULL,
 sequence_no INTEGER NOT NULL,
 chunk_digest CHAR(64) NOT NULL,
 payload MEDIUMBLOB NOT NULL,
 byte_length INTEGER NOT NULL,
 created_at DATETIME(3) NOT NULL,
 PRIMARY KEY(snapshot_id,sequence_no),
 FOREIGN KEY(snapshot_id) REFERENCES sync_provisioning_snapshots(snapshot_id) ON DELETE CASCADE,
 CHECK(sequence_no>=0), CHECK(byte_length>0)
) ENGINE=InnoDB;
