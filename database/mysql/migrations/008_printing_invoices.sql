ALTER TABLE printer_devices
 ADD COLUMN is_default TINYINT NOT NULL DEFAULT 0,
 ADD COLUMN paper_width_mm INTEGER NOT NULL DEFAULT 80,
 ADD COLUMN printer_role VARCHAR(16) NOT NULL DEFAULT 'both',
 ADD COLUMN created_by CHAR(36) NULL,
 ADD COLUMN updated_by CHAR(36) NULL,
 ADD CONSTRAINT fk_printer_created_by FOREIGN KEY(created_by) REFERENCES users(id) ON DELETE RESTRICT,
 ADD CONSTRAINT fk_printer_updated_by FOREIGN KEY(updated_by) REFERENCES users(id) ON DELETE RESTRICT,
 ADD CONSTRAINT chk_printer_paper_width CHECK(paper_width_mm IN (58,80)),
 ADD CONSTRAINT chk_printer_role CHECK(printer_role IN ('kitchen','invoice','both'));
CREATE UNIQUE INDEX uq_printer_device_name ON printer_devices(organization_id,branch_id,device_id,address(191));
ALTER TABLE printer_devices ADD COLUMN active_default_role VARCHAR(16) GENERATED ALWAYS AS (CASE WHEN is_default=1 AND status='active' THEN printer_role ELSE NULL END) STORED;
CREATE UNIQUE INDEX uq_default_printer_role ON printer_devices(organization_id,branch_id,device_id,active_default_role);
ALTER TABLE kitchen_print_jobs
 ADD COLUMN order_item_id CHAR(36) NULL,
 ADD COLUMN idempotency_key CHAR(36) NULL,
 ADD COLUMN parent_job_id CHAR(36) NULL,
 ADD COLUMN created_by CHAR(36) NULL,
 ADD COLUMN device_id CHAR(36) NULL,
 ADD COLUMN attempt_count INTEGER NOT NULL DEFAULT 0,
 ADD COLUMN last_attempt_at DATETIME(3) NULL,
 ADD COLUMN submitted_at DATETIME(3) NULL,
 ADD COLUMN error_details TEXT NULL,
 ADD CONSTRAINT fk_kitchen_job_item FOREIGN KEY(order_item_id) REFERENCES order_items(id) ON DELETE RESTRICT,
 ADD CONSTRAINT fk_kitchen_job_parent FOREIGN KEY(parent_job_id) REFERENCES kitchen_print_jobs(id) ON DELETE RESTRICT,
 ADD CONSTRAINT fk_kitchen_job_user FOREIGN KEY(created_by) REFERENCES users(id) ON DELETE RESTRICT,
 ADD CONSTRAINT fk_kitchen_job_pos_device FOREIGN KEY(device_id) REFERENCES devices(id) ON DELETE RESTRICT;
CREATE UNIQUE INDEX uq_kitchen_print_idempotency ON kitchen_print_jobs(device_id,idempotency_key);
CREATE INDEX idx_kitchen_print_item_history ON kitchen_print_jobs(organization_id,order_item_id,created_at);
ALTER TABLE kitchen_print_attempts
 ADD COLUMN attempt_number INTEGER NOT NULL DEFAULT 1,
 ADD COLUMN status VARCHAR(16) NOT NULL DEFAULT 'submitted',
 ADD COLUMN reprint_reason TEXT NULL,
 ADD COLUMN attempted_by CHAR(36) NULL,
 ADD COLUMN device_id CHAR(36) NULL,
 ADD CONSTRAINT fk_kitchen_attempt_user FOREIGN KEY(attempted_by) REFERENCES users(id) ON DELETE RESTRICT,
 ADD CONSTRAINT fk_kitchen_attempt_device FOREIGN KEY(device_id) REFERENCES devices(id) ON DELETE RESTRICT;
CREATE UNIQUE INDEX uq_kitchen_print_attempt_number ON kitchen_print_attempts(kitchen_print_job_id,attempt_number);
ALTER TABLE invoice_print_jobs
 ADD COLUMN idempotency_key CHAR(36) NULL,
 ADD COLUMN parent_job_id CHAR(36) NULL,
 ADD COLUMN created_by CHAR(36) NULL,
 ADD COLUMN device_id CHAR(36) NULL,
 ADD COLUMN invoice_number_snapshot VARCHAR(191) NOT NULL DEFAULT '',
 ADD COLUMN payload_snapshot JSON NULL,
 ADD COLUMN last_attempt_at DATETIME(3) NULL,
 ADD COLUMN submitted_at DATETIME(3) NULL,
 ADD COLUMN error_details TEXT NULL,
 ADD CONSTRAINT fk_invoice_print_parent FOREIGN KEY(parent_job_id) REFERENCES invoice_print_jobs(id) ON DELETE RESTRICT,
 ADD CONSTRAINT fk_invoice_print_user FOREIGN KEY(created_by) REFERENCES users(id) ON DELETE RESTRICT,
 ADD CONSTRAINT fk_invoice_print_device FOREIGN KEY(device_id) REFERENCES devices(id) ON DELETE RESTRICT;
CREATE UNIQUE INDEX uq_invoice_print_idempotency ON invoice_print_jobs(device_id,idempotency_key);
CREATE INDEX idx_invoice_print_history ON invoice_print_jobs(organization_id,invoice_id,created_at);
CREATE TABLE invoice_print_attempts (
 id CHAR(36) PRIMARY KEY, organization_id CHAR(36) NOT NULL, invoice_print_job_id CHAR(36) NOT NULL,
 attempted_at DATETIME(3) NOT NULL, succeeded TINYINT NOT NULL, error_message TEXT NULL,
 status VARCHAR(16) NOT NULL, attempted_by CHAR(36) NOT NULL, device_id CHAR(36) NOT NULL,
 attempt_number INTEGER NOT NULL, reprint_reason TEXT NULL, created_at DATETIME(3) NOT NULL, updated_at DATETIME(3) NOT NULL,
 FOREIGN KEY(invoice_print_job_id) REFERENCES invoice_print_jobs(id) ON DELETE RESTRICT,
 FOREIGN KEY(attempted_by) REFERENCES users(id) ON DELETE RESTRICT,
 FOREIGN KEY(device_id) REFERENCES devices(id) ON DELETE RESTRICT,
 UNIQUE(invoice_print_job_id,attempt_number), CHECK(succeeded IN (0,1)), CHECK(status IN ('submitted','failed','cancelled'))
) ENGINE=InnoDB;
CREATE INDEX idx_invoice_attempt_history ON invoice_print_attempts(invoice_print_job_id,attempted_at);
CREATE TABLE branch_invoice_sequences (
 organization_id CHAR(36) NOT NULL, branch_id CHAR(36) NOT NULL, last_number BIGINT NOT NULL DEFAULT 0,
 created_at DATETIME(3) NOT NULL, updated_at DATETIME(3) NOT NULL,
 PRIMARY KEY(organization_id,branch_id), FOREIGN KEY(organization_id,branch_id) REFERENCES branches(organization_id,id) ON DELETE RESTRICT,
 CHECK(last_number>=0)
) ENGINE=InnoDB;
INSERT IGNORE INTO permissions(id,code,description,created_at,updated_at) VALUES
 (UUID(),'printing.kitchen','Print kitchen items',UTC_TIMESTAMP(3),UTC_TIMESTAMP(3)),
 (UUID(),'printing.kitchen.reprint','Reprint kitchen items',UTC_TIMESTAMP(3),UTC_TIMESTAMP(3)),
 (UUID(),'printing.invoice','Print customer invoices',UTC_TIMESTAMP(3),UTC_TIMESTAMP(3)),
 (UUID(),'printing.invoice.reprint','Reprint customer invoices',UTC_TIMESTAMP(3),UTC_TIMESTAMP(3)),
 (UUID(),'printing.settings','Manage local printer settings',UTC_TIMESTAMP(3),UTC_TIMESTAMP(3)),
 (UUID(),'printing.history.view','View print history',UTC_TIMESTAMP(3),UTC_TIMESTAMP(3));
INSERT IGNORE INTO role_permissions(id,role_id,permission_id,created_at,updated_at)
 SELECT UUID(),r.id,p.id,UTC_TIMESTAMP(3),UTC_TIMESTAMP(3) FROM roles r JOIN permissions p WHERE LOWER(r.name)='owner' AND p.code LIKE 'printing.%';
