-- MySQL counterpart to SQLite 009. DECIMAL columns retain the established quantity precision.
ALTER TABLE stock_transfers
 ADD COLUMN created_by CHAR(36) NULL,
 ADD COLUMN device_id CHAR(36) NULL,
 ADD COLUMN approved_by CHAR(36) NULL,
 ADD COLUMN dispatched_by CHAR(36) NULL,
 ADD COLUMN received_by CHAR(36) NULL,
 ADD COLUMN notes TEXT NULL,
 ADD COLUMN submitted_at DATETIME(3) NULL,
 ADD COLUMN completed_at DATETIME(3) NULL,
 ADD COLUMN idempotency_key CHAR(36) NULL,
 ADD CONSTRAINT fk_stock_transfer_created_by FOREIGN KEY(created_by) REFERENCES users(id) ON DELETE RESTRICT,
 ADD CONSTRAINT fk_stock_transfer_device FOREIGN KEY(device_id) REFERENCES devices(id) ON DELETE RESTRICT,
 ADD CONSTRAINT fk_stock_transfer_approved_by FOREIGN KEY(approved_by) REFERENCES users(id) ON DELETE RESTRICT,
 ADD CONSTRAINT fk_stock_transfer_dispatched_by FOREIGN KEY(dispatched_by) REFERENCES users(id) ON DELETE RESTRICT,
 ADD CONSTRAINT fk_stock_transfer_received_by FOREIGN KEY(received_by) REFERENCES users(id) ON DELETE RESTRICT;
CREATE UNIQUE INDEX uq_stock_transfer_device_idempotency ON stock_transfers(device_id,idempotency_key);
ALTER TABLE stock_transfer_items ADD COLUMN notes TEXT NULL;
ALTER TABLE stock_transfer_receipt_items
 ADD COLUMN damaged_quantity DECIMAL(20,6) NOT NULL DEFAULT 0,
 ADD COLUMN missing_quantity DECIMAL(20,6) NOT NULL DEFAULT 0,
 ADD COLUMN notes TEXT NULL,
 ADD COLUMN discrepancy_reason TEXT NULL;
CREATE TABLE stock_transfer_discrepancies (
 id CHAR(36) PRIMARY KEY, organization_id CHAR(36) NOT NULL, stock_transfer_id CHAR(36) NOT NULL,
 stock_transfer_item_id CHAR(36) NOT NULL, stock_transfer_receipt_id CHAR(36) NOT NULL,
 discrepancy_type VARCHAR(32) NOT NULL, quantity DECIMAL(20,6) NOT NULL, estimated_cost_minor BIGINT NOT NULL,
 notes TEXT NULL, evidence_reference VARCHAR(1024) NULL, status VARCHAR(32) NOT NULL DEFAULT 'open',
 reported_by CHAR(36) NOT NULL, reported_at DATETIME(3) NOT NULL, resolution_notes TEXT NULL,
 resolved_by CHAR(36) NULL, resolved_at DATETIME(3) NULL, created_at DATETIME(3) NOT NULL, updated_at DATETIME(3) NOT NULL,
 FOREIGN KEY(organization_id,stock_transfer_id) REFERENCES stock_transfers(organization_id,id) ON DELETE RESTRICT,
 FOREIGN KEY(stock_transfer_item_id) REFERENCES stock_transfer_items(id) ON DELETE RESTRICT,
 FOREIGN KEY(stock_transfer_receipt_id) REFERENCES stock_transfer_receipts(id) ON DELETE RESTRICT,
 FOREIGN KEY(reported_by) REFERENCES users(id) ON DELETE RESTRICT,
 FOREIGN KEY(resolved_by) REFERENCES users(id) ON DELETE RESTRICT,
 CHECK(discrepancy_type IN ('missing','damaged','quantity_mismatch','other')),
 CHECK(quantity>0 AND estimated_cost_minor>=0), CHECK(status IN ('open','resolved'))
) ENGINE=InnoDB;
CREATE INDEX idx_transfer_discrepancy_status ON stock_transfer_discrepancies(organization_id,status,reported_at);
INSERT IGNORE INTO permissions(id,code,description,created_at,updated_at) VALUES
 (UUID(),'transfers.view','View stock transfers',UTC_TIMESTAMP(3),UTC_TIMESTAMP(3)),
 (UUID(),'transfers.create','Create stock transfers',UTC_TIMESTAMP(3),UTC_TIMESTAMP(3)),
 (UUID(),'transfers.submit','Submit stock transfers',UTC_TIMESTAMP(3),UTC_TIMESTAMP(3)),
 (UUID(),'transfers.approve','Approve stock transfers',UTC_TIMESTAMP(3),UTC_TIMESTAMP(3)),
 (UUID(),'transfers.dispatch','Dispatch stock transfers',UTC_TIMESTAMP(3),UTC_TIMESTAMP(3)),
 (UUID(),'transfers.receive','Receive stock transfers',UTC_TIMESTAMP(3),UTC_TIMESTAMP(3)),
 (UUID(),'transfers.discrepancy.view','View transfer discrepancies',UTC_TIMESTAMP(3),UTC_TIMESTAMP(3)),
 (UUID(),'transfers.discrepancy.resolve','Resolve transfer discrepancies',UTC_TIMESTAMP(3),UTC_TIMESTAMP(3)),
 (UUID(),'transfers.cancel','Cancel undispatched transfers',UTC_TIMESTAMP(3),UTC_TIMESTAMP(3)),
 (UUID(),'transfers.warehouse','Operate warehouse transfers',UTC_TIMESTAMP(3),UTC_TIMESTAMP(3)),
 (UUID(),'transfers.branch_to_branch','Transfer between branches',UTC_TIMESTAMP(3),UTC_TIMESTAMP(3)),
 (UUID(),'transfers.branch_to_warehouse','Transfer branch stock to warehouse',UTC_TIMESTAMP(3),UTC_TIMESTAMP(3));
INSERT IGNORE INTO role_permissions(id,role_id,permission_id,created_at,updated_at)
 SELECT UUID(),r.id,p.id,UTC_TIMESTAMP(3),UTC_TIMESTAMP(3) FROM roles r JOIN permissions p WHERE LOWER(r.name)='owner' AND p.code LIKE 'transfers.%';
