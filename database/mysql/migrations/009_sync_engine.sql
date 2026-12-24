ALTER TABLE sync_inbox
 ADD COLUMN idempotency_key CHAR(36) NULL,
 ADD COLUMN payload_hash CHAR(64) NULL,
 ADD COLUMN event_type VARCHAR(191) NULL,
 ADD COLUMN sequence_no BIGINT NULL,
 ADD COLUMN payload_version INTEGER NOT NULL DEFAULT 1,
 ADD COLUMN status VARCHAR(16) NOT NULL DEFAULT 'accepted',
 ADD COLUMN result_json JSON NULL,
 ADD CONSTRAINT chk_sync_inbox_status CHECK(status IN ('accepted','processed','rejected'));
CREATE UNIQUE INDEX uq_sync_inbox_idempotency ON sync_inbox(device_id,idempotency_key);
CREATE INDEX idx_sync_inbox_status ON sync_inbox(organization_id,device_id,status,received_at);

ALTER TABLE sync_events
 ADD COLUMN branch_id CHAR(36) NULL,
 ADD COLUMN aggregate_type VARCHAR(191) NULL,
 ADD COLUMN aggregate_id VARCHAR(191) NULL,
 ADD COLUMN sequence_no BIGINT NULL,
 ADD COLUMN payload_version INTEGER NOT NULL DEFAULT 1,
 ADD COLUMN idempotency_key CHAR(36) NULL,
 ADD COLUMN payload_hash CHAR(64) NULL,
 ADD COLUMN cloud_sequence BIGINT NOT NULL AUTO_INCREMENT UNIQUE,
 ADD CONSTRAINT fk_sync_event_branch FOREIGN KEY(organization_id,branch_id) REFERENCES branches(organization_id,id) ON DELETE RESTRICT;
CREATE UNIQUE INDEX uq_sync_event_idempotency ON sync_events(device_id,idempotency_key);
CREATE UNIQUE INDEX uq_sync_event_sequence ON sync_events(device_id,sequence_no);
CREATE INDEX idx_sync_events_branch_sequence ON sync_events(organization_id,branch_id,sequence_no);

CREATE TABLE sync_device_state(
 organization_id CHAR(36) NOT NULL,branch_id CHAR(36) NOT NULL,device_id CHAR(36) NOT NULL,
 last_accepted_sequence BIGINT NOT NULL DEFAULT 0,last_successful_sync_at DATETIME(3) NULL,
 last_uploaded_transaction_at DATETIME(3) NULL,pending_count BIGINT NOT NULL DEFAULT 0,
 failed_count BIGINT NOT NULL DEFAULT 0,created_at DATETIME(3) NOT NULL,updated_at DATETIME(3) NOT NULL,
 PRIMARY KEY(organization_id,device_id),
 FOREIGN KEY(organization_id,branch_id) REFERENCES branches(organization_id,id) ON DELETE RESTRICT,
 FOREIGN KEY(device_id) REFERENCES devices(id) ON DELETE RESTRICT,
 CHECK(last_accepted_sequence>=0),CHECK(pending_count>=0),CHECK(failed_count>=0)
) ENGINE=InnoDB;
CREATE TABLE sync_conflicts(
 id CHAR(36) PRIMARY KEY,organization_id CHAR(36) NOT NULL,branch_id CHAR(36) NOT NULL,device_id CHAR(36) NOT NULL,
 aggregate_type VARCHAR(191) NOT NULL,aggregate_id VARCHAR(191) NOT NULL,event_id CHAR(36) NOT NULL,
 cloud_version BIGINT NULL,local_version BIGINT NULL,cloud_payload JSON NOT NULL,local_payload JSON NOT NULL,
 status VARCHAR(16) NOT NULL,resolution LONGTEXT NULL,resolved_by CHAR(36) NULL,resolved_at DATETIME(3) NULL,
 created_at DATETIME(3) NOT NULL,updated_at DATETIME(3) NOT NULL,
 FOREIGN KEY(organization_id,branch_id) REFERENCES branches(organization_id,id) ON DELETE RESTRICT,
 FOREIGN KEY(device_id) REFERENCES devices(id) ON DELETE RESTRICT,
 FOREIGN KEY(resolved_by) REFERENCES users(id) ON DELETE RESTRICT,
 CHECK(status IN ('open','resolved'))
) ENGINE=InnoDB;
CREATE INDEX idx_sync_conflicts_scope ON sync_conflicts(organization_id,branch_id,status,created_at);
CREATE UNIQUE INDEX uq_sync_errors_event_code ON sync_errors(device_id,event_id,error_code);

INSERT IGNORE INTO permissions(id,code,description,created_at,updated_at) VALUES
 (UUID(),'sync.upload','Upload local business events',UTC_TIMESTAMP(3),UTC_TIMESTAMP(3)),
 (UUID(),'sync.pull','Read branch synchronization events',UTC_TIMESTAMP(3),UTC_TIMESTAMP(3)),
 (UUID(),'sync.provision','Provision registered POS devices',UTC_TIMESTAMP(3),UTC_TIMESTAMP(3));
INSERT IGNORE INTO role_permissions(id,role_id,permission_id,created_at,updated_at)
 SELECT UUID(),r.id,p.id,UTC_TIMESTAMP(3),UTC_TIMESTAMP(3) FROM roles r JOIN role_permissions existing ON existing.role_id=r.id
 JOIN permissions base ON base.id=existing.permission_id AND base.code='pos.access'
 JOIN permissions p ON p.code IN ('sync.upload','sync.pull') WHERE LOWER(r.name) IN ('owner','admin','branch manager','cashier');
INSERT IGNORE INTO role_permissions(id,role_id,permission_id,created_at,updated_at)
 SELECT UUID(),r.id,p.id,UTC_TIMESTAMP(3),UTC_TIMESTAMP(3) FROM roles r JOIN permissions p ON p.code='sync.provision' WHERE LOWER(r.name) IN ('owner','admin');
