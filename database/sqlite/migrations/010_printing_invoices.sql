-- Local invoice issuance and independent kitchen/invoice print history.
ALTER TABLE printer_devices ADD COLUMN is_default INTEGER NOT NULL DEFAULT 0 CHECK(is_default IN (0,1));
ALTER TABLE printer_devices ADD COLUMN paper_width_mm INTEGER NOT NULL DEFAULT 80 CHECK(paper_width_mm IN (58,80));
ALTER TABLE printer_devices ADD COLUMN printer_role TEXT NOT NULL DEFAULT 'both' CHECK(printer_role IN ('kitchen','invoice','both'));
ALTER TABLE printer_devices ADD COLUMN created_by TEXT REFERENCES users(id) ON DELETE RESTRICT;
ALTER TABLE printer_devices ADD COLUMN updated_by TEXT REFERENCES users(id) ON DELETE RESTRICT;
CREATE UNIQUE INDEX uq_printer_device_name ON printer_devices(organization_id,branch_id,device_id,address);
CREATE UNIQUE INDEX uq_default_printer_role ON printer_devices(organization_id,branch_id,device_id,printer_role) WHERE is_default=1 AND status='active';
ALTER TABLE kitchen_print_jobs ADD COLUMN order_item_id TEXT REFERENCES order_items(id) ON DELETE RESTRICT;
ALTER TABLE kitchen_print_jobs ADD COLUMN idempotency_key TEXT;
ALTER TABLE kitchen_print_jobs ADD COLUMN parent_job_id TEXT REFERENCES kitchen_print_jobs(id) ON DELETE RESTRICT;
ALTER TABLE kitchen_print_jobs ADD COLUMN created_by TEXT REFERENCES users(id) ON DELETE RESTRICT;
ALTER TABLE kitchen_print_jobs ADD COLUMN device_id TEXT REFERENCES devices(id) ON DELETE RESTRICT;
ALTER TABLE kitchen_print_jobs ADD COLUMN attempt_count INTEGER NOT NULL DEFAULT 0 CHECK(attempt_count>=0);
ALTER TABLE kitchen_print_jobs ADD COLUMN last_attempt_at TEXT;
ALTER TABLE kitchen_print_jobs ADD COLUMN submitted_at TEXT;
ALTER TABLE kitchen_print_jobs ADD COLUMN error_details TEXT;
CREATE UNIQUE INDEX uq_kitchen_print_idempotency ON kitchen_print_jobs(device_id,idempotency_key) WHERE device_id IS NOT NULL AND idempotency_key IS NOT NULL;
CREATE INDEX idx_kitchen_print_item_history ON kitchen_print_jobs(organization_id,order_item_id,created_at);
ALTER TABLE kitchen_print_attempts ADD COLUMN attempt_number INTEGER NOT NULL DEFAULT 1;
ALTER TABLE kitchen_print_attempts ADD COLUMN status TEXT NOT NULL DEFAULT 'submitted' CHECK(status IN ('submitted','failed','cancelled'));
ALTER TABLE kitchen_print_attempts ADD COLUMN reprint_reason TEXT;
ALTER TABLE kitchen_print_attempts ADD COLUMN attempted_by TEXT REFERENCES users(id) ON DELETE RESTRICT;
ALTER TABLE kitchen_print_attempts ADD COLUMN device_id TEXT REFERENCES devices(id) ON DELETE RESTRICT;
CREATE UNIQUE INDEX uq_kitchen_print_attempt_number ON kitchen_print_attempts(kitchen_print_job_id,attempt_number);
ALTER TABLE invoice_print_jobs ADD COLUMN idempotency_key TEXT;
ALTER TABLE invoice_print_jobs ADD COLUMN parent_job_id TEXT REFERENCES invoice_print_jobs(id) ON DELETE RESTRICT;
ALTER TABLE invoice_print_jobs ADD COLUMN created_by TEXT REFERENCES users(id) ON DELETE RESTRICT;
ALTER TABLE invoice_print_jobs ADD COLUMN device_id TEXT REFERENCES devices(id) ON DELETE RESTRICT;
ALTER TABLE invoice_print_jobs ADD COLUMN invoice_number_snapshot TEXT NOT NULL DEFAULT '';
ALTER TABLE invoice_print_jobs ADD COLUMN payload_snapshot TEXT NOT NULL DEFAULT '{}';
ALTER TABLE invoice_print_jobs ADD COLUMN last_attempt_at TEXT;
ALTER TABLE invoice_print_jobs ADD COLUMN submitted_at TEXT;
ALTER TABLE invoice_print_jobs ADD COLUMN error_details TEXT;
CREATE UNIQUE INDEX uq_invoice_print_idempotency ON invoice_print_jobs(device_id,idempotency_key) WHERE device_id IS NOT NULL AND idempotency_key IS NOT NULL;
CREATE INDEX idx_invoice_print_history ON invoice_print_jobs(organization_id,invoice_id,created_at);
CREATE TABLE invoice_print_attempts(
 id TEXT PRIMARY KEY,organization_id TEXT NOT NULL,invoice_print_job_id TEXT NOT NULL REFERENCES invoice_print_jobs(id) ON DELETE RESTRICT,
 attempted_at TEXT NOT NULL,succeeded INTEGER NOT NULL CHECK(succeeded IN (0,1)),error_message TEXT,
 status TEXT NOT NULL CHECK(status IN ('submitted','failed','cancelled')),attempted_by TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
 device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE RESTRICT,attempt_number INTEGER NOT NULL,reprint_reason TEXT,
 created_at TEXT NOT NULL,updated_at TEXT NOT NULL,UNIQUE(invoice_print_job_id,attempt_number)
);
CREATE INDEX idx_invoice_attempt_history ON invoice_print_attempts(invoice_print_job_id,attempted_at);
CREATE TABLE branch_invoice_sequences(organization_id TEXT NOT NULL,branch_id TEXT NOT NULL,last_number INTEGER NOT NULL DEFAULT 0 CHECK(last_number>=0),created_at TEXT NOT NULL,updated_at TEXT NOT NULL,PRIMARY KEY(organization_id,branch_id),FOREIGN KEY(organization_id,branch_id) REFERENCES branches(organization_id,id) ON DELETE RESTRICT);
CREATE TABLE printer_config_requests(id TEXT PRIMARY KEY,organization_id TEXT NOT NULL,user_id TEXT NOT NULL,device_id TEXT NOT NULL,payload_json TEXT NOT NULL CHECK(json_valid(payload_json)),created_at TEXT NOT NULL);

CREATE TRIGGER issue_customer_invoice AFTER UPDATE OF status ON orders
WHEN OLD.status='draft' AND NEW.status='finalized' AND NEW.payment_status='paid' BEGIN
 INSERT INTO branch_invoice_sequences(organization_id,branch_id,last_number,created_at,updated_at) VALUES(NEW.organization_id,NEW.branch_id,0,NEW.finalized_at,NEW.finalized_at) ON CONFLICT(organization_id,branch_id) DO NOTHING;
 UPDATE branch_invoice_sequences SET last_number=last_number+1,updated_at=NEW.finalized_at WHERE organization_id=NEW.organization_id AND branch_id=NEW.branch_id;
 INSERT INTO customer_invoices(id,organization_id,branch_id,order_id,invoice_number,total_minor,issued_at,created_at,updated_at)
 SELECT lower(hex(randomblob(4)))||'-'||substr(hex(randomblob(2)),1,4)||'-4'||substr(hex(randomblob(2)),2,3)||'-'||substr('89ab',abs(random())%4+1,1)||substr(hex(randomblob(2)),2,3)||'-'||hex(randomblob(6)),NEW.organization_id,NEW.branch_id,NEW.id,'INV-'||b.code||'-'||printf('%06d',s.last_number),NEW.total_minor,NEW.finalized_at,NEW.finalized_at,NEW.finalized_at FROM branches b JOIN branch_invoice_sequences s ON s.organization_id=b.organization_id AND s.branch_id=b.id WHERE b.organization_id=NEW.organization_id AND b.id=NEW.branch_id;
 INSERT INTO audit_logs(id,organization_id,actor_user_id,action,entity_type,entity_id,detail,occurred_at,created_at,updated_at) SELECT lower(hex(randomblob(16))),NEW.organization_id,NEW.created_by,'invoice.issued','customer_invoice',ci.id,json_object('invoiceNumber',ci.invoice_number,'orderId',NEW.id),NEW.finalized_at,NEW.finalized_at,NEW.finalized_at FROM customer_invoices ci WHERE ci.order_id=NEW.id;
 INSERT INTO sync_outbox(id,organization_id,device_id,aggregate_type,aggregate_id,sequence_no,event_type,payload,occurred_at,created_at,updated_at) SELECT lower(hex(randomblob(16))),NEW.organization_id,NEW.device_id,'customer_invoice',ci.id,COALESCE((SELECT MAX(sequence_no)+1 FROM sync_outbox WHERE device_id=NEW.device_id),1),'invoice.issued',json_object('invoiceId',ci.id,'orderId',NEW.id,'invoiceNumber',ci.invoice_number,'totalMinor',ci.total_minor),NEW.finalized_at,NEW.finalized_at,NEW.finalized_at FROM customer_invoices ci WHERE ci.order_id=NEW.id;
END;
CREATE TRIGGER customer_invoice_no_update BEFORE UPDATE ON customer_invoices BEGIN SELECT RAISE(ABORT,'CUSTOMER_INVOICE_IMMUTABLE'); END;
CREATE TRIGGER customer_invoice_no_delete BEFORE DELETE ON customer_invoices BEGIN SELECT RAISE(ABORT,'CUSTOMER_INVOICE_IMMUTABLE'); END;

CREATE TRIGGER validate_printer_config BEFORE INSERT ON printer_config_requests BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM devices d WHERE d.organization_id=NEW.organization_id AND d.id=NEW.device_id AND d.status='active' AND d.branch_id=json_extract(NEW.payload_json,'$.branchId')) THEN RAISE(ABORT,'PRINTER_DEVICE_INVALID') END;
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM user_roles ur JOIN role_permissions rp ON rp.role_id=ur.role_id JOIN permissions p ON p.id=rp.permission_id WHERE ur.organization_id=NEW.organization_id AND ur.user_id=NEW.user_id AND p.code='printing.settings') THEN RAISE(ABORT,'PRINT_SETTINGS_DENIED') END;
 SELECT CASE WHEN length(trim(json_extract(NEW.payload_json,'$.name')))=0 OR length(trim(json_extract(NEW.payload_json,'$.osPrinterName')))=0 OR json_extract(NEW.payload_json,'$.paperWidthMm') NOT IN (58,80) OR json_extract(NEW.payload_json,'$.printerRole') NOT IN ('kitchen','invoice','both') THEN RAISE(ABORT,'PRINTER_CONFIG_INVALID') END;
 SELECT CASE WHEN json_extract(NEW.payload_json,'$.printerId') IS NOT NULL AND NOT EXISTS(SELECT 1 FROM printer_devices WHERE organization_id=NEW.organization_id AND id=json_extract(NEW.payload_json,'$.printerId') AND device_id=NEW.device_id) THEN RAISE(ABORT,'PRINTER_CONFIG_NOT_FOUND') END;
END;
CREATE TRIGGER save_printer_config AFTER INSERT ON printer_config_requests BEGIN
 UPDATE printer_devices SET is_default=0,updated_at=NEW.created_at,updated_by=NEW.user_id WHERE organization_id=NEW.organization_id AND branch_id=(SELECT branch_id FROM devices WHERE id=NEW.device_id) AND device_id=NEW.device_id AND printer_role=json_extract(NEW.payload_json,'$.printerRole') AND is_default=1 AND json_extract(NEW.payload_json,'$.isDefault')=1 AND id<>COALESCE(json_extract(NEW.payload_json,'$.printerId'),'');
 INSERT INTO printer_devices(id,organization_id,branch_id,device_id,name,connection_type,address,status,created_at,updated_at,is_default,paper_width_mm,printer_role,created_by,updated_by)
 SELECT COALESCE(json_extract(NEW.payload_json,'$.printerId'),lower(hex(randomblob(16)))),NEW.organization_id,d.branch_id,NEW.device_id,trim(json_extract(NEW.payload_json,'$.name')),'os_dialog',trim(json_extract(NEW.payload_json,'$.osPrinterName')),CASE WHEN json_extract(NEW.payload_json,'$.enabled')=1 THEN 'active' ELSE 'inactive' END,NEW.created_at,NEW.created_at,json_extract(NEW.payload_json,'$.isDefault'),json_extract(NEW.payload_json,'$.paperWidthMm'),json_extract(NEW.payload_json,'$.printerRole'),NEW.user_id,NEW.user_id FROM devices d WHERE d.id=NEW.device_id
 ON CONFLICT(id) DO UPDATE SET name=excluded.name,address=excluded.address,status=excluded.status,is_default=excluded.is_default,paper_width_mm=excluded.paper_width_mm,printer_role=excluded.printer_role,updated_at=excluded.updated_at,updated_by=excluded.updated_by;
 INSERT INTO audit_logs(id,organization_id,actor_user_id,action,entity_type,entity_id,detail,occurred_at,created_at,updated_at) VALUES(lower(hex(randomblob(16))),NEW.organization_id,NEW.user_id,'printer.configured','printer_device',COALESCE(json_extract(NEW.payload_json,'$.printerId'),''),json_object('name',json_extract(NEW.payload_json,'$.name'),'role',json_extract(NEW.payload_json,'$.printerRole')),NEW.created_at,NEW.created_at,NEW.created_at);
 INSERT INTO sync_outbox(id,organization_id,device_id,aggregate_type,aggregate_id,sequence_no,event_type,payload,occurred_at,created_at,updated_at) SELECT lower(hex(randomblob(16))),NEW.organization_id,NEW.device_id,'printer_device',COALESCE(json_extract(NEW.payload_json,'$.printerId'),''),COALESCE(MAX(sequence_no)+1,1),'printer.configured',NEW.payload_json,NEW.created_at,NEW.created_at,NEW.created_at FROM sync_outbox WHERE device_id=NEW.device_id;
 DELETE FROM printer_config_requests WHERE id=NEW.id;
END;

CREATE TRIGGER validate_kitchen_print_job BEFORE INSERT ON kitchen_print_jobs BEGIN
 SELECT CASE WHEN NEW.idempotency_key IS NULL OR length(NEW.idempotency_key)=0 THEN RAISE(ABORT,'PRINT_IDEMPOTENCY_REQUIRED') END;
 SELECT CASE WHEN NEW.status<>'pending' OR json_extract(NEW.payload,'$.orderId')<>NEW.order_id OR json_extract(NEW.payload,'$.orderItemId')<>NEW.order_item_id THEN RAISE(ABORT,'KITCHEN_PRINT_PAYLOAD_INVALID') END;
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM orders o JOIN order_items oi ON oi.organization_id=o.organization_id AND oi.order_id=o.id JOIN printer_devices p ON p.organization_id=o.organization_id AND p.branch_id=o.branch_id WHERE o.organization_id=NEW.organization_id AND o.branch_id=NEW.branch_id AND o.device_id=NEW.device_id AND o.id=NEW.order_id AND oi.id=NEW.order_item_id AND p.id=NEW.printer_device_id AND p.device_id=NEW.device_id AND p.status='active' AND p.printer_role IN ('kitchen','both') AND o.status IN ('draft','finalized')) THEN RAISE(ABORT,'KITCHEN_PRINT_SCOPE_INVALID') END;
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM user_roles ur JOIN role_permissions rp ON rp.role_id=ur.role_id JOIN permissions p ON p.id=rp.permission_id WHERE ur.organization_id=NEW.organization_id AND ur.user_id=NEW.created_by AND p.code='printing.kitchen') THEN RAISE(ABORT,'KITCHEN_PRINT_DENIED') END;
 SELECT CASE WHEN NEW.parent_job_id IS NOT NULL AND (length(trim(COALESCE(json_extract(NEW.payload,'$.reprintReason'),'')))=0 OR NOT EXISTS(SELECT 1 FROM user_roles ur JOIN role_permissions rp ON rp.role_id=ur.role_id JOIN permissions p ON p.id=rp.permission_id WHERE ur.organization_id=NEW.organization_id AND ur.user_id=NEW.created_by AND p.code='printing.kitchen.reprint')) THEN RAISE(ABORT,'KITCHEN_REPRINT_DENIED') END;
END;
CREATE TRIGGER commit_kitchen_print_job AFTER INSERT ON kitchen_print_jobs BEGIN
 INSERT INTO sync_outbox(id,organization_id,device_id,aggregate_type,aggregate_id,sequence_no,event_type,payload,occurred_at,created_at,updated_at) SELECT lower(hex(randomblob(16))),NEW.organization_id,NEW.device_id,'kitchen_print_job',NEW.id,COALESCE(MAX(sequence_no)+1,1),'printing.kitchen.queued',NEW.payload,NEW.created_at,NEW.created_at,NEW.created_at FROM sync_outbox WHERE device_id=NEW.device_id;
END;
CREATE TRIGGER validate_kitchen_print_attempt BEFORE INSERT ON kitchen_print_attempts BEGIN
 SELECT CASE WHEN NEW.attempt_number<>1 OR NEW.status NOT IN ('submitted','failed','cancelled') THEN RAISE(ABORT,'PRINT_ATTEMPT_INVALID') END;
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM kitchen_print_jobs j WHERE j.organization_id=NEW.organization_id AND j.id=NEW.kitchen_print_job_id AND j.device_id=NEW.device_id AND j.status='pending' AND j.created_by=NEW.attempted_by) THEN RAISE(ABORT,'KITCHEN_PRINT_JOB_INVALID') END;
 SELECT CASE WHEN NEW.status='failed' AND length(trim(COALESCE(NEW.error_message,'')))=0 THEN RAISE(ABORT,'PRINT_ERROR_REQUIRED') END;
END;
CREATE TRIGGER commit_kitchen_print_attempt AFTER INSERT ON kitchen_print_attempts BEGIN
 UPDATE kitchen_print_jobs SET status=NEW.status,attempt_count=1,last_attempt_at=NEW.attempted_at,submitted_at=CASE WHEN NEW.status='submitted' THEN NEW.attempted_at ELSE NULL END,error_details=NEW.error_message,updated_at=NEW.attempted_at WHERE id=NEW.kitchen_print_job_id;
 INSERT INTO audit_logs(id,organization_id,actor_user_id,action,entity_type,entity_id,detail,occurred_at,created_at,updated_at) VALUES(lower(hex(randomblob(16))),NEW.organization_id,NEW.attempted_by,'printing.kitchen.'||NEW.status,'kitchen_print_job',NEW.kitchen_print_job_id,json_object('error',NEW.error_message,'reason',NEW.reprint_reason),NEW.attempted_at,NEW.attempted_at,NEW.attempted_at);
 INSERT INTO sync_outbox(id,organization_id,device_id,aggregate_type,aggregate_id,sequence_no,event_type,payload,occurred_at,created_at,updated_at) SELECT lower(hex(randomblob(16))),NEW.organization_id,NEW.device_id,'kitchen_print_job',NEW.kitchen_print_job_id,COALESCE(MAX(sequence_no)+1,1),'printing.kitchen.'||NEW.status,json_object('jobId',NEW.kitchen_print_job_id,'status',NEW.status,'error',NEW.error_message),NEW.attempted_at,NEW.attempted_at,NEW.attempted_at FROM sync_outbox WHERE device_id=NEW.device_id;
END;

CREATE TRIGGER validate_invoice_print_job BEFORE INSERT ON invoice_print_jobs BEGIN
 SELECT CASE WHEN NEW.idempotency_key IS NULL OR length(NEW.idempotency_key)=0 THEN RAISE(ABORT,'PRINT_IDEMPOTENCY_REQUIRED') END;
 SELECT CASE WHEN NEW.status<>'pending' OR json_extract(NEW.payload_snapshot,'$.invoiceId')<>NEW.invoice_id OR json_extract(NEW.payload_snapshot,'$.invoiceNumber')<>NEW.invoice_number_snapshot THEN RAISE(ABORT,'INVOICE_PRINT_PAYLOAD_INVALID') END;
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM customer_invoices ci JOIN orders o ON o.organization_id=ci.organization_id AND o.id=ci.order_id JOIN printer_devices p ON p.organization_id=ci.organization_id AND p.branch_id=ci.branch_id WHERE ci.organization_id=NEW.organization_id AND ci.id=NEW.invoice_id AND o.branch_id=ci.branch_id AND o.device_id=NEW.device_id AND p.id=NEW.printer_device_id AND p.device_id=NEW.device_id AND p.status='active' AND p.printer_role IN ('invoice','both')) THEN RAISE(ABORT,'INVOICE_PRINT_SCOPE_INVALID') END;
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM user_roles ur JOIN role_permissions rp ON rp.role_id=ur.role_id JOIN permissions p ON p.id=rp.permission_id WHERE ur.organization_id=NEW.organization_id AND ur.user_id=NEW.created_by AND p.code='printing.invoice') THEN RAISE(ABORT,'INVOICE_PRINT_DENIED') END;
 SELECT CASE WHEN NEW.parent_job_id IS NOT NULL AND (length(trim(COALESCE(json_extract(NEW.payload_snapshot,'$.reprintReason'),'')))=0 OR NOT EXISTS(SELECT 1 FROM user_roles ur JOIN role_permissions rp ON rp.role_id=ur.role_id JOIN permissions p ON p.id=rp.permission_id WHERE ur.organization_id=NEW.organization_id AND ur.user_id=NEW.created_by AND p.code='printing.invoice.reprint')) THEN RAISE(ABORT,'INVOICE_REPRINT_DENIED') END;
END;
CREATE TRIGGER validate_invoice_print_attempt BEFORE INSERT ON invoice_print_attempts BEGIN
 SELECT CASE WHEN NEW.attempt_number<>1 OR NEW.status NOT IN ('submitted','failed','cancelled') THEN RAISE(ABORT,'PRINT_ATTEMPT_INVALID') END;
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM invoice_print_jobs j WHERE j.organization_id=NEW.organization_id AND j.id=NEW.invoice_print_job_id AND j.device_id=NEW.device_id AND j.status='pending' AND j.created_by=NEW.attempted_by) THEN RAISE(ABORT,'INVOICE_PRINT_JOB_INVALID') END;
 SELECT CASE WHEN NEW.status='failed' AND length(trim(COALESCE(NEW.error_message,'')))=0 THEN RAISE(ABORT,'PRINT_ERROR_REQUIRED') END;
END;
CREATE TRIGGER commit_invoice_print_attempt AFTER INSERT ON invoice_print_attempts BEGIN
 UPDATE invoice_print_jobs SET status=NEW.status,attempts=1,last_attempt_at=NEW.attempted_at,submitted_at=CASE WHEN NEW.status='submitted' THEN NEW.attempted_at ELSE NULL END,error_details=NEW.error_message,updated_at=NEW.attempted_at WHERE id=NEW.invoice_print_job_id;
 INSERT INTO audit_logs(id,organization_id,actor_user_id,action,entity_type,entity_id,detail,occurred_at,created_at,updated_at) VALUES(lower(hex(randomblob(16))),NEW.organization_id,NEW.attempted_by,'printing.invoice.'||NEW.status,'invoice_print_job',NEW.invoice_print_job_id,json_object('error',NEW.error_message,'reason',NEW.reprint_reason),NEW.attempted_at,NEW.attempted_at,NEW.attempted_at);
 INSERT INTO sync_outbox(id,organization_id,device_id,aggregate_type,aggregate_id,sequence_no,event_type,payload,occurred_at,created_at,updated_at) SELECT lower(hex(randomblob(16))),NEW.organization_id,NEW.device_id,'invoice_print_job',NEW.invoice_print_job_id,COALESCE(MAX(sequence_no)+1,1),'printing.invoice.'||NEW.status,json_object('jobId',NEW.invoice_print_job_id,'status',NEW.status,'error',NEW.error_message),NEW.attempted_at,NEW.attempted_at,NEW.attempted_at FROM sync_outbox WHERE device_id=NEW.device_id;
END;

INSERT INTO permissions(id,code,description,created_at,updated_at) VALUES
 ('00000000-0000-4000-8000-000000000067','printing.kitchen','Print kitchen items',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP),
 ('00000000-0000-4000-8000-000000000068','printing.kitchen.reprint','Reprint kitchen items',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP),
 ('00000000-0000-4000-8000-000000000069','printing.invoice','Print customer invoices',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP),
 ('00000000-0000-4000-8000-000000000070','printing.invoice.reprint','Reprint customer invoices',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP),
 ('00000000-0000-4000-8000-000000000071','printing.settings','Manage local printer settings',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP),
 ('00000000-0000-4000-8000-000000000072','printing.history.view','View print history',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP);
INSERT INTO role_permissions(id,role_id,permission_id,created_at,updated_at)
 SELECT lower(hex(randomblob(16))),r.id,p.id,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP FROM roles r JOIN permissions p ON p.code LIKE 'printing.%' WHERE lower(r.name)='owner' AND NOT EXISTS(SELECT 1 FROM role_permissions rp WHERE rp.role_id=r.id AND rp.permission_id=p.id);
