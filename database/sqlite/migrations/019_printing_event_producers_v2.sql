-- Local print job and attempt events now describe persisted snapshots and OS
-- submission outcomes. A successful WebView submission is never physical proof.
ALTER TABLE kitchen_print_jobs ADD COLUMN error_code TEXT
 CHECK(error_code IS NULL OR error_code IN ('printer_unavailable','os_submission_failed','unknown'));
ALTER TABLE kitchen_print_attempts ADD COLUMN error_code TEXT
 CHECK(error_code IS NULL OR error_code IN ('printer_unavailable','os_submission_failed','unknown'));
ALTER TABLE invoice_print_jobs ADD COLUMN error_code TEXT
 CHECK(error_code IS NULL OR error_code IN ('printer_unavailable','os_submission_failed','unknown'));
ALTER TABLE invoice_print_attempts ADD COLUMN error_code TEXT
 CHECK(error_code IS NULL OR error_code IN ('printer_unavailable','os_submission_failed','unknown'));
CREATE TRIGGER prevent_duplicate_pending_kitchen_print BEFORE INSERT ON kitchen_print_jobs BEGIN
 SELECT CASE WHEN EXISTS(SELECT 1 FROM kitchen_print_jobs j WHERE j.organization_id=NEW.organization_id
  AND j.device_id=NEW.device_id AND j.order_item_id=NEW.order_item_id AND j.status='pending')
  THEN RAISE(ABORT,'KITCHEN_PRINT_ALREADY_PENDING') END;
END;
CREATE TRIGGER prevent_duplicate_pending_invoice_print BEFORE INSERT ON invoice_print_jobs BEGIN
 SELECT CASE WHEN EXISTS(SELECT 1 FROM invoice_print_jobs j WHERE j.organization_id=NEW.organization_id
  AND j.device_id=NEW.device_id AND j.invoice_id=NEW.invoice_id AND j.status='pending')
  THEN RAISE(ABORT,'INVOICE_PRINT_ALREADY_PENDING') END;
END;

CREATE TRIGGER validate_printing_v2_outbox BEFORE INSERT ON sync_outbox
WHEN NEW.event_type='printer.configured'
 OR NEW.event_type LIKE 'printing.kitchen.%'
 OR NEW.event_type LIKE 'printing.invoice.%'
BEGIN
 SELECT CASE WHEN NEW.payload_version<>2 OR json_valid(NEW.payload)=0
  THEN RAISE(ABORT,'PRINT_SYNC_V2_INVALID') END;
 SELECT CASE WHEN json_extract(NEW.payload,'$.contractVersion')<>2
   OR json_extract(NEW.payload,'$.eventId')<>NEW.id
   OR json_extract(NEW.payload,'$.idempotencyKey')<>NEW.id
   OR length(json_extract(NEW.payload,'$.organizationId')) NOT IN (32,36)
   OR length(json_extract(NEW.payload,'$.branchId')) NOT IN (32,36)
   OR length(json_extract(NEW.payload,'$.deviceId')) NOT IN (32,36)
  THEN RAISE(ABORT,'PRINT_SYNC_SCOPE_INVALID') END;
 SELECT CASE WHEN EXISTS(SELECT 1 FROM json_tree(NEW.payload)
  WHERE lower(COALESCE(key,'')) IN ('printername','address','password','token','secret','credential'))
  THEN RAISE(ABORT,'PRINT_SYNC_SENSITIVE_FIELD') END;
 SELECT CASE WHEN NEW.event_type='printer.configured' AND (
   json_extract(NEW.payload,'$.printerId') IS NULL OR json_extract(NEW.payload,'$.label') IS NULL
   OR json_extract(NEW.payload,'$.printerRole') NOT IN ('kitchen','invoice','both')
   OR json_extract(NEW.payload,'$.paperWidthMm') NOT IN (58,80)
   OR json_extract(NEW.payload,'$.status') NOT IN ('active','inactive'))
  THEN RAISE(ABORT,'PRINTER_CONFIG_V2_INVALID') END;
 SELECT CASE WHEN NEW.event_type LIKE 'printing.%' AND (
   json_extract(NEW.payload,'$.printJobId') IS NULL
   OR json_extract(NEW.payload,'$.physicalOutputConfirmed')<>0
   OR json_type(NEW.payload,'$.dependencyEventIds')<>'array'
   OR json_extract(NEW.payload,'$.jobStatus') NOT IN ('pending','submitted','failed','cancelled'))
  THEN RAISE(ABORT,'PRINT_JOB_V2_INVALID') END;
 SELECT CASE WHEN NEW.event_type LIKE 'printing.kitchen.%' AND (
   json_extract(NEW.payload,'$.printType')<>'kitchen_item'
   OR json_extract(NEW.payload,'$.orderItemId') IS NULL
   OR json_extract(NEW.payload,'$.itemSnapshot.orderItemId')<>json_extract(NEW.payload,'$.orderItemId'))
  THEN RAISE(ABORT,'KITCHEN_ITEM_V2_INVALID') END;
 SELECT CASE WHEN NEW.event_type LIKE 'printing.invoice.%' AND (
   json_extract(NEW.payload,'$.printType')<>'customer_invoice'
   OR json_extract(NEW.payload,'$.invoiceId') IS NULL
   OR json_extract(NEW.payload,'$.invoiceSnapshot.invoiceNumber')<>json_extract(NEW.payload,'$.invoiceNumber'))
  THEN RAISE(ABORT,'INVOICE_PRINT_V2_INVALID') END;
 SELECT CASE WHEN NEW.event_type LIKE '%.queued' AND (
   json_extract(NEW.payload,'$.operation') NOT IN ('requested','retry_requested','reprint_requested')
   OR json_extract(NEW.payload,'$.printAttemptId') IS NOT NULL
   OR json_extract(NEW.payload,'$.attemptNumber')<>0)
  THEN RAISE(ABORT,'PRINT_REQUEST_V2_INVALID') END;
 SELECT CASE WHEN NEW.event_type LIKE '%.failed' AND (
   json_extract(NEW.payload,'$.attemptStatus')<>'failed'
   OR json_extract(NEW.payload,'$.operation')<>'submission_failed'
   OR json_extract(NEW.payload,'$.errorCode') IS NULL
   OR length(json_extract(NEW.payload,'$.errorDetails'))=0)
  THEN RAISE(ABORT,'PRINT_FAILURE_V2_INVALID') END;
END;

DROP TRIGGER commit_kitchen_print_job;
CREATE TRIGGER commit_kitchen_print_job AFTER INSERT ON kitchen_print_jobs BEGIN
 INSERT INTO audit_logs(id,organization_id,actor_user_id,action,entity_type,entity_id,detail,occurred_at,created_at,updated_at)
 VALUES(NEW.id,NEW.organization_id,NEW.created_by,'printing.kitchen.requested','kitchen_print_job',NEW.id,
  json_object('orderItemId',NEW.order_item_id,'parentJobId',NEW.parent_job_id),NEW.created_at,NEW.created_at,NEW.created_at);
 INSERT INTO sync_outbox(id,organization_id,device_id,aggregate_type,aggregate_id,sequence_no,event_type,payload,payload_version,occurred_at,created_at,updated_at)
 SELECT j.id,j.organization_id,j.device_id,'kitchen_print_job',j.id,
  COALESCE((SELECT MAX(sequence_no)+1 FROM sync_outbox WHERE device_id=j.device_id),1),
  'printing.kitchen.queued',json_object(
   'contractVersion',2,'organizationId',j.organization_id,'branchId',j.branch_id,'deviceId',j.device_id,
   'sourceTransactionId',j.id,'eventId',j.id,'idempotencyKey',j.id,'occurredAt',j.created_at,
   'printJobId',j.id,'printAttemptId',NULL,'printType','kitchen_item',
   'operation',CASE WHEN parent.id IS NULL THEN 'requested' WHEN parent.status='failed' THEN 'retry_requested' ELSE 'reprint_requested' END,
   'attemptNumber',0,'previousPrintJobId',j.parent_job_id,
   'previousAttemptId',(SELECT a.id FROM kitchen_print_attempts a WHERE a.kitchen_print_job_id=parent.id ORDER BY a.attempt_number DESC LIMIT 1),
   'reprintReason',json_extract(j.payload,'$.reprintReason'),'jobStatus',j.status,'attemptStatus',NULL,
   'physicalOutputConfirmed',json('false'),
   'printerSnapshot',json_object('printerId',p.id,'label',p.name,'connectionType',p.connection_type,'printerRole',p.printer_role,'paperWidthMm',p.paper_width_mm),
   'orderId',o.id,'orderNumber',o.order_number,'orderItemId',j.order_item_id,
   'itemSnapshot',json(json_remove(j.payload,'$.printerName')),
   'invoiceId',NULL,'invoiceNumber',NULL,'invoiceSnapshot',NULL,
   'errorCode',NULL,'errorDetails',NULL,'actorUserId',j.created_by,'auditId',j.id,
   'dependencyEventIds',json(COALESCE((SELECT json_group_array(dep_id) FROM (
     SELECT id dep_id FROM sync_outbox WHERE aggregate_id=o.id AND event_type IN ('order.finalized','order.draft.saved')
     UNION SELECT id FROM sync_outbox WHERE aggregate_id=parent.id AND event_type LIKE 'printing.kitchen.%'
    )), '[]'))
  ),2,j.created_at,j.created_at,j.created_at
 FROM kitchen_print_jobs j JOIN orders o ON o.organization_id=j.organization_id AND o.id=j.order_id
 JOIN printer_devices p ON p.organization_id=j.organization_id AND p.id=j.printer_device_id
 LEFT JOIN kitchen_print_jobs parent ON parent.organization_id=j.organization_id AND parent.id=j.parent_job_id
 WHERE j.id=NEW.id;
END;

DROP TRIGGER commit_kitchen_print_attempt;
CREATE TRIGGER commit_kitchen_print_attempt AFTER INSERT ON kitchen_print_attempts BEGIN
 UPDATE kitchen_print_jobs SET status=NEW.status,attempt_count=NEW.attempt_number,last_attempt_at=NEW.attempted_at,
  submitted_at=CASE WHEN NEW.status='submitted' THEN NEW.attempted_at ELSE NULL END,
  error_code=NEW.error_code,error_details=substr(NEW.error_message,1,500),updated_at=NEW.attempted_at
 WHERE id=NEW.kitchen_print_job_id;
 INSERT INTO audit_logs(id,organization_id,actor_user_id,action,entity_type,entity_id,detail,occurred_at,created_at,updated_at)
 VALUES(NEW.id,NEW.organization_id,NEW.attempted_by,'printing.kitchen.'||NEW.status,'kitchen_print_job',NEW.kitchen_print_job_id,
  json_object('errorCode',NEW.error_code,'error',substr(NEW.error_message,1,500),'reason',NEW.reprint_reason),NEW.attempted_at,NEW.attempted_at,NEW.attempted_at);
 INSERT INTO sync_outbox(id,organization_id,device_id,aggregate_type,aggregate_id,sequence_no,event_type,payload,payload_version,occurred_at,created_at,updated_at)
 SELECT a.id,a.organization_id,a.device_id,'kitchen_print_job',j.id,
  COALESCE((SELECT MAX(sequence_no)+1 FROM sync_outbox WHERE device_id=a.device_id),1),
  'printing.kitchen.'||a.status,json_object(
   'contractVersion',2,'organizationId',j.organization_id,'branchId',j.branch_id,'deviceId',j.device_id,
   'sourceTransactionId',a.id,'eventId',a.id,'idempotencyKey',a.id,'occurredAt',a.attempted_at,
   'printJobId',j.id,'printAttemptId',a.id,'printType','kitchen_item',
   'operation',CASE a.status WHEN 'submitted' THEN 'submitted_to_os' WHEN 'failed' THEN 'submission_failed' ELSE 'cancelled' END,
   'attemptNumber',a.attempt_number,'previousPrintJobId',j.parent_job_id,
   'previousAttemptId',(SELECT pa.id FROM kitchen_print_attempts pa WHERE pa.kitchen_print_job_id=parent.id ORDER BY pa.attempt_number DESC LIMIT 1),
   'reprintReason',a.reprint_reason,'jobStatus',j.status,'attemptStatus',a.status,
   'physicalOutputConfirmed',json('false'),
   'printerSnapshot',json_object('printerId',p.id,'label',p.name,'connectionType',p.connection_type,'printerRole',p.printer_role,'paperWidthMm',p.paper_width_mm),
   'orderId',o.id,'orderNumber',o.order_number,'orderItemId',j.order_item_id,
   'itemSnapshot',json(json_remove(j.payload,'$.printerName')),
   'invoiceId',NULL,'invoiceNumber',NULL,'invoiceSnapshot',NULL,
   'errorCode',a.error_code,'errorDetails',CASE WHEN a.status='failed' THEN substr(a.error_message,1,500) ELSE NULL END,
   'actorUserId',a.attempted_by,'auditId',a.id,
   'dependencyEventIds',json(COALESCE((SELECT json_group_array(dep_id) FROM (
     SELECT j.id dep_id UNION SELECT id FROM sync_outbox WHERE aggregate_id=o.id AND event_type IN ('order.finalized','order.draft.saved')
     UNION SELECT id FROM sync_outbox WHERE aggregate_id=parent.id AND event_type LIKE 'printing.kitchen.%'
    )), '[]'))
  ),2,a.attempted_at,a.attempted_at,a.attempted_at
 FROM kitchen_print_attempts a JOIN kitchen_print_jobs j ON j.organization_id=a.organization_id AND j.id=a.kitchen_print_job_id
 JOIN orders o ON o.organization_id=j.organization_id AND o.id=j.order_id
 JOIN printer_devices p ON p.organization_id=j.organization_id AND p.id=j.printer_device_id
 LEFT JOIN kitchen_print_jobs parent ON parent.organization_id=j.organization_id AND parent.id=j.parent_job_id
 WHERE a.id=NEW.id;
END;

CREATE TRIGGER commit_invoice_print_job AFTER INSERT ON invoice_print_jobs BEGIN
 INSERT INTO audit_logs(id,organization_id,actor_user_id,action,entity_type,entity_id,detail,occurred_at,created_at,updated_at)
 VALUES(NEW.id,NEW.organization_id,NEW.created_by,'printing.invoice.requested','invoice_print_job',NEW.id,
  json_object('invoiceId',NEW.invoice_id,'parentJobId',NEW.parent_job_id),NEW.created_at,NEW.created_at,NEW.created_at);
 INSERT INTO sync_outbox(id,organization_id,device_id,aggregate_type,aggregate_id,sequence_no,event_type,payload,payload_version,occurred_at,created_at,updated_at)
 SELECT j.id,j.organization_id,j.device_id,'invoice_print_job',j.id,
  COALESCE((SELECT MAX(sequence_no)+1 FROM sync_outbox WHERE device_id=j.device_id),1),
  'printing.invoice.queued',json_object(
   'contractVersion',2,'organizationId',j.organization_id,'branchId',ci.branch_id,'deviceId',j.device_id,
   'sourceTransactionId',j.id,'eventId',j.id,'idempotencyKey',j.id,'occurredAt',j.created_at,
   'printJobId',j.id,'printAttemptId',NULL,'printType','customer_invoice',
   'operation',CASE WHEN parent.id IS NULL THEN 'requested' WHEN parent.status='failed' THEN 'retry_requested' ELSE 'reprint_requested' END,
   'attemptNumber',0,'previousPrintJobId',j.parent_job_id,
   'previousAttemptId',(SELECT a.id FROM invoice_print_attempts a WHERE a.invoice_print_job_id=parent.id ORDER BY a.attempt_number DESC LIMIT 1),
   'reprintReason',json_extract(j.payload_snapshot,'$.reprintReason'),'jobStatus',j.status,'attemptStatus',NULL,
   'physicalOutputConfirmed',json('false'),
   'printerSnapshot',json_object('printerId',p.id,'label',p.name,'connectionType',p.connection_type,'printerRole',p.printer_role,'paperWidthMm',p.paper_width_mm),
   'orderId',o.id,'orderNumber',o.order_number,'orderItemId',NULL,'itemSnapshot',NULL,
   'invoiceId',ci.id,'invoiceNumber',j.invoice_number_snapshot,'invoiceSnapshot',json(json_extract(j.payload_snapshot,'$.snapshot')),
   'errorCode',NULL,'errorDetails',NULL,'actorUserId',j.created_by,'auditId',j.id,
   'dependencyEventIds',json(COALESCE((SELECT json_group_array(dep_id) FROM (
     SELECT id dep_id FROM sync_outbox WHERE aggregate_id=ci.id AND event_type='invoice.issued'
     UNION SELECT id FROM sync_outbox WHERE aggregate_id=parent.id AND event_type LIKE 'printing.invoice.%'
    )), '[]'))
  ),2,j.created_at,j.created_at,j.created_at
 FROM invoice_print_jobs j JOIN customer_invoices ci ON ci.organization_id=j.organization_id AND ci.id=j.invoice_id
 JOIN orders o ON o.organization_id=ci.organization_id AND o.id=ci.order_id
 JOIN printer_devices p ON p.organization_id=j.organization_id AND p.id=j.printer_device_id
 LEFT JOIN invoice_print_jobs parent ON parent.organization_id=j.organization_id AND parent.id=j.parent_job_id
 WHERE j.id=NEW.id;
END;

DROP TRIGGER commit_invoice_print_attempt;
CREATE TRIGGER commit_invoice_print_attempt AFTER INSERT ON invoice_print_attempts BEGIN
 UPDATE invoice_print_jobs SET status=NEW.status,attempts=NEW.attempt_number,last_attempt_at=NEW.attempted_at,
  submitted_at=CASE WHEN NEW.status='submitted' THEN NEW.attempted_at ELSE NULL END,
  error_code=NEW.error_code,error_details=substr(NEW.error_message,1,500),updated_at=NEW.attempted_at
 WHERE id=NEW.invoice_print_job_id;
 INSERT INTO audit_logs(id,organization_id,actor_user_id,action,entity_type,entity_id,detail,occurred_at,created_at,updated_at)
 VALUES(NEW.id,NEW.organization_id,NEW.attempted_by,'printing.invoice.'||NEW.status,'invoice_print_job',NEW.invoice_print_job_id,
  json_object('errorCode',NEW.error_code,'error',substr(NEW.error_message,1,500),'reason',NEW.reprint_reason),NEW.attempted_at,NEW.attempted_at,NEW.attempted_at);
 INSERT INTO sync_outbox(id,organization_id,device_id,aggregate_type,aggregate_id,sequence_no,event_type,payload,payload_version,occurred_at,created_at,updated_at)
 SELECT a.id,a.organization_id,a.device_id,'invoice_print_job',j.id,
  COALESCE((SELECT MAX(sequence_no)+1 FROM sync_outbox WHERE device_id=a.device_id),1),
  'printing.invoice.'||a.status,json_object(
   'contractVersion',2,'organizationId',j.organization_id,'branchId',ci.branch_id,'deviceId',j.device_id,
   'sourceTransactionId',a.id,'eventId',a.id,'idempotencyKey',a.id,'occurredAt',a.attempted_at,
   'printJobId',j.id,'printAttemptId',a.id,'printType','customer_invoice',
   'operation',CASE a.status WHEN 'submitted' THEN 'submitted_to_os' WHEN 'failed' THEN 'submission_failed' ELSE 'cancelled' END,
   'attemptNumber',a.attempt_number,'previousPrintJobId',j.parent_job_id,
   'previousAttemptId',(SELECT pa.id FROM invoice_print_attempts pa WHERE pa.invoice_print_job_id=parent.id ORDER BY pa.attempt_number DESC LIMIT 1),
   'reprintReason',a.reprint_reason,'jobStatus',j.status,'attemptStatus',a.status,
   'physicalOutputConfirmed',json('false'),
   'printerSnapshot',json_object('printerId',p.id,'label',p.name,'connectionType',p.connection_type,'printerRole',p.printer_role,'paperWidthMm',p.paper_width_mm),
   'orderId',o.id,'orderNumber',o.order_number,'orderItemId',NULL,'itemSnapshot',NULL,
   'invoiceId',ci.id,'invoiceNumber',j.invoice_number_snapshot,'invoiceSnapshot',json(json_extract(j.payload_snapshot,'$.snapshot')),
   'errorCode',a.error_code,'errorDetails',CASE WHEN a.status='failed' THEN substr(a.error_message,1,500) ELSE NULL END,
   'actorUserId',a.attempted_by,'auditId',a.id,
   'dependencyEventIds',json(COALESCE((SELECT json_group_array(dep_id) FROM (
     SELECT j.id dep_id UNION SELECT id FROM sync_outbox WHERE aggregate_id=ci.id AND event_type='invoice.issued'
     UNION SELECT id FROM sync_outbox WHERE aggregate_id=parent.id AND event_type LIKE 'printing.invoice.%'
    )), '[]'))
  ),2,a.attempted_at,a.attempted_at,a.attempted_at
 FROM invoice_print_attempts a JOIN invoice_print_jobs j ON j.organization_id=a.organization_id AND j.id=a.invoice_print_job_id
 JOIN customer_invoices ci ON ci.organization_id=j.organization_id AND ci.id=j.invoice_id
 JOIN orders o ON o.organization_id=ci.organization_id AND o.id=ci.order_id
 JOIN printer_devices p ON p.organization_id=j.organization_id AND p.id=j.printer_device_id
 LEFT JOIN invoice_print_jobs parent ON parent.organization_id=j.organization_id AND parent.id=j.parent_job_id
 WHERE a.id=NEW.id;
END;

-- Keep current config validation; the result is built from the persisted printer
-- row after the existing outbox enrichment has run. The OS printer address is
-- deliberately excluded from the synchronized snapshot.
DROP TRIGGER save_printer_config;
CREATE TRIGGER save_printer_config AFTER INSERT ON printer_config_requests BEGIN
 UPDATE printer_devices SET is_default=0,updated_at=NEW.created_at,updated_by=NEW.user_id
 WHERE organization_id=NEW.organization_id AND branch_id=(SELECT branch_id FROM devices WHERE id=NEW.device_id)
  AND device_id=NEW.device_id AND printer_role=json_extract(NEW.payload_json,'$.printerRole')
  AND is_default=1 AND json_extract(NEW.payload_json,'$.isDefault')=1
  AND id<>COALESCE(json_extract(NEW.payload_json,'$.printerId'),'');
 INSERT INTO printer_devices(id,organization_id,branch_id,device_id,name,connection_type,address,status,created_at,updated_at,is_default,paper_width_mm,printer_role,created_by,updated_by)
 SELECT COALESCE(json_extract(NEW.payload_json,'$.printerId'),lower(hex(randomblob(16)))),NEW.organization_id,d.branch_id,NEW.device_id,
  trim(json_extract(NEW.payload_json,'$.name')),'os_dialog',trim(json_extract(NEW.payload_json,'$.osPrinterName')),
  CASE WHEN json_extract(NEW.payload_json,'$.enabled')=1 THEN 'active' ELSE 'inactive' END,
  NEW.created_at,NEW.created_at,json_extract(NEW.payload_json,'$.isDefault'),json_extract(NEW.payload_json,'$.paperWidthMm'),
  json_extract(NEW.payload_json,'$.printerRole'),NEW.user_id,NEW.user_id FROM devices d WHERE d.id=NEW.device_id
 ON CONFLICT(id) DO UPDATE SET name=excluded.name,address=excluded.address,status=excluded.status,
  is_default=excluded.is_default,paper_width_mm=excluded.paper_width_mm,printer_role=excluded.printer_role,
  updated_at=excluded.updated_at,updated_by=excluded.updated_by;
 INSERT INTO audit_logs(id,organization_id,actor_user_id,action,entity_type,entity_id,detail,occurred_at,created_at,updated_at)
 SELECT NEW.id,NEW.organization_id,NEW.user_id,'printer.configured','printer_device',p.id,
  json_object('label',p.name,'role',p.printer_role),NEW.created_at,NEW.created_at,NEW.created_at
 FROM printer_devices p WHERE p.organization_id=NEW.organization_id AND p.device_id=NEW.device_id
  AND p.id=json_extract(NEW.payload_json,'$.printerId');
 INSERT INTO sync_outbox(id,organization_id,device_id,aggregate_type,aggregate_id,sequence_no,event_type,payload,payload_version,occurred_at,created_at,updated_at)
 SELECT NEW.id,NEW.organization_id,NEW.device_id,'printer_device',p.id,
  COALESCE((SELECT MAX(sequence_no)+1 FROM sync_outbox WHERE device_id=NEW.device_id),1),
  'printer.configured',json_object('contractVersion',2,'organizationId',p.organization_id,'branchId',p.branch_id,
   'deviceId',p.device_id,'sourceTransactionId',p.id,'eventId',NEW.id,'idempotencyKey',NEW.id,
   'occurredAt',NEW.created_at,'printerId',p.id,'label',p.name,'printerRole',p.printer_role,
   'paperWidthMm',p.paper_width_mm,'isDefault',CASE WHEN p.is_default=1 THEN json('true') ELSE json('false') END,'status',p.status,
   'actorUserId',NEW.user_id,'auditId',NEW.id),2,NEW.created_at,NEW.created_at,NEW.created_at
 FROM printer_devices p WHERE p.organization_id=NEW.organization_id AND p.device_id=NEW.device_id
  AND p.id=json_extract(NEW.payload_json,'$.printerId');
 UPDATE sync_outbox SET payload=(SELECT json_object('contractVersion',2,'organizationId',p.organization_id,
   'branchId',p.branch_id,'deviceId',p.device_id,'sourceTransactionId',p.id,'eventId',NEW.id,
   'idempotencyKey',NEW.id,'occurredAt',NEW.created_at,'printerId',p.id,'label',p.name,
   'printerRole',p.printer_role,'paperWidthMm',p.paper_width_mm,'isDefault',CASE WHEN p.is_default=1 THEN json('true') ELSE json('false') END,
   'status',p.status,'actorUserId',NEW.user_id,'auditId',NEW.id)
  FROM printer_devices p WHERE p.organization_id=NEW.organization_id AND p.device_id=NEW.device_id
   AND p.id=json_extract(NEW.payload_json,'$.printerId'))
 WHERE id=NEW.id AND organization_id=NEW.organization_id;
 DELETE FROM printer_config_requests WHERE id=NEW.id;
END;
