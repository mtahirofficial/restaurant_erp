-- Split durable transport receipt from canonical business materialization.
-- Legacy 'accepted' and 'processed' rows are not evidence of canonical writes.
ALTER TABLE sync_inbox DROP CHECK chk_sync_inbox_status;
ALTER TABLE sync_inbox MODIFY status VARCHAR(32) NOT NULL DEFAULT 'received';
UPDATE sync_inbox SET status='pending_application' WHERE status IN ('accepted','processed');
ALTER TABLE sync_inbox
 ADD COLUMN validated_at DATETIME(3) NULL,
 ADD COLUMN applied_at DATETIME(3) NULL,
 ADD COLUMN failure_code VARCHAR(100) NULL,
 ADD COLUMN failure_class VARCHAR(24) NULL,
 ADD COLUMN attempt_count INTEGER NOT NULL DEFAULT 0,
 ADD COLUMN claimed_at DATETIME(3) NULL,
 ADD COLUMN claimed_by VARCHAR(191) NULL,
 ADD CONSTRAINT chk_sync_inbox_status CHECK(status IN ('received','validated','pending_application','applied','rejected','conflict','retryable_failure','permanently_failed')),
 ADD CONSTRAINT chk_sync_inbox_failure_class CHECK(failure_class IS NULL OR failure_class IN ('retryable','permanent'));
ALTER TABLE sync_events
 ADD COLUMN materialization_status VARCHAR(32) NOT NULL DEFAULT 'received',
 ADD COLUMN materialized_at DATETIME(3) NULL;
CREATE INDEX idx_sync_inbox_apply_queue ON sync_inbox(status,received_at);
CREATE INDEX idx_sync_events_materialization ON sync_events(organization_id,branch_id,materialization_status,cloud_sequence);
CREATE TABLE sync_event_state_history(
 id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,organization_id CHAR(36) NOT NULL,device_id CHAR(36) NOT NULL,
 event_id VARCHAR(191) NOT NULL,state VARCHAR(32) NOT NULL,detail_json JSON NULL,occurred_at DATETIME(3) NOT NULL,
 INDEX idx_sync_event_state_history(organization_id,device_id,event_id,id),
 CHECK(state IN ('received','validated','pending_application','applied','rejected','conflict','retryable_failure','permanently_failed'))
) ENGINE=InnoDB;

CREATE TABLE sync_materialization_results(
 inbox_id CHAR(36) NOT NULL,event_id CHAR(36) NOT NULL,organization_id CHAR(36) NOT NULL,device_id CHAR(36) NOT NULL,
 status VARCHAR(32) NOT NULL,result_json JSON NULL,error_code VARCHAR(100) NULL,error_message VARCHAR(1000) NULL,
 attempts INTEGER NOT NULL DEFAULT 0,applied_at DATETIME(3) NULL,created_at DATETIME(3) NOT NULL,updated_at DATETIME(3) NOT NULL,
 PRIMARY KEY(organization_id,device_id,event_id),
 UNIQUE KEY uq_sync_materialization_inbox(inbox_id),
 FOREIGN KEY(inbox_id) REFERENCES sync_inbox(id) ON DELETE RESTRICT,
 CHECK(status IN ('received','validated','pending_application','applied','rejected','conflict','retryable_failure','permanently_failed')),
 CHECK(attempts>=0)
) ENGINE=InnoDB;
INSERT INTO sync_materialization_results(inbox_id,event_id,organization_id,device_id,status,attempts,created_at,updated_at)
 SELECT id,event_id,organization_id,device_id,status,attempt_count,received_at,updated_at FROM sync_inbox;
