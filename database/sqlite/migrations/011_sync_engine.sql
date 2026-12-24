-- Durable sync metadata is additive; acknowledged events stay in the outbox for audit/replay.
ALTER TABLE sync_outbox ADD COLUMN branch_id TEXT REFERENCES branches(id) ON DELETE RESTRICT;
ALTER TABLE sync_outbox ADD COLUMN payload_version INTEGER NOT NULL DEFAULT 1 CHECK(payload_version>0);
ALTER TABLE sync_outbox ADD COLUMN retry_count INTEGER NOT NULL DEFAULT 0 CHECK(retry_count>=0);
ALTER TABLE sync_outbox ADD COLUMN last_attempt_at TEXT;
ALTER TABLE sync_outbox ADD COLUMN sync_status TEXT NOT NULL DEFAULT 'pending' CHECK(sync_status IN ('pending','in_flight','acknowledged','retryable_error','permanent_error'));
ALTER TABLE sync_outbox ADD COLUMN last_error TEXT;
ALTER TABLE sync_outbox ADD COLUMN idempotency_key TEXT;
ALTER TABLE sync_outbox ADD COLUMN dependency_event_id TEXT REFERENCES sync_outbox(id) ON DELETE RESTRICT;
UPDATE sync_outbox SET branch_id=(SELECT branch_id FROM devices WHERE devices.id=sync_outbox.device_id),idempotency_key=id;
CREATE UNIQUE INDEX uq_sync_outbox_idempotency ON sync_outbox(device_id,idempotency_key);
CREATE INDEX idx_sync_outbox_claim ON sync_outbox(device_id,sync_status,sequence_no);
CREATE INDEX idx_sync_outbox_branch ON sync_outbox(organization_id,branch_id,sequence_no);
CREATE TRIGGER sync_outbox_enrich AFTER INSERT ON sync_outbox BEGIN
 UPDATE sync_outbox SET branch_id=(SELECT branch_id FROM devices WHERE id=NEW.device_id),idempotency_key=COALESCE(NEW.idempotency_key,NEW.id),
  payload=CASE WHEN NEW.event_type='printer.configured' THEN json_object('printerRole',json_extract(NEW.payload,'$.printerRole'),'paperWidthMm',json_extract(NEW.payload,'$.paperWidthMm'),'deviceScoped',1)
   WHEN NEW.event_type='printing.kitchen.queued' THEN json_remove(NEW.payload,'$.printerName') ELSE NEW.payload END
 WHERE id=NEW.id;
END;
UPDATE sync_outbox SET payload=json_object('printerRole',json_extract(payload,'$.printerRole'),'paperWidthMm',json_extract(payload,'$.paperWidthMm'),'deviceScoped',1) WHERE event_type='printer.configured';
UPDATE sync_outbox SET payload=json_remove(payload,'$.printerName') WHERE event_type='printing.kitchen.queued';

ALTER TABLE sync_inbox ADD COLUMN idempotency_key TEXT;
ALTER TABLE sync_inbox ADD COLUMN payload_hash TEXT;
ALTER TABLE sync_inbox ADD COLUMN event_type TEXT;
ALTER TABLE sync_inbox ADD COLUMN sequence_no INTEGER;
ALTER TABLE sync_inbox ADD COLUMN payload_version INTEGER NOT NULL DEFAULT 1;
ALTER TABLE sync_inbox ADD COLUMN status TEXT NOT NULL DEFAULT 'accepted' CHECK(status IN ('accepted','processed','rejected'));
ALTER TABLE sync_inbox ADD COLUMN result_json TEXT;
CREATE UNIQUE INDEX uq_sync_inbox_idempotency ON sync_inbox(device_id,idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX idx_sync_inbox_status ON sync_inbox(organization_id,device_id,status,received_at);

ALTER TABLE sync_events ADD COLUMN branch_id TEXT REFERENCES branches(id) ON DELETE RESTRICT;
ALTER TABLE sync_events ADD COLUMN aggregate_type TEXT;
ALTER TABLE sync_events ADD COLUMN aggregate_id TEXT;
ALTER TABLE sync_events ADD COLUMN sequence_no INTEGER;
ALTER TABLE sync_events ADD COLUMN payload_version INTEGER NOT NULL DEFAULT 1;
ALTER TABLE sync_events ADD COLUMN idempotency_key TEXT;
CREATE INDEX idx_sync_events_branch_sequence ON sync_events(organization_id,branch_id,sequence_no);
CREATE TABLE sync_device_state(
 organization_id TEXT NOT NULL,branch_id TEXT NOT NULL,device_id TEXT NOT NULL,
 last_accepted_sequence INTEGER NOT NULL DEFAULT 0 CHECK(last_accepted_sequence>=0),
 last_successful_sync_at TEXT,last_uploaded_transaction_at TEXT,pending_count INTEGER NOT NULL DEFAULT 0,
 failed_count INTEGER NOT NULL DEFAULT 0,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,
 PRIMARY KEY(organization_id,device_id),
 FOREIGN KEY(organization_id,branch_id) REFERENCES branches(organization_id,id) ON DELETE RESTRICT,
 FOREIGN KEY(device_id) REFERENCES devices(id) ON DELETE RESTRICT
);
CREATE TABLE sync_conflicts(
 id TEXT PRIMARY KEY,organization_id TEXT NOT NULL,branch_id TEXT NOT NULL,device_id TEXT NOT NULL,
 aggregate_type TEXT NOT NULL,aggregate_id TEXT NOT NULL,event_id TEXT NOT NULL,
 cloud_version INTEGER,local_version INTEGER,cloud_payload TEXT NOT NULL,local_payload TEXT NOT NULL,
 status TEXT NOT NULL CHECK(status IN ('open','resolved')),resolution TEXT,resolved_by TEXT REFERENCES users(id) ON DELETE RESTRICT,
 resolved_at TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,
 FOREIGN KEY(device_id) REFERENCES devices(id) ON DELETE RESTRICT
);
CREATE INDEX idx_sync_conflicts_scope ON sync_conflicts(organization_id,branch_id,status,created_at);
